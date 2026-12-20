import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KeyObject } from "node:crypto";
import type { Keyfile } from "./vault.js";
import { open, seal } from "./vault.js";
import type { Paths } from "./paths.js";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function readKeyfile(paths: Paths): Keyfile {
  if (!existsSync(paths.keyfile)) throw new Error("vault not initialised: run `pi-overnight vault init`");
  return JSON.parse(readFileSync(paths.keyfile, "utf8")) as Keyfile;
}

/** One sealed file per secret, so storing needs only the public key (no passphrase on the machine). */
export function putSecret(paths: Paths, name: string, value: string): void {
  if (!NAME.test(name)) throw new Error(`invalid secret name: ${name}`);
  mkdirSync(paths.secrets, { recursive: true });
  writeFileSync(join(paths.secrets, `${name}.sealed`), seal(readKeyfile(paths).publicKey, Buffer.from(value, "utf8")));
}

export function readSecrets(paths: Paths, privateKey: KeyObject): Record<string, string> {
  if (!existsSync(paths.secrets)) return {};
  const out: Record<string, string> = {};
  for (const file of readdirSync(paths.secrets).filter((f) => f.endsWith(".sealed")).sort()) {
    out[file.slice(0, -".sealed".length)] = open(privateKey, readFileSync(join(paths.secrets, file))).toString("utf8");
  }
  return out;
}
