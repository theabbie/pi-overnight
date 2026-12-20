#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { loadConfig } from "./config.js";
import { Ledger } from "./ledger.js";
import { replicateOnce } from "./replicate.js";
import { restoreLedger } from "./restore.js";
import { putSecret, readKeyfile, readSecrets } from "./secrets.js";
import { Supervisor } from "./supervisor.js";
import { loadChannel, runChannelLoop } from "./channels.js";
import { Muse } from "./muse.js";
import { reclaimExpired } from "./pool.js";
import { restorePending } from "./setup.js";
import { renderDashboard } from "./watch.js";
import { pathsFor } from "./paths.js";
import { createKeyfile, open, unlockKeyfile, type Keyfile } from "./vault.js";

/** Reads a secret from the terminal, echoing one `*` per character so it is obvious that typing registers. */
async function askHidden(question: string): Promise<string> {
  if (process.env.PI_OVERNIGHT_PASSPHRASE) return process.env.PI_OVERNIGHT_PASSPHRASE;
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    // piped input: read one line, nothing to echo
    return new Promise((resolve) => {
      const rl = createInterface({ input: stdin, terminal: false });
      rl.once("line", (line) => {
        rl.close();
        resolve(line);
      });
    });
  }
  return new Promise((resolve) => {
    process.stderr.write(`${question}(typing is hidden; a * appears for each character) `);
    let buf = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const done = (): void => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
      resolve(buf);
    };
    const onData = (chunk: string): void => {
      for (const c of chunk) {
        if (c === "\r" || c === "\n" || c === "\u0004") return done();
        if (c === "\u0003") {
          stdin.setRawMode(false);
          process.stderr.write("\n");
          process.exit(130);
        }
        if (c === "\u007f" || c === "\b") {
          if (buf.length) {
            buf = buf.slice(0, -1);
            process.stderr.write("\b \b");
          }
        } else if (c >= " ") {
          buf += c;
          process.stderr.write("*");
        }
      }
    };
    stdin.on("data", onData);
  });
}

const [cmd, sub, arg] = process.argv.slice(2);
const paths = pathsFor(process.cwd());

if (cmd === "vault" && sub === "init") {
  if (existsSync(paths.keyfile)) throw new Error(`${paths.keyfile} already exists`);
  const pass = await askHidden("New passphrase (you must remember it; it is never stored): ");
  if (!process.env.PI_OVERNIGHT_PASSPHRASE && pass !== (await askHidden("Repeat passphrase: "))) throw new Error("passphrases differ");
  mkdirSync(paths.vaultDir, { recursive: true });
  writeFileSync(paths.keyfile, JSON.stringify(createKeyfile(pass), null, 2) + "\n");
  console.log(`wrote ${paths.keyfile}. Commit it; it is useless without the passphrase.`);
} else if (cmd === "vault" && sub === "open" && arg) {
  const keyfile: Keyfile = readKeyfile(paths);
  const key = unlockKeyfile(keyfile, await askHidden("Passphrase: "));
  process.stdout.write(open(key, readFileSync(arg)));
} else if (cmd === "secrets" && sub === "set" && arg) {
  putSecret(paths, arg, await askHidden(`Value for ${arg}: `));
  console.log(`sealed ${arg} (write-only; reading it back needs the passphrase)`);
} else if (cmd === "secrets" && (sub === "env" || sub === "list")) {
  const secrets = readSecrets(paths, unlockKeyfile(readKeyfile(paths), await askHidden("Passphrase: ")));
  for (const [name, value] of Object.entries(secrets)) console.log(sub === "list" ? name : `export ${name}='${value.replaceAll("'", "'\\''")}'`);
} else if (cmd === "replicate") {
  const cfg = loadConfig(paths).replicate;
  if (!cfg) throw new Error(`no replicate.command in ${paths.config}`);
  const ledger = new Ledger(paths.ledger);
  const status = await replicateOnce(ledger, paths, process.cwd(), cfg);
  ledger.close();
  console.log(JSON.stringify(status));
  process.exit(status.ok ? 0 : 1);
} else if (cmd === "restore") {
  const summary = restoreLedger(paths, await askHidden("Passphrase: "), process.argv.includes("--force"));
  console.log(`ledger restored to ${paths.ledger}`);
  console.log(JSON.stringify(summary, null, 2));
} else if (cmd === "run") {
  if (restorePending(paths)) {
    console.error("This machine was wiped: sealed state exists but is not restored. Run `npx pi-overnight restore` first; starting now would overwrite it with an empty ledger.");
    process.exit(3);
  }
  const config = loadConfig(paths);
  const cfg = config.supervisor ?? {};
  const kickoff = process.argv.includes("--kickoff") ? process.argv[process.argv.indexOf("--kickoff") + 1] : cfg.kickoff;
  const ledger = new Ledger(paths.ledger);
  reclaimExpired(ledger);
  const ctl = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => ctl.abort());
  rmSync(paths.stopFile, { force: true });
  let channelLoop: Promise<void> | undefined;
  const channelCtl = new AbortController();
  if (config.channel) {
    const muse = new Muse(paths.muse);
    channelLoop = loadChannel(config.channel, process.cwd()).then((ch) => runChannelLoop(ledger, muse, ch, channelCtl.signal)).catch((e: Error) => void ledger.event("channel", "channel", `unavailable: ${e.message}`));
  }
  const reason = await new Supervisor({ cwd: process.cwd(), ledger, stopFile: paths.stopFile, config: { ...cfg, ...(kickoff ? { kickoff } : {}) } }).run(ctl.signal);
  channelCtl.abort();
  await channelLoop;
  ledger.close();
  console.log(`supervisor stopped: ${reason}`);
  process.exit(reason === "restart-storm" ? 1 : 0);
} else if (cmd === "stop") {
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.stopFile, new Date().toISOString());
  console.log(`wrote ${paths.stopFile}; the supervisor stops after aborting the current run`);
} else if (cmd === "muse" && sub === "add" && arg) {
  const muse = new Muse(paths.muse);
  const r = muse.ingestPath(arg);
  console.log(`muse: ${r.files} file(s), ${r.added} new passage(s), ${muse.count()} total (kept local; replicated sealed only)`);
  muse.close();
} else if (cmd === "epochs") {
  const ledger = new Ledger(paths.ledger);
  for (const e of ledger.db.prepare("SELECT id, ts, label, ref, scores FROM epochs ORDER BY id").all() as unknown as { id: number; ts: number; label: string; ref: string | null; scores: string }[]) {
    console.log(`#${e.id} ${new Date(e.ts).toISOString()} ${e.label} ${e.ref ?? ""} ${e.scores}`);
  }
  ledger.close();
} else if (cmd === "watch" || cmd === "status") {
  if (restorePending(paths)) {
    console.log("RESTORE PENDING: run `npx pi-overnight restore`");
    process.exit(0);
  }
  const ledger = new Ledger(paths.ledger);
  const draw = (): string => renderDashboard(ledger, paths, loadConfig(paths));
  if (cmd === "status") console.log(draw());
  else {
    const timer = setInterval(() => process.stdout.write(`\x1b[2J\x1b[H${draw()}\n`), 2000);
    process.on("SIGINT", () => {
      clearInterval(timer);
      ledger.close();
      process.exit(0);
    });
    process.stdout.write(`\x1b[2J\x1b[H${draw()}\n`);
    await new Promise(() => {});
  }
  if (cmd === "status") ledger.close();
} else {
  console.error("usage: pi-overnight vault init | vault open <file> | secrets set <NAME> | secrets env|list | replicate | restore [--force] | run [--kickoff <text>] | stop | muse add <path> | epochs | watch | status");
  process.exit(2);
}
