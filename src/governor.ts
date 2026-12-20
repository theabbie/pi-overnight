export type Level = "ok" | "warn" | "park" | "hard";

export interface Thresholds {
  warn: number;
  park: number;
  hard: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = { warn: 0.55, park: 0.7, hard: 0.85 };

const RANK: Record<Level, number> = { ok: 0, warn: 1, park: 2, hard: 3 };

export interface Observation {
  level: Level;
  escalated: boolean;
  /** Tokens plus the headroom a single big turn could add. This, not raw usage, drives the ladder. */
  effective: number;
  burnPerTurn: number;
  turnsLeft: number | undefined;
}

/**
 * Judges context pressure from usage samples. A fixed percentage is not enough: one large tool
 * result can overflow the window in a single step, so projected growth is added before comparing.
 */
export class Governor {
  private last: number | undefined;
  private burn = 0;
  private level: Level = "ok";

  constructor(
    private readonly t: Thresholds = DEFAULT_THRESHOLDS,
    private readonly headroomTokens = 6000,
  ) {}

  current(): Level {
    return this.level;
  }

  observe(tokens: number, window: number): Observation {
    if (this.last !== undefined && tokens < this.last * 0.7) {
      this.level = "ok";
      this.burn = 0;
    } else if (this.last !== undefined && tokens > this.last) {
      const delta = tokens - this.last;
      this.burn = this.burn ? 0.6 * this.burn + 0.4 * delta : delta;
    }
    this.last = tokens;
    // Growth projection is bounded relative to the window: one anomalous jump should escalate to
    // park, not straight to hard, and a fixed token headroom is meaningless on a small window.
    const floor = Math.min(this.headroomTokens, window * 0.08);
    const effective = tokens + Math.min(Math.max(floor, 2 * this.burn), window * 0.15);
    const ratio = effective / window;
    const level: Level = ratio >= this.t.hard ? "hard" : ratio >= this.t.park ? "park" : ratio >= this.t.warn ? "warn" : "ok";
    const escalated = RANK[level] > RANK[this.level];
    if (escalated || RANK[level] < RANK[this.level]) this.level = level;
    return {
      level: this.level,
      escalated,
      effective,
      burnPerTurn: Math.round(this.burn),
      turnsLeft: this.burn > 0 ? Math.max(0, Math.floor((window - tokens) / this.burn)) : undefined,
    };
  }
}

/** Head and tail with a handle in the middle, or undefined when the text is small enough to pass through. */
export function spillText(text: string, cap: number, store: (text: string) => string, head = 6000, tail = 3000): string | undefined {
  if (text.length <= cap) return undefined;
  const id = store(text);
  const lines = text.split("\n").length;
  return `${text.slice(0, head)}\n\n[... ${text.length - head - tail} chars elided; full output is artifact ${id} (${lines} lines). Read it with overnight_artifact {id, offset, limit} or {id, grep} ...]\n\n${text.slice(-tail)}`;
}

interface Block {
  type: string;
  text?: string;
}

export interface Msg {
  role: string;
  content?: unknown;
}

export interface ElideOptions {
  /** Assistant turns whose tool output stays verbatim. */
  keepAssistant: number;
  /** The cutoff moves in steps of this many turns so the prompt prefix stays stable between steps. */
  batch: number;
  minChars: number;
  store: (text: string) => string;
}

const textOf = (content: unknown): string =>
  Array.isArray(content) ? (content as Block[]).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n") : "";

/**
 * Replaces stale, large tool results with a one-line stub pointing at a stored artifact.
 * Lossless (the original is kept) and non-mutating (the input messages are untouched).
 */
export function elideStale<T extends Msg>(messages: T[], o: ElideOptions): { messages: T[]; elided: number } {
  const assistants = messages.reduce((n, m) => n + (m.role === "assistant" ? 1 : 0), 0);
  const cutoffTurn = Math.floor(Math.max(0, assistants - o.keepAssistant) / o.batch) * o.batch;
  if (cutoffTurn === 0) return { messages, elided: 0 };
  let seen = 0;
  let elided = 0;
  const out = messages.map((m) => {
    if (m.role === "assistant") seen++;
    if (seen >= cutoffTurn || m.role !== "toolResult") return m;
    const text = textOf(m.content);
    if (text.length < o.minChars || text.startsWith("[elided")) return m;
    const id = o.store(text);
    const first = text.split("\n").find((l) => l.trim())?.trim().slice(0, 140) ?? "";
    elided++;
    const rest = Array.isArray(m.content) ? (m.content as Block[]).filter((b) => b.type !== "text") : [];
    const stub = `[elided stale tool output, ${text.length} chars, artifact ${id}; first line: ${first}]`;
    return { ...m, content: [{ type: "text", text: stub }, ...rest] };
  });
  return { messages: out, elided };
}
