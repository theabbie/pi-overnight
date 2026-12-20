import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Scrubber } from "./scrub.js";
import { seal } from "./vault.js";

export interface MirrorOptions {
  scrub: Scrubber;
  /** When set, the unredacted original is also sealed so a restore loses nothing. */
  sealTo?: string;
}

function atomicWrite(file: string, data: string | Uint8Array): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, file);
}

/** Copies a Pi session file into the repo, redacted line by line. Returns the destination, or undefined if there is nothing to copy. */
export function mirrorTranscript(sessionFile: string, destDir: string, opts: MirrorOptions): string | undefined {
  if (!existsSync(sessionFile)) return undefined;
  mkdirSync(destDir, { recursive: true });
  const raw = readFileSync(sessionFile, "utf8");
  const dest = join(destDir, basename(sessionFile));
  atomicWrite(dest, opts.scrub(raw));
  if (opts.sealTo) atomicWrite(`${dest}.sealed`, seal(opts.sealTo, Buffer.from(raw, "utf8")));
  return dest;
}
