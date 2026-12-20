import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Ledger } from "./ledger.js";
import type { Paths } from "./paths.js";
import { readKeyfile } from "./secrets.js";
import { open, unlockKeyfile } from "./vault.js";

/** Rebuilds the local ledger from the sealed copy in a fresh checkout. */
export function restoreLedger(paths: Paths, passphrase: string, force = false): ReturnType<Ledger["resumeSummary"]> {
  if (!existsSync(paths.sealedLedger)) throw new Error(`nothing to restore: ${paths.sealedLedger} is missing`);
  if (existsSync(paths.ledger) && !force) throw new Error(`${paths.ledger} exists; pass --force to overwrite`);
  const key = unlockKeyfile(readKeyfile(paths), passphrase);
  mkdirSync(dirname(paths.ledger), { recursive: true });
  writeFileSync(paths.ledger, open(key, readFileSync(paths.sealedLedger)));
  if (existsSync(paths.museSealed)) {
    writeFileSync(paths.muse, open(key, readFileSync(paths.museSealed)));
  }
  const ledger = new Ledger(paths.ledger);
  ledger.setMeta("restored_at", String(Date.now()));
  try {
    return ledger.resumeSummary();
  } finally {
    ledger.close();
  }
}
