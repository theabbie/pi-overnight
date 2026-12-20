import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readArtifact, storeArtifact } from "../src/artifacts.js";
import { renderBriefing } from "../src/briefing.js";
import { elideStale, Governor, spillText } from "../src/governor.js";
import { Ledger } from "../src/ledger.js";

const W = 100_000;

test("governor escalates on projected growth, with margin before the window fills", () => {
  const g = new Governor();
  const seen: Record<number, string> = {};
  for (let t = 30_000; t <= 80_000; t += 5_000) seen[t] = g.observe(t, W).level;
  assert.equal(seen[40_000], "ok");
  assert.equal(seen[45_000], "warn");
  assert.equal(seen[55_000], "warn");
  assert.equal(seen[60_000], "park");
  assert.equal(seen[70_000], "park");
  assert.equal(seen[75_000], "hard");
});

test("governor reports burn, turns left, and fires each level once", () => {
  const g = new Governor();
  const fired: string[] = [];
  let last;
  for (let t = 30_000; t <= 75_000; t += 5_000) {
    last = g.observe(t, W);
    if (last.escalated) fired.push(last.level);
  }
  assert.deepEqual(fired, ["warn", "park", "hard"]);
  assert.equal(last!.burnPerTurn, 5_000);
  assert.equal(last!.turnsLeft, 5);
});

test("one anomalous jump escalates to park, not straight to hard", () => {
  const g = new Governor();
  g.observe(30_000, W);
  assert.equal(g.observe(62_000, W).level, "park");
});

test("governor resets after compaction", () => {
  const g = new Governor();
  g.observe(90_000, W);
  assert.equal(g.current(), "hard");
  const after = g.observe(12_000, W);
  assert.equal(after.level, "ok");
  assert.equal(after.burnPerTurn, 0);
  assert.equal(g.observe(17_000, W).level, "ok");
});

test("small windows are not swamped by a fixed headroom", () => {
  assert.equal(new Governor().observe(100, 1000).level, "ok");
});

test("spill keeps head and tail and stores the original", () => {
  const dir = mkdtempSync(join(tmpdir(), "ovn-art-"));
  const store = (t: string) => storeArtifact(dir, t);
  assert.equal(spillText("small", 100, store), undefined);
  const big = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
  const out = spillText(big, 20_000, store)!;
  assert.ok(out.length < big.length / 2);
  assert.ok(out.startsWith("line 0") && out.endsWith("line 4999"));
  const id = out.match(/artifact ([a-f0-9]{16})/)![1]!;
  assert.match(readArtifact(dir, id, { grep: "^line 4242$" }), /4243: line 4242/);
  assert.match(readArtifact(dir, id, { offset: 10, limit: 2 }), /11: line 10\n12: line 11/);
  assert.throws(() => readArtifact(dir, "../../etc/passwd"), /invalid artifact id/);
  assert.throws(() => readArtifact(dir, "0000000000000000"), /no such artifact/);
});

const tr = (n: number) => ({ role: "toolResult", toolCallId: `t${n}`, content: [{ type: "text", text: `output ${n}\n${"x".repeat(2000)}` }] });
const as = (n: number) => ({ role: "assistant", content: [{ type: "text", text: `turn ${n}` }] });

test("elision is batched, lossless, and does not mutate its input", () => {
  const dir = mkdtempSync(join(tmpdir(), "ovn-el-"));
  const o = { keepAssistant: 4, batch: 4, minChars: 600, store: (t: string) => storeArtifact(dir, t) };
  const conv = (turns: number) => Array.from({ length: turns }, (_, i) => [as(i), tr(i)]).flat();

  const early = conv(6);
  assert.equal(elideStale(early, o).elided, 0, "within keep window plus first batch");

  const msgs = conv(12);
  const snapshot = JSON.stringify(msgs);
  const r = elideStale(msgs, o);
  assert.equal(JSON.stringify(msgs), snapshot);
  assert.ok(r.elided > 0);
  const stub = (r.messages[1] as any).content[0].text as string;
  assert.match(stub, /^\[elided stale tool output, \d+ chars, artifact [a-f0-9]{16}; first line: output 0\]$/);
  assert.match(readArtifact(dir, stub.match(/artifact ([a-f0-9]{16})/)![1]!, { grep: "output 0" }), /output 0/);
  assert.match((r.messages[r.messages.length - 1] as any).content[0].text, /^output 11/, "recent output stays verbatim");

  // the cutoff only moves in steps, so the prefix is identical for the next few turns
  const a = elideStale(conv(12), o).messages.slice(0, 12);
  const b = elideStale(conv(13), o).messages.slice(0, 12);
  assert.deepEqual(a, b);
  // already elided results are left alone
  assert.equal(elideStale(r.messages as any, o).elided, 0);
});

test("briefing is rendered from the ledger and stays bounded", () => {
  const l = new Ledger(":memory:");
  l.setMeta("goal", "build the thing");
  l.addHandoff("s", { task: "wire auth", state: "login works, logout untested", next: "test logout", avoid: "do not touch the db schema" });
  l.addFeedback("s", "the floor is white");
  const id = l.addFeedback("s", "nothing could see this");
  l.resolveFeedback(id, "blind", "need a screenshot sense");
  l.addIncident({ claim: "fixed", truth: "still broken", cause: "no check", fix: "added check", invariant: "floor-colour" });
  for (let i = 0; i < 400; i++) l.event("s", "tool", `step ${i} ${"y".repeat(100)}`, "bash", i % 50 !== 0);
  const b = renderBriefing(l, 3000);
  assert.ok(b.length <= 3200, `len ${b.length}`);
  for (const needle of ["build the thing", "test logout", "do not touch the db schema", "the floor is white", "need a screenshot sense", "floor-colour", "step 399"]) {
    assert.ok(b.includes(needle), needle);
  }
  assert.ok(!b.includes("step 0 "), "oldest activity is dropped first");
});
