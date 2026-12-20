import type { Ledger } from "./ledger.js";

export interface RateLimitState {
  /** Epoch ms before which no new model request should be made. */
  until: number;
  /** Consecutive limited responses, drives exponential backoff when the provider gives no hint. */
  consecutive: number;
  status: number;
  note: string;
}

const MAX_BACKOFF_MS = 30 * 60_000;
const MAX_HINTED_MS = 12 * 3_600_000;
const LIMIT_STATUSES = new Set([429, 503, 529]);

/** "30", "Wed, 21 Oct 2026 07:28:00 GMT", "1m30s", "250ms", or an RFC3339 timestamp, as a delay in ms. */
export function parseDelay(value: string, now = Date.now()): number | undefined {
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const dur = [...v.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)];
  if (dur.length && dur.map((m) => m[0]).join("") === v) {
    const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const;
    return Math.round(dur.reduce((t, m) => t + Number(m[1]) * unit[m[2] as keyof typeof unit], 0));
  }
  const when = Date.parse(v);
  return Number.isNaN(when) ? undefined : Math.max(0, when - now);
}

/** The longest delay any header asks for, considering explicit retry-after and exhausted quota windows. */
export function delayFromHeaders(headers: Record<string, string>, now = Date.now()): number | undefined {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const delays: number[] = [];
  const retry = h["retry-after"];
  if (retry) delays.push(parseDelay(retry, now) ?? 0);
  for (const [name, reset] of Object.entries(h)) {
    const m = name.match(/^(anthropic-ratelimit|x-ratelimit)-(.+)-reset(-.+)?$/) ?? name.match(/^x-ratelimit-reset(-.+)?$/);
    if (!m || !reset) continue;
    const remainingName = name.replace("-reset", "-remaining");
    if (h[remainingName] !== undefined && Number(h[remainingName]) > 0) continue;
    const d = parseDelay(reset, now);
    if (d !== undefined) delays.push(d);
  }
  return delays.length ? Math.max(...delays) : undefined;
}

export function isRateLimitText(text: string): boolean {
  return /rate.?limit|too many requests|\b429\b|overloaded|\b529\b|quota|usage limit|capacity/i.test(text);
}

export function rateLimitState(ledger: Ledger): RateLimitState | undefined {
  const raw = ledger.getMeta("ratelimit");
  return raw ? (JSON.parse(raw) as RateLimitState) : undefined;
}

export function rateLimitedUntil(ledger: Ledger): number {
  return rateLimitState(ledger)?.until ?? 0;
}

/**
 * Called for every provider response. A limited response sets a wait; any success clears the streak.
 * With no usable header the wait is exponential with jitter, capped at 30 minutes.
 */
export function recordProviderResponse(
  ledger: Ledger,
  status: number,
  headers: Record<string, string> = {},
  now = Date.now(),
  jitter: () => number = Math.random,
): RateLimitState | undefined {
  const prior = rateLimitState(ledger);
  const hinted = delayFromHeaders(headers, now);
  const limited = LIMIT_STATUSES.has(status) || (hinted !== undefined && hinted > 0);
  if (!limited) {
    if (prior && prior.consecutive > 0) ledger.setMeta("ratelimit", JSON.stringify({ until: 0, consecutive: 0, status, note: "recovered" }));
    return undefined;
  }
  const consecutive = (prior?.consecutive ?? 0) + 1;
  const backoff = Math.min(MAX_BACKOFF_MS, 30_000 * 2 ** (consecutive - 1)) * (0.75 + jitter() * 0.5);
  const wait = hinted !== undefined ? Math.min(MAX_HINTED_MS, hinted) : backoff;
  const next: RateLimitState = {
    until: now + wait,
    consecutive,
    status,
    note: hinted !== undefined ? `provider asked for ${Math.round(hinted / 1000)}s` : `no hint, backoff ${Math.round(wait / 1000)}s`,
  };
  ledger.setMeta("ratelimit", JSON.stringify(next));
  return next;
}

/** For limits seen only as error text (no headers), e.g. an agent run that ended in a quota error. */
export function recordLimitText(ledger: Ledger, text: string, now = Date.now(), jitter: () => number = Math.random): RateLimitState | undefined {
  if (!isRateLimitText(text)) return undefined;
  const hint = text.match(/retry (?:after|in) (\d+(?:\.\d+)?)\s*(ms|s|m|h)?/i);
  const headers: Record<string, string> = {};
  if (hint) headers["retry-after"] = hint[2] && hint[2] !== "s" ? `${hint[1]}${hint[2]}` : String(hint[1]);
  return recordProviderResponse(ledger, 429, headers, now, jitter);
}
