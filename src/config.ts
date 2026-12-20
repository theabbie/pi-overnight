import { existsSync, readFileSync } from "node:fs";
import type { Paths } from "./paths.js";

export interface ReplicateConfig {
  /** argv of a program that lands the files it is given (a git commit, an upload, anything). */
  command: string[];
  intervalMs?: number;
}

export interface GovernorConfig {
  /** Fractions of the context window, measured against tokens plus projected next-turn growth. */
  warn?: number;
  park?: number;
  hard?: number;
  /** Tool output above this many characters is spilled to an artifact. */
  spillChars?: number;
  /** Assistant turns of tool output kept verbatim before older output is elided. */
  keepTurns?: number;
  /** Replace Pi's lossy compaction summary with one rendered from the ledger. Default true. */
  ledgerCompaction?: boolean;
}

export interface SupervisorConfig {
  /** argv that starts Pi in RPC mode. Default: pi --mode rpc */
  command?: string[];
  kickoff?: string;
  continuePrompt?: string;
  /** No events for this long while the agent is streaming: abort it, then kill if it ignores that. */
  stallMs?: number;
  /** Idle this long: ping with get_state; no answer means the process is hung and gets restarted. */
  pingMs?: number;
  pingTimeoutMs?: number;
  /** Start a fresh session (from the ledger briefing) when a slice settles above this context percent. */
  freshAbovePct?: number;
  /** ISO timestamp after which the supervisor stops. */
  deadline?: string;
  /** How long to wait for an aborted run to settle before killing the process. */
  abortWaitMs?: number;
  restartBaseMs?: number;
  maxRestarts?: { count: number; windowMs: number };
  /** argv run with the message appended when the supervisor gives up or needs a human. */
  notify?: string[];
}

export interface ChannelConfig {
  /** Name the adapter reports; also the outbox/inbox channel key. */
  name: string;
  /** Path (relative to the project) of a module whose default export builds the Channel. */
  module: string;
  options?: unknown;
}

export interface WorkerConfig {
  model?: string;
  maxConcurrent?: number;
  stallMs?: number;
}

export interface Config {
  /** Set false to let project edits proceed while harness setup is incomplete. Default true. */
  setupGate?: boolean;
  /** Dispatch a diver automatically when the same failure keeps recurring. Default true. */
  autoDive?: boolean;
  channel?: ChannelConfig;
  workers?: WorkerConfig;
  /** Fraction of the backlog the model may originate without muse grounding. Default 0.3. */
  modelShare?: number;
  /** Absolute slack allowed before a score dimension counts as regressed. Default 0. */
  ratchetTolerance?: number;
  /** Run a sentinel worker every N turns to judge whether the agent is on track. 0 disables. */
  sentinelEveryTurns?: number;
  supervisor?: SupervisorConfig;
  replicate?: ReplicateConfig;
  governor?: GovernorConfig;
}

export function loadConfig(paths: Paths): Config {
  if (!existsSync(paths.config)) return {};
  const raw = JSON.parse(readFileSync(paths.config, "utf8")) as Config;
  const cmd = raw.replicate?.command;
  if (cmd !== undefined && (!Array.isArray(cmd) || cmd.length === 0 || cmd.some((c) => typeof c !== "string"))) {
    throw new Error(`${paths.config}: replicate.command must be a non-empty string array`);
  }
  return raw;
}
