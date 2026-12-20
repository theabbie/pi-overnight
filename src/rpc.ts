import { spawn } from "node:child_process";

/** Splits a stream into records on LF only. Node's readline also splits on U+2028/9, which are legal inside JSON strings. */
export class JsonlSplitter {
  private buf = "";

  push(chunk: string): string[] {
    this.buf += chunk;
    const out: string[] = [];
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, "");
      this.buf = this.buf.slice(i + 1);
      if (line) out.push(line);
    }
    return out;
  }
}

export interface Proc {
  write(line: string): void;
  kill(): void;
  onData(cb: (chunk: string) => void): void;
  onExit(cb: (code: number | null, signal: string | null) => void): void;
}

export function spawnProc(argv: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }): Proc {
  const [cmd, ...args] = argv as [string, ...string[]];
  const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdio: ["pipe", "pipe", "inherit"] });
  child.stdout.setEncoding("utf8");
  child.stdin.on("error", () => {});
  return {
    write: (line) => void child.stdin.write(`${line}\n`),
    kill: () => void child.kill("SIGKILL"),
    onData: (cb) => void child.stdout.on("data", cb),
    onExit: (cb) => {
      child.on("exit", cb);
      child.on("error", () => cb(null, "spawn-error"));
    },
  };
}

export type RpcEvent = { type: string; [k: string]: unknown };

export class RpcClient {
  /** Last time the agent itself emitted an event (responses to our commands do not count). */
  lastActivity = Date.now();
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  private listeners = new Set<(e: RpcEvent) => void>();
  private pending = new Map<string, { resolve: (v: RpcEvent) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private nextId = 1;
  private dead = false;

  constructor(private readonly proc: Proc) {
    const split = new JsonlSplitter();
    proc.onData((chunk) => {
      for (const line of split.push(chunk)) this.handle(line);
    });
    this.exited = new Promise((resolve) =>
      proc.onExit((code, signal) => {
        this.dead = true;
        for (const [id, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error("process exited"));
          this.pending.delete(id);
        }
        resolve({ code, signal });
      }),
    );
  }

  private handle(line: string): void {
    let msg: RpcEvent;
    try {
      msg = JSON.parse(line) as RpcEvent;
    } catch {
      return;
    }
    // Replies to our own pings must not look like agent activity, or a stalled agent never looks idle.
    if (msg.type !== "response") this.lastActivity = Date.now();
    if (msg.type === "response" && typeof msg.id === "string") {
      const p = this.pending.get(msg.id);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        p.resolve(msg);
      }
      return;
    }
    // Nobody is at the keyboard: a dialog would block the agent forever, so decline it.
    if (msg.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(String(msg.method))) {
      this.proc.write(JSON.stringify({ type: "extension_ui_response", id: msg.id, cancelled: true }));
    }
    for (const l of this.listeners) l(msg);
  }

  on(cb: (e: RpcEvent) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  request(cmd: Record<string, unknown>, timeoutMs = 30_000): Promise<RpcEvent> {
    if (this.dead) return Promise.reject(new Error("process exited"));
    const id = `r${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${String(cmd.type)}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.write(JSON.stringify({ ...cmd, id }));
    });
  }

  kill(): void {
    this.proc.kill();
  }
}
