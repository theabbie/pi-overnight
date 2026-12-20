import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import extension from "../extension.js";
import { Ledger } from "../src/ledger.js";

type Handler = (event: any, ctx: any) => any;

test("extension records events, logs mid-run feedback, delivers inbox, mirrors transcript", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ovn-ext-"));
  const sessionFile = join(cwd, "session.jsonl");
  writeFileSync(sessionFile, '{"type":"session"}\n');
  const handlers = new Map<string, Handler>();
  const tools = new Map<string, any>();
  const sent: string[] = [];
  const pi: any = {
    on: (name: string, h: Handler) => handlers.set(name, h),
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: () => {},
    sendUserMessage: (m: string) => sent.push(m),
    sendMessage: () => {},
  };
  const ctx: any = {
    cwd,
    ui: { notify: () => {}, setStatus: () => {} },
    getContextUsage: () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
    sessionManager: { getSessionId: () => "s1", getSessionFile: () => sessionFile },
  };
  extension(pi);
  const fire = (name: string, event: any) => handlers.get(name)!(event, ctx);

  await fire("session_start", { reason: "startup" });
  assert.deepEqual(await fire("input", { source: "interactive", text: "build it" }), { action: "continue" });
  await fire("tool_execution_start", { toolCallId: "1", toolName: "bash", args: { command: "ls" } });
  await fire("tool_execution_end", { toolCallId: "1", toolName: "bash", result: "ok", isError: false });
  await fire("turn_end", {});

  const fb = await fire("input", { source: "interactive", text: "floor is white" });
  assert.equal(fb.action, "transform");
  assert.match(fb.text, /feedback #1/);

  const side = new Ledger(join(cwd, ".overnight", "ledger.db"));
  side.receive("telegram", "make it grimier");
  await fire("turn_end", {});
  assert.match(sent[0]!, /via telegram.*grimier/);

  const res = await tools.get("overnight_feedback").execute("x", { action: "resolve", id: 1, status: "blind", resolution: "no screenshot sense exists" }, undefined, undefined, ctx);
  assert.match(res.content[0].text, /blind spot/);
  await fire("session_shutdown", { reason: "quit" });
  assert.ok(readdirSync(join(cwd, ".overnight", "transcripts")).includes("session.jsonl"));
  assert.equal(side.counts().blindSpots, 1);
});

function harness(usage: { tokens: number | null; contextWindow: number }) {
  const cwd = mkdtempSync(join(tmpdir(), "ovn-gov-"));
  const handlers = new Map<string, Handler>();
  const tools = new Map<string, any>();
  const steers: string[] = [];
  let compactions = 0;
  const pi: any = {
    on: (n: string, h: Handler) => handlers.set(n, h),
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: () => {},
    sendUserMessage: () => {},
    sendMessage: (m: any) => steers.push(m.content),
  };
  const ctx: any = {
    cwd,
    ui: { notify: () => {}, setStatus: () => {} },
    getContextUsage: () => usage,
    compact: (o: any) => (compactions++, o?.onComplete?.({})),
    sessionManager: { getSessionId: () => "s1", getSessionFile: () => undefined },
  };
  extension(pi);
  return { cwd, tools, steers, ctx, compactions: () => compactions, fire: (n: string, e: any) => handlers.get(n)!(e, ctx) };
}

test("governor ladder: warn, park (agent parks, then compacts), hard compacts with an auto handoff", async () => {
  const usage = { tokens: 30_000, contextWindow: 100_000 };
  const h = harness(usage);
  await h.fire("session_start", { reason: "startup" });
  await h.fire("input", { source: "interactive", text: "build an open world" });

  const step = async (tokens: number) => {
    usage.tokens = tokens;
    await h.fire("turn_end", {});
  };
  for (const t of [30_000, 35_000, 40_000]) await step(t);
  assert.equal(h.steers.length, 0);

  for (const t of [45_000, 50_000, 55_000]) await step(t);
  assert.equal(h.steers.length, 1, "warn fires once");
  assert.match(h.steers[0]!, /Finish the current step/);
  assert.equal(h.compactions(), 0);

  await step(60_000);
  assert.match(h.steers.at(-1)!, /overnight_park/);
  const parked = await h.tools.get("overnight_park").execute("x", { task: "t", state: "s", next: "n" }, undefined, undefined, h.ctx);
  assert.match(parked.content[0].text, /compacting/);
  await step(65_000);
  assert.equal(h.compactions(), 1);

  await step(20_000); // compaction landed
  await step(92_000); // agent never parks this time
  assert.equal(h.compactions(), 2);
  const side = new Ledger(join(h.cwd, ".overnight", "ledger.db"));
  assert.equal(side.lastHandoff()?.task, "t", "a recent handoff is not overwritten");
});

test("hard limit with no handoff writes an automatic one; compaction summary comes from the ledger", async () => {
  const usage = { tokens: 95_000, contextWindow: 100_000 };
  const h = harness(usage);
  await h.fire("session_start", { reason: "startup" });
  await h.fire("input", { source: "interactive", text: "ship the harness" });
  await h.fire("turn_end", {});
  assert.equal(h.compactions(), 1);
  const side = new Ledger(join(h.cwd, ".overnight", "ledger.db"));
  assert.match(side.lastHandoff()!.state, /AUTO-GENERATED/);

  const res = await h.fire("session_before_compact", { reason: "threshold", preparation: { firstKeptEntryId: "e7", tokensBefore: 95_000 } });
  assert.equal(res.compaction.firstKeptEntryId, "e7");
  assert.match(res.compaction.summary, /ship the harness/);
  assert.match(res.compaction.summary, /AUTO-GENERATED/);
});

test("big tool output is spilled, stale output is elided, both retrievable", async () => {
  const h = harness({ tokens: 1000, contextWindow: 100_000 });
  await h.fire("session_start", { reason: "startup" });
  const big = Array.from({ length: 4000 }, (_, i) => `row ${i}`).join("\n");
  const spilled = await h.fire("tool_result", { toolName: "bash", isError: false, content: [{ type: "text", text: big }] });
  assert.ok(spilled.content[0].text.length < big.length / 2);
  assert.equal(await h.fire("tool_result", { toolName: "bash", isError: false, content: [{ type: "text", text: "tiny" }] }), undefined);
  const id = spilled.content[0].text.match(/artifact ([a-f0-9]{16})/)![1];
  const got = await h.tools.get("overnight_artifact").execute("x", { id, grep: "^row 3999$" }, undefined, undefined, h.ctx);
  assert.match(got.content[0].text, /4000: row 3999/);

  const messages = Array.from({ length: 20 }, (_, i) => [
    { role: "assistant", content: [{ type: "text", text: `a${i}` }] },
    { role: "toolResult", content: [{ type: "text", text: `out ${i}\n${"z".repeat(900)}` }] },
  ]).flat();
  const r = await h.fire("context", { messages });
  assert.match(r.messages[1].content[0].text, /^\[elided/);
});

import { addDeadEnd } from "../src/unblock.js";
import { defineCapability } from "../src/caps.js";

test("every turn the agent is told it owns the harness and what it still owes; edits are paused until it is done", async () => {
  const h = harness({ tokens: 1000, contextWindow: 100_000 });
  await h.fire("session_start", { reason: "startup" });
  const r = await h.fire("before_agent_start", { systemPrompt: "BASE PROMPT", prompt: "build it" });
  assert.match(r.systemPrompt, /^BASE PROMPT\n\npi-overnight: you own the harness/);
  assert.match(r.systemPrompt, /\[REQUIRED\] vault/);
  assert.match(r.systemPrompt, /Never ask for the passphrase in chat/);
  assert.equal(r.message, undefined, "no briefing on a first-ever start");

  const blocked = await h.fire("tool_call", { toolName: "write", input: { path: "src/main.luau", content: "x" } });
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /harness setup is incomplete/);
  assert.equal(await h.fire("tool_call", { toolName: "write", input: { path: ".overnight/caps/a.mjs", content: "x" } }), undefined);
  assert.equal(await h.fire("tool_call", { toolName: "read", input: { path: "src/main.luau" } }), undefined, "reading is never blocked");
});

test("a locked referee cannot be edited through the write tool", async () => {
  const h = harness({ tokens: 1000, contextWindow: 100_000 });
  mkdirSync(join(h.cwd, ".overnight"), { recursive: true });
  writeFileSync(join(h.cwd, ".overnight", "config.json"), JSON.stringify({ setupGate: false }));
  writeFileSync(join(h.cwd, "check.mjs"), "process.exit(1)");
  await h.fire("session_start", { reason: "startup" });
  const side = new Ledger(join(h.cwd, ".overnight", "ledger.db"));
  assert.ok((await defineCapability(side, h.cwd, { name: "smoke", slot: "verify", argv: ["node", "check.mjs"], description: "x" })).ok);
  const r = await h.fire("tool_call", { toolName: "edit", input: { path: "check.mjs", edits: [] } });
  assert.equal(r.block, true);
  assert.match(r.reason, /referee "smoke"/);
});

test("a failure the ledger already knows arrives with its history, and bash that changes things invalidates earlier passes", async () => {
  const h = harness({ tokens: 1000, contextWindow: 100_000 });
  await h.fire("session_start", { reason: "startup" });
  const side = new Ledger(join(h.cwd, ".overnight", "ledger.db"));
  addDeadEnd(side, "gzip: /tmp/a.gz: not in gzip format", "re-downloading from the release url", "same html error page");
  const r = await h.fire("tool_result", { toolName: "bash", isError: true, content: [{ type: "text", text: "gzip: /var/other.gz: not in gzip format" }] });
  assert.match(r.content[0].text, /this failure is known/);
  assert.match(r.content[0].text, /re-downloading from the release url/);

  const seq = () => Number(side.getMeta("mutations") ?? 0);
  const before = seq();
  await h.fire("tool_execution_start", { toolCallId: "r", toolName: "bash", args: { command: "ls -la" } });
  await h.fire("tool_execution_end", { toolCallId: "r", toolName: "bash", result: "x", isError: false });
  assert.equal(seq(), before, "a read-only command does not count as a change");
  await h.fire("tool_execution_start", { toolCallId: "m", toolName: "bash", args: { command: "rm -rf build && make" } });
  await h.fire("tool_execution_end", { toolCallId: "m", toolName: "bash", result: "x", isError: false });
  assert.equal(seq(), before + 1);
  await h.fire("tool_execution_start", { toolCallId: "w", toolName: "write", args: { path: "a.txt" } });
  await h.fire("tool_execution_end", { toolCallId: "w", toolName: "write", result: "x", isError: false });
  assert.equal(seq(), before + 2);
});

test("a continuing session starts from the ledger briefing", async () => {
  const h = harness({ tokens: 1000, contextWindow: 100_000 });
  const side = new Ledger(join(h.cwd, ".overnight", "ledger.db"));
  side.event("older-session", "human", "build an open world");
  side.setMeta("goal", "build an open world");
  side.addHandoff("older-session", { task: "terrain", state: "heightmap done", next: "add rivers", avoid: "do not use terrain generation v1" });
  side.close();
  await h.fire("session_start", { reason: "startup" });
  const r = await h.fire("before_agent_start", { systemPrompt: "BASE", prompt: "continue" });
  assert.match(r.message.content, /add rivers/);
  assert.match(r.message.content, /do not use terrain generation v1/);
});

test("worker processes expose only report, muse and artifacts, and obey role write limits", async () => {
  process.env.PI_OVERNIGHT_WORKER = "w-test";
  process.env.PI_OVERNIGHT_ROLE = "explorer";
  try {
    const handlers = new Map<string, Handler>();
    const tools = new Map<string, any>();
    extension({ on: (n: string, f: Handler) => handlers.set(n, f), registerTool: (t: any) => tools.set(t.name, t), registerCommand: () => {} } as any);
    assert.deepEqual([...tools.keys()].sort(), ["overnight_artifact", "overnight_muse", "overnight_report"]);
    const blocked = await handlers.get("tool_call")!({ toolName: "write", input: { path: "x.txt" } }, {});
    assert.equal(blocked.block, true);

    process.env.PI_OVERNIGHT_ROLE = "diver";
    handlers.clear();
    extension({ on: (n: string, f: Handler) => handlers.set(n, f), registerTool: () => {}, registerCommand: () => {} } as any);
    assert.equal(await handlers.get("tool_call")!({ toolName: "write", input: { path: ".overnight/caps/fix.mjs" } }, {}), undefined);
    assert.equal((await handlers.get("tool_call")!({ toolName: "write", input: { path: "src/app.lua" } }, {})).block, true);
  } finally {
    delete process.env.PI_OVERNIGHT_WORKER;
    delete process.env.PI_OVERNIGHT_ROLE;
  }
});

test("all main-agent tools are registered, each with a compact schema", async () => {
  const h = harness({ tokens: 1000, contextWindow: 100_000 });
  const names = [...h.tools.keys()].sort();
  assert.deepEqual(names, ["overnight_artifact", "overnight_backlog", "overnight_cap", "overnight_delegate", "overnight_feedback", "overnight_incident", "overnight_muse", "overnight_park", "overnight_reach", "overnight_setup", "overnight_unblock"]);
  const bytes = JSON.stringify([...h.tools.values()].map((t) => ({ n: t.name, d: t.description, p: t.parameters }))).length;
  assert.ok(bytes < 14_000, `tool schemas cost ~${Math.round(bytes / 4)} tokens every turn`);
});
