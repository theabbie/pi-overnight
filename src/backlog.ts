import type { Ledger } from "./ledger.js";

export type Origin = "muse" | "model" | "human" | "defect" | "blind";

export interface BacklogRow {
  id: number;
  ts: number;
  title: string;
  acceptance: string;
  origin: Origin;
  muse_ids: string;
  generic_version: string | null;
  difference: string | null;
  impact: number;
  effort: number;
  status: "proposed" | "active" | "done" | "dropped";
  done_ts: number | null;
}

export interface NewItem {
  title: string;
  acceptance: string;
  origin: Origin;
  museIds?: number[];
  genericVersion?: string;
  difference?: string;
  impact?: number;
  effort?: number;
}

export interface BacklogRules {
  museExists: (ids: number[]) => boolean;
  /** Maximum share of model-originated items once there are enough to judge. Default 0.3. */
  modelShare?: number;
}

const clamp = (n: number | undefined, d: number): number => Math.min(5, Math.max(1, Math.round(n ?? d)));

/**
 * Taste comes from the muse. Items the model invents on its own must say what the generic
 * version would be and how this differs from it, and they are capped as a share of the backlog.
 */
export function addItem(ledger: Ledger, item: NewItem, rules: BacklogRules): number {
  if (item.title.trim().length < 3) throw new Error("title is too short");
  if (item.acceptance.trim().length < 10) throw new Error("write the acceptance check first: how will you know this worked? (10+ chars)");
  if (item.origin === "muse") {
    if (!item.museIds?.length) throw new Error("origin=muse needs museIds: cite the snippets that inspired it");
    if (!rules.museExists(item.museIds)) throw new Error("one or more museIds do not exist; query the muse and cite real snippets");
  }
  if (item.origin === "model") {
    if ((item.genericVersion?.trim().length ?? 0) < 15 || (item.difference?.trim().length ?? 0) < 15) {
      throw new Error("origin=model needs genericVersion (what an average version of this looks like) and difference (how yours is not that), 15+ chars each");
    }
    const counts = ledger.db.prepare("SELECT origin, COUNT(*) n FROM backlog WHERE status != 'dropped' GROUP BY origin").all() as unknown as { origin: string; n: number }[];
    const total = counts.reduce((t, c) => t + Number(c.n), 0);
    const model = Number(counts.find((c) => c.origin === "model")?.n ?? 0);
    const cap = rules.modelShare ?? 0.3;
    if (total >= 4 && (model + 1) / (total + 1) > cap) {
      throw new Error(`model-originated items are capped at ${Math.round(cap * 100)}% of the backlog. Query the muse for inspiration, or ask the human, instead of inventing.`);
    }
  }
  const r = ledger.db
    .prepare("INSERT INTO backlog(ts, title, acceptance, origin, muse_ids, generic_version, difference, impact, effort) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(Date.now(), item.title.trim(), item.acceptance.trim(), item.origin, JSON.stringify(item.museIds ?? []), item.genericVersion ?? null, item.difference ?? null, clamp(item.impact, 3), clamp(item.effort, 3));
  return Number(r.lastInsertRowid);
}

export interface NextItem {
  kind: "blind-spot" | "defect" | "backlog" | "active";
  id: number;
  title: string;
  why: string;
}

/** Ordered by what the harness believes matters most: unfinished work, blind spots, serious defects, then ranked ideas. */
export function nextItems(ledger: Ledger, limit = 5): NextItem[] {
  const out: NextItem[] = [];
  for (const r of ledger.db.prepare("SELECT id, title FROM backlog WHERE status = 'active'").all() as unknown as { id: number; title: string }[]) {
    out.push({ kind: "active", id: r.id, title: r.title, why: "already in progress" });
  }
  for (const f of ledger.db.prepare("SELECT id, text, resolution FROM feedback WHERE status = 'blind' ORDER BY id").all() as unknown as { id: number; text: string; resolution: string | null }[]) {
    out.push({ kind: "blind-spot", id: f.id, title: `build a sense that catches: ${f.text.slice(0, 100)}`, why: f.resolution ?? "no sense could have caught this" });
  }
  for (const d of ledger.db.prepare("SELECT id, text, severity, source FROM defects WHERE status = 'open' AND severity >= 4 ORDER BY severity DESC, id").all() as unknown as { id: number; text: string; severity: number; source: string }[]) {
    out.push({ kind: "defect", id: d.id, title: d.text.slice(0, 120), why: `severity ${d.severity} from ${d.source}` });
  }
  for (const b of ledger.db.prepare("SELECT id, title, impact, effort, origin FROM backlog WHERE status = 'proposed' ORDER BY CAST(impact AS REAL) / effort DESC, id").all() as unknown as { id: number; title: string; impact: number; effort: number; origin: string }[]) {
    out.push({ kind: "backlog", id: b.id, title: b.title, why: `impact ${b.impact}/effort ${b.effort}, origin ${b.origin}` });
  }
  return out.slice(0, limit);
}

export function startItem(ledger: Ledger, id: number): void {
  const active = ledger.db.prepare("SELECT id FROM backlog WHERE status = 'active' AND id != ?").get(id) as { id: number } | undefined;
  if (active) throw new Error(`item #${active.id} is still active; finish or drop it first`);
  const r = ledger.db.prepare("UPDATE backlog SET status = 'active' WHERE id = ? AND status = 'proposed'").run(id);
  if (!Number(r.changes)) throw new Error(`item #${id} is not proposed`);
}

export function finishItem(ledger: Ledger, id: number, status: "done" | "dropped"): void {
  const r = ledger.db.prepare("UPDATE backlog SET status = ?, done_ts = ? WHERE id = ? AND status IN ('active','proposed')").run(status, Date.now(), id);
  if (!Number(r.changes)) throw new Error(`item #${id} is not open`);
}

export function getItem(ledger: Ledger, id: number): BacklogRow | undefined {
  return ledger.db.prepare("SELECT * FROM backlog WHERE id = ?").get(id) as unknown as BacklogRow | undefined;
}

export function addDefects(ledger: Ledger, source: string, defects: { text: string; severity?: number }[]): number[] {
  const ins = ledger.db.prepare("INSERT INTO defects(ts, source, text, severity) VALUES (?,?,?,?)");
  return defects.map((d) => Number(ins.run(Date.now(), source, d.text.slice(0, 600), clamp(d.severity, 3)).lastInsertRowid));
}

export function openDebt(ledger: Ledger): { feedback: number; blind: number; defects: number; severe: number } {
  const n = (sql: string): number => Number((ledger.db.prepare(sql).get() as { n: number }).n);
  return {
    feedback: n("SELECT COUNT(*) n FROM feedback WHERE status = 'open'"),
    blind: n("SELECT COUNT(*) n FROM feedback WHERE status = 'blind'"),
    defects: n("SELECT COUNT(*) n FROM defects WHERE status = 'open'"),
    severe: n("SELECT COUNT(*) n FROM defects WHERE status = 'open' AND severity >= 4"),
  };
}
