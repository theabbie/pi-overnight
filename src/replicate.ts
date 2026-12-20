import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import type { ReplicateConfig } from "./config.js";
import type { Ledger } from "./ledger.js";
import type { Paths } from "./paths.js";
import { Muse } from "./muse.js";
import { readKeyfile } from "./secrets.js";
import { seal } from "./vault.js";

const run = promisify(execFile);

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}

/** Seals a consistent ledger snapshot and returns every file that must survive a wipe, relative to cwd. */
export function buildBundle(ledger: Ledger, paths: Paths, cwd: string): string[] {
  sealMuse(ledger, paths);
  const publicKey = readKeyfile(paths).publicKey;
  const tmp = join(paths.root, "snapshot.tmp.db");
  rmSync(tmp, { force: true });
  ledger.snapshotTo(tmp);
  mkdirSync(dirname(paths.sealedLedger), { recursive: true });
  writeFileSync(paths.sealedLedger, seal(publicKey, readFileSync(tmp)));
  rmSync(tmp, { force: true });
  const files = [paths.keyfile, paths.sealedLedger, paths.museSealed, ...walk(paths.secrets), ...walk(paths.transcripts), ...walk(paths.caps), paths.config].filter(existsSync);
  return files.map((f) => relative(cwd, f));
}

/** The corpus is private. It is replicated only sealed, and rebuilt only when its content changed. */
function sealMuse(ledger: Ledger, paths: Paths): void {
  if (!existsSync(paths.muse)) return;
  const muse = new Muse(paths.muse);
  try {
    const fp = muse.fingerprint();
    if (ledger.getMeta("muse_sealed_fp") === fp && existsSync(paths.museSealed)) return;
    const tmp = join(paths.root, "muse.tmp.db");
    rmSync(tmp, { force: true });
    muse.snapshotTo(tmp);
    writeFileSync(paths.museSealed, seal(readKeyfile(paths).publicKey, readFileSync(tmp)));
    rmSync(tmp, { force: true });
    ledger.setMeta("muse_sealed_fp", fp);
  } finally {
    muse.close();
  }
}

export interface ReplicationStatus {
  ts: number;
  ok: boolean;
  revision: number;
  files: number;
  error?: string;
}

export async function replicateOnce(ledger: Ledger, paths: Paths, cwd: string, cfg: ReplicateConfig): Promise<ReplicationStatus> {
  const revision = ledger.revision();
  let status: ReplicationStatus;
  try {
    const files = buildBundle(ledger, paths, cwd);
    const [cmd, ...head] = cfg.command as [string, ...string[]];
    await run(cmd, [...head, ...files], {
      cwd,
      timeout: 180_000,
      env: { ...process.env, PI_OVERNIGHT_MESSAGE: `pi-overnight: replicate rev ${revision}` },
    });
    status = { ts: Date.now(), ok: true, revision, files: files.length };
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    status = { ts: Date.now(), ok: false, revision, files: 0, error: (err.stderr || err.message).slice(0, 500) };
  }
  ledger.setMeta("last_replication", JSON.stringify(status));
  return status;
}

export function lastReplication(ledger: Ledger): ReplicationStatus | undefined {
  const raw = ledger.getMeta("last_replication");
  return raw ? (JSON.parse(raw) as ReplicationStatus) : undefined;
}

/** True when there is something new to replicate and the interval has elapsed. */
export function replicationDue(ledger: Ledger, intervalMs: number, now = Date.now()): boolean {
  const last = lastReplication(ledger);
  if (!last) return true;
  if (!last.ok) return now - last.ts >= Math.min(intervalMs, 60_000);
  return ledger.revision() !== last.revision && now - last.ts >= intervalMs;
}
