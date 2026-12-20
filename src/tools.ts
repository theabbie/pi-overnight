import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { storeArtifact } from "./artifacts.js";
import { addDefects, addItem, finishItem, getItem, nextItems, openDebt, startItem, type Origin } from "./backlog.js";
import { amendCapability, checkProvesFeedback, defineCapability, gate, getCapability, lastRun, listCapabilities, rebaseFloor, runCapability, SLOTS, type RunResult, type Slot } from "./caps.js";
import { loadConfig, type Config } from "./config.js";
import type { Harness } from "./harness.js";
import { formatHits } from "./muse.js";
import { applyPatch, activeWorkers } from "./pool.js";
import { ROLES, type RoleName } from "./roles.js";
import { getCharter, getProbe, missingTools, readiness, type Charter } from "./setup.js";
import { addDeadEnd, fingerprint, hintsFor, probeEnvironment } from "./unblock.js";

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const lines = (xs: string[]): string => xs.join("\n");

function describeRun(r: RunResult): string {
  const head = `${r.ok ? "PASS" : "FAIL"} ${r.slot}:${r.name}`;
  const extra = [r.regressions?.length ? `regressions ${JSON.stringify(r.regressions)}` : "", r.scores ? `scores ${JSON.stringify(r.scores)}` : "", r.artifacts?.length ? `artifacts ${r.artifacts.join(", ")}` : "", r.evidence ? `evidence artifact ${r.evidence}` : ""].filter(Boolean);
  return `${head}: ${clip(r.summary, 240)}${extra.length ? `\n  ${extra.join("\n  ")}` : ""}`;
}

// ---------------------------------------------------------------- cap

export interface CapParams {
  action: "define" | "amend" | "run" | "list" | "revalidate" | "rebase";
  name?: string;
  slot?: string;
  argv?: string[];
  files?: string[];
  timeoutSec?: number;
  description?: string;
  lowerIsBetter?: string[];
  feedbackId?: number;
  fingerprint?: string;
  failArgv?: string[];
  reason?: string;
}

export async function capTool(h: Harness, p: CapParams): Promise<string> {
  const l = h.ledger();
  const tol = h.config().ratchetTolerance ?? 0;
  switch (p.action) {
    case "define": {
      if (!p.name || !p.slot || !p.argv || !p.description) return "define needs name, slot, argv, description";
      if (!SLOTS.includes(p.slot as Slot)) return `slot must be one of ${SLOTS.join(", ")}`;
      const r = await defineCapability(l, h.cwd, {
        name: p.name,
        slot: p.slot as Slot,
        argv: p.argv,
        description: p.description,
        ...(p.files ? { files: p.files } : {}),
        ...(p.timeoutSec ? { timeoutSec: p.timeoutSec } : {}),
        ...(p.lowerIsBetter ? { lowerIsBetter: p.lowerIsBetter } : {}),
        ...(p.feedbackId !== undefined ? { feedbackId: p.feedbackId } : {}),
        ...(p.fingerprint ? { fingerprint: p.fingerprint } : {}),
        ...(p.failArgv ? { failArgv: p.failArgv } : {}),
      });
      return r.message;
    }
    case "amend":
      return p.name && p.reason ? amendCapability(l, p.name, p.reason).message : "amend needs name and reason";
    case "rebase":
      return p.name && p.reason ? rebaseFloor(l, p.name, p.reason).message : "rebase needs name and reason";
    case "run": {
      if (!p.name) return "run needs name";
      const r = await runCapability(l, h.cwd, p.name, tol);
      return describeRun(r);
    }
    case "list": {
      const rows = listCapabilities(l);
      if (!rows.length) return "no capabilities yet. Define verify/observe/score/checkpoint ones as soon as there is something to check.";
      return lines(rows.map((c) => {
        const last = lastRun(l, c.name);
        return `${c.slot}:${c.name} [${c.status}]${c.feedback_id ? ` guards feedback #${c.feedback_id}` : ""} - ${clip(c.description, 80)} - last: ${last ? (last.ok ? "pass" : "FAIL") : "never run"}`;
      }));
    }
    case "revalidate": {
      const rows = listCapabilities(l);
      if (!rows.length) return "nothing to revalidate";
      const out: string[] = [];
      for (const c of rows) {
        if (c.slot === "recipe" || c.slot === "snapshot" || c.slot === "checkpoint" || c.slot === "rollback") {
          const files = JSON.parse(c.files) as string[];
          const gone = files.filter((f) => !existsSync(`${h.cwd}/${f}`));
          out.push(`${gone.length ? "BROKEN" : "ok"} ${c.slot}:${c.name}${gone.length ? ` missing ${gone.join(", ")}` : ""}`);
          continue;
        }
        const r = await runCapability(l, h.cwd, c.name, tol);
        const broken = r.exitCode === null || r.exitCode === 127 || r.tampered;
        out.push(`${broken ? "BROKEN" : r.ok ? "ok" : "fails (a real failure, not an environment problem)"} ${c.slot}:${c.name}${broken ? ` ${clip(r.summary, 120)}` : ""}`);
      }
      return `${lines(out)}\nFix BROKEN ones first: they usually mean a tool is missing on this machine (setup action=preflight shows which).`;
    }
  }
}

// ---------------------------------------------------------------- backlog

export interface BacklogParams {
  action: "add" | "next" | "start" | "done" | "drop";
  id?: number;
  title?: string;
  acceptance?: string;
  origin?: Origin;
  museIds?: number[];
  genericVersion?: string;
  difference?: string;
  impact?: number;
  effort?: number;
}

export function recordEpoch(h: Harness, label: string, backlogId: number | null, ref: string | null): number {
  const l = h.ledger();
  const scores: Record<string, number> = {};
  const artifacts: string[] = [];
  for (const c of listCapabilities(l)) {
    const last = l.db.prepare("SELECT scores, artifacts, ok FROM runs WHERE capability = ? ORDER BY id DESC LIMIT 1").get(c.name) as { scores: string | null; artifacts: string | null; ok: number } | undefined;
    if (!last?.ok) continue;
    if (last.scores) Object.assign(scores, JSON.parse(last.scores) as Record<string, number>);
    if (last.artifacts) artifacts.push(...(JSON.parse(last.artifacts) as string[]));
  }
  const r = l.db.prepare("INSERT INTO epochs(ts, label, ref, scores, artifacts, backlog_id) VALUES (?,?,?,?,?,?)").run(Date.now(), label, ref, JSON.stringify(scores), JSON.stringify(artifacts), backlogId);
  return Number(r.lastInsertRowid);
}

export async function backlogTool(h: Harness, p: BacklogParams): Promise<string> {
  const l = h.ledger();
  const cfg = h.config();
  try {
    switch (p.action) {
      case "add": {
        if (!p.title || !p.acceptance || !p.origin) return "add needs title, acceptance, origin";
        const id = addItem(l, { title: p.title, acceptance: p.acceptance, origin: p.origin, ...(p.museIds ? { museIds: p.museIds } : {}), ...(p.genericVersion ? { genericVersion: p.genericVersion } : {}), ...(p.difference ? { difference: p.difference } : {}), ...(p.impact ? { impact: p.impact } : {}), ...(p.effort ? { effort: p.effort } : {}) }, { museExists: (ids) => h.muse().exists(ids), modelShare: cfg.modelShare ?? 0.3 });
        return `backlog #${id} added`;
      }
      case "next": {
        const items = nextItems(l, 5);
        const debt = openDebt(l);
        const head = `debt: ${debt.feedback} open complaints, ${debt.blind} blind spots, ${debt.defects} defects (${debt.severe} severe)`;
        if (!items.length) return `${head}\nbacklog is empty. Get ideas from the muse (delegate role=muse, or muse query), or ask the human (reach action=ask), then add items with acceptance checks.`;
        return `${head}\n${lines(items.map((i) => `${i.kind} #${i.id}: ${clip(i.title, 110)} (${i.why})`))}`;
      }
      case "start":
        if (p.id === undefined) return "start needs id";
        startItem(l, p.id);
        return `#${p.id} started. Its acceptance check: ${getItem(l, p.id)?.acceptance}`;
      case "drop":
        if (p.id === undefined) return "drop needs id";
        finishItem(l, p.id, "dropped");
        return `#${p.id} dropped`;
      case "done": {
        if (p.id === undefined) return "done needs id";
        const item = getItem(l, p.id);
        if (!item || item.status !== "active") return `#${p.id} is not the active item`;
        const open = l.openFeedback();
        if (open.length) return `cannot finish: ${open.length} human complaint(s) are still open (${open.map((f) => `#${f.id}`).join(", ")}). Each needs a check that failed and now passes (feedback action=resolve), or a blind-spot declaration.`;
        const g = await gate(l, h.cwd, cfg.ratchetTolerance ?? 0);
        if (!g.ok) return `NOT DONE.\n${g.problem ?? lines(g.results.map(describeRun))}`;
        let ref: string | null = null;
        const out: string[] = g.results.map(describeRun);
        for (const c of listCapabilities(l, "observe")) {
          const r = await runCapability(l, h.cwd, c.name);
          out.push(describeRun(r));
        }
        for (const c of listCapabilities(l, "checkpoint")) {
          const r = await runCapability(l, h.cwd, c.name);
          out.push(describeRun(r));
          if (!r.ok) return `NOT DONE: checkpoint failed, so this is not saved.\n${lines(out)}`;
          ref = clip(r.summary.split("\n").pop() ?? "", 80);
        }
        finishItem(l, p.id, "done");
        const epoch = recordEpoch(h, item.title, p.id, ref);
        return `DONE #${p.id} "${item.title}" (epoch #${epoch}).\n${lines(out)}\nNext: if a sense produced artifacts, have a critic judge them (delegate role=critic), then pick the next item.`;
      }
    }
  } catch (e) {
    return (e as Error).message;
  }
}

// ---------------------------------------------------------------- feedback

export function feedbackTool(h: Harness, p: { action: "list" | "resolve"; id?: number; status?: "resolved" | "blind"; check?: string; resolution?: string }): string {
  const l = h.ledger();
  if (p.action === "list") {
    const open = l.openFeedback();
    return open.length ? lines(open.map((f) => `#${f.id}: ${clip(f.text, 200)}`)) : "no open feedback";
  }
  if (p.id === undefined || !p.status) return "resolve needs id and status";
  if (p.status === "blind") {
    if ((p.resolution?.trim().length ?? 0) < 10) return "blind needs resolution: which sense is missing";
    return l.resolveFeedback(p.id, "blind", p.resolution!) ? `feedback #${p.id} is now a blind spot and top-priority work: build the sense that would have caught it` : `feedback #${p.id} is not open`;
  }
  if (!p.check) return "resolved needs check: the name of the verify capability defined with feedbackId, which failed before the fix and passes now";
  const proof = checkProvesFeedback(l, p.check, p.id);
  if (!proof.ok) return `not accepted: ${proof.message}`;
  return l.resolveFeedback(p.id, "resolved", `guarded by ${p.check}`) ? `feedback #${p.id} resolved, guarded permanently by ${p.check}` : `feedback #${p.id} is not open`;
}

// ---------------------------------------------------------------- delegate

export interface DelegateParams {
  role?: RoleName;
  task?: string;
  apply?: string;
  retries?: number;
}

export async function delegateTool(h: Harness, p: DelegateParams): Promise<string> {
  const l = h.ledger();
  if (p.apply) {
    const r = await applyPatch(h.cwd, h.paths.artifacts, p.apply);
    return r.message;
  }
  if (!p.role || !p.task) return `delegate needs role (${Object.keys(ROLES).join(", ")}) and task`;
  if (!ROLES[p.role]) return `unknown role ${p.role}`;

  let task = p.task;
  const charter = getCharter(l);
  if (p.role === "critic" || p.role === "scout") {
    if (charter) task += `\n\nRubric:\n${charter.rubric.map((r) => `- ${r.dimension}: ${r.description}`).join("\n")}\nGoal: ${charter.goal}`;
    const taste = l.getMeta("taste_profile");
    if (taste) task += `\n\nTaste profile (from the muse):\n${taste}`;
  }
  const r = await h.pool().dispatch(p.role, task, p.retries !== undefined ? { retries: p.retries } : {});
  if (!r.ok) return `${p.role} failed: ${r.error}`;
  const data = (r.data ?? {}) as Record<string, any>;
  const full = storeArtifact(h.paths.artifacts, JSON.stringify(data, null, 2));
  const tail = `\n(full report: artifact ${full})`;

  switch (p.role) {
    case "critic": {
      const defects = (data.defects as { text: string; severity?: number }[]) ?? [];
      addDefects(l, "critic", defects);
      if (data.scores) l.setMeta("critic_scores", JSON.stringify(data.scores));
      return `${r.summary}\n${defects.length} defect(s) recorded${defects.length ? `:\n${lines(defects.slice(0, 8).map((d) => `- [${d.severity ?? 3}] ${clip(d.text, 160)}`))}` : ""}\nscores: ${JSON.stringify(data.scores ?? {})}${tail}`;
    }
    case "muse": {
      if (typeof data.tasteProfile === "string") l.setMeta("taste_profile", data.tasteProfile.slice(0, 3000));
      const seeds = (data.seeds as { idea: string; whyNotGeneric?: string; museIds: number[] }[]) ?? [];
      const valid = seeds.filter((s) => h.muse().exists(s.museIds));
      return `${valid.length}/${seeds.length} seeds are grounded in real muse passages. Turn the good ones into backlog items (origin=muse, with museIds and an acceptance check).\n${lines(valid.map((s) => `- ${clip(s.idea, 140)} [muse ${s.museIds.join(",")}] not generic because: ${clip(s.whyNotGeneric ?? "", 120)}`))}${tail}`;
    }
    case "diver": {
      let extra = "";
      const rec = data.recipe as { name: string; argv: string[]; files?: string[]; description: string; fingerprint?: string } | undefined;
      if (rec) {
        const d = await defineCapability(l, h.cwd, { name: rec.name, slot: "recipe", argv: rec.argv, description: rec.description, ...(rec.files ? { files: rec.files } : {}), ...(rec.fingerprint ? { fingerprint: rec.fingerprint } : {}) });
        extra = `\nrecipe: ${d.message}`;
      }
      return `${clip(String(data.answer ?? r.summary), 1200)}${extra}${tail}`;
    }
    case "implementer":
      return `${r.summary}\nverified: ${clip(String(data.verified ?? ""), 300)}\n${r.patchArtifact ? `patch ready: artifact ${r.patchArtifact}. Review it (delegate role=reviewer), then apply with delegate apply=${r.patchArtifact}.` : "no changes were produced"}${tail}`;
    case "reviewer":
      return `verdict: ${data.verdict}\n${lines(((data.issues as string[]) ?? []).slice(0, 10).map((i) => `- ${clip(i, 200)}`))}${tail}`;
    default:
      return `${r.summary}\n${clip(JSON.stringify(data), 1500)}${tail}`;
  }
}

// ---------------------------------------------------------------- muse / unblock / reach

export function museTool(h: Harness, p: { query: string; limit?: number }): string {
  return formatHits(h.muse().search(p.query, Math.min(p.limit ?? 6, 12)));
}

export async function unblockTool(h: Harness, p: { action: "dead_end" | "dive" | "hints"; text?: string; tried?: string; outcome?: string }): Promise<string> {
  const l = h.ledger();
  if (!p.text) return "needs text: the error or question";
  if (p.action === "dead_end") {
    if (!p.tried || !p.outcome) return "dead_end needs tried and outcome";
    return `dead end #${addDeadEnd(l, p.text, p.tried, p.outcome)} recorded; it will be shown next time this failure appears`;
  }
  if (p.action === "hints") {
    const hints = hintsFor(l, p.text);
    return hints.length ? lines(hints) : "nothing known about this yet";
  }
  const hints = hintsFor(l, p.text);
  const task = `Question or failure to resolve: ${p.text}\n${hints.length ? `Already known:\n${lines(hints)}\n` : ""}Project root: ${h.cwd}. Prefer producing a repeatable recipe script under .overnight/caps/ over prose.`;
  const out = await delegateTool(h, { role: "diver", task });
  if (!/^diver failed/.test(out)) addDeadEnd(l, p.text, "dive", "answered; see ledger events");
  return out;
}

export function reachTool(h: Harness, p: { action: "ask" | "notify"; text: string }): string {
  const ch = h.config().channel;
  if (!ch) return "no channel is configured. Ask the user in this chat instead, or set one up (setup action=configure channel=...) if they want messages elsewhere.";
  const id = h.ledger().enqueue(ch.name, p.action, p.text);
  return p.action === "ask" ? `question #${id} queued on ${ch.name}. Do not wait: keep working. The answer arrives as a message and is saved to the muse.` : `notification #${id} queued on ${ch.name}`;
}

// ---------------------------------------------------------------- setup

const CONFIG_KEYS = ["replicate", "channel", "governor", "workers", "supervisor", "modelShare", "ratchetTolerance", "sentinelEveryTurns", "setupGate"] as const;
const DECLINABLE = ["observe", "score", "muse", "channel"];

export interface SetupParams {
  action: "status" | "charter" | "preflight" | "configure" | "muse_add" | "decline";
  goal?: string;
  rubric?: { dimension: string; description: string }[];
  nonGoals?: string[];
  config?: string;
  path?: string;
  item?: string;
  reason?: string;
  /** Extra tool names to probe and to watch for after a machine change. */
  tools?: string[];
}

export async function setupTool(h: Harness, p: SetupParams): Promise<string> {
  const l = h.ledger();
  switch (p.action) {
    case "status": {
      if (h.pending()) return "RESTORE PENDING: this machine was wiped. Ask the user to run `! npx pi-overnight restore` (they type their own passphrase). Do nothing else until it is done.";
      const items = h.readiness();
      const bad = items.filter((i) => !i.ok);
      const w = activeWorkers(l);
      return `${bad.length ? lines(bad.map((i) => `${i.ok ? "ok" : i.required ? "REQUIRED" : "todo"} ${i.key}: ${i.why}\n   -> ${i.how}`)) : "harness setup complete"}\nworkers running: ${w.length}`;
    }
    case "charter": {
      if (!p.goal || !p.rubric?.length) return "charter needs goal and rubric (3-6 {dimension, description})";
      if (p.rubric.length < 2) return "a rubric of one dimension cannot define 'better'; give at least 2";
      const c: Charter = { goal: p.goal, rubric: p.rubric, ...(p.nonGoals ? { nonGoals: p.nonGoals } : {}) };
      l.setMeta("charter", JSON.stringify(c));
      if (!l.getMeta("goal")) l.setMeta("goal", p.goal.slice(0, 4000));
      return "charter saved. Critics and scouts will judge against this rubric.";
    }
    case "preflight": {
      const before = l.getMeta("env_baseline");
      const baseline = before ? JSON.parse(before) : undefined;
      // Re-probe everything the previous machine had, plus anything the agent wants watched.
      const now = await probeEnvironment([...Object.keys(baseline?.tools ?? {}), ...(p.tools ?? [])]);
      l.setMeta("env_probe", JSON.stringify(now));
      if (!baseline) l.setMeta("env_baseline", JSON.stringify(now));
      const missing = baseline ? missingTools(baseline, now) : [];
      l.setMeta("env_missing", JSON.stringify(missing));
      if (baseline && !missing.length) l.setMeta("env_baseline", JSON.stringify(now));
      const have = Object.entries(now.tools).flatMap(([k, v]) => (v ? [k] : []));
      return `tools present: ${have.join(", ")}\ntools absent: ${Object.entries(now.tools).flatMap(([k, v]) => (v ? [] : [k])).join(", ") || "none"}\ncredentials present (names only): ${now.envNames.join(", ") || "none"}\nnetwork: ${now.network}${missing.length ? `\nMISSING compared with the previous machine: ${missing.join(", ")}. Reinstall them (recipes first), then run preflight again.` : ""}`;
    }
    case "configure": {
      if (!p.config) return `configure needs config: a JSON object using only these keys: ${CONFIG_KEYS.join(", ")}`;
      let patch: Record<string, unknown>;
      try {
        patch = JSON.parse(p.config) as Record<string, unknown>;
      } catch {
        return "config is not valid JSON";
      }
      const bad = Object.keys(patch).filter((k) => !(CONFIG_KEYS as readonly string[]).includes(k));
      if (bad.length) return `unknown keys: ${bad.join(", ")}`;
      const before = existsSync(h.paths.config) ? readFileSync(h.paths.config, "utf8") : undefined;
      const merged = { ...(before ? (JSON.parse(before) as Record<string, unknown>) : {}), ...patch };
      mkdirSync(h.paths.root, { recursive: true });
      writeFileSync(h.paths.config, `${JSON.stringify(merged, null, 2)}\n`);
      try {
        loadConfig(h.paths);
      } catch (e) {
        if (before === undefined) writeFileSync(h.paths.config, "{}\n");
        else writeFileSync(h.paths.config, before);
        return `rejected and reverted: ${(e as Error).message}`;
      }
      return `config updated (${Object.keys(patch).join(", ")})`;
    }
    case "muse_add": {
      if (!p.path) return "muse_add needs path (a file or folder of chat exports, notes, references)";
      if (!existsSync(p.path)) return `no such path: ${p.path}`;
      const r = h.muse().ingestPath(p.path);
      return `muse: ${r.files} file(s), ${r.added} new passage(s), ${h.muse().count()} total. It stays local and is replicated only sealed. Next: delegate role=muse to distil a taste profile and grounded seeds.`;
    }
    case "decline": {
      if (!p.item || !DECLINABLE.includes(p.item)) return `item must be one of ${DECLINABLE.join(", ")}`;
      if ((p.reason?.trim().length ?? 0) < 10) return "give the reason (10+ chars), so a later session knows this was a decision, not an oversight";
      l.setMeta(`declined:${p.item}`, p.reason!);
      return `${p.item} declined: ${p.reason}`;
    }
  }
}

export { fingerprint, getProbe, readiness };
export type { Config };
