import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readArtifactRaw, storeArtifact } from "./artifacts.js";
import { execCapture } from "./caps.js";
import type { Ledger } from "./ledger.js";
import { rateLimitState, rateLimitedUntil } from "./ratelimit.js";
import { ROLES, type Role, type RoleName } from "./roles.js";
import { RpcClient, spawnProc, type Proc } from "./rpc.js";

export interface PoolOptions {
  /** Project root: where the ledger, artifacts and caps live. */
  cwd: string;
  ledger: Ledger;
  ledgerPath: string;
  /** Absolute path of the extension file workers load. */
  extensionPath: string;
  command?: string[];
  model?: string;
  maxConcurrent?: number;
  leaseMs?: number;
  /** A worker silent for this long is aborted, then killed. */
  stallMs?: number;
  tickMs?: number;
  spawn?: (argv: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }) => Proc;
}

export interface DispatchOptions {
  retries?: number;
  /** Longest to wait for a rate-limit window before giving up on starting. Default 10 minutes. */
  maxWaitMs?: number;
  timeoutMs?: number;
}

export interface DispatchResult {
  ok: boolean;
  workerId: string;
  role: RoleName;
  summary: string;
  data?: unknown;
  error?: string;
  patchArtifact?: string;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class Pool {
  private active = 0;
  private waiters: (() => void)[] = [];

  constructor(private readonly o: PoolOptions) {}

  private async acquire(): Promise<void> {
    const max = this.o.maxConcurrent ?? 3;
    if (this.active < max) {
      this.active++;
      return;
    }
    await new Promise<void>((r) => this.waiters.push(r));
    this.active++;
  }

  private release(): void {
    this.active--;
    this.waiters.shift()?.();
  }

  async dispatch(roleName: RoleName, task: string, opts: DispatchOptions = {}): Promise<DispatchResult> {
    const role = ROLES[roleName];
    let last: DispatchResult | undefined;
    for (let attempt = 0; attempt <= (opts.retries ?? 1); attempt++) {
      const shed = this.shed(role);
      if (shed) return shed;
      await this.acquire();
      try {
        last = await this.once(role, task, opts);
      } finally {
        this.release();
      }
      if (last.ok || /not retried/.test(last.error ?? "")) return last;
    }
    return last!;
  }

  /** Under sustained limiting, low-priority roles are refused so the important work gets the capacity. */
  private shed(role: Role): DispatchResult | undefined {
    const rl = rateLimitState(this.o.ledger);
    if (role.priority === "low" && rl && rl.until > Date.now() && rl.consecutive >= 2) {
      return { ok: false, workerId: "", role: role.name, summary: "", error: `shed: provider is rate limiting (${rl.consecutive} in a row); ${role.name} is low priority and was not started. Try later.` };
    }
    return undefined;
  }

  private async waitForCapacity(maxWaitMs: number): Promise<string | undefined> {
    const deadline = Date.now() + maxWaitMs;
    for (;;) {
      const until = rateLimitedUntil(this.o.ledger);
      if (until <= Date.now()) return undefined;
      if (until > deadline) return `rate limited until ${new Date(until).toISOString()}, longer than the ${Math.round(maxWaitMs / 1000)}s this call may wait (not retried)`;
      await sleep(Math.min(until - Date.now(), 1000));
    }
  }

  private async once(role: Role, task: string, opts: DispatchOptions): Promise<DispatchResult> {
    const id = `w-${randomBytes(4).toString("hex")}`;
    const fail = (error: string, extra: Partial<DispatchResult> = {}): DispatchResult => ({ ok: false, workerId: id, role: role.name, summary: "", error, ...extra });
    const limited = await this.waitForCapacity(opts.maxWaitMs ?? 600_000);
    if (limited) return fail(limited);

    const l = this.o.ledger;
    const lease = this.o.leaseMs ?? 60_000;
    l.db.prepare("INSERT INTO workers(id, ts, role, task, status, lease_until) VALUES (?,?,?,?, 'running', ?)").run(id, Date.now(), role.name, task.slice(0, 2000), Date.now() + lease);

    let workdir = this.o.cwd;
    let tree: string | undefined;
    if (role.isolation === "worktree") {
      tree = mkdtempSync(join(tmpdir(), "ovn-wt-"));
      const add = await execCapture(["git", "worktree", "add", "--detach", tree, "HEAD"], this.o.cwd, 60_000);
      if (add.code !== 0) {
        rmSync(tree, { recursive: true, force: true });
        l.db.prepare("UPDATE workers SET status = 'failed', finished = ? WHERE id = ?").run(Date.now(), id);
        return fail(`could not create a worktree (is this a git repo with a commit?): ${add.stderr.slice(0, 200)}`);
      }
      workdir = tree;
    }

    const argv = this.o.command ?? ["pi", "--mode", "rpc", "--no-session", ...(this.o.model ? ["--model", this.o.model] : []), "--tools", role.tools.join(","), "-e", this.o.extensionPath];
    const spawn = this.o.spawn ?? spawnProc;
    const client = new RpcClient(
      spawn(argv, { cwd: workdir, env: { PI_OVERNIGHT_WORKER: id, PI_OVERNIGHT_ROLE: role.name, PI_OVERNIGHT_LEDGER: this.o.ledgerPath, PI_OVERNIGHT_ROOT: this.o.cwd } }),
    );

    const renew = setInterval(() => {
      if (Date.now() - client.lastActivity < lease) l.db.prepare("UPDATE workers SET lease_until = ? WHERE id = ? AND status = 'running'").run(Date.now() + lease, id);
    }, Math.max(50, Math.min(lease / 3, 5000)));

    let result: DispatchResult;
    try {
      result = await this.drive(client, role, id, task, opts, fail);
    } finally {
      clearInterval(renew);
      client.kill();
    }

    if (tree) {
      const diff = await execCapture(["sh", "-c", "git add -A && git diff --cached HEAD"], tree, 60_000);
      if (diff.stdout.trim()) result.patchArtifact = storeArtifact(join(this.o.cwd, ".overnight", "artifacts"), diff.stdout);
      await execCapture(["git", "worktree", "remove", "--force", tree], this.o.cwd, 60_000);
      rmSync(tree, { recursive: true, force: true });
    }
    l.db.prepare("UPDATE workers SET status = ?, finished = ? WHERE id = ?").run(result.ok ? "done" : "failed", Date.now(), id);
    return result;
  }

  private readReport(id: string): { summary: string; data: unknown } | undefined {
    const row = this.o.ledger.db.prepare("SELECT summary, data FROM worker_results WHERE worker = ?").get(id) as { summary: string; data: string } | undefined;
    if (!row) return undefined;
    try {
      return { summary: row.summary, data: JSON.parse(row.data) };
    } catch {
      return { summary: row.summary, data: undefined };
    }
  }

  private async drive(client: RpcClient, role: Role, id: string, task: string, opts: DispatchOptions, fail: (e: string) => DispatchResult): Promise<DispatchResult> {
    const tick = this.o.tickMs ?? 500;
    const stallMs = this.o.stallMs ?? 300_000;
    const deadline = Date.now() + (opts.timeoutMs ?? 30 * 60_000);

    const turn = async (message: string): Promise<"settled" | "exit" | "stall" | "timeout"> => {
      let off = (): void => {};
      const settled = new Promise<"settled">((resolve) => {
        off = client.on((e) => e.type === "agent_settled" && resolve("settled"));
      });
      const watchdog = new Promise<"stall" | "timeout">((resolve) => {
        const t = setInterval(() => {
          if (Date.now() > deadline) resolve("timeout");
          else if (Date.now() - client.lastActivity > stallMs) resolve("stall");
        }, tick);
        void settled.finally(() => clearInterval(t));
        void client.exited.finally(() => clearInterval(t));
      });
      const sent = await client.request({ type: "prompt", message }, 60_000).catch(() => undefined);
      if (!sent?.success) {
        off();
        return "exit";
      }
      const outcome = await Promise.race([settled, watchdog, client.exited.then(() => "exit" as const)]);
      off();
      return outcome;
    };

    const first = `${role.prompt}\n\nTask:\n${task}`;
    let outcome = await turn(first);
    if (outcome !== "settled") {
      if (outcome === "stall" || outcome === "timeout") await client.request({ type: "abort" }, 5000).catch(() => undefined);
      return fail(`worker ${outcome === "exit" ? "exited" : outcome === "stall" ? "stalled" : "timed out"} before reporting`);
    }

    for (let nudge = 0; nudge < 2; nudge++) {
      const report = this.readReport(id);
      const problem = !report ? "you did not call overnight_report" : report.data === undefined ? "data was not valid JSON" : role.validate(report.data);
      if (!problem && report) return { ok: true, workerId: id, role: role.name, summary: report.summary, data: report.data };
      if (nudge === 1) return fail(`worker report unusable: ${problem}`);
      if (report) this.o.ledger.db.prepare("DELETE FROM worker_results WHERE worker = ?").run(id);
      outcome = await turn(`Your report was not accepted: ${problem}. Call overnight_report again now with corrected data.`);
      if (outcome !== "settled") return fail(`worker ${outcome} while fixing its report`);
    }
    return fail("unreachable");
  }
}

/** Workers whose lease ran out belong to dead processes: mark them lost so their work can be redispatched. */
export function reclaimExpired(ledger: Ledger, now = Date.now()): number {
  const r = ledger.db.prepare("UPDATE workers SET status = 'lost', finished = ? WHERE status = 'running' AND lease_until < ?").run(now, now);
  return Number(r.changes);
}

export function activeWorkers(ledger: Ledger): { id: string; role: string; task: string; ageSec: number }[] {
  return (ledger.db.prepare("SELECT id, role, task, ts FROM workers WHERE status = 'running' ORDER BY ts").all() as unknown as { id: string; role: string; task: string; ts: number }[]).map((w) => ({
    id: w.id,
    role: w.role,
    task: w.task.slice(0, 80),
    ageSec: Math.round((Date.now() - w.ts) / 1000),
  }));
}

export async function applyPatch(cwd: string, artifactsDir: string, id: string): Promise<{ ok: boolean; message: string }> {
  const file = join(mkdtempSync(join(tmpdir(), "ovn-patch-")), "p.diff");
  writeFileSync(file, readArtifactRaw(artifactsDir, id));
  const check = await execCapture(["git", "apply", "--3way", "--check", file], cwd, 60_000);
  if (check.code !== 0) return { ok: false, message: `patch does not apply cleanly: ${check.stderr.slice(0, 300)}` };
  const apply = await execCapture(["git", "apply", "--3way", file], cwd, 60_000);
  return apply.code === 0 ? { ok: true, message: "patch applied to the working tree (not committed)" } : { ok: false, message: apply.stderr.slice(0, 300) };
}
