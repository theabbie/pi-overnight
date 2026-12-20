# pi-overnight

pi-overnight is a package for the [Pi coding agent](https://pi.dev) that supports long-running work without a fixed finish line. It provides a harness: tools and process controls that help an agent preserve its state, check its work, and continue across a small context window, crashes, rate limits, and machines that can be wiped. You supply a goal and preferences; the agent is instructed to build and use the project-specific checks and recovery procedures. Continued activity does not by itself guarantee useful progress.

The package page is at [pi.dev/packages/pi-overnight](https://pi.dev/packages/pi-overnight).

## Install and start

You need Node.js 22.19.0 or later, npm, and Pi installed and configured with access to a model. Install the extension with:

```sh
pi install npm:pi-overnight
```

Work from the directory of the project you want the agent to improve. For a project you are starting from scratch:

```sh
mkdir my-project
cd my-project
npx pi-overnight vault init
```

The vault is the directory of encrypted backup material under `.overnight/vault/`. Its keyfile contains a public key for writing encrypted backups and a private key protected by your passphrase. Choose a passphrase of at least eight characters in the terminal and retain it yourself. Do not put it in the agent conversation. The program does not save the passphrase; recovery requires it and the keyfile.

Start Pi interactively with `pi` and describe your goal. For example:

> Build a small task tracker. Keep improving its usability and reliability. Set up pi-overnight, establish checks for creating and completing tasks, and arrange backups to a remote location I can recover from.

The agent receives setup instructions on every turn. Let it establish a remote backup destination and credentials with your help where necessary. It should record a charter (the goal, criteria for judging improvement, and exclusions), probe available tools, configure replication, and build checks. Ask it to verify replication before leaving work unattended.

After closing the interactive session, start the supervisor, the separate process that keeps Pi running:

```sh
npx pi-overnight run
```

If you are starting without an existing goal in this directory, supply it with `npx pi-overnight run --kickoff "Build a small task tracker and set up its harness"`. The kickoff is used only when the stored goal is absent. Interactive setup is useful because the supervisor declines extension dialogs instead of waiting for answers.

In another terminal, use `npx pi-overnight watch` to monitor work and `npx pi-overnight stop` to stop it. Run these commands from the same project directory.

## Who sets up the harness?

The agent is responsible for setup, checks, backups, recovery work, and recording mistakes. You provide the goal, clarify preferences, choose the vault passphrase, and supply access or decisions the agent cannot obtain itself. You can also point it at private notes or conversations that express your taste and choose whether it should contact you through another service.

By default, a setup gate blocks Pi's `write` and `edit` tools outside `.overnight` until required setup is satisfied. Required items include the vault, replication configuration, charter, environment probe, and repair of tools found missing against a previous probe. A configured destination can satisfy the replication requirement before the first backup succeeds; configuration alone is not proof of recoverability. Observation, scoring, private references, and a contact channel can be declined with a recorded reason.

## Keeping state and recovering

The ledger is a local SQLite database at `.overnight/ledger.db`. It records activity, handoffs, feedback, mistakes, checks, work items, and worker results so that continuity does not depend entirely on the conversation. A handoff records the task, its state, the next step, and pitfalls to avoid.

Replication copies selected harness files to a destination chosen by the agent. The configured command receives project-relative file paths appended to its argument list. These include the encrypted ledger and private-reference database, keyfile, encrypted secrets, transcript copies, scripts under `.overnight/caps/`, and configuration. Replication runs when due during the extension lifecycle and is attempted at shutdown. It requires a vault.

Session transcripts are mirrored under `.overnight/transcripts/`, with recognized secrets redacted from the readable copy. When the keyfile exists, an encrypted copy of the original is stored alongside it. Redaction uses patterns and known environment values; it is not a guarantee that every private detail is removed. Configuration and capability scripts are copied without encryption.

The bundle does **not** include arbitrary project source files, dependencies, channel modules outside the selected paths, or `.overnight/artifacts/`. An artifact is a saved output or report that the agent can retrieve by identifier. Arrange separate project persistence, or extend the replication command to include what your project needs.

After a wiped machine, retrieve the project and replicated files, reinstall the runtime and package, and run:

```sh
npx pi-overnight restore
npx pi-overnight run
```

Restore decrypts the ledger and, when present, the private-reference database. It does not download backups, reinstall tools, or restore arbitrary project files. When encrypted ledger state exists but the local ledger is absent, the extension uses temporary in-memory state and suppresses replication; the supervisor refuses to start. After you restore with your passphrase, the agent is instructed to probe the machine, revalidate capabilities, and repair missing tools.

## Managing context and process failures

The context governor is the component that monitors how much of Pi's reported context window is occupied. It includes projected growth when deciding to warn at 55%, ask the agent to park at 70%, or request compaction at 85%. Parking means saving a handoff with `overnight_park`. If the agent reaches the hard threshold without a recent handoff, the extension creates a fallback.

Compaction replaces conversation history with a bounded briefing rendered from the ledger. Fresh sessions also receive a briefing when prior work exists. This preserves selected structured facts, not everything the agent has seen. Large tool outputs are saved as artifacts with excerpts left in context; older bulky outputs become references that can be read with `overnight_artifact`.

The supervisor communicates with Pi through its remote procedure call interface, which exchanges structured requests and events. It sends a continuation prompt after work settles, restarts crashed or unresponsive processes with increasing randomized delays, and aborts stalled runs before killing processes that ignore the abort. It requests a handoff and a fresh session when settled context usage reaches its configured threshold.

Provider responses and recognized rate-limit error text establish a shared waiting period in the ledger. Provider hints are capped at twelve hours; inferred waits back off to at most thirty minutes. Repeated process failures eventually stop the supervisor and can invoke a notification command. A stop file, Ctrl-C, or a configured deadline also stops it. This is a foreground process, not an installed operating-system service.

## Checks and measurable completion

A capability is a named command the agent registers for a project. A slot defines what that command is meant to do and how its output is interpreted. This lets the agent supply project-specific behavior without a built-in engine or test framework.

| Slot | Contract |
| --- | --- |
| `verify` | The command passes when it exits successfully. An optional `failArgv` invocation tests that a known bad case fails. |
| `observe` | The command prints `ARTIFACT: <path>` lines identifying observations such as screenshots or logs. |
| `score` | The last output line must be a JSON object of finite numbers. Scores are compared with earlier successful runs. |
| `snapshot` | The command implements the project's snapshot operation. |
| `checkpoint` | The command saves a milestone using the project's chosen mechanism. |
| `rollback` | The command implements restoration of a chosen state. |
| `recipe` | The command implements a repeatable fix or probe, optionally associated with a recognizable error. |

Capabilities record hashes of their registered files. Pi's `write` and `edit` tools cannot silently edit those files, and capability execution detects changes against the recorded hashes. The code calls such a check a referee: a command used to judge the work. To change one, the agent uses `amend` with a reason, edits it, then defines it again. These mechanisms are workflow controls, not a security sandbox.

The score ratchet is a rule that rejects a score worse than the best successful value for that capability and dimension, allowing the configured tolerance. Higher values are better unless the dimension is listed in `lowerIsBetter`. A reasoned `rebase` resets the comparison baseline. Scores only measure what the commands actually report; they do not establish general quality.

Human input after the first completed turn is recorded as feedback, after scrubbing and truncation. To resolve a complaint, the agent must associate a `verify` capability with its feedback ID, record a failure, and obtain a passing result after the latest tracked mutation. The check remains available for subsequent completion checks. If no available observation could detect the complaint, the agent can declare it `blind`, meaning a missing way to observe the problem, with an explanation.

The backlog is the ledger's list of proposed and active work. Each item needs an acceptance description and an origin. Only one item can be active. Suggestions prioritize active work, blind spots, serious defects, then proposed work ranked by impact divided by effort.

`overnight_backlog` with `action: "done"` requires an active item, no open complaints, and successful fresh runs of all registered verification and scoring capabilities. At least one verifier is required. It then runs observation and checkpoint capabilities; a failed checkpoint blocks completion, while a failed observation does not. A checkpoint is not mandatory if none is registered. Successful completion records an epoch: a milestone containing the label, scores, available observation references, and checkpoint reference. The acceptance description is not automatically converted into an executable test.

## Preferences, delegation, and staying on track

The muse is a private collection of passages that express your preferences. The agent can ingest notes or conversation exports into a local full-text search database, retrieve passages by query, and cite their identifiers. Replication includes only its encrypted database, although passages supplied to an agent enter that agent's model context.

Provenance records where an idea came from. Backlog origins are `muse`, `human`, `model`, `defect`, or `blind`. Muse-originated items must cite identifiers that exist. Model-originated items must explain both a generic alternative and how the proposed idea differs. Once at least four non-dropped items exist, adding a model-originated item must respect the configured share, which defaults to 30%. Citation existence is checked; whether a citation truly supports an idea still requires judgment.

Subagents are separate Pi processes with their own contexts. They return role-specific reports rather than full conversations. The pool limits concurrency, retries unsuccessful dispatches once by default, and tracks renewable leases, which are time-limited records of running work. Expired leases are marked lost. Sustained rate limiting sheds low-priority roles and makes other workers wait within their allowed waiting period.

| Role | Purpose |
| --- | --- |
| `explorer` | It investigates code and reports relevant findings. |
| `reviewer` | It independently checks a change against its acceptance description. |
| `critic` | It judges observations against the charter and records defects. |
| `diver` | It investigates a blocker and can write a reusable recipe under `.overnight/caps/`. |
| `muse` | It searches private passages and proposes grounded ideas. |
| `scout` | It proposes improvements and acceptance descriptions. |
| `historian` | It prepares a handoff from supplied activity. |
| `sentinel` | It judges whether recent actions advance the active task. |
| `implementer` | It works in an isolated Git worktree and returns a patch. |

An implementer needs a Git repository with a commit. The parent is instructed to review its patch before applying it, but approval is not mechanically required. Patch application checks whether the patch applies; it does not automatically merge competing implementations.

To avoid repeating failed approaches, the harness normalizes errors into fingerprints, which are strings that group similar failures. It records dead ends and attaches matching recipes and prior attempts to later errors. Repeated recognized failures can trigger a diver automatically. Drift detection looks for repeated calls, repeated errors, excessive edits to the same path, and lack of score changes. It sends guidance rather than proving the agent is off track. Optional periodic sentinel workers provide another assessment.

## Reaching you and monitoring work

A channel is an adapter for exchanging messages with you through another service. No messenger adapter is bundled. The agent can write a module whose default export accepts options and returns `{ name, send, listen }`. `send(text, kind)` returns a reference; `listen(onMessage, signal)` receives messages and must finish when aborted. The configured name must match the adapter's name.

`overnight_reach` queues questions or notifications without waiting for a reply. The supervisor runs the delivery and listening loop. Replies enter the ledger inbox, and the extension delivers them after a turn; matched answers to questions also enter the muse. Without a channel, the tool directs the agent to ask in the current conversation.

`watch` redraws a terminal dashboard every two seconds; `status` prints it once. `/overnight` inside Pi reports counts, replication status, and outstanding setup. `epochs` lists completion milestones. These views help you inspect recorded activity, but do not independently validate the agent's claims.

## CLI reference

Prefix every command below with `npx pi-overnight`. Paths and state are relative to the current project directory unless an input path is absolute.

| Command | Behavior |
| --- | --- |
| `vault init` | It creates the keyfile and prompts twice for a passphrase, refusing an existing keyfile. |
| `vault open <file>` | It decrypts a sealed file to standard output after unlocking the keyfile. |
| `secrets set <NAME>` | It prompts for a value and encrypts it using the public key. |
| `secrets list` | It unlocks stored secrets and prints their names. |
| `secrets env` | It unlocks stored secrets and prints shell export statements containing their values. |
| `replicate` | It builds and sends the configured bundle once, prints status JSON, and exits unsuccessfully on failure. |
| `restore [--force]` | It restores local databases; `--force` permits overwriting an existing ledger. |
| `run [--kickoff <text>]` | It starts supervision and any configured channel loop. |
| `stop` | It writes the stop file for the supervisor. Starting `run` removes an existing stop file. |
| `muse add <path>` | It ingests a supported file or directory of private references. |
| `epochs` | It prints recorded milestone identifiers, times, labels, references, and scores. |
| `watch` | It continuously displays the dashboard until interrupted. |
| `status` | It displays the dashboard once. |

`PI_OVERNIGHT_PASSPHRASE` bypasses hidden prompts when set. The same prompt helper is used for secret values, so leave this variable unset when entering a different value with `secrets set`.

## Agent tool reference

These are the extension's tools, in addition to Pi's ordinary tools. Action names belong in the `action` parameter, not in a shell command.

| Tool | Use |
| --- | --- |
| `overnight_setup` | Use `status`, `charter`, `preflight`, `configure`, `muse_add`, or `decline` to establish the harness. `configure` accepts a JSON string in `config`. |
| `overnight_park` | Save `task`, `state`, `next`, and optional `avoid` as a handoff. |
| `overnight_artifact` | Read an `id`, optionally selecting `offset`, `limit`, or a `grep` regular expression. |
| `overnight_incident` | Record `claim`, `truth`, `cause`, `fix`, and an optional `invariant` describing a preventive check. |
| `overnight_feedback` | Use `list` or `resolve`; resolution identifies the feedback `id`, status, and supporting `check` or blind-spot explanation. |
| `overnight_cap` | Use `define`, `amend`, `run`, `list`, `revalidate`, or `rebase`. Definition takes `name`, `slot`, `argv`, and `description`, with optional `files`, `timeoutSec`, `lowerIsBetter`, `feedbackId`, `fingerprint`, and `failArgv`. Amend and rebase require a reason. |
| `overnight_backlog` | Use `add`, `next`, `start`, `done`, or `drop`. Addition takes `title`, `acceptance`, and `origin`, with provenance fields and optional `impact` and `effort`. Other item actions use `id`. |
| `overnight_delegate` | Dispatch a `role` with a `task` and optional `retries`, or apply a patch artifact using `apply`. |
| `overnight_muse` | Search with `query` and optional `limit`, which defaults to six and is capped at twelve. |
| `overnight_unblock` | Use `hints`, `dive`, or `dead_end` with error or question `text`; a dead end also needs `tried` and `outcome`. |
| `overnight_reach` | Use `ask` or `notify` with message `text`. |
| `overnight_report` | A worker submits its `summary` and role-specific `data` as a JSON string. This tool is available only in worker mode. |

Workers receive role-selected tools rather than the parent's full harness. Worker mode registers report, muse-search, and artifact-reading tools; the role determines which are selected.

## Configuration reference

Configuration lives in `.overnight/config.json`. The file may be absent, in which case runtime defaults apply. Optional objects are absent by default: `replicate` and `channel` remain disabled, while `workers`, `governor`, and `supervisor` use the defaults below. Command arrays specify an executable followed by arguments; they are not shell strings.

| Key | Default | Meaning |
| --- | --- | --- |
| `setupGate` | `true` | It gates project writes during incomplete setup. |
| `autoDive` | `true` | It enables automatic investigation of repeated recognized errors. |
| `modelShare` | `0.3` | It limits model-originated backlog additions after the initial items. |
| `ratchetTolerance` | `0` | It permits this much absolute score regression per dimension. |
| `sentinelEveryTurns` | `0` | It dispatches a sentinel every N turns with active work; zero disables it. |
| `replicate.command` | None; required when configured. | It receives the bundle paths as appended arguments. |
| `replicate.intervalMs` | `300000` | It sets the normal replication interval in milliseconds. |
| `channel.name` | None; required when configured. | It identifies the adapter and its queues. |
| `channel.module` | None; required when configured. | It locates the adapter module relative to the project. |
| `channel.options` | `{}` at adapter invocation. | It passes arbitrary options to the adapter. |
| `workers.model` | None. | It leaves model selection to Pi unless overridden. |
| `workers.maxConcurrent` | `3` | It limits simultaneous workers in the pool. |
| `workers.stallMs` | `300000` | It limits worker silence before termination. |
| `governor.warn` | `0.55` | It sets the projected context fraction for a warning. |
| `governor.park` | `0.70` | It sets the projected fraction for a handoff request. |
| `governor.hard` | `0.85` | It sets the projected fraction for compaction. |
| `governor.spillChars` | `24000` | It sets the output size above which text is stored as an artifact. |
| `governor.keepTurns` | `12` | It controls how many recent assistant turns retain bulky tool text before stepped elision. |
| `governor.ledgerCompaction` | `true` | It substitutes a ledger briefing for Pi's compaction summary. |
| `supervisor.command` | `["pi","--mode","rpc"]` | It starts the supervised process. |
| `supervisor.kickoff` | None. | It supplies the first goal if the ledger has none. |
| `supervisor.continuePrompt` | The built-in continuation text below. | It supplies subsequent prompts. |
| `supervisor.stallMs` | `900000` | It sets the silence threshold for a streaming run. |
| `supervisor.pingMs` | `30000` | It sets the idle interval before a state query. |
| `supervisor.pingTimeoutMs` | `20000` | It limits how long a state query can go unanswered. |
| `supervisor.freshAbovePct` | `40` | It sets the settled context percentage for session replacement. |
| `supervisor.deadline` | None. | It stops supervision after the specified ISO timestamp. |
| `supervisor.abortWaitMs` | `30000` | It allows an aborted run time to settle. |
| `supervisor.restartBaseMs` | `2000` | It sets the starting restart delay before backoff and jitter. |
| `supervisor.maxRestarts` | `{ "count": 6, "windowMs": 600000 }` | It limits process starts within a rolling time window. |
| `supervisor.maxRestarts.count` | `6` | It sets that window's start limit. |
| `supervisor.maxRestarts.windowMs` | `600000` | It sets the rolling window duration. |
| `supervisor.notify` | None. | It runs a command with a message appended when repeated crashes exhaust the restart allowance. |

The default continuation text is:

> Continue the long-running work. Orient from the briefing and the ledger, pick the single highest-value next step, do it, verify it with evidence, and park (overnight_park) before context runs low. There is no finish line: keep improving what you can measure.

`overnight_setup configure` merges top-level keys, replacing nested objects rather than merging their fields. Its accepted keys omit `autoDive`; set that key by editing the configuration file. Configuration validation is limited, so use the documented types and sensible positive limits.

## Releasing

The repository includes scripts that commit selected files and create release tags through the GitHub API. They require Git, the GitHub CLI (`gh`), authentication with repository access, and a GitHub `origin` remote. Both scripts remove `GH_TOKEN` from the child environment. They do not run `git push`.

Update the package version and land the release files on the default branch. For example, from a maintainer checkout:

```sh
node scripts/gh-api-commit.mjs --dry-run package.json package-lock.json README.md
node scripts/gh-api-commit.mjs package.json package-lock.json README.md
node scripts/gh-api-tag.mjs --dry-run
node scripts/gh-api-tag.mjs
```

Pass the actual files belonging to the release. The commit script uses `PI_OVERNIGHT_MESSAGE` when provided and otherwise uses its replication message. It creates a commit from those files against the remote default branch; it does not infer the full local diff or handle deletions.

Wait for the `CI` workflow to succeed on the default branch head before tagging. The tag script reads that commit's `package.json`, refuses an existing matching tag or unsuccessful CI, and creates `v<version>` at that commit.

The tag triggers `.github/workflows/publish.yml`. The workflow installs dependencies, builds, type-checks, tests, checks the tag against the package version, and runs `npm publish`. It uses npm trusted publishing through OpenID Connect, GitHub's short-lived identity mechanism, with `id-token: write` rather than a configured npm token. The package owner must establish the corresponding trusted-publisher relationship in npm once; the repository does not create it. With a recent npm and two-factor authentication, that is `npm trust github <package> --file publish.yml --repo <owner>/<repo> --allow-publish`, run while logged in as a maintainer of the package. Manual workflow dispatch is also supported and skips the tag/version comparison.

## Limits and deliberate omissions

The harness supplies no domain-specific verifier, scoring system, snapshot implementation, or messenger adapter. The muse uses full-text search, not embeddings. Patches are applied individually, and there is no automatic merge coordination between implementers.

Checks can be incomplete or misleading. Observation failures and declared blind spots do not block completion. Reviewer approval is advisory. Hash locks cover registered files, and write restrictions intercept specific Pi tools; shell commands are not an operating-system sandbox. A fresh briefing is bounded and can omit older ledger content.

Local databases, artifacts, and source reference files remain readable on the machine. Encrypted replication does not encrypt the working directory, make redaction exhaustive, or recover files never sent to the destination. The supervisor cannot survive loss of its own machine without being started again, and the code provides no guarantee of uninterrupted service or indefinite improvement.

## Provenance

The experiment that motivated this project was run using [this version control service](https://entire.com/et/abbie/itzu).
