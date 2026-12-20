import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface MuseHit {
  id: number;
  source: string;
  author: string | null;
  text: string;
  score: number;
}

export interface Passage {
  source: string;
  ts?: number;
  author?: string;
  text: string;
}

const MAX_PASSAGE = 800;
const WINDOW_MS = 5 * 60_000;
const TEXT_EXT = new Set([".txt", ".md", ".markdown", ".json", ".jsonl", ".log"]);

interface Msg {
  ts: number;
  author: string;
  text: string;
}

function pickMessages(value: unknown): Msg[] {
  const list = Array.isArray(value) ? value : Array.isArray((value as { messages?: unknown })?.messages) ? (value as { messages: unknown[] }).messages : [];
  const out: Msg[] = [];
  for (const m of list as Record<string, unknown>[]) {
    if (!m || typeof m !== "object") continue;
    const text = [m.content, m.text, m.body, m.message].find((v) => typeof v === "string" && v.trim()) as string | undefined;
    if (!text) continue;
    const a = m.author as Record<string, unknown> | string | undefined;
    const author = typeof a === "string" ? a : String(a?.nickname ?? a?.name ?? m.from ?? m.sender ?? "?");
    const when = Date.parse(String(m.timestamp ?? m.ts ?? m.date ?? m.time ?? ""));
    out.push({ ts: Number.isNaN(when) ? 0 : when, author, text: text.trim() });
  }
  return out;
}

/** Chat messages become passages: neighbours in time are kept together so a thought is not cut in half. */
function groupMessages(source: string, msgs: Msg[]): Passage[] {
  const out: Passage[] = [];
  let cur: Msg[] = [];
  const flush = (): void => {
    if (!cur.length) return;
    out.push({ source, ...(cur[0]!.ts ? { ts: cur[0]!.ts } : {}), author: [...new Set(cur.map((m) => m.author))].join(", "), text: cur.map((m) => `${m.author}: ${m.text}`).join("\n") });
    cur = [];
  };
  for (const m of msgs) {
    const size = cur.reduce((n, c) => n + c.text.length + c.author.length + 3, 0);
    const last = cur[cur.length - 1];
    if (last && (m.ts - last.ts > WINDOW_MS || size + m.text.length > MAX_PASSAGE)) flush();
    cur.push(m);
  }
  flush();
  return out;
}

function groupParagraphs(source: string, text: string): Passage[] {
  const out: Passage[] = [];
  let cur = "";
  for (const para of text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)) {
    if (cur && cur.length + para.length > MAX_PASSAGE) {
      out.push({ source, text: cur });
      cur = "";
    }
    cur = cur ? `${cur}\n\n${para}` : para;
    while (cur.length > MAX_PASSAGE * 1.5) {
      out.push({ source, text: cur.slice(0, MAX_PASSAGE) });
      cur = cur.slice(MAX_PASSAGE);
    }
  }
  if (cur) out.push({ source, text: cur });
  return out;
}

export function parseCorpusFile(file: string, raw: string): Passage[] {
  const ext = extname(file).toLowerCase();
  if (ext === ".json") {
    try {
      const msgs = pickMessages(JSON.parse(raw));
      if (msgs.length) return groupMessages(file, msgs);
    } catch {
      /* fall through to plain text */
    }
  }
  if (ext === ".jsonl") {
    const parsed = raw.split("\n").flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
    const msgs = pickMessages(parsed);
    if (msgs.length) return groupMessages(file, msgs);
  }
  return groupParagraphs(file, raw);
}

export class Muse {
  readonly db: DatabaseSync;

  constructor(readonly path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS muse (id INTEGER PRIMARY KEY, source TEXT NOT NULL, ts INTEGER, author TEXT, text TEXT NOT NULL, hash TEXT NOT NULL UNIQUE);
      CREATE VIRTUAL TABLE IF NOT EXISTS muse_fts USING fts5(text, tokenize = 'porter unicode61');
    `);
  }

  close(): void {
    this.db.close();
  }

  add(passages: Passage[]): number {
    const ins = this.db.prepare("INSERT OR IGNORE INTO muse(source, ts, author, text, hash) VALUES (?,?,?,?,?)");
    const fts = this.db.prepare("INSERT INTO muse_fts(rowid, text) VALUES (?, ?)");
    let added = 0;
    for (const p of passages) {
      const hash = createHash("sha256").update(p.text).digest("hex");
      const r = ins.run(p.source, p.ts ?? null, p.author ?? null, p.text, hash);
      if (Number(r.changes)) {
        fts.run(Number(r.lastInsertRowid), p.text);
        added++;
      }
    }
    return added;
  }

  ingestPath(path: string): { files: number; added: number } {
    let files = 0;
    let added = 0;
    const visit = (p: string): void => {
      const st = statSync(p);
      if (st.isDirectory()) {
        for (const e of readdirSync(p).sort()) if (!e.startsWith(".")) visit(join(p, e));
      } else if (TEXT_EXT.has(extname(p).toLowerCase())) {
        files++;
        added += this.add(parseCorpusFile(p, readFileSync(p, "utf8")));
      }
    };
    visit(path);
    return { files, added };
  }

  /** A human answered an agent's question: that is the most privileged taste signal there is. */
  addAnswer(question: string, answer: string): number {
    return this.add([{ source: "human-answer", ts: Date.now(), author: "human", text: `Q: ${question}\nA: ${answer}` }]);
  }

  search(query: string, limit = 8): MuseHit[] {
    const terms = (query.match(/[\p{L}\p{N}]{2,}/gu) ?? []).slice(0, 12);
    if (!terms.length) return [];
    const match = terms.map((t) => `"${t}"*`).join(" OR ");
    return this.db
      .prepare("SELECT m.id, m.source, m.author, m.text, bm25(muse_fts) AS score FROM muse_fts JOIN muse m ON m.id = muse_fts.rowid WHERE muse_fts MATCH ? ORDER BY score LIMIT ?")
      .all(match, limit) as unknown as MuseHit[];
  }

  exists(ids: number[]): boolean {
    const q = this.db.prepare("SELECT 1 FROM muse WHERE id = ?");
    return ids.every((i) => Number.isInteger(i) && q.get(i) !== undefined);
  }

  count(): number {
    return Number((this.db.prepare("SELECT COUNT(*) n FROM muse").get() as { n: number }).n);
  }

  /** Changes when content changes; used to decide when the sealed copy needs rebuilding. */
  fingerprint(): string {
    const r = this.db.prepare("SELECT COUNT(*) n, COALESCE(MAX(id),0) m, COALESCE(SUM(LENGTH(text)),0) s FROM muse").get() as { n: number; m: number; s: number };
    return `${r.n}:${r.m}:${r.s}`;
  }

  snapshotTo(file: string): void {
    mkdirSync(dirname(file), { recursive: true });
    this.db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
  }
}

export function formatHits(hits: MuseHit[], maxChars = 700): string {
  if (!hits.length) return "no matches. Try other words, or ask the human (reach action=ask).";
  return hits.map((h) => `[muse #${h.id}] (${h.source.split("/").pop()}${h.author ? `, ${h.author}` : ""})\n${h.text.length > maxChars ? `${h.text.slice(0, maxChars)}…` : h.text}`).join("\n\n");
}
