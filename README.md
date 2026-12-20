# pi-overnight

Harness for Perpetual Development. A [Pi](https://pi.dev) package for long-horizon work that has no finish line, only measurable improvement.

```bash
pi install npm:pi-overnight
```

The harness is domain-agnostic. Anything domain specific (a game engine, a build system) is a capability the agent writes for itself.

## The agent owns the harness

The user's job is the goal and their taste. Everything else is the agent's job, and it is told so on every turn (a short brief appended to the system prompt, listing exactly what it still owes). Nobody is expected to learn the tooling.

On a fresh project the agent must, by itself: write a charter (goal, a rubric of what "better" means, non-goals), probe the machine, configure replication, and ask the human only for what only a human can give, batched into one message: pick a vault passphrase (typed by the user into `npx pi-overnight vault init`, never in chat), point at a private source of taste if one exists, say whether they want messages somewhere. Until the required items are done, project edits are paused by a gate (`setupGate: false` turns that off). Later it builds the recommended ones (verify, observe, score, checkpoint, muse, channel) or records a reasoned decision to skip one.

**After a wipe** the agent drives recovery. It sees sealed state but no ledger, refuses to do project work, and never creates an empty ledger that could overwrite the sealed copy. It asks the user to run `npx pi-overnight restore` (their passphrase, typed by them), then re-probes the machine, compares with the previous one, finds which tools are gone, and rebuilds them from its own recipes before continuing.

## Assumptions

- **Context is disposable.** State lives in a SQLite ledger (`.overnight/ledger.db`), written synchronously from Pi's events, not in prose files.
- **The machine can vanish.** Everything needed to continue is replicated off the machine, sealed with a public key (X25519 + AES-256-GCM) so unattended replication needs no secret on the box. Restoring needs the passphrase that unwraps the private key in `.overnight/vault/keyfile.json`. The passphrase is never stored.
- **The transcript is part of the codebase.** Session files are mirrored into `.overnight/transcripts/`, redacted line by line, with the unredacted original sealed next to it.
- **Humans are sensors, and should never have to say it twice.** Every mid-run human message is logged verbatim. A complaint is only resolved by a verify capability that failed before the fix and passes after it, so the same complaint cannot silently recur. If nothing could have caught it, it becomes a blind spot and the top backlog item: build the missing sense.
- **Own mistakes.** `overnight_incident` records what was claimed, what was true, why, and the guard added.

## Capabilities (agent-built, hash-locked)

The harness hard-codes no verifier, no VCS and no engine. It defines slots, and the agent fills them with scripts:

| slot | contract |
|---|---|
| `verify` | exit 0 passes. Self-tested on install; an optional known-bad invocation proves it can fail |
| `observe` | prints `ARTIFACT: <path>` lines (screenshots, logs, metrics): the agent's eyes |
| `score` | last line is a JSON object of numbers. A ratchet blocks regressions per dimension |
| `snapshot` `checkpoint` `rollback` | save, record and restore known-good states |
| `recipe` | a repeatable fix for a known error fingerprint, shown automatically when that failure recurs |

A referee's own files are hash-locked: editing a check so it passes is blocked, and changing one needs `amend` with a logged reason. `backlog done` is the only way to finish: it runs every verify and score capability fresh, refuses on regression or open complaints, runs the checkpoint, and records an epoch (scores plus observation artifacts, a filmstrip of progress).

## Taste, not averages

- **Muse.** A private corpus (a chat export with a friend, notes, references) is ingested locally into a full-text index and replicated only sealed. A muse subagent reads it in its own context and returns a taste profile and seeds that cite real passages.
- **Provenance.** Backlog items cite muse passages (verified to exist). Ideas the model invents must say what the generic version would be and how theirs differs, and are capped as a share of the backlog.
- **Asking.** `overnight_reach ask` sends a question through whatever channel is configured without blocking; the answer is saved to the muse as the strongest taste signal. A channel is a small module whose default export returns `{name, send, listen}`: any messenger can be plugged in.

## Subagents

Workers are Pi processes in their own context with leases, bounded concurrency, a report validated per role, and one retry. Roles: explorer, reviewer, critic (judges observations against the rubric), diver (unblocks and turns the answer into a recipe), muse, scout, historian, sentinel, implementer (works in an isolated git worktree and returns a patch to review, then apply). Under sustained rate limiting low-priority roles are shed and high-priority ones wait.

## Unblocking

Failures are fingerprinted. Dead ends and recipes for the same shape of failure are attached to the error automatically. The same failure three times dispatches a diver in the background. Drift detection (identical calls, repeated errors, edit thrash, no score progress) steers with specifics.

## Context governor

A 128k window is treated as a hard budget, enforced by code at every turn:

- **Projected pressure.** Usage plus likely next-turn growth drives a ladder: `warn` (55%), `park` (70%), `hard` (85%), all configurable under `governor` in `.overnight/config.json`. The projection is bounded so one anomalous jump parks instead of panicking.
- **`overnight_park`.** The agent saves task, exact state, next step and traps to avoid. If it does not park before the hard limit, a handoff is generated automatically.
- **Compaction from the ledger.** Pi's summary is replaced by a briefing rendered by code from the ledger (goal, handoff, open feedback, blind spots, incidents, recent activity). It is instant, needs no model call, and cannot omit what the ledger knows.
- **Spill and elide.** Tool output over `spillChars` keeps head and tail; stale bulky results are replaced by one-line stubs in steps, so the prompt prefix stays stable. Originals live in `.overnight/artifacts/` and are read back with `overnight_artifact`.
- **Cold starts.** A new session begins with the same briefing.

Artifacts are local derived data and are not replicated.

## Supervisor

`npx pi-overnight run --kickoff "<goal>"` starts Pi in RPC mode and keeps the work going. Pi cannot start a fresh session from inside an extension, and an extension dies with its process, so this part lives outside Pi:

- **Perpetual loop.** After each run settles it sends the next prompt. `npx pi-overnight stop` (or the deadline, or Ctrl-C) ends it after aborting the current run.
- **Crash and hang recovery.** A dead process is restarted with jittered backoff. An idle process is pinged with `get_state`; no answer means it is killed and replaced. A run that is streaming but silent past `stallMs` is aborted, and killed if it ignores that. Too many restarts in a window gives up and runs your `notify` command.
- **Fresh sessions.** When a slice settles above `freshAbovePct` of context, the agent is asked to park, the supervisor writes a handoff itself if it did not, and a new session starts from the ledger briefing.
- **Rate limits.** Provider responses are inspected for `retry-after` and exhausted quota windows; limit errors that arrive only as text are handled too. The wait is shared through the ledger (provider hints are honored up to 12 hours, guesses back off to 30 minutes), and nothing is sent until it passes.
- **Unattended.** Dialogs from extensions are declined so nothing blocks waiting for a person.

Configure under `supervisor` in `.overnight/config.json` (`command`, `kickoff`, `continuePrompt`, `stallMs`, `pingMs`, `freshAbovePct`, `deadline`, `maxRestarts`, `notify`).

## Status

Built: everything above. Not built: any particular messenger adapter, embeddings for the muse (it uses full-text search), and merging several implementers' patches automatically (patches are reviewed and applied one at a time).

```bash
npx pi-overnight vault init          # choose a passphrase you will remember
npx pi-overnight run --kickoff "..." # supervise Pi, restart on crash, fresh sessions
npx pi-overnight watch               # live dashboard (status prints it once)
npx pi-overnight restore             # after a wipe, from a fresh checkout
npx pi-overnight muse add <path>     # ingest a private corpus
npx pi-overnight epochs              # the filmstrip of finished work
npx pi-overnight stop
```

## Releasing

Releases are tags, created through the API, never `git push`:

```bash
# bump "version" in package.json and land it, wait for CI, then:
node scripts/gh-api-tag.mjs          # tags v<version> at the default branch head
```

The script refuses to tag unless CI is green on that commit and the tag does not exist. The tag triggers `.github/workflows/publish.yml`, which rebuilds, tests and runs `npm publish` using npm trusted publishing (OIDC), so no npm token is stored anywhere. One-time setup on the maintainer's machine: `npm trust github pi-overnight --file publish.yml --repo <owner>/<repo> --allow-publish`.

## Provenance

The session experiment that motivated this was run with the alternate VCS at https://entire.com/et/abbie/itzu.
