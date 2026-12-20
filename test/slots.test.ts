import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addDefects, addItem, finishItem, nextItems, openDebt, startItem } from "../src/backlog.js";
import { amendCapability, bumpMutation, checkProvesFeedback, defineCapability, gate, isLocked, lockedFiles, parseScores, rebaseFloor, runCapability } from "../src/caps.js";
import { detectDrift } from "../src/drift.js";
import { Ledger } from "../src/ledger.js";
import { addDeadEnd, fingerprint, hintsFor, probeEnvironment, repeatCount } from "../src/unblock.js";

function project() {
  const cwd = mkdtempSync(join(tmpdir(), "ovn-cap-"));
  mkdirSync(join(cwd, ".overnight"), { recursive: true });
  const write = (name: string, body: string) => writeFileSync(join(cwd, name), body);
  return { cwd, write, ledger: new Ledger(":memory:") };
}

test("define runs a self-test and refuses a referee that cannot execute", async () => {
  const { cwd, write, ledger } = project();
  write("ok.mjs", "console.log('fine')");
  assert.ok((await defineCapability(ledger, cwd, { name: "smoke", slot: "verify", argv: ["node", "ok.mjs"], description: "smoke" })).ok);
  const broken = await defineCapability(ledger, cwd, { name: "ghost", slot: "verify", argv: ["node", "missing.mjs"], description: "x" });
  assert.equal(broken.ok, false);
  assert.match(broken.message, /script not found/);
  const noArtifact = await defineCapability(ledger, cwd, { name: "shots", slot: "observe", argv: ["node", "ok.mjs"], description: "x" });
  assert.match(noArtifact.message, /ARTIFACT/);
  const noScore = await defineCapability(ledger, cwd, { name: "sc", slot: "score", argv: ["node", "ok.mjs"], description: "x" });
  assert.match(noScore.message, /JSON object of numbers/);
});

test("failArgv proves a check can fail", async () => {
  const { cwd, write, ledger } = project();
  write("check.mjs", "process.exit(process.argv[2] === 'bad' ? 1 : 0)");
  assert.ok((await defineCapability(ledger, cwd, { name: "c1", slot: "verify", argv: ["node", "check.mjs"], failArgv: ["node", "check.mjs", "bad"], description: "x" })).ok);
  write("always.mjs", "process.exit(0)");
  const vacuous = await defineCapability(ledger, cwd, { name: "c2", slot: "verify", argv: ["node", "always.mjs"], failArgv: ["node", "always.mjs"], description: "x" });
  assert.match(vacuous.message, /cannot detect/);
});

test("hash-locked referee: edits are detected, amend requires a reason, re-define re-locks", async () => {
  const { cwd, write, ledger } = project();
  write("v.mjs", "process.exit(1)");
  await defineCapability(ledger, cwd, { name: "floor-colour", slot: "verify", argv: ["node", "v.mjs"], description: "floor is not white" });
  assert.deepEqual(lockedFiles(cwd, { argv: ["node", "v.mjs"] }), ["v.mjs"]);
  assert.equal(isLocked(ledger, cwd, "v.mjs"), "floor-colour");
  assert.equal(isLocked(ledger, cwd, "./other.txt"), undefined);

  write("v.mjs", "process.exit(0)"); // quietly make the test pass
  const run = await runCapability(ledger, cwd, "floor-colour");
  assert.equal(run.ok, false);
  assert.ok(run.tampered);
  assert.match(run.summary, /TAMPERED/);

  assert.equal((await defineCapability(ledger, cwd, { name: "floor-colour", slot: "verify", argv: ["node", "v.mjs"], description: "x" })).ok, false, "cannot redefine while locked");
  assert.equal(amendCapability(ledger, "floor-colour", "short").ok, false);
  assert.ok(amendCapability(ledger, "floor-colour", "the check asserted the wrong colour channel").ok);
  assert.equal(isLocked(ledger, cwd, "v.mjs"), undefined, "unlocked while amending");
  assert.ok((await defineCapability(ledger, cwd, { name: "floor-colour", slot: "verify", argv: ["node", "v.mjs"], description: "fixed" })).ok);
  assert.equal((await runCapability(ledger, cwd, "floor-colour")).ok, true);
  assert.ok(ledger.db.prepare("SELECT 1 FROM events WHERE summary LIKE 'AMEND floor-colour%'").get(), "the amendment is on the record");
});

test("score ratchet: improvement raises the floor, regression fails, rebase needs a reason", async () => {
  const { cwd, write, ledger } = project();
  write("s.mjs", "console.log(JSON.stringify({ fun: Number(process.env.FUN ?? 5), frameMs: Number(process.env.MS ?? 16) }))");
  assert.ok((await defineCapability(ledger, cwd, { name: "scoreboard", slot: "score", argv: ["node", "s.mjs"], lowerIsBetter: ["frameMs"], description: "x" })).ok);
  assert.equal((await runCapability(ledger, cwd, "scoreboard")).ok, true, "first run sets the baseline");
  process.env.FUN = "7";
  assert.equal((await runCapability(ledger, cwd, "scoreboard")).ok, true);
  process.env.FUN = "6";
  const reg = await runCapability(ledger, cwd, "scoreboard");
  assert.equal(reg.ok, false);
  assert.deepEqual(reg.regressions, [{ dim: "fun", best: 7, now: 6 }]);
  process.env.FUN = "7";
  process.env.MS = "40";
  const slow = await runCapability(ledger, cwd, "scoreboard");
  assert.equal(slow.ok, false);
  assert.equal(slow.regressions?.[0]?.dim, "frameMs", "lower-is-better dims regress upward");
  assert.equal(rebaseFloor(ledger, "scoreboard", "x").ok, false);
  assert.ok(rebaseFloor(ledger, "scoreboard", "frame budget was unrealistic for this scene").ok);
  assert.equal((await runCapability(ledger, cwd, "scoreboard")).ok, true);
  delete process.env.FUN;
  delete process.env.MS;
  assert.deepEqual(parseScores('noise\n{"a":1,"b":2.5}\n'), { a: 1, b: 2.5 });
  assert.equal(parseScores('{"a":"x"}'), undefined);
});

test("gate: needs a verify capability, runs all fresh, fails if any fails", async () => {
  const { cwd, write, ledger } = project();
  assert.match((await gate(ledger, cwd)).problem ?? "", /no verify capability/);
  write("pass.mjs", "console.log('ok')");
  write("fail.mjs", "process.exit(1)");
  await defineCapability(ledger, cwd, { name: "good", slot: "verify", argv: ["node", "pass.mjs"], description: "x" });
  assert.equal((await gate(ledger, cwd)).ok, true);
  await defineCapability(ledger, cwd, { name: "bad", slot: "verify", argv: ["node", "fail.mjs"], description: "x" });
  const g = await gate(ledger, cwd);
  assert.equal(g.ok, false);
  assert.deepEqual(g.results.map((r) => [r.name, r.ok]), [["bad", false], ["good", true]]);
});

test("a complaint is resolved only by a check that failed before and passes on the current code", async () => {
  const { cwd, write, ledger } = project();
  const id = ledger.addFeedback("s", "the floor is white");
  write("floor.mjs", "process.exit(Number(process.env.FLOOR_OK ?? 0) ? 0 : 1)");
  await defineCapability(ledger, cwd, { name: "floor-colour", slot: "verify", argv: ["node", "floor.mjs"], feedbackId: id, description: "floor is not white" });
  assert.match(checkProvesFeedback(ledger, "floor-colour", id).message, /never failed/);
  process.env.FLOOR_OK = "0";
  await runCapability(ledger, cwd, "floor-colour");
  assert.match(checkProvesFeedback(ledger, "floor-colour", id).message, /does not pass yet/);
  process.env.FLOOR_OK = "1";
  await runCapability(ledger, cwd, "floor-colour");
  assert.ok(checkProvesFeedback(ledger, "floor-colour", id).ok);
  bumpMutation(ledger);
  assert.match(checkProvesFeedback(ledger, "floor-colour", id).message, /before your latest edits/);
  assert.match(checkProvesFeedback(ledger, "floor-colour", id + 1).message, /not a verify capability defined with feedbackId/);
  delete process.env.FLOOR_OK;
});

test("backlog: acceptance first, muse provenance verified, model ideas capped and justified", () => {
  const { ledger } = project();
  const rules = { museExists: (ids: number[]) => ids.every((i) => i < 100) };
  assert.throws(() => addItem(ledger, { title: "Tea shop", acceptance: "tbd", origin: "human" }, rules), /acceptance check first/);
  assert.throws(() => addItem(ledger, { title: "Tea shop", acceptance: "player can buy tea", origin: "muse" }, rules), /museIds/);
  assert.throws(() => addItem(ledger, { title: "Tea shop", acceptance: "player can buy tea", origin: "muse", museIds: [500] }, rules), /do not exist/);
  assert.throws(() => addItem(ledger, { title: "Quests", acceptance: "a quest can be completed", origin: "model" }, rules), /genericVersion/);
  const m1 = addItem(ledger, { title: "Tea ritual", acceptance: "brewing is a timed minigame", origin: "muse", museIds: [3], impact: 5, effort: 2 }, rules);
  addItem(ledger, { title: "Bell", acceptance: "bell rings on entry", origin: "human", impact: 2, effort: 1 }, rules);
  addItem(ledger, { title: "Fog", acceptance: "fog reduces sight range", origin: "muse", museIds: [4], impact: 1, effort: 5 }, rules);
  addItem(ledger, { title: "Wolves", acceptance: "wolves chase at night", origin: "muse", museIds: [5] }, rules);
  const generic = { genericVersion: "a fetch quest board with kill ten rats", difference: "quests are rumours that mutate as villagers retell them" };
  addItem(ledger, { title: "Rumours", acceptance: "rumour text changes after each retelling", origin: "model", ...generic }, rules);
  assert.throws(() => addItem(ledger, { title: "Weather", acceptance: "weather affects NPC schedules", origin: "model", ...generic }, rules), /capped at 30%/);

  const next = nextItems(ledger, 10);
  assert.equal(next[0]?.id, m1, "highest impact per effort first");
  ledger.addFeedback("s", "no sense catches the lighting bug");
  ledger.resolveFeedback(1, "blind", "need a screenshot sense");
  addDefects(ledger, "critic", [{ text: "UI text clips on mobile", severity: 5 }, { text: "tiny nit", severity: 1 }]);
  const order = nextItems(ledger, 10).map((n) => n.kind);
  assert.deepEqual(order.slice(0, 2), ["blind-spot", "defect"]);
  assert.equal(openDebt(ledger).severe, 1);

  startItem(ledger, m1);
  assert.throws(() => startItem(ledger, 2), /still active/);
  assert.equal(nextItems(ledger, 1)[0]?.kind, "active");
  finishItem(ledger, m1, "done");
  assert.throws(() => finishItem(ledger, m1, "done"), /not open/);
});

test("fingerprints collapse the variable parts of an error", () => {
  const a = fingerprint("Error: ENOENT: no such file or directory, open '/tmp/x/123/a.txt'");
  const b = fingerprint("Error: ENOENT: no such file or directory, open '/home/u/other/999/b.txt'");
  assert.equal(a, b);
  assert.notEqual(a, fingerprint("TypeError: x is not a function"));
  assert.equal(fingerprint("\x1b[31mfatal: not a git repository\x1b[0m"), "fatal: not a git repository");
});

test("dead ends and recipes surface when the same failure returns", async () => {
  const { cwd, write, ledger } = project();
  const err = "gzip: /tmp/aftman.gz: not in gzip format (exit 1)";
  assert.deepEqual(hintsFor(ledger, err), []);
  addDeadEnd(ledger, err, "re-downloading from the release url", "same html error page");
  write("fix.mjs", "console.log('refetched with the right asset name')");
  await defineCapability(ledger, cwd, { name: "fix-aftman", slot: "recipe", argv: ["node", "fix.mjs"], fingerprint: fingerprint(err), description: "fetch the platform-specific aftman asset" });
  const hints = hintsFor(ledger, "gzip: /var/other.gz: not in gzip format (exit 2)");
  assert.equal(hints.length, 2);
  assert.match(hints.join("\n"), /dead end already explored/);
  assert.match(hints.join("\n"), /known fix: run cap name=fix-aftman/);
});

test("repeat counting and drift detection", () => {
  const l = new Ledger(":memory:");
  const base = Date.now();
  for (let i = 0; i < 4; i++) l.event("s", "tool", `{"command":"npm test ${i}"} -> Error: cannot find module 'x${i}'`, "bash", false);
  for (let i = 0; i < 7; i++) l.event("s", "tool", `{"path":"src/Player.luau","content":"v${i}"} -> ok`, "write", true);
  for (let i = 0; i < 4; i++) l.event("s", "tool", `{"command":"ls"} -> a b c`, "bash", true);
  const fp = fingerprint("Error: cannot find module 'zzz'");
  assert.equal(repeatCount(l, fp), 4);
  const f = detectDrift(l.recentEvents(40).reverse(), { turns: 30, lastScoreChangeTurn: 2 });
  const kinds = f.map((x) => x.kind).sort();
  assert.deepEqual(kinds, ["edit-thrash", "no-progress", "repeat-call", "repeat-error"]);
  assert.match(f.find((x) => x.kind === "edit-thrash")!.message, /src\/Player.luau/);
  assert.deepEqual(detectDrift([], { turns: 5, lastScoreChangeTurn: 4 }), []);
});

test("environment probe finds tools by trying them and never reads secret values", async () => {
  process.env.SOME_API_TOKEN = "super-secret-value-123";
  const p = await probeEnvironment();
  assert.ok(p.tools.node);
  assert.equal(p.tools["definitely-not-installed"], undefined);
  assert.ok(p.envNames.includes("SOME_API_TOKEN"));
  assert.ok(!JSON.stringify(p).includes("super-secret-value-123"));
  delete process.env.SOME_API_TOKEN;
});
