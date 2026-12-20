import { nextItems, openDebt } from "./backlog.js";
import { listCapabilities } from "./caps.js";
import type { Config } from "./config.js";
import type { Ledger } from "./ledger.js";
import type { Paths } from "./paths.js";
import { activeWorkers } from "./pool.js";
import { rateLimitState } from "./ratelimit.js";
import { lastReplication } from "./replicate.js";
import { getCharter, readiness, type Item } from "./setup.js";

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const ago = (ts: number, now: number): string => {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
};

export function statusLine(ledger: Ledger, now = Date.now()): string {
  const ctx = ledger.db.prepare("SELECT summary FROM events WHERE kind = 'turn' ORDER BY id DESC LIMIT 1").get() as { summary: string } | undefined;
  const m = ctx?.summary.match(/ctx=(\d+)\/(\d+)/);
  const pct = m ? `${Math.round((Number(m[1]) / Number(m[2])) * 100)}%` : "?";
  const active = ledger.db.prepare("SELECT id FROM backlog WHERE status = 'active' LIMIT 1").get() as { id: number } | undefined;
  const d = openDebt(ledger);
  const rl = rateLimitState(ledger);
  const limited = rl && rl.until > now ? ` rl:${Math.round((rl.until - now) / 1000)}s` : "";
  const w = activeWorkers(ledger).length;
  return `ovn ctx ${pct} ${active ? `task #${active.id}` : "no task"} debt ${d.feedback}/${d.blind}/${d.defects}${limited}${w ? ` w${w}` : ""}`;
}

export function renderDashboard(ledger: Ledger, paths: Paths, config: Config, items?: Item[], now = Date.now()): string {
  const out: string[] = [];
  const charter = getCharter(ledger);
  out.push(`pi-overnight  ${new Date(now).toISOString()}`);
  out.push(`goal: ${clip(charter?.goal ?? ledger.getMeta("goal") ?? "(none yet)", 110)}`);
  out.push(statusLine(ledger, now));

  const todo = (items ?? readiness({ ledger, paths, config })).filter((i) => !i.ok);
  out.push(todo.length ? `setup owed: ${todo.map((i) => `${i.required ? "!" : ""}${i.key}`).join(" ")}` : "setup: complete");

  const rep = lastReplication(ledger);
  out.push(`replication: ${rep ? `${rep.ok ? "ok" : `FAILED ${clip(rep.error ?? "", 60)}`} ${ago(rep.ts, now)} ago` : "never"}`);
  const rl = rateLimitState(ledger);
  if (rl && rl.until > now) out.push(`rate limited for ${Math.round((rl.until - now) / 1000)}s (${rl.note})`);

  const w = activeWorkers(ledger);
  if (w.length) out.push(`workers: ${w.map((x) => `${x.role}(${x.ageSec}s)`).join(" ")}`);

  const next = nextItems(ledger, 4);
  out.push("next:", ...(next.length ? next.map((n) => `  ${n.kind} #${n.id} ${clip(n.title, 80)}`) : ["  (backlog empty)"]));

  const scores = listCapabilities(ledger, "score").flatMap((c) => {
    const r = ledger.db.prepare("SELECT scores FROM runs WHERE capability = ? AND scores IS NOT NULL ORDER BY id DESC LIMIT 1").get(c.name) as { scores: string } | undefined;
    return r ? [`${c.name} ${r.scores}`] : [];
  });
  if (scores.length) out.push(`scores: ${scores.join(" | ")}`);
  const critic = ledger.getMeta("critic_scores");
  if (critic) out.push(`critic: ${critic}`);

  const epochs = ledger.db.prepare("SELECT id, ts, label FROM epochs ORDER BY id DESC LIMIT 3").all() as unknown as { id: number; ts: number; label: string }[];
  if (epochs.length) out.push("epochs:", ...epochs.map((e) => `  #${e.id} ${ago(e.ts, now)} ago ${clip(e.label, 70)}`));

  const events = ledger.recentEvents(6).reverse();
  out.push("recent:", ...events.map((e) => `  ${ago(e.ts, now).padStart(4)} ${e.tool ?? e.kind}${e.ok === 0 ? " FAIL" : ""} ${clip(e.summary, 80)}`));
  return out.join("\n");
}
