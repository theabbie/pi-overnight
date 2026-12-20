import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_THRESHOLDS,
  Governor,
  Harness,
  Ledger,
  Muse,
  ROLES,
  backlogTool,
  bumpMutation,
  capTool,
  createScrubber,
  delegateTool,
  detectDrift,
  elideStale,
  feedbackTool,
  fingerprint,
  formatHits,
  hintsFor,
  lastReplication,
  mirrorTranscript,
  museTool,
  ownerBrief,
  pathsFor,
  reachTool,
  readArtifact,
  reclaimExpired,
  recordProviderResponse,
  renderBriefing,
  replicateOnce,
  replicationDue,
  repeatCount,
  setupTool,
  spillText,
  statusLine,
  storeArtifact,
  unblockTool,
  type Level,
  type RoleName,
  type Scrubber,
} from "./dist/index.js";

const MIRROR_EVERY_MS = 15_000;
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });
const READ_ONLY_BASH = /^\s*(ls|cat|head|tail|grep|rg|find|pwd|echo|wc|stat|which|file|du|df|date|env|printenv|git\s+(status|log|diff|show|branch|rev-parse|ls-files)|node\s+(-v|--version)|npm\s+(ls|view|-v))\b/;

const STEER: Record<Exclude<Level, "ok">, (pct: number) => string> = {
  warn: (pct) =>
    `Context is ~${pct}% full. Finish the current step cleanly. Record anything non-obvious now (incident tool for mistakes, dead ends via unblock). Avoid reading large files whole.`,
  park: (pct) =>
    `Context is ~${pct}% full. Stop starting new work. Call overnight_park now with the task, its exact state, the next concrete step, and what to avoid. The context will then be compacted from the ledger and you continue from the briefing.`,
  hard: (pct) => `Context is ~${pct}% full. Compacting now from the ledger.`,
};

const extensionPath = (() => {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return resolve("extension.ts");
  }
})();

/** A worker process: a tiny surface (report, muse, artifacts) and write limits by role. Nothing else of the harness runs here. */
function workerMode(pi: ExtensionAPI): void {
  const id = process.env.PI_OVERNIGHT_WORKER as string;
  const role = ROLES[(process.env.PI_OVERNIGHT_ROLE ?? "explorer") as RoleName] ?? ROLES.explorer;
  const root = process.env.PI_OVERNIGHT_ROOT ?? process.cwd();
  const paths = pathsFor(root);

  pi.on("tool_call", async (event) => {
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    if (role.isolation === "worktree") return;
    const path = String((event.input as { path?: string }).path ?? "");
    const rel = relative(process.cwd(), resolve(process.cwd(), path));
    if (role.writeOnly && rel.startsWith(role.writeOnly)) return;
    return { block: true, reason: `the ${role.name} role may not write${role.writeOnly ? ` outside ${role.writeOnly}` : ""}` };
  });

  pi.registerTool({
    name: "overnight_report",
    label: "Report",
    description: "Deliver your final result to the agent that dispatched you. Call exactly once when done.",
    parameters: Type.Object({ summary: Type.String(), data: Type.String({ description: "JSON string in the shape your instructions describe." }) }),
    async execute(_id, params) {
      const l = new Ledger(process.env.PI_OVERNIGHT_LEDGER ?? paths.ledger);
      l.db.prepare("INSERT OR REPLACE INTO worker_results(worker, ts, summary, data) VALUES (?,?,?,?)").run(id, Date.now(), params.summary, params.data);
      l.close();
      return text("reported");
    },
  });
  pi.registerTool({
    name: "overnight_muse",
    label: "Muse",
    description: "Search the private corpus of taste. Returns passages with ids you can cite.",
    parameters: Type.Object({ query: Type.String(), limit: Type.Optional(Type.Number()) }),
    async execute(_id, params) {
      const m = new Muse(paths.muse);
      try {
        return text(formatHits(m.search(params.query, Math.min(params.limit ?? 6, 12))));
      } finally {
        m.close();
      }
    },
  });
  pi.registerTool({
    name: "overnight_artifact",
    label: "Read artifact",
    description: "Read stored output by id (line range or regex).",
    parameters: Type.Object({ id: Type.String(), offset: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()), grep: Type.Optional(Type.String()) }),
    async execute(_id, params) {
      const { id: aid, ...o } = params;
      return text(readArtifact(paths.artifacts, aid, { ...(o.offset !== undefined ? { offset: o.offset } : {}), ...(o.limit !== undefined ? { limit: o.limit } : {}), ...(o.grep ? { grep: o.grep } : {}) }));
    },
  });
}

export default function (pi: ExtensionAPI): void {
  if (process.env.PI_OVERNIGHT_WORKER) return workerMode(pi);

  let h: Harness | undefined;
  let scrub: Scrubber = createScrubber();
  let turns = 0;
  let lastMirror = 0;
  let governor: Governor | undefined;
  let compacting = false;
  let compactAfterPark = false;
  let replicating: Promise<void> | undefined;
  let warned = false;
  let lastScoreSig = "";
  let lastScoreTurn = 0;
  const driftSeen = new Map<string, number>();
  const args = new Map<string, string>();

  const harness = (ctx: ExtensionContext): Harness => (h ??= new Harness(ctx.cwd, extensionPath));
  const sid = (ctx: ExtensionContext): string => ctx.sessionManager.getSessionId();
  const L = (ctx: ExtensionContext) => harness(ctx).ledger();
  const steer = (content: string): void => {
    pi.sendMessage({ customType: "overnight", content, display: true }, { deliverAs: "steer" });
  };
  const govCfg = (ctx: ExtensionContext) => harness(ctx).config().governor ?? {};
  const gov = (ctx: ExtensionContext): Governor => {
    const { warn, park, hard } = govCfg(ctx);
    governor ??= new Governor({ ...DEFAULT_THRESHOLDS, ...(warn ? { warn } : {}), ...(park ? { park } : {}), ...(hard ? { hard } : {}) });
    return governor;
  };

  const compact = (ctx: ExtensionContext, why: string): void => {
    if (compacting) return;
    compacting = true;
    L(ctx).event(sid(ctx), "governor", `compacting: ${why}`);
    ctx.compact({
      onComplete: () => {
        compacting = false;
      },
      onError: (e) => {
        compacting = false;
        ctx.ui.notify(`pi-overnight: compaction failed: ${e.message}`, "warning");
      },
    });
  };

  const mirror = (ctx: ExtensionContext, force = false): void => {
    const file = ctx.sessionManager.getSessionFile();
    const hh = harness(ctx);
    if (!file || hh.pending() || (!force && Date.now() - lastMirror < MIRROR_EVERY_MS)) return;
    lastMirror = Date.now();
    const sealTo = existsSync(hh.paths.keyfile) ? (JSON.parse(readFileSync(hh.paths.keyfile, "utf8")) as { publicKey: string }).publicKey : undefined;
    mirrorTranscript(file, hh.paths.transcripts, { scrub, ...(sealTo ? { sealTo } : {}) });
  };

  const replicate = (ctx: ExtensionContext, force = false): Promise<void> | undefined => {
    const hh = harness(ctx);
    const cfg = hh.config().replicate;
    if (!cfg || replicating || hh.pending()) return replicating;
    if (!existsSync(hh.paths.keyfile)) {
      if (!warned) ctx.ui.notify("pi-overnight: no vault yet, so nothing is being replicated. The agent will ask you to run `npx pi-overnight vault init`.", "warning");
      warned = true;
      return undefined;
    }
    if (!force && !replicationDue(hh.ledger(), cfg.intervalMs ?? 300_000)) return undefined;
    replicating = replicateOnce(hh.ledger(), hh.paths, hh.cwd, cfg)
      .then((s) => {
        if (!s.ok) ctx.ui.notify(`pi-overnight: replication failed: ${s.error}`, "warning");
      })
      .finally(() => {
        replicating = undefined;
      });
    return replicating;
  };

  const background = (ctx: ExtensionContext, label: string, work: () => Promise<string>): void => {
    void work()
      .then((msg) => steer(`[${label}] ${msg}`))
      .catch((e: Error) => L(ctx).event("background", "error", `${label}: ${e.message}`));
  };

  pi.on("session_start", async (event, ctx) => {
    scrub = createScrubber();
    turns = 0;
    governor = undefined;
    compacting = false;
    compactAfterPark = false;
    lastScoreTurn = 0;
    const hh = harness(ctx);
    const l = hh.ledger();
    l.event(sid(ctx), "session_start", event.reason);
    reclaimExpired(l);
    if (hh.pending()) ctx.ui.notify("pi-overnight: this machine was wiped. Run `npx pi-overnight restore` to bring the project back.", "warning");
    ctx.ui.setStatus("overnight", statusLine(l));
    void replicate(ctx);
  });

  // The agent, not the user, owns the harness: every turn it is told what it still owes, in a few lines.
  pi.on("before_agent_start", async (event, ctx) => {
    const hh = harness(ctx);
    const l = hh.ledger();
    const brief = ownerBrief(hh.pending() ? [] : hh.readiness(), hh.pending());
    const result: { systemPrompt: string; message?: { customType: string; content: string; display: boolean } } = { systemPrompt: `${event.systemPrompt}\n\n${brief}` };
    if (turns === 0 && !hh.pending() && l.hasPriorWork(sid(ctx))) result.message = { customType: "overnight-briefing", content: renderBriefing(l), display: false };
    return result;
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    const reason = harness(ctx).blockWrite(String((event.input as { path?: string }).path ?? ""));
    return reason ? { block: true, reason } : undefined;
  });

  pi.on("after_provider_response", async (event, ctx) => {
    if (!harness(ctx).pending()) recordProviderResponse(L(ctx), event.status, event.headers);
  });

  pi.on("tool_execution_start", async (event) => {
    args.set(event.toolCallId, scrub(JSON.stringify(event.args ?? {})).slice(0, 300));
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    const call = args.get(event.toolCallId) ?? "";
    args.delete(event.toolCallId);
    const out = scrub(typeof event.result === "string" ? event.result : JSON.stringify(event.result ?? "")).slice(0, 200);
    const l = L(ctx);
    l.event(sid(ctx), "tool", `${call} -> ${out}`, event.toolName, !event.isError);
    if (event.isError) return;
    if (event.toolName === "write" || event.toolName === "edit") bumpMutation(l);
    else if (event.toolName === "bash") {
      let command = "";
      try {
        command = String((JSON.parse(call || "{}") as { command?: string }).command ?? "");
      } catch {
        /* a truncated call string: treat as a mutation */
      }
      if (!READ_ONLY_BASH.test(command)) bumpMutation(l);
    }
  });

  // Big outputs never enter the window whole; failures arrive with what the ledger already knows about them.
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName === "overnight_artifact") return;
    const hh = harness(ctx);
    const full = event.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
    const spilled = spillText(full, govCfg(ctx).spillChars ?? 24_000, (t) => storeArtifact(hh.paths.artifacts, t));
    let body = spilled ?? full;
    let changed = spilled !== undefined;

    if (event.isError && !event.toolName.startsWith("overnight_")) {
      const l = hh.ledger();
      const hints = hintsFor(l, full);
      if (hints.length) {
        body += `\n\n[overnight: this failure is known]\n${hints.join("\n")}`;
        changed = true;
      }
      const fp = fingerprint(full);
      if (hh.config().autoDive !== false && fp && repeatCount(l, fp) >= 2 && !hh.autoDived.has(fp)) {
        hh.autoDived.add(fp);
        background(ctx, "diver", async () => `Auto-dispatched after this failure repeated. ${await unblockTool(hh, { action: "dive", text: full.slice(0, 1500) })}`);
        body += "\n[overnight: this failure has repeated; a diver was dispatched in the background and will report. Do not keep retrying variants.]";
        changed = true;
      }
    }
    if (!changed) return;
    return { content: [{ type: "text" as const, text: body }, ...event.content.filter((b) => b.type !== "text")] };
  });

  pi.on("context", async (event, ctx) => {
    const hh = harness(ctx);
    const r = elideStale(event.messages as { role: string; content?: unknown }[], {
      keepAssistant: govCfg(ctx).keepTurns ?? 12,
      batch: 8,
      minChars: 600,
      store: (t) => storeArtifact(hh.paths.artifacts, t),
    });
    return r.elided ? { messages: r.messages as typeof event.messages } : undefined;
  });

  pi.on("turn_end", async (_event, ctx) => {
    turns++;
    const hh = harness(ctx);
    const l = hh.ledger();
    const usage = ctx.getContextUsage();
    l.event(sid(ctx), "turn", `ctx=${usage?.tokens ?? "?"}/${usage?.contextWindow ?? "?"}`);

    if (usage?.tokens != null) {
      const obs = gov(ctx).observe(usage.tokens, usage.contextWindow);
      const pct = Math.round((usage.tokens / usage.contextWindow) * 100);
      if (obs.escalated && obs.level !== "ok") {
        l.event(sid(ctx), "governor", `${obs.level} at ${pct}% (burn ${obs.burnPerTurn}/turn, ~${obs.turnsLeft ?? "?"} turns left)`);
        steer(STEER[obs.level](pct));
        if (obs.level === "hard") {
          if (!l.lastHandoff() || Date.now() - l.lastHandoff()!.ts > 10 * 60_000) {
            l.addHandoff(sid(ctx), {
              task: l.getMeta("goal")?.slice(0, 300) ?? "(unknown)",
              state: "AUTO-GENERATED: the agent did not park before the hard limit. See recent activity.",
              next: "Re-read the recent activity, confirm the working tree state, then continue.",
              avoid: "",
            });
          }
          compact(ctx, `hard limit at ${pct}%`);
        }
      }
      if (compactAfterPark) {
        compactAfterPark = false;
        compact(ctx, "parked under pressure");
      }
    }

    const sig = JSON.stringify(l.db.prepare("SELECT scores FROM runs WHERE scores IS NOT NULL ORDER BY id DESC LIMIT 1").get() ?? "");
    if (sig !== lastScoreSig) {
      lastScoreSig = sig;
      lastScoreTurn = turns;
    }
    for (const f of detectDrift(l.recentEvents(40).reverse(), { turns, lastScoreChangeTurn: lastScoreTurn })) {
      if (turns - (driftSeen.get(f.key) ?? -100) < 10) continue;
      driftSeen.set(f.key, turns);
      l.event(sid(ctx), "drift", f.message.slice(0, 160));
      steer(`[drift] ${f.message}`);
    }

    const every = hh.config().sentinelEveryTurns ?? 0;
    if (every > 0 && turns % every === 0) {
      const active = l.db.prepare("SELECT title, acceptance FROM backlog WHERE status = 'active' LIMIT 1").get() as { title: string; acceptance: string } | undefined;
      if (active) {
        const recent = l.recentEvents(15).reverse().map((e) => `${e.tool ?? e.kind}: ${e.summary.slice(0, 100)}`).join("\n");
        background(ctx, "sentinel", async () => {
          const r = await hh.pool().dispatch("sentinel", `Task: ${active.title}\nAcceptance: ${active.acceptance}\nRecent actions:\n${recent}`, { retries: 0 });
          const d = r.data as { onTrack?: boolean; issue?: string } | undefined;
          return r.ok && d?.onTrack === false ? `Off track: ${d.issue ?? "recent actions do not advance the acceptance check"}` : "on track";
        });
      }
    }

    for (const msg of l.takeInbox()) {
      pi.sendUserMessage(`[via ${msg.channel}${msg.reply_to ? `, reply to question #${msg.reply_to}` : ""}] ${msg.text}`, { deliverAs: "followUp" });
    }
    ctx.ui.setStatus("overnight", statusLine(l));
    mirror(ctx);
    void replicate(ctx);
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (govCfg(ctx).ledgerCompaction === false || harness(ctx).pending()) return;
    const l = L(ctx);
    l.event(sid(ctx), "governor", `ledger compaction (${event.reason})`);
    return { compaction: { summary: renderBriefing(l), firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
  });

  pi.on("input", async (event, ctx) => {
    if (event.source === "extension") return { action: "continue" };
    const l = L(ctx);
    const clean = scrub(event.text);
    l.event(sid(ctx), "human", clean.slice(0, 2000));
    if (!l.getMeta("goal")) l.setMeta("goal", clean.slice(0, 4000));
    if (turns === 0) return { action: "continue" };
    const id = l.addFeedback(sid(ctx), clean);
    return {
      action: "transform",
      text: `${event.text}\n\n[overnight: logged verbatim as feedback #${id}. The user should never have to tell you twice. Before calling it fixed: define a verify capability with feedbackId=${id} that FAILS today (cap define), fix it, run it until it passes, then feedback resolve. If nothing you could run would have caught it, resolve it as blind and build that sense.]`,
    };
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (!h) return;
    const l = h.ledger();
    l.event(sid(ctx), "session_shutdown");
    mirror(ctx, true);
    await replicating;
    await replicate(ctx, true);
    h.close();
    h = undefined;
  });

  // ---- tools: few and action-based, so their schemas cost little context on every turn
  const num = Type.Optional(Type.Number());
  const str = Type.Optional(Type.String());
  const strs = Type.Optional(Type.Array(Type.String()));

  pi.registerTool({
    name: "overnight_park",
    label: "Park work",
    description: "Save exactly where you are so a fresh context can continue without you. Call when told context is filling, or before stopping mid-task. Be concrete.",
    parameters: Type.Object({ task: Type.String(), state: Type.String({ description: "Done, half-done, verified, not verified." }), next: Type.String(), avoid: str }),
    async execute(_id, params, _s, _u, ctx) {
      const id = L(ctx).addHandoff(sid(ctx), { ...params, avoid: params.avoid ?? "" });
      if (gov(ctx).current() !== "ok") compactAfterPark = true;
      return text(`handoff #${id} saved${compactAfterPark ? "; compacting from the ledger after this turn" : ""}`);
    },
  });

  pi.registerTool({
    name: "overnight_artifact",
    label: "Read artifact",
    description: "Read stored tool output that was elided or spilled from context (line range or regex).",
    parameters: Type.Object({ id: Type.String(), offset: num, limit: num, grep: str }),
    async execute(_id, params, _s, _u, ctx) {
      const { id, ...o } = params;
      return text(readArtifact(harness(ctx).paths.artifacts, id, { ...(o.offset !== undefined ? { offset: o.offset } : {}), ...(o.limit !== undefined ? { limit: o.limit } : {}), ...(o.grep ? { grep: o.grep } : {}) }));
    },
  });

  pi.registerTool({
    name: "overnight_incident",
    label: "Record incident",
    description: "Own a mistake plainly: what you claimed, what was true, why, the fix, and the check that prevents a repeat.",
    parameters: Type.Object({ claim: Type.String(), truth: Type.String(), cause: Type.String(), fix: Type.String(), invariant: str }),
    async execute(_id, params, _s, _u, ctx) {
      return text(`incident #${L(ctx).addIncident({ ...params, invariant: params.invariant ?? null })} recorded`);
    },
  });

  pi.registerTool({
    name: "overnight_feedback",
    label: "Human feedback",
    description: "list open human complaints, or resolve one. resolved needs `check`: a verify capability defined with feedbackId that failed before the fix and passes now. blind means no sense you have could have caught it.",
    parameters: Type.Object({ action: Type.Union([Type.Literal("list"), Type.Literal("resolve")]), id: num, status: Type.Optional(Type.Union([Type.Literal("resolved"), Type.Literal("blind")])), check: str, resolution: str }),
    async execute(_id, p, _s, _u, ctx) {
      return text(feedbackTool(harness(ctx), p));
    },
  });

  pi.registerTool({
    name: "overnight_cap",
    label: "Capabilities",
    description:
      "Agent-built tools, by slot: verify (exit 0 pass), observe (print `ARTIFACT: path` lines), score (last line JSON of numbers; regressions are blocked), snapshot, checkpoint, rollback, recipe (a fix for a known error fingerprint). define self-tests and hash-locks them; amend (with reason) to change one; run; list; revalidate (after a machine change); rebase (lower a score floor, with reason).",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("define"), Type.Literal("amend"), Type.Literal("run"), Type.Literal("list"), Type.Literal("revalidate"), Type.Literal("rebase")]),
      name: str, slot: str, argv: strs, files: strs, timeoutSec: num, description: str, lowerIsBetter: strs, feedbackId: num, fingerprint: str, failArgv: strs, reason: str,
    }),
    async execute(_id, p, _s, _u, ctx) {
      return text(await capTool(harness(ctx), p));
    },
  });

  pi.registerTool({
    name: "overnight_backlog",
    label: "Backlog",
    description:
      "What to work on. add needs an acceptance check first, and origin: muse (cite museIds), human, or model (must state genericVersion and how yours differs; capped share). next shows the ranked list. done runs every verify and score capability, blocks regressions and open complaints, checkpoints, and records an epoch: it is the only way to finish.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("add"), Type.Literal("next"), Type.Literal("start"), Type.Literal("done"), Type.Literal("drop")]),
      id: num, title: str, acceptance: str, origin: Type.Optional(Type.Union([Type.Literal("muse"), Type.Literal("model"), Type.Literal("human"), Type.Literal("defect"), Type.Literal("blind")])),
      museIds: Type.Optional(Type.Array(Type.Number())), genericVersion: str, difference: str, impact: num, effort: num,
    }),
    async execute(_id, p, _s, _u, ctx) {
      return text(await backlogTool(harness(ctx), p));
    },
  });

  pi.registerTool({
    name: "overnight_delegate",
    label: "Delegate",
    description: `Run a subagent in its own context and get back only a digest. Roles: ${Object.keys(ROLES).join(", ")}. critic judges observations against the rubric; muse distils taste from the private corpus; diver unblocks; reviewer checks work independently; implementer returns a patch (apply=<artifact>).`,
    parameters: Type.Object({ role: str, task: str, apply: str, retries: num }),
    async execute(_id, p, _s, _u, ctx) {
      return text(await delegateTool(harness(ctx), p as Parameters<typeof delegateTool>[1]));
    },
  });

  pi.registerTool({
    name: "overnight_muse",
    label: "Muse",
    description: "Search the user's private source of taste. Ground ideas here, and cite the [muse #id] numbers.",
    parameters: Type.Object({ query: Type.String(), limit: num }),
    async execute(_id, p, _s, _u, ctx) {
      return text(museTool(harness(ctx), p));
    },
  });

  pi.registerTool({
    name: "overnight_unblock",
    label: "Unblock",
    description: "dead_end records an approach that failed (shown next time the same error appears); dive delegates a diver to find out what is actually wrong and turn the answer into a recipe; hints shows what is already known about an error.",
    parameters: Type.Object({ action: Type.Union([Type.Literal("dead_end"), Type.Literal("dive"), Type.Literal("hints")]), text: Type.String(), tried: str, outcome: str }),
    async execute(_id, p, _s, _u, ctx) {
      return text(await unblockTool(harness(ctx), p));
    },
  });

  pi.registerTool({
    name: "overnight_reach",
    label: "Reach the human",
    description: "ask sends a question (taste, a decision, a surprising idea) through the configured channel without blocking you; the answer comes back later and is saved to the muse. notify sends a heads-up.",
    parameters: Type.Object({ action: Type.Union([Type.Literal("ask"), Type.Literal("notify")]), text: Type.String() }),
    async execute(_id, p, _s, _u, ctx) {
      return text(reachTool(harness(ctx), p));
    },
  });

  pi.registerTool({
    name: "overnight_setup",
    label: "Harness setup",
    description:
      "You own the harness. status lists what you still owe; charter records goal and a rubric of what 'better' means; preflight probes the machine; configure edits harness config (replicate, channel, governor, workers, supervisor); muse_add ingests the user's private corpus; decline records a reasoned decision to skip observe/score/muse/channel.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("status"), Type.Literal("charter"), Type.Literal("preflight"), Type.Literal("configure"), Type.Literal("muse_add"), Type.Literal("decline")]),
      goal: str, rubric: Type.Optional(Type.Array(Type.Object({ dimension: Type.String(), description: Type.String() }))), nonGoals: strs, config: str, path: str, item: str, reason: str, tools: strs,
    }),
    async execute(_id, p, _s, _u, ctx) {
      return text(await setupTool(harness(ctx), p));
    },
  });

  pi.registerCommand("overnight", {
    description: "Show pi-overnight status",
    handler: async (_args, ctx) => {
      const hh = harness(ctx);
      const l = hh.ledger();
      ctx.ui.notify(JSON.stringify({ ...l.counts(), status: statusLine(l), replication: lastReplication(l) ?? "never", setup: hh.readiness().filter((i) => !i.ok).map((i) => i.key) }), "info");
    },
  });
}
