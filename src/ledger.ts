import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface EventRow {
  id: number;
  ts: number;
  session: string;
  kind: string;
  tool: string | null;
  ok: number | null;
  summary: string;
}

export interface FeedbackRow {
  id: number;
  ts: number;
  session: string;
  text: string;
  status: "open" | "resolved" | "blind";
  resolution: string | null;
}

export interface IncidentRow {
  id: number;
  ts: number;
  claim: string;
  truth: string;
  cause: string;
  fix: string;
  invariant: string | null;
}

export interface HandoffRow {
  id: number;
  ts: number;
  session: string;
  task: string;
  state: string;
  next: string;
  avoid: string;
}

export interface MessageRow {
  id: number;
  ts: number;
  channel: string;
  kind: string;
  text: string;
  ref: string | null;
  status: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, session TEXT NOT NULL, kind TEXT NOT NULL,
  tool TEXT, ok INTEGER, summary TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS events_session ON events(session, id);
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, session TEXT NOT NULL, text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open', resolution TEXT
);
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, claim TEXT NOT NULL, truth TEXT NOT NULL,
  cause TEXT NOT NULL, fix TEXT NOT NULL, invariant TEXT
);
CREATE TABLE IF NOT EXISTS handoffs (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, session TEXT NOT NULL, task TEXT NOT NULL,
  state TEXT NOT NULL, next TEXT NOT NULL, avoid TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS capabilities (
  name TEXT PRIMARY KEY, slot TEXT NOT NULL, argv TEXT NOT NULL, files TEXT NOT NULL, hashes TEXT NOT NULL,
  timeout_sec INTEGER NOT NULL, description TEXT NOT NULL, lower_is_better TEXT NOT NULL DEFAULT '[]',
  feedback_id INTEGER, fingerprint TEXT, status TEXT NOT NULL DEFAULT 'installed', amend_reason TEXT, ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, capability TEXT NOT NULL, slot TEXT NOT NULL, ok INTEGER NOT NULL,
  exit_code INTEGER, mutation_seq INTEGER NOT NULL, evidence TEXT, summary TEXT NOT NULL DEFAULT '',
  scores TEXT, artifacts TEXT, tampered INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS runs_cap ON runs(capability, id);
CREATE TABLE IF NOT EXISTS backlog (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, title TEXT NOT NULL, acceptance TEXT NOT NULL, origin TEXT NOT NULL,
  muse_ids TEXT NOT NULL DEFAULT '[]', generic_version TEXT, difference TEXT, impact INTEGER NOT NULL DEFAULT 3,
  effort INTEGER NOT NULL DEFAULT 3, status TEXT NOT NULL DEFAULT 'proposed', done_ts INTEGER
);
CREATE TABLE IF NOT EXISTS defects (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, source TEXT NOT NULL, text TEXT NOT NULL,
  severity INTEGER NOT NULL DEFAULT 3, status TEXT NOT NULL DEFAULT 'open'
);
CREATE TABLE IF NOT EXISTS workers (
  id TEXT PRIMARY KEY, ts INTEGER NOT NULL, role TEXT NOT NULL, task TEXT NOT NULL, status TEXT NOT NULL,
  lease_until INTEGER NOT NULL, pid INTEGER, finished INTEGER
);
CREATE TABLE IF NOT EXISTS worker_results (worker TEXT PRIMARY KEY, ts INTEGER NOT NULL, summary TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS dead_ends (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, fingerprint TEXT NOT NULL, tried TEXT NOT NULL, outcome TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS epochs (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, label TEXT NOT NULL, ref TEXT, scores TEXT, artifacts TEXT, backlog_id INTEGER);
-- inbound: anything a human or channel sent that the agent has not yet seen
CREATE TABLE IF NOT EXISTS inbox (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, channel TEXT NOT NULL, text TEXT NOT NULL,
  reply_to INTEGER, delivered_at INTEGER
);
-- outbound: notify = fire and forget, ask = a question awaiting an answer in inbox.reply_to
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, channel TEXT NOT NULL, kind TEXT NOT NULL,
  text TEXT NOT NULL, ref TEXT, status TEXT NOT NULL DEFAULT 'pending'
);
`;

export class Ledger {
  readonly db: DatabaseSync;

  constructor(readonly path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  event(session: string, kind: string, summary = "", tool?: string, ok?: boolean): number {
    const r = this.db
      .prepare("INSERT INTO events(ts, session, kind, tool, ok, summary) VALUES (?,?,?,?,?,?)")
      .run(Date.now(), session, kind, tool ?? null, ok === undefined ? null : Number(ok), summary);
    return Number(r.lastInsertRowid);
  }

  recentEvents(limit = 20): EventRow[] {
    return this.db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit) as unknown as EventRow[];
  }

  addFeedback(session: string, text: string): number {
    const r = this.db.prepare("INSERT INTO feedback(ts, session, text) VALUES (?,?,?)").run(Date.now(), session, text);
    return Number(r.lastInsertRowid);
  }

  openFeedback(): FeedbackRow[] {
    return this.db.prepare("SELECT * FROM feedback WHERE status = 'open' ORDER BY id").all() as unknown as FeedbackRow[];
  }

  resolveFeedback(id: number, status: "resolved" | "blind", resolution: string): boolean {
    const r = this.db
      .prepare("UPDATE feedback SET status = ?, resolution = ? WHERE id = ? AND status = 'open'")
      .run(status, resolution, id);
    return Number(r.changes) > 0;
  }

  addIncident(i: Omit<IncidentRow, "id" | "ts">): number {
    const r = this.db
      .prepare("INSERT INTO incidents(ts, claim, truth, cause, fix, invariant) VALUES (?,?,?,?,?,?)")
      .run(Date.now(), i.claim, i.truth, i.cause, i.fix, i.invariant);
    return Number(r.lastInsertRowid);
  }

  receive(channel: string, text: string, replyTo?: number): number {
    const r = this.db
      .prepare("INSERT INTO inbox(ts, channel, text, reply_to) VALUES (?,?,?,?)")
      .run(Date.now(), channel, text, replyTo ?? null);
    return Number(r.lastInsertRowid);
  }

  takeInbox(): { id: number; channel: string; text: string; reply_to: number | null }[] {
    const rows = this.db.prepare("SELECT id, channel, text, reply_to FROM inbox WHERE delivered_at IS NULL ORDER BY id").all() as unknown as {
      id: number;
      channel: string;
      text: string;
      reply_to: number | null;
    }[];
    const mark = this.db.prepare("UPDATE inbox SET delivered_at = ? WHERE id = ?");
    for (const row of rows) mark.run(Date.now(), row.id);
    return rows;
  }

  enqueue(channel: string, kind: "notify" | "ask", text: string): number {
    const r = this.db.prepare("INSERT INTO outbox(ts, channel, kind, text) VALUES (?,?,?,?)").run(Date.now(), channel, kind, text);
    return Number(r.lastInsertRowid);
  }

  pendingOutbox(channel: string): MessageRow[] {
    return this.db
      .prepare("SELECT * FROM outbox WHERE channel = ? AND status = 'pending' ORDER BY id")
      .all(channel) as unknown as MessageRow[];
  }

  markSent(id: number, ref: string): void {
    this.db.prepare("UPDATE outbox SET status = 'sent', ref = ? WHERE id = ?").run(ref, id);
  }

  addHandoff(session: string, h: Omit<HandoffRow, "id" | "ts" | "session">): number {
    const r = this.db
      .prepare("INSERT INTO handoffs(ts, session, task, state, next, avoid) VALUES (?,?,?,?,?,?)")
      .run(Date.now(), session, h.task, h.state, h.next, h.avoid);
    return Number(r.lastInsertRowid);
  }

  lastHandoff(): HandoffRow | undefined {
    return this.db.prepare("SELECT * FROM handoffs ORDER BY id DESC LIMIT 1").get() as unknown as HandoffRow | undefined;
  }

  recentIncidents(limit = 3): IncidentRow[] {
    return this.db.prepare("SELECT * FROM incidents ORDER BY id DESC LIMIT ?").all(limit) as unknown as IncidentRow[];
  }

  /** True when other sessions already did work, i.e. this is a continuation rather than a first start. */
  hasPriorWork(currentSession: string): boolean {
    const row = this.db.prepare("SELECT COUNT(*) n FROM events WHERE kind = 'human' AND session != ?").get(currentSession) as { n: number };
    return Number(row.n) > 0;
  }

  getMeta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /** Changes whenever anything worth replicating changes. Meta writes deliberately do not count. */
  revision(): number {
    const n = (sql: string): number => Number((this.db.prepare(sql).get() as { n: number }).n);
    return (
      n("SELECT COALESCE(MAX(id),0) n FROM events") +
      n("SELECT COALESCE(MAX(id),0) n FROM feedback") +
      n("SELECT COUNT(*) n FROM feedback WHERE status != 'open'") +
      n("SELECT COALESCE(MAX(id),0) n FROM incidents") +
      n("SELECT COALESCE(MAX(id),0) n FROM handoffs") +
      n("SELECT COALESCE(MAX(id),0) n FROM inbox") +
      n("SELECT COUNT(*) n FROM inbox WHERE delivered_at IS NOT NULL") +
      n("SELECT COALESCE(MAX(id),0) n FROM outbox")
    );
  }

  /** What a cold-started agent needs first after a restore. */
  resumeSummary(): { openFeedback: FeedbackRow[]; blindSpots: FeedbackRow[]; recentEvents: EventRow[] } {
    return {
      openFeedback: this.openFeedback(),
      blindSpots: this.db.prepare("SELECT * FROM feedback WHERE status = 'blind' ORDER BY id").all() as unknown as FeedbackRow[],
      recentEvents: this.recentEvents(10).reverse(),
    };
  }

  outboxByRef(channel: string, ref: string): MessageRow | undefined {
    return this.db.prepare("SELECT * FROM outbox WHERE channel = ? AND ref = ?").get(channel, ref) as unknown as MessageRow | undefined;
  }

  counts(): Record<string, number> {
    const n = (sql: string): number => Number((this.db.prepare(sql).get() as { n: number }).n);
    return {
      events: n("SELECT COUNT(*) n FROM events"),
      openFeedback: n("SELECT COUNT(*) n FROM feedback WHERE status = 'open'"),
      blindSpots: n("SELECT COUNT(*) n FROM feedback WHERE status = 'blind'"),
      incidents: n("SELECT COUNT(*) n FROM incidents"),
      inbox: n("SELECT COUNT(*) n FROM inbox WHERE delivered_at IS NULL"),
    };
  }

  /** Consistent single-file copy, safe to seal and replicate while the ledger is live. */
  snapshotTo(file: string): void {
    mkdirSync(dirname(file), { recursive: true });
    this.db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
  }
}
