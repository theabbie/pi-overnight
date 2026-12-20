import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Harness } from "../src/harness.js";
import { Ledger } from "../src/ledger.js";
import { pathsFor } from "../src/paths.js";
import { buildBundle } from "../src/replicate.js";
import { restoreLedger } from "../src/restore.js";
import { ownerBrief, restorePending } from "../src/setup.js";
import { backlogTool, capTool, delegateTool, feedbackTool, reachTool, setupTool } from "../src/tools.js";
import { renderDashboard, statusLine } from "../src/watch.js";
import { createKeyfile } from "../src/vault.js";
import { Muse } from "../src/muse.js";

const FAKE = fileURLToPath(new URL("./fake-pi.mjs", import.meta.url));
const PASS = "correct horse battery";

function project(opts: { fake?: { plan: string[]; data?: unknown } } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "ovn-h-"));
  mkdirSync(join(cwd, ".overnight"), { recursive: true });
  if (opts.fake) {
    Object.assign(process.env, { FAKE_PLAN: JSON.stringify(opts.fake.plan), FAKE_STATE: join(cwd, "fstate"), FAKE_LOG: join(cwd, "flog") });
    if (opts.fake.data) process.env.FAKE_DATA = JSON.stringify(opts.fake.data);
    else delete process.env.FAKE_DATA;
    writeFileSync(join(cwd, "flog"), "");
  }
  const h = new Harness(cwd, "unused", opts.fake ? { poolCommand: ["node", FAKE] } : {});
  const write = (name: string, body: string) => {
    mkdirSync(join(cwd, name, ".."), { recursive: true });
    writeFileSync(join(cwd, name), body);
  };
  return { cwd, h, write, paths: pathsFor(cwd) };
}

/** Everything the harness requires, done the way the agent would do it. */
async function completeSetup(p: ReturnType<typeof project>) {
  mkdirSync(p.paths.vaultDir, { recursive: true });
  writeFileSync(p.paths.keyfile, JSON.stringify(createKeyfile(PASS)));
  await setupTool(p.h, { action: "configure", config: JSON.stringify({ replicate: { command: ["true"] } }) });
  await setupTool(p.h, { action: "charter", goal: "an open world RPG", rubric: [{ dimension: "feel", description: "plays well" }, { dimension: "look", description: "looks right" }] });
  await setupTool(p.h, { action: "preflight" });
}

test("the setup gate pauses project edits until the agent has done its own homework", async () => {
  const p = project();
  const why = p.h.blockWrite("src/Player.luau")!;
  for (const need of ["vault", "replication", "charter", "preflight"]) assert.match(why, new RegExp(need));
  assert.equal(p.h.blockWrite(".overnight/caps/check.mjs"), undefined, "harness files are always writable");
  assert.match(ownerBrief(p.h.readiness(), false), /you own the harness.*\n\nHarness setup you still owe/s);
  assert.match(ownerBrief(p.h.readiness(), false), /Never ask for the passphrase in chat/);

  await completeSetup(p);
  assert.equal(p.h.blockWrite("src/Player.luau"), undefined);
  assert.equal(p.h.readiness().filter((i) => i.required && !i.ok).length, 0);
  const soon = p.h.readiness().filter((i) => !i.ok).map((i) => i.key);
  assert.ok(["verify", "observe", "score", "muse", "channel"].every((k) => soon.includes(k)), "recommended items are still nagged");

  const q = project();
  writeFileSync(q.paths.config, JSON.stringify({ setupGate: false }));
  assert.equal(q.h.blockWrite("src/a.lua"), undefined, "a human can turn the gate off");
});

test("declining needs a real reason and counts as a decision", async () => {
  const p = project();
  assert.match(await setupTool(p.h, { action: "decline", item: "muse", reason: "no" }), /reason/);
  assert.match(await setupTool(p.h, { action: "decline", item: "vault", reason: "because I said so" }), /item must be one of/);
  await setupTool(p.h, { action: "decline", item: "muse", reason: "the user has no private source of taste" });
  assert.ok(p.h.readiness().find((i) => i.key === "muse")!.ok);
});

test("configure accepts known keys only, and reverts a config that would break the harness", async () => {
  const p = project();
  assert.match(await setupTool(p.h, { action: "configure", config: '{"evil":1}' }), /unknown keys/);
  assert.match(await setupTool(p.h, { action: "configure", config: "{nope" }), /not valid JSON/);
  assert.match(await setupTool(p.h, { action: "configure", config: '{"replicate":{"command":[]}}' }), /rejected and reverted/);
  assert.deepEqual(p.h.config(), {});
  assert.match(await setupTool(p.h, { action: "configure", config: '{"modelShare":0.2}' }), /updated/);
  assert.equal(p.h.config().modelShare, 0.2);
});

test("a wiped machine never creates an empty ledger, refuses work, and recovers from the sealed copy", async () => {
  const a = project();
  await completeSetup(a);
  const secretFile = join(a.cwd, ".overnight", "caps", "fix.mjs");
  mkdirSync(join(a.cwd, ".overnight", "caps"), { recursive: true });
  writeFileSync(secretFile, "console.log('fixed')");
  a.h.ledger().addFeedback("s", "the floor is white");
  a.h.ledger().setMeta("goal", "an open world RPG");
  a.h.muse().add([{ source: "chat.json", author: "sam", text: "combat should feel like arguing, not fighting" }]);
  buildBundle(a.h.ledger(), a.paths, a.cwd);
  a.h.close();

  // the catastrophe: only what replication committed survives
  const b = mkdtempSync(join(tmpdir(), "ovn-wipe-"));
  mkdirSync(join(b, ".overnight"), { recursive: true });
  for (const f of ["vault", "caps", "config.json"]) if (existsSync(join(a.cwd, ".overnight", f))) cpSync(join(a.cwd, ".overnight", f), join(b, ".overnight", f), { recursive: true });
  const pb = pathsFor(b);
  const hb = new Harness(b, "unused");
  assert.ok(restorePending(pb));
  assert.ok(hb.pending());
  assert.match(hb.blockWrite("src/x.lua")!, /wiped/);
  assert.match(ownerBrief([], true), /THIS MACHINE WAS WIPED/);
  assert.match(ownerBrief([], true), /never ask for it in chat/);
  assert.match(await setupTool(hb, { action: "status" }), /RESTORE PENDING/);
  hb.ledger().event("s", "tool", "should not persist");
  assert.ok(!existsSync(pb.ledger), "no empty ledger was created that could overwrite the sealed copy");

  restoreLedger(pb, PASS);
  assert.ok(!hb.pending());
  assert.equal(hb.ledger().openFeedback()[0]?.text, "the floor is white", "the harness switched to the real ledger");
  assert.equal(hb.ledger().getMeta("goal"), "an open world RPG");
  assert.match(hb.muse().search("arguing")[0]!.text, /feel like arguing/);
  assert.equal(readFileSync(join(b, ".overnight", "caps", "fix.mjs"), "utf8"), "console.log('fixed')");
  assert.ok(hb.ledger().getMeta("restored_at"));
});

test("tools that existed before the wipe and are missing now become required work", async () => {
  const p = project();
  await completeSetup(p);
  const l = p.h.ledger();
  const probe = JSON.parse(l.getMeta("env_probe")!);
  l.setMeta("env_baseline", JSON.stringify({ ...probe, tools: { ...probe.tools, "rojo-fake": "rojo 7.4" } }));
  const out = await setupTool(p.h, { action: "preflight" });
  assert.match(out, /MISSING compared with the previous machine: rojo-fake/);
  const env = p.h.readiness().find((i) => i.key === "environment")!;
  assert.ok(env.required && !env.ok);
  assert.match(p.h.blockWrite("src/a.lua")!, /environment/);
  l.setMeta("env_baseline", JSON.stringify(probe)); // reinstalled / no longer expected
  await setupTool(p.h, { action: "preflight" });
  assert.ok(p.h.readiness().find((i) => i.key === "environment")!.ok);
});

test("referee files cannot be edited quietly, even by a fully set-up agent", async () => {
  const p = project();
  await completeSetup(p);
  p.write("check.mjs", "process.exit(1)");
  assert.match(await capTool(p.h, { action: "define", name: "smoke", slot: "verify", argv: ["node", "check.mjs"], description: "smoke test" }), /installed/);
  assert.match(p.h.blockWrite("check.mjs")!, /referee "smoke" and is locked/);
  assert.match(await capTool(p.h, { action: "amend", name: "smoke", reason: "the check asserted the wrong thing" }), /unlocked/);
  assert.equal(p.h.blockWrite("check.mjs"), undefined);
});

test("a complaint becomes a check that failed, then passed, and only then is it resolved", async () => {
  const p = project();
  await completeSetup(p);
  const id = p.h.ledger().addFeedback("s", "the floor is white");
  p.write("floor.mjs", "process.exit(existsSync_fixed() ? 0 : 1); function existsSync_fixed(){ return require('node:fs').existsSync('fixed.flag') }".replace("require('node:fs')", "process.getBuiltinModule('node:fs')"));
  assert.match(await capTool(p.h, { action: "define", name: "floor-colour", slot: "verify", argv: ["node", "floor.mjs"], feedbackId: id, description: "floor is not white" }), /installed/);
  assert.match(feedbackTool(p.h, { action: "resolve", id, status: "resolved", check: "floor-colour" }), /never failed/);
  assert.match(await capTool(p.h, { action: "run", name: "floor-colour" }), /^FAIL/);
  p.write("fixed.flag", "1");
  assert.match(await capTool(p.h, { action: "run", name: "floor-colour" }), /^PASS/);
  assert.match(feedbackTool(p.h, { action: "resolve", id, status: "resolved", check: "floor-colour" }), /resolved, guarded permanently/);
  assert.equal(feedbackTool(p.h, { action: "list" }), "no open feedback");
  assert.match(feedbackTool(p.h, { action: "resolve", id: 99, status: "blind", resolution: "short" }), /which sense is missing/);
});

test("done is only reachable through evidence: verify, score ratchet, no open complaints, checkpoint, epoch", async () => {
  const p = project();
  await completeSetup(p);
  const rules = { origin: "human" as const };
  assert.match(await backlogTool(p.h, { action: "add", title: "Tea shop", acceptance: "player can buy tea", ...rules, impact: 4, effort: 2 }), /added/);
  assert.match(await backlogTool(p.h, { action: "next" }), /backlog #1|backlog #1|Tea shop/);
  await backlogTool(p.h, { action: "start", id: 1 });

  assert.match(await backlogTool(p.h, { action: "done", id: 1 }), /NOT DONE.*no verify capability/s);

  p.write("v.mjs", "console.log('ok')");
  p.write("s.mjs", "console.log(JSON.stringify({ fun: Number(process.env.FUN ?? 5) }))");
  p.write("cp.mjs", "console.log('tagged v1')");
  p.write("obs.mjs", "console.log('ARTIFACT: shots/a.png')");
  await capTool(p.h, { action: "define", name: "smoke", slot: "verify", argv: ["node", "v.mjs"], description: "smoke" });
  await capTool(p.h, { action: "define", name: "board", slot: "score", argv: ["node", "s.mjs"], description: "scores" });
  await capTool(p.h, { action: "define", name: "tag", slot: "checkpoint", argv: ["node", "cp.mjs"], description: "tag it" });
  await capTool(p.h, { action: "define", name: "shots", slot: "observe", argv: ["node", "obs.mjs"], description: "screenshots" });

  const fb = p.h.ledger().addFeedback("s", "no tea at all");
  assert.match(await backlogTool(p.h, { action: "done", id: 1 }), /human complaint\(s\) are still open/);
  p.h.ledger().resolveFeedback(fb, "blind", "need a shop sense");

  process.env.FUN = "9";
  await capTool(p.h, { action: "run", name: "board" });
  process.env.FUN = "3";
  const regressed = await backlogTool(p.h, { action: "done", id: 1 });
  assert.match(regressed, /NOT DONE.*REGRESSION fun: 3 < best 9/s);
  assert.equal((p.h.ledger().db.prepare("SELECT status FROM backlog WHERE id = 1").get() as { status: string }).status, "active");

  process.env.FUN = "9";
  const done = await backlogTool(p.h, { action: "done", id: 1 });
  assert.match(done, /DONE #1 "Tea shop" \(epoch #1\)/);
  assert.match(done, /ARTIFACT|artifacts shots\/a.png/);
  const epoch = p.h.ledger().db.prepare("SELECT * FROM epochs").get() as { scores: string; artifacts: string; ref: string };
  assert.deepEqual(JSON.parse(epoch.scores), { fun: 9 });
  assert.deepEqual(JSON.parse(epoch.artifacts), ["shots/a.png"]);
  assert.match(epoch.ref, /tagged v1/);
  delete process.env.FUN;
});

test("a failing checkpoint means the work is not done and not recorded", async () => {
  const p = project();
  await completeSetup(p);
  await backlogTool(p.h, { action: "add", title: "x item", acceptance: "something checkable", origin: "human" });
  await backlogTool(p.h, { action: "start", id: 1 });
  p.write("v.mjs", "console.log('ok')");
  p.write("cp.mjs", "process.exit(Number(process.env.CP_FAIL ?? 0))");
  await capTool(p.h, { action: "define", name: "smoke", slot: "verify", argv: ["node", "v.mjs"], description: "smoke" });
  await capTool(p.h, { action: "define", name: "tag", slot: "checkpoint", argv: ["node", "cp.mjs"], description: "tag" });
  process.env.CP_FAIL = "2";
  assert.match(await backlogTool(p.h, { action: "done", id: 1 }), /NOT DONE: checkpoint failed/);
  assert.equal(p.h.ledger().db.prepare("SELECT COUNT(*) n FROM epochs").get()!.n, 0);
  delete process.env.CP_FAIL;
  assert.match(await backlogTool(p.h, { action: "done", id: 1 }), /DONE #1/);
});

test("backlog provenance: muse ids are checked against the real corpus", async () => {
  const p = project();
  p.h.muse().add([{ source: "chat", text: "the tea ritual should take a full minute" }]);
  assert.match(await backlogTool(p.h, { action: "add", title: "Tea ritual", acceptance: "brewing takes 60s of input", origin: "muse", museIds: [999] }), /do not exist/);
  assert.match(await backlogTool(p.h, { action: "add", title: "Tea ritual", acceptance: "brewing takes 60s of input", origin: "muse", museIds: [1] }), /added/);
});

test("critic findings become defects scored against the charter rubric; diver recipes become capabilities; muse seeds are checked", async () => {
  const critic = project({ fake: { plan: ["report"], data: { defects: [{ text: "floor texture is flat white", severity: 5 }, { text: "nit", severity: 1 }], scores: { feel: 6, look: 3 } } } });
  await completeSetup(critic);
  const out = await delegateTool(critic.h, { role: "critic", task: "judge shots/a.png" });
  assert.match(out, /2 defect\(s\) recorded/);
  assert.match(out, /floor texture is flat white/);
  assert.equal(critic.h.ledger().getMeta("critic_scores"), '{"feel":6,"look":3}');
  const task = (critic.h.ledger().db.prepare("SELECT task FROM workers").get() as { task: string }).task;
  assert.match(task, /Rubric/);
  assert.match(await backlogTool(critic.h, { action: "next" }), /defect #1.*severity 5/s);

  const diver = project({ fake: { plan: ["report"], data: { answer: "aftman needs the platform asset", recipe: { name: "fix-aftman", argv: ["node", ".overnight/caps/fix.mjs"], files: [".overnight/caps/fix.mjs"], description: "fetch the right asset" } } } });
  diver.write(".overnight/caps/fix.mjs", "console.log('fetched')");
  const d = await delegateTool(diver.h, { role: "diver", task: "why does aftman fail?" });
  assert.match(d, /aftman needs the platform asset/);
  assert.match(d, /recipe: fix-aftman installed/);
  assert.match(await capTool(diver.h, { action: "list" }), /recipe:fix-aftman/);

  const muse = project({ fake: { plan: ["report"], data: { tasteProfile: "quiet menace, rumours over rules", seeds: [{ idea: "rain smells like bread", whyNotGeneric: "weather as a clue", museIds: [1] }, { idea: "invented from nothing", whyNotGeneric: "n/a", museIds: [77] }] } } });
  muse.h.muse().add([{ source: "chat", text: "what if the town smells like wet bread when it rains" }]);
  const m = await delegateTool(muse.h, { role: "muse", task: "find seeds" });
  assert.match(m, /1\/2 seeds are grounded/);
  assert.match(m, /rain smells like bread/);
  assert.ok(!m.includes("invented from nothing"));
  assert.match(muse.h.ledger().getMeta("taste_profile")!, /quiet menace/);
});

test("delegate refuses unknown roles and failed workers say why", async () => {
  const p = project({ fake: { plan: ["crash", "crash"] } });
  assert.match(await delegateTool(p.h, { role: "nope" as never, task: "x" }), /unknown role/);
  assert.match(await delegateTool(p.h, { role: "explorer", task: "x", retries: 0 }), /explorer failed: worker exited/);
});

test("reach: asks go through the configured channel without blocking; no channel gives guidance", async () => {
  const p = project();
  assert.match(reachTool(p.h, { action: "ask", text: "scary or lonely?" }), /no channel is configured/);
  await setupTool(p.h, { action: "configure", config: JSON.stringify({ channel: { name: "pager", module: "chan.mjs" } }) });
  assert.match(reachTool(p.h, { action: "ask", text: "scary or lonely?" }), /queued on pager/);
  assert.equal(p.h.ledger().pendingOutbox("pager").length, 1);
});

test("muse_add ingests a private corpus and the dashboard tells the whole story", async () => {
  const p = project();
  const dir = mkdtempSync(join(tmpdir(), "ovn-corpus-"));
  writeFileSync(join(dir, "chat.json"), JSON.stringify({ messages: [{ timestamp: "2026-01-01T10:00:00Z", author: { name: "sam" }, content: "the map should be a rumour" }] }));
  assert.match(await setupTool(p.h, { action: "muse_add", path: dir }), /1 new passage/);
  assert.match(await setupTool(p.h, { action: "muse_add", path: "/definitely/not/here" }), /no such path/);
  await completeSetup(p);
  p.h.ledger().event("s", "turn", "ctx=42000/100000");
  const dash = renderDashboard(p.h.ledger(), p.paths, p.h.config(), p.h.readiness());
  assert.match(dash, /goal: an open world RPG/);
  assert.match(dash, /setup owed:.*verify/);
  assert.match(statusLine(p.h.ledger()), /ctx 42%/);
  assert.ok(new Muse(p.paths.muse).count() === 1);
});

test("ledgers written before this version gain the new tables without losing data", () => {
  const dir = mkdtempSync(join(tmpdir(), "ovn-mig-"));
  const path = join(dir, "l.db");
  const l = new Ledger(path);
  l.addFeedback("s", "kept");
  l.close();
  const again = new Ledger(path);
  assert.equal(again.openFeedback()[0]?.text, "kept");
  assert.ok(again.db.prepare("SELECT name FROM sqlite_master WHERE name = 'capabilities'").get());
});
