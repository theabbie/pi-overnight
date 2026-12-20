import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { drainOutbox, routeInbound, type Channel } from "../src/channel.js";
import { loadChannel, runChannelLoop } from "../src/channels.js";
import { Ledger } from "../src/ledger.js";
import { Muse, formatHits, parseCorpusFile } from "../src/muse.js";
import { Pool, applyPatch, reclaimExpired } from "../src/pool.js";
import { recordProviderResponse } from "../src/ratelimit.js";
import { spawnProc } from "../src/rpc.js";

const FAKE = fileURLToPath(new URL("./fake-pi.mjs", import.meta.url));

function setup(plan: string[], data?: unknown, opts: { git?: boolean } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "ovn-pool-"));
  if (opts.git) {
    for (const a of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) execFileSync("git", a, { cwd });
    writeFileSync(join(cwd, "a.txt"), "a\n");
    execFileSync("git", ["add", "."], { cwd });
    execFileSync("git", ["commit", "-qm", "init"], { cwd });
  }
  mkdirSync(join(cwd, ".overnight"), { recursive: true });
  const ledgerPath = join(cwd, ".overnight", "ledger.db");
  const ledger = new Ledger(ledgerPath);
  Object.assign(process.env, { FAKE_PLAN: JSON.stringify(plan), FAKE_STATE: join(cwd, "state"), FAKE_LOG: join(cwd, "log"), ...(data ? { FAKE_DATA: JSON.stringify(data) } : { FAKE_DATA: "" }) });
  if (!data) delete process.env.FAKE_DATA;
  writeFileSync(join(cwd, "log"), "");
  const pool = new Pool({ cwd, ledger, ledgerPath, extensionPath: "unused", command: ["node", FAKE], stallMs: 2500, tickMs: 25, leaseMs: 5000, maxConcurrent: 2 });
  return { cwd, ledger, pool };
}

test("a worker reports and the report is validated against its role", async () => {
  const { pool, ledger } = setup(["report"], { verdict: "approve", issues: [] });
  const r = await pool.dispatch("reviewer", "review the diff");
  assert.ok(r.ok, r.error);
  assert.deepEqual(r.data, { verdict: "approve", issues: [] });
  assert.equal((ledger.db.prepare("SELECT status FROM workers WHERE id = ?").get(r.workerId) as { status: string }).status, "done");
});

test("an invalid report is sent back once for correction, then accepted", async () => {
  const { pool } = setup(["report-bad", "report"], { answer: "fixed" });
  const r = await pool.dispatch("explorer", "where is auth?");
  assert.ok(r.ok, r.error);
  assert.equal((r.data as { answer: string }).answer, "fixed");
});

test("a worker that never reports fails cleanly", async () => {
  const { pool } = setup(["no-report", "no-report"]);
  const r = await pool.dispatch("explorer", "x", { retries: 0 });
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /did not call overnight_report/);
});

test("a crashed worker is retried with a fresh worker", async () => {
  const { pool, ledger } = setup(["crash", "report"], { answer: "second try" });
  const r = await pool.dispatch("explorer", "x");
  assert.ok(r.ok, r.error);
  assert.equal(Number((ledger.db.prepare("SELECT COUNT(*) n FROM workers").get() as { n: number }).n), 2);
});

test("a stalled worker is killed and reported as failed", async () => {
  const { pool } = setup(["stall"]);
  const r = await pool.dispatch("explorer", "x", { retries: 0 });
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /stalled/);
});

test("expired leases from dead workers are reclaimed", () => {
  const ledger = new Ledger(":memory:");
  ledger.db.prepare("INSERT INTO workers(id, ts, role, task, status, lease_until) VALUES ('w-old', 1, 'explorer', 't', 'running', 5)").run();
  ledger.db.prepare("INSERT INTO workers(id, ts, role, task, status, lease_until) VALUES ('w-live', 1, 'explorer', 't', 'running', ?)").run(Date.now() + 60_000);
  assert.equal(reclaimExpired(ledger), 1);
  assert.equal((ledger.db.prepare("SELECT status FROM workers WHERE id = 'w-old'").get() as { status: string }).status, "lost");
});

test("under sustained rate limiting low-priority roles are shed, high-priority roles wait", async () => {
  const { pool, ledger } = setup(["report"], { verdict: "approve", issues: [] });
  recordProviderResponse(ledger, 429, { "retry-after": "1" }, Date.now());
  recordProviderResponse(ledger, 429, { "retry-after": "1" }, Date.now());
  const shed = await pool.dispatch("scout", "find ideas");
  assert.equal(shed.ok, false);
  assert.match(shed.error ?? "", /shed/);
  const t0 = Date.now();
  const r = await pool.dispatch("reviewer", "review");
  assert.ok(r.ok, r.error);
  assert.ok(Date.now() - t0 >= 800, "waited out the window");
  const tooLong = await (async () => {
    recordProviderResponse(ledger, 429, { "retry-after": "3600" }, Date.now());
    return pool.dispatch("reviewer", "review", { maxWaitMs: 200 });
  })();
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.error ?? "", /not retried/);
});

test("concurrency is bounded", async () => {
  const { pool, ledger } = setup(["report", "report", "report", "report"], { answer: "x" });
  const peak = { v: 0 };
  const timer = setInterval(() => (peak.v = Math.max(peak.v, Number((ledger.db.prepare("SELECT COUNT(*) n FROM workers WHERE status = 'running'").get() as { n: number }).n))), 5);
  const rs = await Promise.all([1, 2, 3, 4].map((i) => pool.dispatch("explorer", `t${i}`)));
  clearInterval(timer);
  assert.ok(rs.every((r) => r.ok));
  assert.ok(peak.v <= 2, `peak ${peak.v}`);
});

test("implementer works in an isolated worktree and returns a patch; the main tree is untouched until applied", async () => {
  const { pool, cwd } = setup(["write-file"], { verified: "ran it", changed: ["from-worker.txt"], notes: "" }, { git: true });
  const r = await pool.dispatch("implementer", "add a file");
  assert.ok(r.ok, r.error);
  assert.ok(r.patchArtifact);
  assert.ok(!existsSync(join(cwd, "from-worker.txt")), "main tree untouched");
  const applied = await applyPatch(cwd, join(cwd, ".overnight", "artifacts"), r.patchArtifact!);
  assert.ok(applied.ok, applied.message);
  assert.equal(readFileSync(join(cwd, "from-worker.txt"), "utf8"), "hello from the worktree\n");
  assert.equal(execFileSync("git", ["worktree", "list"], { cwd }).toString().trim().split("\n").length, 1, "worktree cleaned up");
});

test("muse: ingests Discord-style exports and plain notes, searches with stemming, dedupes", () => {
  const dir = mkdtempSync(join(tmpdir(), "ovn-muse-"));
  const chat = {
    messages: [
      { timestamp: "2026-01-01T10:00:00Z", author: { name: "sam" }, content: "what if the whole town smells like wet bread when it rains" },
      { timestamp: "2026-01-01T10:01:00Z", author: { name: "me" }, content: "yes and the bakers are the only ones who know why" },
      { timestamp: "2026-03-09T10:00:00Z", author: { name: "sam" }, content: "combat should feel like arguing, not fighting" },
    ],
  };
  writeFileSync(join(dir, "chat.json"), JSON.stringify(chat));
  writeFileSync(join(dir, "notes.md"), "# Tone\n\nQuiet menace. Nobody explains the rules.\n\nThe map is a rumour.");
  const muse = new Muse(":memory:");
  const first = muse.ingestPath(dir);
  assert.equal(first.files, 2);
  assert.equal(muse.ingestPath(dir).added, 0, "re-ingesting is idempotent");
  const hits = muse.search("bakers rain smell");
  assert.match(hits[0]!.text, /wet bread/);
  assert.match(hits[0]!.text, /sam: what if/);
  assert.match(muse.search("fighting")[0]!.text, /arguing/);
  assert.deepEqual(muse.search("???"), []);
  assert.ok(muse.exists([hits[0]!.id]));
  assert.ok(!muse.exists([9999]));
  muse.addAnswer("what should night feel like?", "like being watched politely");
  assert.match(muse.search("watched politely")[0]!.source, /human-answer/);
  assert.match(formatHits(hits), /\[muse #\d+\]/);
  assert.match(formatHits([]), /ask the human/);
  assert.equal(parseCorpusFile("x.txt", "a\n\nb").length, 1);
  const before = muse.fingerprint();
  muse.add([{ source: "x", text: "new passage" }]);
  assert.notEqual(muse.fingerprint(), before);
});

test("channel loop sends the outbox, routes replies, and stores answers in the muse", async () => {
  const ledger = new Ledger(":memory:");
  const muse = new Muse(":memory:");
  let push: ((t: string, ref?: string) => void) | undefined;
  const sent: string[] = [];
  const channel: Channel = {
    name: "fake",
    send: async (text) => (sent.push(text), `ref-${sent.length}`),
    listen: (onMessage, signal) =>
      new Promise((resolve) => {
        push = onMessage;
        signal.addEventListener("abort", () => resolve());
      }),
  };
  const ctl = new AbortController();
  const q = ledger.enqueue("fake", "ask", "should night be scary or lonely?");
  const loop = runChannelLoop(ledger, muse, channel, ctl.signal, 20);
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(sent, ["should night be scary or lonely?"]);
  push!("lonely, like a bus stop", "ref-1");
  ctl.abort();
  await loop;
  const [reply] = ledger.takeInbox();
  assert.equal(reply?.reply_to, q);
  assert.match(muse.search("bus stop")[0]!.text, /A: lonely/);
  void drainOutbox;
  void routeInbound;
});

test("channel modules load from config and must report the configured name", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ovn-chan-"));
  writeFileSync(join(cwd, "chan.mjs"), "export default (o) => ({ name: o.name ?? 'x', send: async () => '1', listen: async () => {} });");
  assert.equal((await loadChannel({ name: "pager", module: "chan.mjs", options: { name: "pager" } }, cwd)).name, "pager");
  await assert.rejects(loadChannel({ name: "other", module: "chan.mjs", options: { name: "pager" } }, cwd), /channel.name is "pager"/);
  writeFileSync(join(cwd, "bad.mjs"), "export const x = 1;");
  await assert.rejects(loadChannel({ name: "a", module: "bad.mjs" }, cwd), /default export/);
  void spawnProc;
});
