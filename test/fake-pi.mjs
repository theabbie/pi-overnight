// A stand-in for `pi --mode rpc`. Behaviour per prompt (counted across restarts) comes from FAKE_PLAN.
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

const plan = JSON.parse(process.env.FAKE_PLAN ?? "[]");
const { FAKE_STATE, FAKE_LOG } = process.env;
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const log = (o) => fs.appendFileSync(FAKE_LOG, JSON.stringify(o) + "\n");
let streaming = false;
let hung = false;
let stalled = false;
let ignoreAbort = false;

function nextBehavior() {
  let n = 0;
  try {
    n = Number(fs.readFileSync(FAKE_STATE, "utf8"));
  } catch {}
  fs.writeFileSync(FAKE_STATE, String(n + 1));
  return plan[n] ?? "ok";
}

function settle(ok = true) {
  streaming = false;
  out({
    type: "agent_end",
    willRetry: false,
    messages: [
      ok
        ? { role: "assistant", stopReason: "stop" }
        : { role: "assistant", stopReason: "error", errorMessage: "429 rate limit exceeded, retry after 1s" },
    ],
  });
  out({ type: "agent_settled" });
}

function report(data) {
  const db = new DatabaseSync(process.env.PI_OVERNIGHT_LEDGER);
  db.exec("PRAGMA busy_timeout = 10000");
  db.prepare("INSERT OR REPLACE INTO worker_results(worker, ts, summary, data) VALUES (?,?,?,?)").run(process.env.PI_OVERNIGHT_WORKER, Date.now(), "fake summary", typeof data === "string" ? data : JSON.stringify(data));
  db.close();
}

function worker(b) {
  if (b === "crash") process.exit(1);
  streaming = true;
  out({ type: "agent_start" });
  if (b === "stall") {
    stalled = true;
    return;
  }
  setTimeout(() => {
    const good = JSON.parse(process.env.FAKE_DATA ?? '{"answer":"ok"}');
    if (b === "report") report(good);
    if (b === "report-bad") report({ nothing: true });
    if (b === "report-text") report("not json {");
    if (b === "write-file") {
      fs.writeFileSync("from-worker.txt", "hello from the worktree\n");
      report(good);
    }
    settle();
  }, 20);
}

function handle(c) {
  log({ type: c.type, message: c.message, pid: process.pid });
  if (hung) return;
  const ok = (command, data) => out({ type: "response", id: c.id, command, success: true, data });
  switch (c.type) {
    case "get_state":
      return ok("get_state", { isStreaming: streaming });
    case "get_session_stats":
      return ok("get_session_stats", { contextUsage: { tokens: 1, contextWindow: 100, percent: Number(process.env.FAKE_PCT ?? 5) } });
    case "new_session":
      return ok("new_session", { cancelled: false });
    case "abort":
      ok("abort");
      if (stalled && !ignoreAbort) settle();
      return;
    case "prompt": {
      const b = nextBehavior();
      ok("prompt");
      if (process.env.PI_OVERNIGHT_WORKER) return worker(b);
      if (b === "crash") process.exit(1);
      if (b === "hang") {
        hung = true;
        return;
      }
      streaming = true;
      out({ type: "agent_start" });
      if (b === "ui") out({ type: "extension_ui_request", id: "u1", method: "select", title: "Allow?", options: ["Allow", "Block"] });
      if (b === "stall" || b === "stall-ignore-abort") {
        stalled = true;
        ignoreAbort = b === "stall-ignore-abort";
        return;
      }
      setTimeout(() => settle(b !== "ratelimit"), 20);
      return;
    }
    default:
      return;
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line) handle(JSON.parse(line));
  }
});
