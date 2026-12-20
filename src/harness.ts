import { relative, resolve } from "node:path";
import { isLocked } from "./caps.js";
import { loadConfig, type Config } from "./config.js";
import { Ledger } from "./ledger.js";
import { Muse } from "./muse.js";
import { pathsFor, type Paths } from "./paths.js";
import { Pool } from "./pool.js";
import { missingRequired, readiness, restorePending, type Item } from "./setup.js";

/** Everything one project's harness needs at runtime, in one place, so hooks and tools share state. */
export class Harness {
  readonly paths: Paths;
  private _ledger: Ledger | undefined;
  private _muse: Muse | undefined;
  private _pool: Pool | undefined;
  private inMemory = false;
  /** Set once the agent has been told the machine needs a restore. */
  autoDived = new Set<string>();

  constructor(
    readonly cwd: string,
    readonly extensionPath: string,
    private readonly opts: { poolCommand?: string[] } = {},
  ) {
    this.paths = pathsFor(cwd);
  }

  config(): Config {
    return loadConfig(this.paths);
  }

  pending(): boolean {
    return restorePending(this.paths);
  }

  /**
   * On a wiped machine the real ledger does not exist yet. Creating an empty one would let replication
   * overwrite the good sealed copy, so until `restore` has run, state lives in memory and is never replicated.
   */
  ledger(): Ledger {
    if (this._ledger && this.inMemory && !this.pending()) {
      this._ledger.close();
      this._muse?.close();
      this._ledger = undefined;
      this._muse = undefined;
      this._pool = undefined;
      this.inMemory = false;
    }
    if (!this._ledger) {
      this.inMemory = this.pending();
      this._ledger = new Ledger(this.inMemory ? ":memory:" : this.paths.ledger);
    }
    return this._ledger;
  }

  muse(): Muse {
    this.ledger();
    this._muse ??= new Muse(this.inMemory ? ":memory:" : this.paths.muse);
    return this._muse;
  }

  pool(): Pool {
    const cfg = this.config().workers ?? {};
    this._pool ??= new Pool({
      cwd: this.cwd,
      ledger: this.ledger(),
      ledgerPath: this.paths.ledger,
      extensionPath: this.extensionPath,
      ...(this.opts.poolCommand ? { command: this.opts.poolCommand, tickMs: 25, stallMs: 4000 } : {}),
      ...(cfg.model ? { model: cfg.model } : {}),
      ...(cfg.maxConcurrent ? { maxConcurrent: cfg.maxConcurrent } : {}),
      ...(cfg.stallMs ? { stallMs: cfg.stallMs } : {}),
    });
    return this._pool;
  }

  readiness(): Item[] {
    const l = this.ledger();
    const items = readiness({ ledger: l, paths: this.paths, config: this.config(), muse: this.muse() });
    const missing = JSON.parse(l.getMeta("env_missing") ?? "[]") as string[];
    items.push({
      key: "environment",
      required: true,
      ok: missing.length === 0,
      why: `tools that worked on the previous machine are missing here: ${missing.join(", ")}`,
      how: "Reinstall them yourself using your recipes (cap list, slot recipe) or a diver, then run setup action=preflight again until nothing is missing.",
    });
    return items;
  }

  /** Why a write to `path` must be refused right now, if it must. */
  blockWrite(path: string): string | undefined {
    const l = this.ledger();
    const rel = relative(this.cwd, resolve(this.cwd, path));
    const locked = isLocked(l, this.cwd, path);
    if (locked) return `${rel} belongs to the installed referee "${locked}" and is locked. Changing a check so it passes is not allowed silently. If it is genuinely wrong, call cap action=amend name=${locked} with a reason, then edit, then re-define it.`;
    if (this.config().setupGate === false || rel.startsWith(".overnight")) return undefined;
    if (this.pending()) return "this machine was wiped and the ledger is not restored yet. Have the user run `! npx pi-overnight restore`, then continue.";
    const missing = missingRequired(this.readiness());
    if (!missing.length) return undefined;
    return `harness setup is incomplete, so project edits are paused. You owe: ${missing.map((m) => `${m.key} (${m.how})`).join(" | ")}`;
  }

  close(): void {
    this._ledger?.close();
    this._muse?.close();
    this._ledger = undefined;
    this._muse = undefined;
    this._pool = undefined;
  }
}

