#!/usr/bin/env node
// Releases by tagging the default branch head through the GitHub API (never `git push`).
// The tag triggers .github/workflows/publish.yml, which publishes to npm via OIDC.
// Refuses to tag unless the remote package.json version matches and CI is green on that commit.
// usage: gh-api-tag.mjs [--dry-run]
import { execFileSync } from "node:child_process";

const dry = process.argv.includes("--dry-run");
const env = { ...process.env };
delete env.GH_TOKEN;
const gh = (args) => JSON.parse(execFileSync("gh", ["api", ...args], { env, encoding: "utf8" }) || "null");
const sh = (cmd, args) => execFileSync(cmd, args, { env, encoding: "utf8" }).trim();

const url = sh("git", ["remote", "get-url", "origin"]);
const repo = url.match(/github\.com[:/](.+?)(?:\.git)?$/)?.[1];
if (!repo) throw new Error(`cannot derive owner/repo from ${url}`);
const R = `repos/${repo}`;
const branch = gh([R]).default_branch;
const sha = gh([`${R}/git/ref/heads/${branch}`]).object.sha;
const pkg = JSON.parse(Buffer.from(gh([`${R}/contents/package.json?ref=${sha}`]).content, "base64").toString());
const tag = `v${pkg.version}`;

if (gh([`${R}/git/matching-refs/tags/${tag}`]).length) throw new Error(`${tag} already exists. Bump the version in package.json first.`);
const runs = gh([`${R}/actions/runs?head_sha=${sha}&per_page=20`]).workflow_runs.filter((r) => r.name === "CI");
const ci = runs[0];
if (!ci) throw new Error(`no CI run found for ${sha.slice(0, 7)}; wait for it to start`);
if (ci.status !== "completed") throw new Error(`CI on ${sha.slice(0, 7)} is still ${ci.status}`);
if (ci.conclusion !== "success") throw new Error(`CI on ${sha.slice(0, 7)} is ${ci.conclusion}; not releasing a red commit`);

console.log(`${dry ? "would tag" : "tagging"} ${tag} at ${sha.slice(0, 7)} (${pkg.name}@${pkg.version}, CI green)`);
if (!dry) {
  gh(["-X", "POST", `${R}/git/refs`, "-f", `ref=refs/tags/${tag}`, "-f", `sha=${sha}`]);
  console.log(`created ${tag}; publish workflow started: https://github.com/${repo}/actions/workflows/publish.yml`);
}
