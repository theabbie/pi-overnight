import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ID = /^[a-f0-9]{16}$/;

/** Content-addressed, so storing the same output twice is free and ids are stable. */
export function storeArtifact(dir: string, text: string): string {
  const id = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const file = join(dir, `${id}.txt`);
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, text);
  }
  return id;
}

export interface ReadOptions {
  offset?: number;
  limit?: number;
  grep?: string;
  maxChars?: number;
}

export function readArtifact(dir: string, id: string, opts: ReadOptions = {}): string {
  if (!ID.test(id)) throw new Error(`invalid artifact id: ${id}`);
  const file = join(dir, `${id}.txt`);
  if (!existsSync(file)) throw new Error(`no such artifact: ${id} (artifacts are local and not replicated)`);
  let lines = readFileSync(file, "utf8").split("\n");
  const total = lines.length;
  if (opts.grep) {
    const re = new RegExp(opts.grep, "i");
    lines = lines.map((l, i) => `${i + 1}: ${l}`).filter((l) => re.test(l.slice(l.indexOf(":") + 2)));
  } else {
    const offset = Math.max(0, opts.offset ?? 0);
    lines = lines.slice(offset, offset + (opts.limit ?? 200)).map((l, i) => `${offset + i + 1}: ${l}`);
  }
  const body = lines.join("\n");
  const max = opts.maxChars ?? 16_000;
  return `${body.length > max ? `${body.slice(0, max)}\n[truncated; narrow with offset/limit/grep]` : body}\n[artifact ${id}, ${total} lines total]`;
}

export function readArtifactRaw(dir: string, id: string): string {
  if (!ID.test(id)) throw new Error(`invalid artifact id: ${id}`);
  const file = join(dir, `${id}.txt`);
  if (!existsSync(file)) throw new Error(`no such artifact: ${id} (artifacts are local and not replicated)`);
  return readFileSync(file, "utf8");
}
