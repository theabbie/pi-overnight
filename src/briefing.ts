import type { Ledger } from "./ledger.js";

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Everything a cold agent needs, rendered from the ledger by code and bounded in size. */
export function renderBriefing(ledger: Ledger, maxChars = 7000, now = Date.now()): string {
  const goal = ledger.getMeta("goal");
  const handoff = ledger.lastHandoff();
  const open = ledger.openFeedback();
  const { blindSpots } = ledger.resumeSummary();
  const incidents = ledger.recentIncidents(3);

  const head: string[] = ["# pi-overnight briefing (rendered from the ledger, not summarised by a model)"];
  if (goal) head.push(`## Original goal\n${clip(goal, 1500)}`);
  if (handoff) {
    const mins = Math.round((now - handoff.ts) / 60_000);
    head.push(
      `## Last handoff (${mins} min ago)\nTask: ${handoff.task}\nState: ${handoff.state}\nNext: ${handoff.next}${handoff.avoid ? `\nAvoid: ${handoff.avoid}` : ""}`,
    );
  }
  if (open.length) head.push(`## Open human feedback (verbatim, unresolved)\n${open.map((f) => `- #${f.id}: ${clip(f.text, 400)}`).join("\n")}`);
  if (blindSpots.length)
    head.push(`## Blind spots (nothing could have caught these; building a sense for them is top priority)\n${blindSpots.map((f) => `- #${f.id}: ${clip(f.text, 200)} (${clip(f.resolution ?? "", 200)})`).join("\n")}`);
  if (incidents.length)
    head.push(`## Recent incidents you own\n${incidents.map((i) => `- claimed "${clip(i.claim, 120)}", truth "${clip(i.truth, 120)}", guard: ${clip(i.invariant ?? i.fix, 120)}`).join("\n")}`);
  const tail = "## Rules\nRe-verify anything marked done before building on it. Tool output you no longer see is stored as artifacts (overnight_artifact). Park with overnight_park before context runs out.";

  const fixed = [...head, tail].join("\n\n");
  const events = ledger.recentEvents(40).reverse();
  const lines: string[] = [];
  let used = fixed.length + 40;
  for (const e of events.reverse()) {
    const line = `- ${e.tool ?? e.kind}${e.ok === 0 ? " FAILED" : ""}: ${clip(e.summary, 140)}`;
    if (used + line.length + 1 > maxChars) break;
    lines.unshift(line);
    used += line.length + 1;
  }
  const activity = lines.length ? `## Recent activity (oldest first)\n${lines.join("\n")}` : "";
  return [...head, activity, tail].filter(Boolean).join("\n\n");
}
