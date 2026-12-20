import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Ledger } from "../src/ledger.js";
import { JsonlSplitter } from "../src/rpc.js";
import { delayFromHeaders, parseDelay, rateLimitState, recordProviderResponse } from "../src/ratelimit.js";
import { Supervisor, type StopReason } from "../src/supervisor.js";
import type { SupervisorConfig } from "../src/config.js";

const FAKE = fileURLToPath(new URL("./fake-pi.mjs", import.meta.url));

interface Run {
  reason: StopReason;
  ledger: Ledger;
  log: { type: string; message?: string; pid: number }[];
  prompts: string[];
  events: string[];
  elapsed: number;
}

/** Runs a supervisor against the fake Pi until `stopAfterPrompts` prompts were seen (or it stops by itself). */
async function drive(plan: string[], config: SupervisorConfig, stopAfterPrompts: number, env: Record<string, string> = {}): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), "ovn-sup-"));
  const stopFile = join(dir, "STOP");
  const logFile = join(dir, "log.jsonl");
  writeFileSync(logFile, "");
  Object.assign(process.env, { FAKE_PLAN: JSON.stringify(plan), FAKE_STATE: join(dir, "state"), FAKE_LOG: logFile, ...env });
  const ledger = new Ledger(join(dir, "ledger.db"));
  const read = () =>
    readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Run["log"][number]);
  const watcher = setInterval(() => {
    if (read().filter((e) => e.type === "prompt").length >= stopAfterPrompts) writeFileSync(stopFile, "x");
  }, 25);
  const t0 = Date.now();
  const sup = new Supervisor({
    cwd: dir,
    ledger,
    stopFile,
    tickMs: 25,
    config: { command: ["node", FAKE], kickoff: "KICKOFF", continuePrompt: "CONTINUE", pingMs: 150, pingTimeoutMs: 3000, stallMs: 1000, restartBaseMs: 20, ...config },
  });
  const timeout = setTimeout(() => writeFileSync(stopFile, "timeout"), 20_000);
  const reason = await sup.run();
  clearInterval(watcher);
  clearTimeout(timeout);
  const log = read();
  return {
    reason,
    ledger,
    log,
    prompts: log.filter((e) => e.type === "prompt").map((e) => e.message ?? ""),
    events: ledger.db.prepare("SELECT summary FROM events WHERE kind = 'supervisor' ORDER BY id").all().map((r) => String((r as { summary: string }).summary)),
    elapsed: Date.now() - t0,
  };
}

test("perpetual loop: kickoff once, then continue, until the stop file appears", async () => {
  const r = await drive([], {}, 4);
  assert.equal(r.reason, "stop-file");
  assert.equal(r.prompts[0], "KICKOFF");
  assert.deepEqual(r.prompts.slice(1, 4), ["CONTINUE", "CONTINUE", "CONTINUE"]);
  assert.equal(r.ledger.getMeta("goal"), "KICKOFF");
  assert.equal(new Set(r.log.map((e) => e.pid)).size, 1, "one process for the whole loop");
});

test("a crash restarts the process and the work continues", async () => {
  const r = await drive(["ok", "crash", "ok", "ok"], {}, 4);
  assert.equal(r.reason, "stop-file");
  assert.ok(new Set(r.log.map((e) => e.pid)).size >= 2, "a second process was started");
  assert.ok(r.events.some((e) => e.startsWith("restarting")));
  assert.equal(r.prompts[0], "KICKOFF");
  assert.ok(r.prompts.slice(1).every((p) => p === "CONTINUE"), "never re-sends the kickoff after a crash");
});

test("a hung process (no answer to get_state) is killed and replaced", async () => {
  const r = await drive(["hang", "ok", "ok"], {}, 3);
  assert.ok(r.events.some((e) => /hung process/.test(e)));
  assert.ok(new Set(r.log.map((e) => e.pid)).size >= 2);
});

test("a stalled run is aborted and the same process carries on", async () => {
  const r = await drive(["ok", "stall", "ok", "ok"], {}, 4);
  assert.ok(r.events.some((e) => /stalled while streaming/.test(e)));
  assert.ok(r.log.some((e) => e.type === "abort"));
  assert.equal(new Set(r.log.map((e) => e.pid)).size, 1, "abort worked, no restart needed");
});

test("a stalled run that ignores abort is killed", async () => {
  const r = await drive(["stall-ignore-abort", "ok", "ok"], { abortWaitMs: 300 }, 3);
  assert.ok(r.events.some((e) => /ignored abort|stalled/.test(e)));
  assert.ok(new Set(r.log.map((e) => e.pid)).size >= 2);
});

test("a rate-limit error makes the supervisor wait out the hinted delay before prompting again", async () => {
  const r = await drive(["ratelimit", "ok"], {}, 2);
  const state = rateLimitState(r.ledger)!;
  assert.equal(state.status, 429);
  assert.ok(r.events.some((e) => /limit/.test(e)));
  assert.ok(r.elapsed >= 900, `waited ~1s, elapsed ${r.elapsed}`);
  assert.equal(r.prompts.length >= 2, true);
});

test("a heavy context triggers an auto-handoff and a fresh session", async () => {
  const r = await drive([], { freshAbovePct: 40 }, 3, { FAKE_PCT: "80" });
  assert.ok(r.log.some((e) => e.type === "new_session"));
  assert.match(r.ledger.lastHandoff()!.state, /AUTO-GENERATED by the supervisor/);
  assert.ok(r.prompts.some((p) => /about to be replaced/.test(p)), "asked the agent to park first");
  assert.ok(r.events.some((e) => /fresh session at 80%/.test(e)));
});

test("a light context keeps the same session", async () => {
  const r = await drive([], { freshAbovePct: 40 }, 3, { FAKE_PCT: "10" });
  assert.ok(!r.log.some((e) => e.type === "new_session"));
});

test("unattended dialogs are declined instead of blocking the agent", async () => {
  const r = await drive(["ui", "ok"], {}, 2);
  assert.equal(r.reason, "stop-file");
});

test("repeated crashes end in a give-up and a notification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ovn-notify-"));
  const marker = join(dir, "notified");
  const r = await drive(["crash", "crash", "crash", "crash", "crash", "crash"], {
    maxRestarts: { count: 3, windowMs: 60_000 },
    notify: ["sh", "-c", `echo "$0" > ${marker}`],
  }, 99);
  assert.equal(r.reason, "restart-storm");
  assert.ok(existsSync(marker));
  assert.match(readFileSync(marker, "utf8"), /gave up/);
});

test("no goal and no kickoff: refuses to guess", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ovn-ng-"));
  const sup = new Supervisor({ cwd: dir, ledger: new Ledger(join(dir, "l.db")), stopFile: join(dir, "STOP"), tickMs: 25, config: { command: ["node", FAKE] } });
  Object.assign(process.env, { FAKE_STATE: join(dir, "s"), FAKE_LOG: join(dir, "l.log"), FAKE_PLAN: "[]" });
  assert.equal(await sup.run(), "no-goal");
});

test("jsonl framing: LF only, partial chunks, CRLF, and U+2028 inside strings", () => {
  const s = new JsonlSplitter();
  assert.deepEqual(s.push('{"a":1}\r\n{"b":"x y"'), ['{"a":1}']);
  assert.deepEqual(s.push("}\n\n"), ['{"b":"x y"}']);
});

test("rate limit header parsing", () => {
  const now = Date.parse("2026-12-21T00:00:00Z");
  assert.equal(parseDelay("30"), 30_000);
  assert.equal(parseDelay("1m30s"), 90_000);
  assert.equal(parseDelay("250ms"), 250);
  assert.equal(parseDelay("2026-12-21T00:10:00Z", now), 600_000);
  assert.equal(parseDelay("Mon, 21 Dec 2026 00:01:00 GMT", now), 60_000);
  assert.equal(parseDelay("soon"), undefined);
  assert.equal(delayFromHeaders({ "Retry-After": "7" }, now), 7000);
  // an exhausted window counts, a window with quota left does not
  assert.equal(
    delayFromHeaders({ "anthropic-ratelimit-tokens-remaining": "0", "anthropic-ratelimit-tokens-reset": "2026-12-21T00:05:00Z", "anthropic-ratelimit-requests-remaining": "40", "anthropic-ratelimit-requests-reset": "2026-12-21T01:00:00Z" }, now),
    300_000,
  );
});

test("rate limit state: hinted wait, exponential backoff without a hint, recovery on success", () => {
  const l = new Ledger(":memory:");
  const now = 1_000_000;
  const fixed = () => 0.5;
  assert.equal(recordProviderResponse(l, 200, {}, now, fixed), undefined);
  assert.equal(recordProviderResponse(l, 429, { "retry-after": "20" }, now, fixed)!.until, now + 20_000);
  const a = recordProviderResponse(l, 529, {}, now, fixed)!;
  const b = recordProviderResponse(l, 529, {}, now, fixed)!;
  assert.equal(a.consecutive, 2);
  assert.equal(b.until - now, 2 * (a.until - now), "backoff doubles");
  for (let i = 0; i < 20; i++) recordProviderResponse(l, 529, {}, now, fixed);
  assert.ok(rateLimitState(l)!.until - now <= 30 * 60_000, "own backoff is capped");
  assert.equal(recordProviderResponse(l, 200, {}, now, fixed), undefined);
  assert.equal(rateLimitState(l)!.until, 0);
  assert.equal(recordProviderResponse(l, 429, { "retry-after": "99999999" }, now, fixed)!.until - now, 12 * 3_600_000, "provider hints are honored up to 12h");
});
