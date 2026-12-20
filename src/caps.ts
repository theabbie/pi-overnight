import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { storeArtifact } from "./artifacts.js";
import type { Ledger } from "./ledger.js";

export const SLOTS = ["verify", "observe", "score", "snapshot", "checkpoint", "rollback", "recipe"] as const;
export type Slot = (typeof SLOTS)[number];

export interface CapabilityDef {
  name: string;
  slot: Slot;
  argv: string[];
  files?: string[];
  timeoutSec?: number;
  description: string;
  lowerIsBetter?: string[];
  /** Marks a verify capability as the automated guard for a human complaint. */
  feedbackId?: number;
  /** For recipes: the error fingerprint this fixes. */
  fingerprint?: string;
  /** Optional known-bad invocation that must exit non-zero, proving the check can fail. */
  failArgv?: string[];
}

export interface CapabilityRow {
  name: string;
  slot: Slot;
  argv: string;
  files: string;
  hashes: string;
  timeout_sec: number;
  description: string;
  lower_is_better: string;
  feedback_id: number | null;
  fingerprint: string | null;
  status: "installed" | "amending";
  amend_reason: string | null;
  ts: number;
}

export interface RunResult {
  id: number;
  name: string;
  slot: Slot;
  ok: boolean;
  exitCode: number | null;
  summary: string;
  evidence: string | undefined;
  scores?: Record<string, number>;
  regressions?: { dim: string; best: number; now: number }[];
  artifacts?: string[];
  tampered?: boolean;
}

const NAME = /^[a-z][a-z0-9_-]{1,40}$/;
const OUT_CAP = 2_000_000;

export interface Exec {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function execCapture(argv: string[], cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv = {}): Promise<Exec> {
  return new Promise((done) => {
    const [cmd, ...args] = argv as [string, ...string[]];
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => (stdout = (stdout + d).slice(-OUT_CAP)));
    child.stderr.on("data", (d: Buffer) => (stderr = (stderr + d).slice(-OUT_CAP)));
    child.on("error", (e) => {
      clearTimeout(timer);
      done({ code: 127, stdout, stderr: `${stderr}${e.message}`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr, timedOut });
    });
  });
}

const sha = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

/** Declared files plus any argv token that is an existing file inside the project: the referee's own code. */
export function lockedFiles(cwd: string, def: Pick<CapabilityDef, "argv" | "files">): string[] {
  const out = new Set<string>();
  for (const token of [...(def.files ?? []), ...def.argv.slice(1)]) {
    const abs = resolve(cwd, token);
    const rel = relative(cwd, abs);
    if (rel.startsWith("..") || isAbsolute(rel)) continue;
    if (existsSync(abs) && statSync(abs).isFile()) out.add(rel);
  }
  const first = def.argv[0];
  if (first && /[\\/]/.test(first)) {
    const abs = resolve(cwd, first);
    if (existsSync(abs) && statSync(abs).isFile()) out.add(relative(cwd, abs));
  }
  return [...out].sort();
}

function hashFiles(cwd: string, files: string[]): Record<string, string> {
  return Object.fromEntries(files.map((f) => [f, sha(readFileSync(resolve(cwd, f)))]));
}

export function getCapability(ledger: Ledger, name: string): CapabilityRow | undefined {
  return ledger.db.prepare("SELECT * FROM capabilities WHERE name = ?").get(name) as unknown as CapabilityRow | undefined;
}

export function listCapabilities(ledger: Ledger, slot?: Slot): CapabilityRow[] {
  const rows = ledger.db.prepare("SELECT * FROM capabilities ORDER BY name").all() as unknown as CapabilityRow[];
  return slot ? rows.filter((r) => r.slot === slot) : rows;
}

export function mutationSeq(ledger: Ledger): number {
  return Number(ledger.getMeta("mutations") ?? 0);
}

export function bumpMutation(ledger: Ledger): void {
  ledger.setMeta("mutations", String(mutationSeq(ledger) + 1));
}

export function parseScores(stdout: string): Record<string, number> | undefined {
  for (const line of stdout.trim().split("\n").reverse()) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const obj = JSON.parse(t) as Record<string, unknown>;
      const entries = Object.entries(obj);
      if (entries.length && entries.every(([, v]) => typeof v === "number" && Number.isFinite(v))) return obj as Record<string, number>;
    } catch {
      /* keep looking */
    }
  }
  return undefined;
}

export function parseArtifacts(stdout: string): string[] {
  return stdout.split("\n").flatMap((l) => (l.startsWith("ARTIFACT:") ? [l.slice(9).trim()] : []));
}

const tail = (s: string, n = 300): string => {
  const t = s.trim();
  return t.length > n ? `…${t.slice(-n)}` : t;
};

export async function defineCapability(ledger: Ledger, cwd: string, def: CapabilityDef): Promise<{ ok: boolean; message: string }> {
  if (!NAME.test(def.name)) return { ok: false, message: "name must match [a-z][a-z0-9_-]{1,40}" };
  if (!SLOTS.includes(def.slot)) return { ok: false, message: `slot must be one of ${SLOTS.join(", ")}` };
  if (!def.argv.length) return { ok: false, message: "argv is empty" };
  const prior = getCapability(ledger, def.name);
  if (prior && prior.status !== "amending") return { ok: false, message: `${def.name} is installed and locked. Call action=amend with a reason first.` };
  if (def.feedbackId !== undefined && def.slot !== "verify") return { ok: false, message: "feedbackId only applies to verify capabilities" };

  const missing = def.argv.slice(1).filter((a) => /\.(mjs|cjs|js|ts|py|sh|lua|luau|rb)$/.test(a) && !existsSync(resolve(cwd, a)));
  if (missing.length) return { ok: false, message: `script not found: ${missing.join(", ")}. A referee that cannot run would look exactly like a failing check.` };

  const timeoutSec = def.timeoutSec ?? 120;
  const t = await execCapture(def.argv, cwd, timeoutSec * 1000);
  const acceptable = def.slot === "verify" ? t.code === 0 || t.code === 1 : t.code === 0;
  if (t.timedOut || !acceptable) {
    return { ok: false, message: `self-test failed (exit ${t.code}${t.timedOut ? ", timed out" : ""}): ${tail(t.stderr || t.stdout)}` };
  }
  if (def.slot === "observe" && !parseArtifacts(t.stdout).length) return { ok: false, message: "observe self-test printed no `ARTIFACT: <path>` lines" };
  if (def.slot === "score" && !parseScores(t.stdout)) return { ok: false, message: "score self-test printed no JSON object of numbers on its last line" };
  if (def.failArgv) {
    const bad = await execCapture(def.failArgv, cwd, timeoutSec * 1000);
    if (bad.code === 0 || bad.timedOut) return { ok: false, message: "failArgv exited 0: the check cannot detect the failure it claims to detect" };
  }

  const files = lockedFiles(cwd, def);
  ledger.db
    .prepare(
      `INSERT INTO capabilities(name, slot, argv, files, hashes, timeout_sec, description, lower_is_better, feedback_id, fingerprint, status, amend_reason, ts)
       VALUES (?,?,?,?,?,?,?,?,?,?, 'installed', NULL, ?)
       ON CONFLICT(name) DO UPDATE SET slot=excluded.slot, argv=excluded.argv, files=excluded.files, hashes=excluded.hashes,
         timeout_sec=excluded.timeout_sec, description=excluded.description, lower_is_better=excluded.lower_is_better,
         feedback_id=excluded.feedback_id, fingerprint=excluded.fingerprint, status='installed', amend_reason=NULL, ts=excluded.ts`,
    )
    .run(def.name, def.slot, JSON.stringify(def.argv), JSON.stringify(files), JSON.stringify(hashFiles(cwd, files)), timeoutSec, def.description, JSON.stringify(def.lowerIsBetter ?? []), def.feedbackId ?? null, def.fingerprint ?? null, Date.now());
  ledger.event("caps", "capability", `${prior ? "reinstalled" : "installed"} ${def.slot}:${def.name} locking ${files.length} file(s)`);
  return { ok: true, message: `${def.name} installed (${def.slot}); locked files: ${files.join(", ") || "none"}` };
}

export function amendCapability(ledger: Ledger, name: string, reason: string): { ok: boolean; message: string } {
  const row = getCapability(ledger, name);
  if (!row) return { ok: false, message: `no capability ${name}` };
  if (reason.trim().length < 15) return { ok: false, message: "give a real reason (15+ chars): changing a referee is logged and reviewed" };
  ledger.db.prepare("UPDATE capabilities SET status = 'amending', amend_reason = ? WHERE name = ?").run(reason, name);
  ledger.event("caps", "capability", `AMEND ${name}: ${reason}`);
  return { ok: true, message: `${name} unlocked for edits. Edit its files, then call action=define again to re-install and re-test it.` };
}

/** True when a project-relative path belongs to an installed (locked) capability. */
export function isLocked(ledger: Ledger, cwd: string, path: string): string | undefined {
  const rel = relative(cwd, resolve(cwd, path));
  for (const row of listCapabilities(ledger)) {
    if (row.status === "amending") continue;
    if ((JSON.parse(row.files) as string[]).includes(rel)) return row.name;
  }
  return undefined;
}

function tampered(cwd: string, row: CapabilityRow): string | undefined {
  const hashes = JSON.parse(row.hashes) as Record<string, string>;
  for (const [file, want] of Object.entries(hashes)) {
    const abs = resolve(cwd, file);
    if (!existsSync(abs) || sha(readFileSync(abs)) !== want) return file;
  }
  return undefined;
}

function floorStart(ledger: Ledger, name: string): number {
  return Number(ledger.getMeta(`floor:${name}`) ?? 0);
}

export function bestScores(ledger: Ledger, row: CapabilityRow): Record<string, number> {
  const lower = new Set(JSON.parse(row.lower_is_better) as string[]);
  const rows = ledger.db
    .prepare("SELECT scores FROM runs WHERE capability = ? AND ok = 1 AND scores IS NOT NULL AND id > ?")
    .all(row.name, floorStart(ledger, row.name)) as unknown as { scores: string }[];
  const best: Record<string, number> = {};
  for (const r of rows) {
    for (const [dim, v] of Object.entries(JSON.parse(r.scores) as Record<string, number>)) {
      const cur = best[dim];
      best[dim] = cur === undefined ? v : lower.has(dim) ? Math.min(cur, v) : Math.max(cur, v);
    }
  }
  return best;
}

/** Deliberately lower the floor. Logged with a reason; prior runs stop counting toward "best". */
export function rebaseFloor(ledger: Ledger, name: string, reason: string): { ok: boolean; message: string } {
  if (!getCapability(ledger, name)) return { ok: false, message: `no capability ${name}` };
  if (reason.trim().length < 15) return { ok: false, message: "give a real reason (15+ chars)" };
  const last = Number((ledger.db.prepare("SELECT COALESCE(MAX(id),0) n FROM runs").get() as { n: number }).n);
  ledger.setMeta(`floor:${name}`, String(last));
  ledger.event("caps", "capability", `REBASE floor of ${name}: ${reason}`);
  return { ok: true, message: `floor of ${name} reset; the next run sets the new baseline` };
}

export async function runCapability(ledger: Ledger, cwd: string, name: string, tolerance = 0): Promise<RunResult> {
  const row = getCapability(ledger, name);
  const seq = mutationSeq(ledger);
  const record = (r: Omit<RunResult, "id" | "name" | "slot">, slot: Slot): RunResult => {
    const info = ledger.db
      .prepare("INSERT INTO runs(ts, capability, slot, ok, exit_code, mutation_seq, evidence, summary, scores, artifacts, tampered) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(Date.now(), name, slot, Number(r.ok), r.exitCode, seq, r.evidence ?? null, r.summary, r.scores ? JSON.stringify(r.scores) : null, r.artifacts ? JSON.stringify(r.artifacts) : null, Number(Boolean(r.tampered)));
    return { id: Number(info.lastInsertRowid), name, slot, ...r };
  };
  if (!row) return { id: 0, name, slot: "verify", ok: false, exitCode: null, summary: `no capability named ${name}`, evidence: undefined };

  const bad = row.status === "amending" ? undefined : tampered(cwd, row);
  if (bad) {
    return record({ ok: false, exitCode: null, summary: `REFEREE TAMPERED: ${bad} changed since install. Revert it, or call action=amend with a reason, then re-define.`, evidence: undefined, tampered: true }, row.slot);
  }
  const x = await execCapture(JSON.parse(row.argv) as string[], cwd, row.timeout_sec * 1000);
  const evidence = storeArtifact(`${cwd}/.overnight/artifacts`, `$ ${row.argv}\nexit ${x.code}${x.timedOut ? " (timed out)" : ""}\n--- stdout\n${x.stdout}\n--- stderr\n${x.stderr}`);
  let ok = x.code === 0 && !x.timedOut;
  const out: Omit<RunResult, "id" | "name" | "slot"> = { ok, exitCode: x.code, summary: tail(x.stdout || x.stderr), evidence };
  if (row.slot === "observe") out.artifacts = parseArtifacts(x.stdout);
  if (row.slot === "score") {
    const scores = parseScores(x.stdout);
    if (!scores) ok = false;
    else {
      out.scores = scores;
      const best = bestScores(ledger, row);
      const lower = new Set(JSON.parse(row.lower_is_better) as string[]);
      const regressions = Object.entries(scores).flatMap(([dim, now]) => {
        const b = best[dim];
        if (b === undefined) return [];
        return (lower.has(dim) ? now > b + tolerance : now < b - tolerance) ? [{ dim, best: b, now }] : [];
      });
      if (regressions.length) {
        out.regressions = regressions;
        ok = false;
        out.summary = `REGRESSION ${regressions.map((r) => `${r.dim}: ${r.now} < best ${r.best}`).join("; ")}`;
      }
    }
    out.ok = ok;
  }
  out.ok = ok;
  return record(out, row.slot);
}

export interface GateResult {
  ok: boolean;
  results: RunResult[];
  problem?: string;
}

/** Every installed verify and score capability, run fresh. This is what "done" means. */
export async function gate(ledger: Ledger, cwd: string, tolerance = 0): Promise<GateResult> {
  const caps = [...listCapabilities(ledger, "verify"), ...listCapabilities(ledger, "score")];
  if (!caps.some((c) => c.slot === "verify")) {
    return { ok: false, results: [], problem: "no verify capability is installed. Define one (cap action=define slot=verify) before claiming anything is done." };
  }
  const results: RunResult[] = [];
  for (const c of caps) results.push(await runCapability(ledger, cwd, c.name, tolerance));
  return { ok: results.every((r) => r.ok), results };
}

export function lastRun(ledger: Ledger, name: string): (RunResult & { mutation_seq: number }) | undefined {
  const r = ledger.db.prepare("SELECT * FROM runs WHERE capability = ? ORDER BY id DESC LIMIT 1").get(name) as unknown as
    | { id: number; capability: string; slot: Slot; ok: number; exit_code: number | null; summary: string; evidence: string | null; mutation_seq: number }
    | undefined;
  return r && { id: r.id, name: r.capability, slot: r.slot, ok: Boolean(r.ok), exitCode: r.exit_code, summary: r.summary, evidence: r.evidence ?? undefined, mutation_seq: r.mutation_seq };
}

/** A complaint is only resolved by a check that once failed and now passes on the current code. */
export function checkProvesFeedback(ledger: Ledger, name: string, feedbackId: number): { ok: boolean; message: string } {
  const cap = getCapability(ledger, name);
  if (!cap) return { ok: false, message: `no capability ${name}` };
  if (cap.slot !== "verify" || cap.feedback_id !== feedbackId) return { ok: false, message: `${name} is not a verify capability defined with feedbackId=${feedbackId}` };
  const failed = ledger.db.prepare("SELECT COUNT(*) n FROM runs WHERE capability = ? AND ok = 0 AND tampered = 0").get(name) as { n: number };
  if (!Number(failed.n)) return { ok: false, message: `${name} has never failed. Run it before the fix to show it detects the problem, then fix, then run it again.` };
  const last = lastRun(ledger, name);
  if (!last?.ok) return { ok: false, message: `${name} does not pass yet` };
  if (last.mutation_seq !== mutationSeq(ledger)) return { ok: false, message: `${name} passed before your latest edits. Run it again.` };
  return { ok: true, message: "proven" };
}
