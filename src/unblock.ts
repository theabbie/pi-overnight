import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Ledger } from "./ledger.js";

const run = promisify(execFile);

/** Collapses an error to its shape, so the same failure on a different file, line or id matches itself. */
export function fingerprint(text: string): string {
  const clean = text.replace(/\x1b\[[0-9;]*m/g, "");
  const lines = clean.split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /error|exception|failed|not found|cannot|unable|denied|invalid|undefined|no such/i.test(l)) ?? lines[0] ?? "";
  return line
    .toLowerCase()
    .replace(/0x[0-9a-f]+|\b[0-9a-f]{7,}\b/g, "<h>")
    .replace(/(?:\/|\.\/|~\/)[^\s'"):]+/g, "<p>")
    .replace(/\b\d+(?:\.\d+)*\b/g, "<n>")
    .replace(/(["'`]).{1,60}?\1/g, "<s>")
    .replace(/\s+/g, " ")
    .slice(0, 160);
}

export function addDeadEnd(ledger: Ledger, errorOrTopic: string, tried: string, outcome: string): number {
  const r = ledger.db.prepare("INSERT INTO dead_ends(ts, fingerprint, tried, outcome) VALUES (?,?,?,?)").run(Date.now(), fingerprint(errorOrTopic), tried, outcome);
  return Number(r.lastInsertRowid);
}

/** What the ledger already knows about this failure: dead ends and recipes that name its fingerprint. */
export function hintsFor(ledger: Ledger, text: string): string[] {
  const fp = fingerprint(text);
  if (!fp) return [];
  const hints: string[] = [];
  for (const d of ledger.db.prepare("SELECT tried, outcome FROM dead_ends WHERE fingerprint = ? ORDER BY id DESC LIMIT 3").all(fp) as unknown as { tried: string; outcome: string }[]) {
    hints.push(`dead end already explored: tried "${d.tried.slice(0, 160)}" -> ${d.outcome.slice(0, 160)}`);
  }
  for (const r of ledger.db.prepare("SELECT name, description FROM capabilities WHERE slot = 'recipe' AND fingerprint = ?").all(fp) as unknown as { name: string; description: string }[]) {
    hints.push(`known fix: run cap name=${r.name} (${r.description.slice(0, 160)})`);
  }
  return hints;
}

/** Counts how often failures of the same shape recently happened. */
export function repeatCount(ledger: Ledger, fp: string, window = 40): number {
  const rows = ledger.db.prepare("SELECT summary FROM events WHERE kind = 'tool' AND ok = 0 ORDER BY id DESC LIMIT ?").all(window) as unknown as { summary: string }[];
  return rows.filter((r) => fingerprint(r.summary.split("->").slice(1).join("->") || r.summary) === fp).length;
}

export interface EnvProbe {
  tools: Record<string, string | null>;
  envNames: string[];
  node: string;
  platform: string;
  network: boolean;
}

/** What actually works on this machine, discovered by trying. Secret values are never read, only whether they exist. */
export async function probeEnvironment(extraTools: string[] = []): Promise<EnvProbe> {
  const tools: Record<string, string | null> = {};
  for (const t of new Set(["git", "gh", "node", "npm", "python3", "curl", "rg", "jq", "docker", ...extraTools])) {
    try {
      const { stdout } = await run(t, ["--version"], { timeout: 5000 });
      tools[t] = stdout.split("\n")[0]?.trim().slice(0, 80) ?? "";
    } catch {
      tools[t] = null;
    }
  }
  let network = false;
  try {
    network = (await fetch("https://registry.npmjs.org/", { method: "HEAD", signal: AbortSignal.timeout(4000) })).status < 500;
  } catch {
    network = false;
  }
  return {
    tools,
    envNames: Object.keys(process.env)
      .filter((k) => /KEY|TOKEN|SECRET|PASS|_URL$/i.test(k) && !/^(CLAUDE_|VSCODE_|GIT_ASKPASS|SSH_AUTH|npm_)/.test(k))
      .sort()
      .slice(0, 40),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    network,
  };
}
