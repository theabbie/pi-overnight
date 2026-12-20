#!/usr/bin/env node
// Entry point for `npx pi-overnight`. It exists only to silence Node's one-line "SQLite is an
// experimental feature" notice, which would otherwise print in the middle of a passphrase prompt.
const emit = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const text = typeof warning === "string" ? warning : warning.message;
  if (/SQLite is an experimental feature/.test(text)) return;
  return (emit as (w: unknown, ...r: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

try {
  await import("./cli.js");
} catch (e) {
  // expected failures (wrong passphrase, existing keyfile, missing config) deserve a sentence, not a stack trace
  console.error(`pi-overnight: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
