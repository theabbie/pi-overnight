import { existsSync } from "node:fs";
import { listCapabilities } from "./caps.js";
import type { Config } from "./config.js";
import type { Ledger } from "./ledger.js";
import type { Muse } from "./muse.js";
import type { Paths } from "./paths.js";
import type { EnvProbe } from "./unblock.js";

export interface Item {
  key: string;
  required: boolean;
  ok: boolean;
  /** What is wrong, in one line. */
  why: string;
  /** What the agent does about it. */
  how: string;
}

export interface Charter {
  goal: string;
  rubric: { dimension: string; description: string }[];
  nonGoals?: string[];
}

/** True on a machine that was wiped: sealed state exists in the checkout but nothing has been restored. */
export function restorePending(paths: Paths): boolean {
  return existsSync(paths.sealedLedger) && !existsSync(paths.ledger);
}

export function getCharter(ledger: Ledger): Charter | undefined {
  const raw = ledger.getMeta("charter");
  return raw ? (JSON.parse(raw) as Charter) : undefined;
}

export function getProbe(ledger: Ledger): EnvProbe | undefined {
  const raw = ledger.getMeta("env_probe");
  return raw ? (JSON.parse(raw) as EnvProbe) : undefined;
}

/** Tools that worked on the previous machine and do not work on this one. */
export function missingTools(before: EnvProbe, now: EnvProbe): string[] {
  return Object.entries(before.tools)
    .filter(([name, v]) => v !== null && !now.tools[name])
    .map(([name]) => name);
}

export function declined(ledger: Ledger, item: string): string | undefined {
  return ledger.getMeta(`declined:${item}`);
}

export interface ReadinessInput {
  ledger: Ledger;
  paths: Paths;
  config: Config;
  muse?: Muse | undefined;
  /** Probe of this machine, when already taken this session. */
  currentProbe?: EnvProbe | undefined;
}

/**
 * What the agent must have in place, as code. The human is never expected to know this list:
 * the agent reads it, does what it can itself, and asks the human only for what only a human can give.
 */
export function readiness(i: ReadinessInput): Item[] {
  const { ledger, paths, config } = i;
  const items: Item[] = [];
  const caps = listCapabilities(ledger);
  const has = (slot: string): boolean => caps.some((c) => c.slot === slot && c.status === "installed");
  const lastRep = ledger.getMeta("last_replication");
  const repOk = lastRep ? (JSON.parse(lastRep) as { ok: boolean }).ok : false;

  items.push({
    key: "vault",
    required: true,
    ok: existsSync(paths.keyfile),
    why: "no vault: nothing sensitive can be backed up, and a wiped machine loses everything",
    how: "Tell the user, once, to run `! npx pi-overnight vault init` and pick a passphrase they will remember. Never ask for the passphrase in chat.",
  });
  items.push({
    key: "replication",
    required: true,
    ok: Boolean(config.replicate) && (repOk || !lastRep),
    why: config.replicate ? "the last replication failed" : "replication is not configured: progress would die with this machine",
    how: "Configure it yourself: setup action=configure with {\"replicate\":{\"command\":[...]}}. If this is a GitHub repo, the bundled script is `node <package>/scripts/gh-api-commit.mjs`. Ask the user only if no remote exists.",
  });
  items.push({
    key: "charter",
    required: true,
    ok: getCharter(ledger) !== undefined,
    why: "no charter: there is no goal statement or rubric for critics and scores to use",
    how: "Write it yourself from what the user said (setup action=charter): goal, a rubric of 3-6 dimensions that define 'better', and non-goals. Ask one question only if the goal is ambiguous.",
  });
  items.push({
    key: "preflight",
    required: true,
    ok: getProbe(ledger) !== undefined,
    why: "the environment has not been probed: you would discover quirks by failing",
    how: "Run setup action=preflight. It records which tools and credentials exist, without reading secret values.",
  });
  items.push({
    key: "verify",
    required: false,
    ok: has("verify"),
    why: "no verify capability: nothing can be called done, and complaints cannot become checks",
    how: "As soon as there is anything to check, define one (cap action=define slot=verify). Prefer a check that can fail visibly.",
  });
  items.push({
    key: "observe",
    required: false,
    ok: has("observe") || declined(ledger, "observe") !== undefined,
    why: "no sense: you cannot see what the user sees, so they become your eyes",
    how: "Build a sense (cap slot=observe): something that produces screenshots, logs or metrics of the running thing. If truly impossible, setup action=decline item=observe with a reason.",
  });
  items.push({
    key: "score",
    required: false,
    ok: has("score") || declined(ledger, "score") !== undefined,
    why: "no score: progress is not measurable, and regressions cannot be blocked",
    how: "Define a score capability printing a JSON object of numbers; the ratchet then blocks regressions.",
  });
  items.push({
    key: "checkpoint",
    required: false,
    ok: has("checkpoint") || Boolean(config.replicate),
    why: "no checkpoint capability: verified milestones are not saved as known-good points",
    how: "Define a checkpoint capability (a commit, a tag, a snapshot) so done work is recoverable.",
  });
  items.push({
    key: "muse",
    required: false,
    ok: (i.muse?.count() ?? 0) > 0 || declined(ledger, "muse") !== undefined,
    why: "no muse: ideas will come from the model's average taste",
    how: "Ask the user once whether they have a private source of taste (a chat export with a friend, notes, references). If yes: setup action=muse_add path=... If no: setup action=decline item=muse.",
  });
  items.push({
    key: "channel",
    required: false,
    ok: Boolean(config.channel) || declined(ledger, "channel") !== undefined,
    why: "no way to reach the user when you are stuck on taste or have something to show",
    how: "Ask the user once whether they want messages somewhere (a messenger). If yes, write a small adapter module and configure it (setup action=configure). If no: setup action=decline item=channel.",
  });
  return items;
}

export function missingRequired(items: Item[]): Item[] {
  return items.filter((i) => i.required && !i.ok);
}

/** The short standing instruction that makes the agent, not the human, responsible for the harness. */
export function ownerBrief(items: Item[], pending: boolean): string {
  const base =
    "pi-overnight: you own the harness. The user's job is the goal and their taste; yours is everything else: backups, checks, senses, scores, ideas, recovery. Do not wait to be asked, and do not make the user learn the tooling. Own your mistakes plainly (incident tool). Never claim done without cap/backlog evidence.";
  if (pending) {
    return `${base}\n\nTHIS MACHINE WAS WIPED. State exists in .overnight/vault but is not restored. Do no project work yet. Tell the user to run \`! npx pi-overnight restore\` (they type their own passphrase; never ask for it in chat). After it succeeds, run setup action=status, then setup action=preflight and cap action=revalidate, and rebuild whatever the probe says is missing using your recipes.`;
  }
  const todo = items.filter((i) => !i.ok);
  if (!todo.length) return base;
  const lines = todo.map((i) => `- [${i.required ? "REQUIRED" : "soon"}] ${i.key}: ${i.why}. ${i.how}`);
  return `${base}\n\nHarness setup you still owe (do it yourself, batch any questions to the user into ONE short message, and never block them on things only you can do):\n${lines.join("\n")}`;
}
