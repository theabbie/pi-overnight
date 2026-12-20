import { join } from "node:path";

export interface Paths {
  root: string;
  ledger: string;
  vaultDir: string;
  keyfile: string;
  transcripts: string;
  sealedLedger: string;
  secrets: string;
  config: string;
  artifacts: string;
  stopFile: string;
  muse: string;
  museSealed: string;
  caps: string;
}

export function pathsFor(cwd: string): Paths {
  const root = join(cwd, ".overnight");
  const vaultDir = join(root, "vault");
  return {
    root,
    ledger: join(root, "ledger.db"),
    vaultDir,
    keyfile: join(vaultDir, "keyfile.json"),
    transcripts: join(root, "transcripts"),
    sealedLedger: join(vaultDir, "ledger.sealed"),
    secrets: join(vaultDir, "secrets"),
    config: join(root, "config.json"),
    artifacts: join(root, "artifacts"),
    stopFile: join(root, "STOP"),
    muse: join(root, "muse.db"),
    museSealed: join(vaultDir, "muse.sealed"),
    caps: join(root, "caps"),
  };
}
