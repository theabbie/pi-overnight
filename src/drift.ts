import type { EventRow } from "./ledger.js";
import { fingerprint } from "./unblock.js";

export interface Finding {
  key: string;
  kind: "repeat-call" | "repeat-error" | "edit-thrash" | "no-progress";
  message: string;
}

const pathOf = (summary: string): string | undefined => summary.match(/"(?:path|file_path|file)":"([^"]+)"/)?.[1];

/**
 * Cheap, deterministic signs that the agent is going in circles. Events are oldest first.
 * Each finding names specifics so the steering message is actionable, not a generic nag.
 */
export function detectDrift(events: EventRow[], progressSince?: { turns: number; lastScoreChangeTurn: number }): Finding[] {
  const tools = events.filter((e) => e.kind === "tool");
  const out: Finding[] = [];

  const recent = tools.slice(-12);
  const calls = new Map<string, number>();
  for (const e of recent) {
    const call = `${e.tool}:${e.summary.split("->")[0]}`;
    calls.set(call, (calls.get(call) ?? 0) + 1);
  }
  for (const [call, n] of calls) {
    if (n >= 4) out.push({ key: `call:${call}`, kind: "repeat-call", message: `You have made the identical call ${n} times in the last 12 tool calls (${call.slice(0, 120)}). The result will not change. Change the approach.` });
  }

  const errs = new Map<string, number>();
  for (const e of tools.slice(-30).filter((t) => t.ok === 0)) {
    const fp = fingerprint(e.summary.split("->").slice(1).join("->") || e.summary);
    if (fp) errs.set(fp, (errs.get(fp) ?? 0) + 1);
  }
  for (const [fp, n] of errs) {
    if (n >= 3) out.push({ key: `err:${fp}`, kind: "repeat-error", message: `The same error has occurred ${n} times: "${fp}". Stop retrying variants. Record it (unblock action=dead_end), and delegate a diver (unblock action=dive) to find out what is actually wrong.` });
  }

  const edits = new Map<string, number>();
  for (const e of tools.slice(-30).filter((t) => t.tool === "write" || t.tool === "edit")) {
    const p = pathOf(e.summary);
    if (p) edits.set(p, (edits.get(p) ?? 0) + 1);
  }
  for (const [p, n] of edits) {
    if (n >= 6) out.push({ key: `thrash:${p}`, kind: "edit-thrash", message: `${p} was rewritten ${n} times in the last 30 tool calls. You are thrashing. Re-read the acceptance check, state what is actually wrong, and verify before the next edit.` });
  }

  if (progressSince && progressSince.turns - progressSince.lastScoreChangeTurn >= 25) {
    out.push({ key: "noprogress", kind: "no-progress", message: `No score dimension has improved in ${progressSince.turns - progressSince.lastScoreChangeTurn} turns. Check whether the current task is still the highest-value one (backlog action=next).` });
  }
  return out;
}
