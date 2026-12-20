#!/usr/bin/env node
// Lands the given files on the default branch as ONE commit via the GitHub git-data API.
// Never runs `git push`; GH_TOKEN is unset so gh uses the logged-in account.
// usage: gh-api-commit.mjs [--dry-run] <file>...   (message from PI_OVERNIGHT_MESSAGE)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

const argv = process.argv.slice(2);
const dry = argv.includes("--dry-run");
const files = argv.filter((a) => a !== "--dry-run");
if (files.length === 0) process.exit(0);

const env = { ...process.env };
delete env.GH_TOKEN;
const sh = (cmd, args, input) => execFileSync(cmd, args, { env, input, encoding: "utf8", maxBuffer: 1 << 28 }).trim();
const gh = (args, body) => {
  const out = sh("gh", ["api", ...args, ...(body ? ["--input", "-"] : [])], body ? JSON.stringify(body) : undefined);
  return out ? JSON.parse(out) : {};
};

const url = sh("git", ["remote", "get-url", "origin"]);
const repo = url.match(/github\.com[:/](.+?)(?:\.git)?$/)?.[1];
if (!repo) throw new Error(`cannot derive owner/repo from ${url}`);
const R = `repos/${repo}`;
const branch = gh([R]).default_branch;
const base = gh([`${R}/git/ref/heads/${branch}`]).object.sha;
const baseCommit = gh([`${R}/git/commits/${base}`]);
const remote = new Map(gh([`${R}/git/trees/${baseCommit.tree.sha}?recursive=1`]).tree.map((e) => [e.path, `${e.mode}:${e.sha}`]));

const blobSha = (buf) => createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
const entries = [];
for (const path of files) {
  const buf = readFileSync(path);
  const mode = statSync(path).mode & 0o111 ? "100755" : "100644";
  if (remote.get(path) === `${mode}:${blobSha(buf)}`) continue;
  entries.push({ path, buf, mode });
}
if (entries.length === 0) {
  console.log("nothing changed");
  process.exit(0);
}
if (dry) {
  console.log(`would commit ${entries.length} file(s) to ${repo}@${branch}:\n${entries.map((e) => e.path).join("\n")}`);
  process.exit(0);
}

const tree = entries.map(({ path, buf, mode }) => ({
  path,
  mode,
  type: "blob",
  sha: gh([`${R}/git/blobs`], { content: buf.toString("base64"), encoding: "base64" }).sha,
}));
const newTree = gh([`${R}/git/trees`], { base_tree: baseCommit.tree.sha, tree }).sha;
const commit = gh([`${R}/git/commits`], {
  message: process.env.PI_OVERNIGHT_MESSAGE || "pi-overnight: replicate",
  tree: newTree,
  parents: [base],
}).sha;
gh(["-X", "PATCH", `${R}/git/refs/heads/${branch}`], { sha: commit });
console.log(`committed ${entries.length} file(s) as ${commit.slice(0, 7)}`);

// Keep the local clone in step without touching the working tree.
try {
  sh("git", ["fetch", "-q", "origin"]);
  const local = sh("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (local === branch) {
    sh("git", ["merge-base", "--is-ancestor", "HEAD", `origin/${branch}`]);
    sh("git", ["reset", "-q", "--mixed", `origin/${branch}`]);
  }
} catch {
  /* local clone diverged or is on another branch: leave it alone */
}
