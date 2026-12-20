import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { drainOutbox, routeInbound, type Channel } from "../src/channel.js";
import { Ledger } from "../src/ledger.js";
import { createScrubber } from "../src/scrub.js";
import { mirrorTranscript } from "../src/transcript.js";
import { createKeyfile, open, seal, unlockKeyfile } from "../src/vault.js";

test("scrubber redacts known literals and common token shapes", () => {
  const scrub = createScrubber(["hunter2-hunter2"]);
  assert.equal(scrub("pw hunter2-hunter2 end"), "pw [REDACTED] end");
  assert.match(scrub("token ghp_abcdefghijklmnopqrstuvwxyz0123456789"), /\[REDACTED\]/);
  assert.equal(scrub("ROBLOX_KEY=abcdefghijklmnop"), "ROBLOX_KEY=[REDACTED]");
  assert.equal(scrub("nothing secret here"), "nothing secret here");
});

test("vault: seal with public key only, open needs passphrase", () => {
  const keyfile = createKeyfile("correct horse battery");
  const sealed = seal(keyfile.publicKey, Buffer.from("secret state"));
  assert.ok(!sealed.includes(Buffer.from("secret state")));
  assert.equal(open(unlockKeyfile(keyfile, "correct horse battery"), sealed).toString(), "secret state");
  assert.throws(() => unlockKeyfile(keyfile, "wrong passphrase!"), /wrong passphrase/);
  const tampered = Buffer.from(sealed);
  tampered[tampered.length - 1]! ^= 1;
  assert.throws(() => open(unlockKeyfile(keyfile, "correct horse battery"), tampered));
});

test("ledger: feedback lifecycle, incidents, snapshot", () => {
  const dir = mkdtempSync(join(tmpdir(), "ovn-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const id = ledger.addFeedback("s1", "floor is white");
  assert.equal(ledger.openFeedback().length, 1);
  assert.ok(ledger.resolveFeedback(id, "resolved", "invariant: floor colour"));
  assert.ok(!ledger.resolveFeedback(id, "blind", "again"));
  ledger.addIncident({ claim: "fixed", truth: "still broken", cause: "no check", fix: "added", invariant: null });
  ledger.event("s1", "tool", "x", "bash", true);
  const snap = join(dir, "snap.db");
  ledger.snapshotTo(snap);
  const copy = new Ledger(snap);
  assert.deepEqual(copy.counts(), { events: 1, openFeedback: 0, blindSpots: 0, incidents: 1, inbox: 0 });
});

test("channel: outbox drains, replies are matched to the question", async () => {
  const ledger = new Ledger(":memory:");
  const sent: string[] = [];
  const channel: Channel = {
    name: "fake",
    send: async (text) => (sent.push(text), `ref-${sent.length}`),
    listen: async () => {},
  };
  const q = ledger.enqueue("fake", "ask", "which vibe?");
  assert.equal(await drainOutbox(ledger, channel), 1);
  routeInbound(ledger, channel)("grimy", "ref-1");
  const [reply] = ledger.takeInbox();
  assert.equal(reply?.reply_to, q);
  assert.equal(ledger.takeInbox().length, 0);
});

test("transcript mirror redacts and seals the original", () => {
  const dir = mkdtempSync(join(tmpdir(), "ovn-"));
  const src = join(dir, "s.jsonl");
  writeFileSync(src, '{"t":"API_TOKEN=abcdefghijklmnop"}\n');
  const keyfile = createKeyfile("correct horse battery");
  const dest = mirrorTranscript(src, join(dir, "out"), { scrub: createScrubber([]), sealTo: keyfile.publicKey })!;
  assert.ok(!readFileSync(dest, "utf8").includes("abcdefghijklmnop"));
  const raw = open(unlockKeyfile(keyfile, "correct horse battery"), readFileSync(`${dest}.sealed`)).toString();
  assert.ok(raw.includes("abcdefghijklmnop"));
});

import { existsSync } from "node:fs";
import { loadConfig } from "../src/config.js";
import { pathsFor } from "../src/paths.js";
import { replicateOnce, replicationDue } from "../src/replicate.js";
import { restoreLedger } from "../src/restore.js";
import { putSecret, readSecrets } from "../src/secrets.js";

test("wipe and restore: replicate to a sink, rebuild from a fresh checkout with only the passphrase", async () => {
  const pass = "correct horse battery";
  const cwd = mkdtempSync(join(tmpdir(), "ovn-a-"));
  const sink = mkdtempSync(join(tmpdir(), "ovn-sink-"));
  const paths = pathsFor(cwd);
  const { mkdirSync } = await import("node:fs");
  mkdirSync(paths.vaultDir, { recursive: true });
  writeFileSync(paths.keyfile, JSON.stringify(createKeyfile(pass)));
  putSecret(paths, "API_KEY", "super-secret-value");
  writeFileSync(paths.config, JSON.stringify({ replicate: { command: ["sh", "-c", 'for f in "$@"; do mkdir -p "$0/$(dirname $f)"; cp "$f" "$0/$f"; done', sink] } }));

  const ledger = new Ledger(paths.ledger);
  ledger.addFeedback("s1", "the floor is white");
  ledger.event("s1", "tool", "did a thing", "bash", true);
  assert.ok(replicationDue(ledger, 1000));
  const status = await replicateOnce(ledger, paths, cwd, loadConfig(paths).replicate!);
  assert.ok(status.ok, status.error);
  assert.ok(!replicationDue(ledger, 1000), "nothing new, not due");
  ledger.event("s1", "tool", "more", "bash", true);
  assert.ok(replicationDue(ledger, 0), "new work makes it due");

  // the sink holds only sealed data: the secret and ledger content are not readable there
  const sealedLedger = readFileSync(join(sink, ".overnight/vault/ledger.sealed"));
  assert.ok(!sealedLedger.includes(Buffer.from("the floor is white")));
  assert.ok(!readFileSync(join(sink, ".overnight/vault/secrets/API_KEY.sealed")).includes(Buffer.from("super-secret-value")));
  ledger.close();

  // catastrophe: only the sink contents survive
  const fresh = pathsFor(sink);
  assert.ok(!existsSync(fresh.ledger));
  const summary = restoreLedger(fresh, pass);
  assert.equal(summary.openFeedback[0]?.text, "the floor is white");
  assert.throws(() => restoreLedger(fresh, pass), /exists/);
  assert.throws(() => restoreLedger(fresh, "wrong passphrase!", true), /wrong passphrase/);
  const { unlockKeyfile: unlock } = await import("../src/vault.js");
  const { readKeyfile } = await import("../src/secrets.js");
  assert.deepEqual(readSecrets(fresh, unlock(readKeyfile(fresh), pass)), { API_KEY: "super-secret-value" });
});

test("failed replication is recorded and retried soon", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ovn-f-"));
  const paths = pathsFor(cwd);
  const { mkdirSync } = await import("node:fs");
  mkdirSync(paths.vaultDir, { recursive: true });
  writeFileSync(paths.keyfile, JSON.stringify(createKeyfile("correct horse battery")));
  const ledger = new Ledger(paths.ledger);
  const status = await replicateOnce(ledger, paths, cwd, { command: ["sh", "-c", "echo nope >&2; exit 3"] });
  assert.equal(status.ok, false);
  assert.match(status.error ?? "", /nope/);
  assert.ok(replicationDue(ledger, 600_000, Date.now() + 61_000));
});
