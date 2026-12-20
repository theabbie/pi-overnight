import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { SupervisorConfig } from "./config.js";
import type { Ledger } from "./ledger.js";
import { isRateLimitText, rateLimitedUntil, recordLimitText } from "./ratelimit.js";
import { RpcClient, spawnProc, type Proc, type RpcEvent } from "./rpc.js";

export type StopReason = "stop-file" | "deadline" | "aborted" | "restart-storm" | "no-goal";

export interface SupervisorOptions {
  cwd: string;
  ledger: Ledger;
  stopFile: string;
  config: SupervisorConfig;
  /** Test seam: how a Pi process is started. */
  spawn?: (argv: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }) => Proc;
  tickMs?: number;
}

const DEFAULT_CONTINUE =
  "Continue the long-running work. Orient from the briefing and the ledger, pick the single highest-value next step, do it, verify it with evidence, and park (overnight_park) before context runs low. There is no finish line: keep improving what you can measure.";
const PARK_NOW =
  "This context is about to be replaced by a fresh one. Call overnight_park now with the exact state, the next concrete step, and what to avoid. Do nothing else.";

type Outcome = "settled" | "exit" | "hang" | "stall" | "stop";

export class Supervisor {
  private readonly cfg: Required<Pick<SupervisorConfig, "stallMs" | "pingMs" | "pingTimeoutMs" | "freshAbovePct">> & SupervisorConfig;
  private readonly tick: number;
  private stopReason: StopReason | undefined;
  private restarts: number[] = [];
  private crashStreak = 0;
  private errorStreak = 0;
  private sliceStart = Date.now();

  constructor(private readonly o: SupervisorOptions) {
    this.cfg = { stallMs: 900_000, pingMs: 30_000, pingTimeoutMs: 20_000, freshAbovePct: 40, ...o.config };
    this.tick = o.tickMs ?? 1000;
  }

  private log(summary: string): void {
    this.o.ledger.event("supervisor", "supervisor", summary);
  }

  private shouldStop(signal?: AbortSignal): StopReason | undefined {
    if (this.stopReason) return this.stopReason;
    if (signal?.aborted) return (this.stopReason = "aborted");
    if (existsSync(this.o.stopFile)) return (this.stopReason = "stop-file");
    if (this.cfg.deadline && Date.now() >= Date.parse(this.cfg.deadline)) return (this.stopReason = "deadline");
    return undefined;
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const step = Math.min(ms, this.tick);
      const end = Date.now() + ms;
      const loop = (): void => {
        if (this.shouldStop(signal) || Date.now() >= end) return resolve();
        setTimeout(loop, Math.min(step, end - Date.now()));
      };
      loop();
    });
  }

  private async notify(message: string): Promise<void> {
    const argv = this.cfg.notify;
    if (!argv?.length) return;
    const [cmd, ...rest] = argv as [string, ...string[]];
    await new Promise<void>((resolve) => execFile(cmd, [...rest, message], { timeout: 30_000 }, () => resolve()));
  }

  async run(signal?: AbortSignal): Promise<StopReason> {
    for (;;) {
      const stop = this.shouldStop(signal);
      if (stop) return stop;
      await this.waitOutRateLimit(signal);
      if (this.shouldStop(signal)) continue;

      const now = Date.now();
      this.restarts = this.restarts.filter((t) => now - t < (this.cfg.maxRestarts?.windowMs ?? 600_000));
      if (this.restarts.length >= (this.cfg.maxRestarts?.count ?? 6)) {
        this.log(`giving up: ${this.restarts.length} restarts in the window`);
        await this.notify("pi-overnight: supervisor gave up after repeated crashes; needs a human");
        return "restart-storm";
      }
      this.restarts.push(now);

      const started = Date.now();
      const crashed = await this.runChild(signal);
      if (crashed === "no-goal") return "no-goal";
      if (!this.shouldStop(signal)) {
        this.crashStreak = Date.now() - started > 120_000 ? 1 : this.crashStreak + 1;
        const delay = Math.min(300_000, (this.cfg.restartBaseMs ?? 2000) * 2 ** (this.crashStreak - 1)) * (0.75 + Math.random() * 0.5);
        this.log(`restarting in ${Math.round(delay / 1000)}s (${crashed})`);
        await this.sleep(delay, signal);
      }
    }
  }

  private async waitOutRateLimit(signal?: AbortSignal): Promise<void> {
    for (;;) {
      const until = rateLimitedUntil(this.o.ledger);
      const wait = until - Date.now();
      if (wait <= 0 || this.shouldStop(signal)) return;
      this.log(`rate limited: waiting ${Math.round(wait / 1000)}s`);
      await this.sleep(Math.min(wait, 60_000), signal);
    }
  }

  private async runChild(signal?: AbortSignal): Promise<string> {
    const argv = this.cfg.command ?? ["pi", "--mode", "rpc"];
    const spawn = this.o.spawn ?? spawnProc;
    const client = new RpcClient(spawn(argv, { cwd: this.o.cwd, env: { PI_OVERNIGHT_SUPERVISED: "1" } }));
    this.log(`spawned ${argv.join(" ")}`);
    this.sliceStart = Date.now();
    try {
      for (;;) {
        await this.waitOutRateLimit(signal);
        if (this.shouldStop(signal)) return this.shutdown(client, false);

        const first = !this.o.ledger.getMeta("goal");
        if (first && this.cfg.kickoff) this.o.ledger.setMeta("goal", this.cfg.kickoff);
        const prompt = first ? this.cfg.kickoff : (this.cfg.continuePrompt ?? DEFAULT_CONTINUE);
        if (!prompt) {
          this.log("no goal yet and no kickoff prompt configured");
          return "no-goal";
        }
        const settle = this.awaitSettle(client, signal);
        const res = await client.request({ type: "prompt", message: prompt }, 60_000).catch((e: Error) => e);
        if (res instanceof Error || res.success === false) {
          settle.cancel();
          const why = res instanceof Error ? res.message : String(res.error);
          this.log(`prompt failed: ${why}`);
          return `prompt failed: ${why}`;
        }

        const outcome = await settle.promise;
        if (outcome === "stop") return this.shutdown(client, true);
        if (outcome === "exit") return "process exited";
        if (outcome === "hang") {
          this.log("no response to get_state: killing hung process");
          client.kill();
          return "hung";
        }
        if (outcome === "stall") {
          this.log("stalled while streaming: aborting");
          const settled = await this.abortAndWait(client);
          if (!settled) {
            client.kill();
            return "stalled and ignored abort";
          }
        }

        const verdict = this.inspectRun(client);
        if (verdict === "restart") return "repeated agent errors";
        if (verdict === "wait") continue;

        await this.maybeFreshSession(client, signal);
      }
    } catch (e) {
      client.kill();
      return `error: ${(e as Error).message}`;
    } finally {
      client.kill();
    }
  }

  private lastEnd: RpcEvent | undefined;

  /** Looks at how the run that just settled ended. Limit errors set a wait; repeated other errors force a restart. */
  private inspectRun(_client: RpcClient): "ok" | "wait" | "restart" {
    const end = this.lastEnd;
    this.lastEnd = undefined;
    const msgs = (end?.messages as { role?: string; stopReason?: string; errorMessage?: string }[] | undefined) ?? [];
    const last = [...msgs].reverse().find((m) => m.role === "assistant");
    if (last?.stopReason !== "error") {
      this.errorStreak = 0;
      return "ok";
    }
    const text = last.errorMessage ?? "";
    if (isRateLimitText(text)) {
      const s = recordLimitText(this.o.ledger, text);
      this.log(`run ended in a limit error; waiting until ${s ? new Date(s.until).toISOString() : "?"}`);
      return "wait";
    }
    this.errorStreak++;
    this.log(`run ended in error (${this.errorStreak}): ${text.slice(0, 160)}`);
    return this.errorStreak >= 5 ? "restart" : "wait";
  }

  /** Subscribes immediately, so call it BEFORE sending the prompt: a fast run can settle before the response arrives. */
  private awaitSettle(client: RpcClient, signal?: AbortSignal): { promise: Promise<Outcome>; cancel: () => void } {
    let cancel = (): void => {};
    const promise = new Promise<Outcome>((resolve) => {
      let done = false;
      let pinging = false;
      let lastPing = 0;
      const finish = (o: Outcome): void => {
        if (done) return;
        done = true;
        clearInterval(timer);
        off();
        resolve(o);
      };
      cancel = () => finish("stop");
      const off = client.on((e) => {
        if (e.type === "agent_end") this.lastEnd = e;
        if (e.type === "agent_settled") finish("settled");
      });
      void client.exited.then(() => finish("exit"));
      const timer = setInterval(() => {
        if (done) return;
        if (this.shouldStop(signal)) return finish("stop");
        const idle = Date.now() - Math.max(client.lastActivity, lastPing);
        if (idle < this.cfg.pingMs || pinging) return;
        pinging = true;
        lastPing = Date.now();
        void client
          .request({ type: "get_state" }, this.cfg.pingTimeoutMs)
          .then((r) => {
            const streaming = (r.data as { isStreaming?: boolean } | undefined)?.isStreaming;
            if (streaming && Date.now() - client.lastActivity >= this.cfg.stallMs) finish("stall");
          })
          .catch(() => finish("hang"))
          .finally(() => {
            pinging = false;
          });
      }, this.tick);
    });
    return { promise, cancel };
  }

  private async abortAndWait(client: RpcClient): Promise<boolean> {
    const settled = new Promise<boolean>((resolve) => {
      const off = client.on((e) => {
        if (e.type === "agent_settled") {
          off();
          resolve(true);
        }
      });
      void client.exited.then(() => resolve(false));
      setTimeout(() => resolve(false), this.cfg.abortWaitMs ?? 30_000).unref();
    });
    await client.request({ type: "abort" }, 10_000).catch(() => undefined);
    return settled;
  }

  /** At a slice boundary, trade a heavy context for a fresh one seeded from the ledger. */
  private async maybeFreshSession(client: RpcClient, signal?: AbortSignal): Promise<void> {
    const stats = await client.request({ type: "get_session_stats" }, 20_000).catch(() => undefined);
    const pct = (stats?.data as { contextUsage?: { percent?: number | null } } | undefined)?.contextUsage?.percent;
    if (pct == null || pct < this.cfg.freshAbovePct) return;

    if (!this.parkedSince(this.sliceStart)) {
      this.log(`context ${Math.round(pct)}%: asking the agent to park before the reset`);
      const settle = this.awaitSettle(client, signal);
      const sent = await client.request({ type: "prompt", message: PARK_NOW }, 60_000).catch(() => undefined);
      if (sent?.success) await settle.promise;
      else settle.cancel();
      this.lastEnd = undefined;
    }
    if (!this.parkedSince(this.sliceStart)) {
      this.o.ledger.addHandoff("supervisor", {
        task: this.o.ledger.getMeta("goal")?.slice(0, 300) ?? "(unknown)",
        state: "AUTO-GENERATED by the supervisor: the agent did not park before a session reset. See recent activity.",
        next: "Re-read recent activity, confirm the working tree state, then continue.",
        avoid: "",
      });
    }
    const res = await client.request({ type: "new_session" }, 30_000).catch(() => undefined);
    this.log(`fresh session at ${Math.round(pct)}% context (${res?.success ? "ok" : "failed"})`);
    this.sliceStart = Date.now();
  }

  private parkedSince(ts: number): boolean {
    return (this.o.ledger.lastHandoff()?.ts ?? 0) >= ts;
  }

  private async shutdown(client: RpcClient, running: boolean): Promise<string> {
    if (running) await this.abortAndWait(client).catch(() => undefined);
    this.log(`stopping: ${this.stopReason}`);
    return "stopped";
  }
}
