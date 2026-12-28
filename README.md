# Development Hub

A self-hosted hub that runs headless [Claude Code](https://claude.com/claude-code) agents on your repositories. It
reviews your projects on a schedule, turns findings and your own tasks into cards, has worker agents do the approved
cards in their own git worktrees, merges the results into a `hub/integration` branch, and shows all of it on a
dashboard you can install on your phone. Every message, tool call, token count and API-equivalent cost is recorded in
SQLite.

It uses your Claude Code subscription login (no API key). You decide what runs, and the hub never pushes your `main` branch.

> **Status: early and opinionated.** It is built and used by one person on a few repositories. Expect rough edges and
> breaking changes. Read [Security](#security-read-this-first) before you point it at a repository.

## How a task flows

1. **A card is created.** You add a task (Work tab), or a review raises a finding. Your own tasks are approved at once;
   critical and high findings wait for your Approve or Reject; medium and low ones are approved automatically.
2. **It waits for a free worker slot**, on this machine or on a [worker node](docs/nodes.md). With several projects,
   slots go by project priority and recent token use ([docs/onboarding.md](docs/onboarding.md)).
3. **A worker agent does it** on its own branch `hub/<card>-<slug>`, runs the project's checks, and the hub commits
   and pushes the branch.
4. **It is merged into `hub/integration`** (staging) and the card is done. Open **See the result** on the card for the
   agent's summary, the diff, GitHub links and the full log of every step. Not happy? **Request changes** opens a
   follow-up card.
5. **You take it to `main`** by merging `hub/integration` yourself, or by approving a release card.

Each card also says, in one line, what you need to do next.

## Platforms

| | macOS | Windows 10/11 | Linux |
|---|---|---|---|
| Hub (`hub serve`, dashboard) | yes, with the `sandbox-exec` checks sandbox | yes, **no sandbox** (see Security) | not tested |
| Worker node | yes | no | yes (systemd user unit) |
| Dashboard app | any browser; installable on a phone over private HTTPS ([docs/app.md](docs/app.md)) | | |

## Quick start

You need Node 26 or newer, `git`, and Claude Code installed and signed in (`claude` on PATH). Do not set
`ANTHROPIC_API_KEY`.

```bash
git clone https://github.com/simple-products/development-hub && cd development-hub
npm install
npm run hub -- smoke          # one tiny agent call: checks Claude Code works from the hub
npm run hub -- serve          # dashboard + scheduler + worker queue, on http://127.0.0.1:4400
```

On first run the hub copies `config/hub.config.example.json` to `config/hub.config.json` (ignored by git; your own
addresses go there). On Windows, set `"sandbox": "none"` in it first.

Then, in the dashboard:

1. **Projects → Add a project**: paste your repository's git URL. The hub studies it and proposes modules, checks and
   conventions; approve the proposal to activate the project.
2. Open the project, go to **Work**, and add a task.
3. Watch the card move from *Up next* to *Running* to *History*, then open **See the result**.

To run the hub at logon, see [Mac setup](#mac-setup) or [Windows setup](#windows-setup).

## Security: read this first

The hub runs AI agents that write and run code as your user. Before you use it:

- **Only point it at repositories you trust**, and only with a git login that may push `hub/*` branches there.
- **On Windows there is no sandbox.** The checks (lint, tests, build) and the commands workers run execute directly as
  your user. On macOS they run under `sandbox-exec`, with no network beyond localhost and writes only in the card's worktree.
- Workers may only run an allow-list of commands (tests, type-check, lint, `git status`/`git diff`). The hub, not the
  agent, commits, and it scans every commit for known secrets.
- The dashboard listens on `127.0.0.1` only. Phones reach it through your own private HTTPS proxy (for example
  Tailscale) after pairing; there is no public exposure by default.

See [SECURITY.md](SECURITY.md) to report a vulnerability.

## Layout: code, home and project

- **The code** is this repository (`src/`, `dashboard/`, generic role prompts in `agents/`, the neutral `projects/example/`).
- **The hub home** holds what is yours: `.env` (Telegram token), `config/hub.config.json`, `data/` (database, clones, logs) and `projects/<id>/`. It defaults to this checkout; set `HUB_HOME=/path` to keep it elsewhere.
- **Docs**: [architecture](docs/architecture.md), [onboarding and many projects](docs/onboarding.md), [worker nodes](docs/nodes.md), [the phone app](docs/app.md), [roadmap](docs/roadmap.md).
- **A project** (`<hub home>/projects/<id>/`) holds `modules.json`, `reviewers.json` and optional `agents/*.md` role prompts that replace or extend the generic ones. Onboarding writes these for you; `projects/example/` shows the format.

## Configuration

Config lives in `<hub home>/config/hub.config.json`. Paths in it are resolved relative to the config file. Besides the paths, set `projectId` (the project shown when the dashboard names none), `observedRemote` (the git URL of that project's repository) and, optionally, `services` (local containers the supervisor probes and restarts: `{ "name", "container", "port" }`).
To use another file, pass `--config <path>` or set `HUB_CONFIG`; a relative value resolves against the current directory.

`<hub home>/.env` (copy `.env.example`) is loaded at startup from the hub home, never from the current directory. `HUB_CONFIG` may live there. Variables already set in the real environment win. The file is gitignored.

## Commands

```bash
npm run hub -- smoke [--config <path>]   # one echo agent call; prints run id, status, tokens, cost; exit 0 on ok, 1 otherwise, 2 if paused
npm run hub -- trace <runId>             # prints the message thread with status, tokens (cache read separate), cost, duration, tool calls
npm run hub -- dashboard [--config <path>]   # web dashboard (decisions, start a review, new task); local-only, no token
npm run hub -- setup [--no-launchd]      # Mac setup (see below)
npm run hub -- setup supervisor [--uninstall]  # supervisor LaunchAgent, every 5 min (see "Supervisor job")
npm run hub -- run light|full [--force]  # one review run now
npm run hub -- serve                     # dashboard + scheduler + worker queue + Telegram in one process
npm run hub -- serve --no-dashboard      # scheduler + worker queue + Telegram; pair with `hub dashboard` (see below)
npm run hub -- cards                     # list approval cards
npm run hub -- card approve <id>         # approve and run the worker now, in this process; exit 0 done, 1 failed, 2 still approved
npm run hub -- card reject <id>          # reject a card
npm run hub -- release status            # last tag, unreleased commits, next version, active release card
npm run hub -- release propose [--force] # sync the observed clone, then open a release card if one is due
npm run hub -- task …                    # task cards for the Claude session (see "Tasks" below)
```

A usage-limit pause prints `paused until <ISO>` and exits 2. A paused run writes nothing to the review tables.

### Mac setup

```bash
npm install
npm run hub -- setup            # add --no-launchd to skip the LaunchAgent
```

`hub setup`:

1. Checks prerequisites: Node 26 or newer, `git`, the configured Claude binary, and warns if Docker is missing.
2. Takes the run lock and creates the observed clone at `<hub home>/data/observed` (see below), then runs `npm ci` inside it. The remote is `observedRemote` from the config, or else the hub repo's `origin`.
3. Unless `--no-launchd`, writes two LaunchAgents, both with `RunAtLoad` and `KeepAlive`, the `PATH` from the moment you ran setup, and `--config` set to the absolute path of the config you gave setup: `~/Library/LaunchAgents/com.development-hub.plist` runs `hub serve --no-dashboard` (scheduler, worker, Telegram; logs in `<hub home>/data/logs/serve.log`), and `com.development-hub.dashboard.plist` runs `hub dashboard` (logs in `<hub home>/data/logs/dashboard.log`). Both also get `CLAUDE_CONFIG_DIR` from the shell that ran setup, when it is set: Claude Code keeps its login there, and without it the worker's agent looks in `~/.claude` and fails to authenticate. Restart only the dashboard with `launchctl kickstart -k gui/$(id -u)/com.development-hub.dashboard`; that never stops a worker. `launchctl bootstrap` is retried up to 3 times, 1 second apart, because it can fail while the previous agent is still being unloaded.
4. Reports Telegram as on or off. Off is a warning (`⚠ Telegram off — set HUB_TELEGRAM_TOKEN and HUB_TELEGRAM_CHAT_ID in hub/.env to get approval messages`), never a failure.
5. Prints an optional wake command so a sleeping Mac can run the night review: `sudo pmset repeat wakeorpoweron MTWRFSU 01:55:00`. The hub does not run it for you.

Stop the LaunchAgent with:

```bash
launchctl bootout gui/$(id -u)/com.development-hub
```

### Windows setup

The hub runs on Windows 10/11 with Node 26 (nvm-windows works), Git for Windows and Claude Code (`claude.exe`). Two things differ from the Mac:

- **No OS sandbox.** macOS `sandbox-exec` does not exist, and Claude Code's own Bash sandbox is not available on native Windows. Set `"sandbox": "none"` in `config/hub.config.json`; without it `hub setup` refuses to start. With `none`, worker checks (lint, tests, build) and the worker agents' Bash commands run directly as your user. Workers still keep their Bash allow-list and the deny rules (no edits to `.git`, no reading the hub's `.env`). Only point the hub at repositories you trust.
- **Task Scheduler instead of LaunchAgents.** Unless `--no-launchd` is given, `hub setup` registers two tasks for the current user, `development-hub serve` (`hub serve --no-dashboard`) and `development-hub dashboard`. Both run at logon and start right away. Each runs a launcher in `<data>/launch/*.cmd` under `conhost --headless`, so no console window opens. The launcher sets the `PATH` from the shell that ran setup and restarts the command 10 s after it exits. Logs go to the same `<data>/logs/*.log` files. `hub setup supervisor` adds `development-hub supervisor`, which runs at logon and every 5 minutes. The supervisor restarts serve by killing serve's process tree (found by its `--service hub-serve` argument), so the launcher loop starts it again. No admin rights are needed.

```powershell
npm install
npm run hub -- setup                 # or --no-launchd, then: npm run hub -- serve
npm run hub -- setup supervisor      # optional
schtasks /End /TN "development-hub serve"; schtasks /Delete /TN "development-hub serve" /F   # remove
```

Stopping a task with `schtasks /End` does not end the hub process it started. To restart serve, end its node process too (Task Manager, or the supervisor's restart).

### Supervisor job

```bash
npm run hub -- setup supervisor              # install or reinstall the supervisor LaunchAgent
npm run hub -- setup supervisor --uninstall  # remove it (serve and the dashboard keep running)
```

The supervisor is its own LaunchAgent, `~/Library/LaunchAgents/com.development-hub.supervisor.plist`, separate from serve, so it still runs when serve has crashed. It runs `hub supervise --once` at load and then every 5 minutes (`StartInterval` 300, no `KeepAlive`), with the same `PATH`, `CLAUDE_CONFIG_DIR` and absolute `--config` as the serve agent. Logs go to `<hub home>/data/logs/supervisor.log`. Installing or uninstalling it touches only this job, never serve or the dashboard. Run `hub setup supervisor` again after changing the config path or Node.

Each run records when it last checked (`supervisor_alerts.checkedAt` in `hub_state`). The dashboard always shows this heartbeat above the Now strip: a quiet "Supervisor checked N min ago" line (or a quiet "not installed" note, since it is optional), and a red banner with open alerts, or when an installed supervisor has not run for more than 15 minutes (three missed runs). `GET /api/supervisor` returns it as `heartbeat`: `ok`, `stale` or `never`.

**Tier 0, checks and alerts.** Each run reads the hub DB, pings the dashboard's `/api/now`, probes the local services listed under `services` in the config (name, podman container, port) and asks git how far `hub/integration` is ahead of `main`. Alert kinds: `serveDown` (serve heartbeat older than 10 min, or the dashboard not answering), `halted`, `stalled` (approved cards ready, none running for 30 min), `stuckCard` (no agent activity for 45 min), `repeatedFailure` (the same failure on 2 cards in 2 h), `integrationBacklog` (3 done cards not integrated, or integration ahead of main for over 48 h) and `servicesDown`. Thresholds can be changed under `supervisor` in `hub.config.json`. Each incident (kind + subject) is sent to Telegram once, and one "Resolved" message follows when it clears.

**Tier 1, fixes with no model call.** These run automatically:
- A card that failed for an `infra` reason (an `npm ci` or `git worktree` timeout, or the network) is requeued as `Retry n/2: <title>`, at most twice, after 10 and then 30 min.
- A check that timed out under load is rerun once.
- A halt whose failures were all `infra` is resumed.
- A stale serve gets a `launchctl kickstart`, at most 2 an hour.
- A stopped container (or its podman VM) is started.
- The dependency cache is prebuilt outside the sandbox when the lockfiles change.

Every fix except a retry is a supervisor card, and a failed fix also goes to Telegram.

**Incidents in the daily summary.** Each run also updates an incident log in `hub_state` (`supervisor_incidents`). An entry records when the problem began, when it is known (from the serve heartbeat, the halt time, the stuck run's last activity, or the failure that reached the threshold). It also records when the supervisor raised the alert and when the alert cleared. Resolved entries are kept for 7 days. The 08:00 daily Telegram summary ends with the last 24 h of incidents, at most 10 lines. Each line gives the alert title and subject, the local time it was raised, the time to detect (onset to alert, or "onset unknown") and the time to fix (alert to resolved, or "still open"). For example: `· Worker halted (worker): seen 01:58, detected in 3 min, fixed in 7 h 23 min`. A `repeatedFailure` line names only the failure class, never the raw failure text.

**Tier 2, the AI supervisor** (off by default; turn it on with `"supervisor": { "ai": true }` in `hub.config.json`, or an object `{ "enabled", "openMin" (20), "perDay" (4), "maxTokens" (1000000), "timeoutMs" (3600000) }`). When a `halted`, `repeatedFailure`, `stalled` or `stuckCard` alert stays open `openMin` minutes, `hub supervise --once` opens a running supervisor card holding the evidence and starts `hub supervise --ai-run <card>` detached (log `<hub home>/data/logs/supervisor-ai.log`). At most one run at a time, `perDay` a day and one per incident (hub_state `supervisor_ai`); a run not finished 30 min past its time limit is failed as crashed. The run gives the `supervisor` role (`agents/supervisor.md`, edits `hub/` only) its own worktree and token budget, commits its change as the hub (secret scan as for workers), runs the hub tests, the hub type-check and the full checks sandboxed, and asks the guard policy (`src/supervisor/guardPolicy.ts`). A tighten-only fix that passes ships at a boundary: the next pass halts the queue, a later one with no hub card running pushes the branch, merges it into `hub/integration`, fast-forwards `main` in the local origin (only when origin is a local repository on this machine), `launchctl kickstart`s serve and resumes the worker. Anything else (a guard change, product code, failing checks, a merge conflict) becomes an open card for the owner with the branch. Telegram gets "Hub fix shipped", "Hub fix needs the owner" or "Hub AI fix failed". To undo a shipped fix, `git revert` it on `hub/integration` and fast-forward `main`.

### Reviews: `hub run`, `hub serve` and the schedule

- `hub run light|full [--force]` runs one review now. Exit code 0 = ok or skipped, 1 = failed or partial, 2 = paused by a usage limit. `hub run` never applies the schedule; `--force` only bypasses the "no new commit since the last reviewed commit" skip for light runs and has no effect on full runs.
- A full review that completed in the last 12 hours (for example one started from the dashboard at 01:30) stands in for the scheduled 02:00 full review, which is then skipped. During a usage pause the review buttons answer 409 `paused` instead of starting nothing silently.
- `hub serve` starts the dashboard and the scheduler together (this is what the LaunchAgent runs). If the dashboard cannot start (for example the port is already in use), it logs why and the scheduler keeps running, so launchd does not restart it in a loop.
- **Two processes (recommended while the dashboard is being changed):** run `hub serve --no-dashboard` and, separately, `hub dashboard`. Restarting the dashboard then never touches a running worker: stopping `hub serve` kills the worker's agent (see Workers and branches), stopping `hub dashboard` does not. The two talk through `hub_state` in the shared database (`src/serveLink.ts`): `hub serve` writes a heartbeat every 5 seconds and, on the same beat, starts any approved card and runs a review the dashboard asked for. The dashboard counts the worker as attached while the heartbeat is under 30 seconds old; its review buttons then leave a request (409 `busy` while any run is going, 409 `no_service` without a live `hub serve`), and approvals start within 5 seconds. A separate dashboard sends Telegram notices for the cards its decisions open. Do not run both `hub serve` (with its dashboard) and `hub dashboard` on the same port.

| Run | When it starts |
|---|---|
| full | Once per night, between 02:00 and 07:59 local time. If the Mac is asleep all night it waits for the next night. |
| light | At 08, 10, 12, 14, 16, 18 and 20 local time, only when the observed branch has a new commit since the last run. |

A run lock at `<hub home>/data/run.lock` stops two reviews (or a review and `hub setup`) running at once; when the lock is busy, a full run keeps its slot and retries on the next tick, while a light run is skipped until the next light hour. A lock is treated as stale and replaced when its process is gone, when it carries this process's id but this process does not hold it (the id was reused), when it was written before the Mac last booted, or when it is more than 6 hours old.

A light run reuses the judged scores of the last full run, marked "Carried from ...", and recomputes the test scores itself, so the dashboard always shows a complete set. When both test suites fail to run (no pass/fail counts), the test scores and the tests passed/failed figures are carried from the previous run instead of dropping to 0.

A run finishes **partial** (exit 1) when any agent failed, when a reviewer left out modules it was asked to review (`<role>: omitted <ids>`), or when an agent loaded the owner's setup (`isolation: ...`, see below).

### Agent isolation

Agents run with the subscription login only (`ANTHROPIC_*` and the provider switches are stripped) and without the owner's interactive setup: `--setting-sources ""`, `--strict-mcp-config`, `--disable-slash-commands`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` (no `CLAUDE.md` from `~/.claude`, the project or any parent directory of the observed clone), `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, and `--settings` that switches off Claude Code's bundled `<name>@builtin` plugins. The only plugin left is `cc-plugin-sec-default`, which an organisation's policy turns on and which cannot be switched off from the command line; it adds no instructions. `hub smoke` fails, and a review run records `isolation: <detail>` and finishes partial, if an agent's start-up report shows auto-memory or any other plugin.

Commands the hub itself runs (checks, `npm ci`, `git`, `launchctl`, setup probes) get the same environment with every `<hub home>/.env` key, API keys removed; checks also get `CI=1` and `git` gets `GIT_TERMINAL_PROMPT=0`. A command that times out is stopped together with every process it started.

### The observed clone

Reviews never read your working checkout. They read a hub-owned clone at `<hub home>/data/observed` (branch `observedBranch`, default `main`), so a half-finished local change cannot affect a review. The clone is guarded by a marker file, `.git/hub-observed`; the hub only clones into an absent directory and only syncs a directory carrying the marker, and refuses anything else. Operations on it never touch your checkout.

### Reviewer map

From `<hub home>/projects/<id>/reviewers.json` (see `projects/example/`). Each row is a role, a dimension, the modules it reviews (`"*"` = all) and a cadence (`full`, `weekly`). Reviewers with a `domain` dimension judge only their own modules and may mark modules `unverified` (their score reads "Unverified" until reference cases exist); the others review across the project. A module with no domain reviewer reads "not reviewed" in its Domain cell.

The bundled example project reviews with four generic roles:

| Role | Dimension | Modules | Cadence |
|---|---|---|---|
| architect | none | all | full |
| qa | none | all | full |
| security | security | all | full |
| docs | docs | all | full |

Add project-specific roles by putting a role prompt in `<hub home>/projects/<id>/agents/` and listing it in `reviewers.json`; `product-owner` (weekly, across all modules) is a generic role that is available but not enabled in the example.

### Cost of a full run

To be measured after the first real full run. The `full` budget in the config caps a run at 3,000,000 counted tokens.

## Telegram

Telegram is optional and is on only when both `HUB_TELEGRAM_TOKEN` and `HUB_TELEGRAM_CHAT_ID` are set in `<hub home>/.env`.

1. In Telegram, talk to @BotFather, send `/newbot` and copy the bot token.
2. Send any message to your new bot.
3. Open `https://api.telegram.org/bot<token>/getUpdates` in a browser and read `message.chat.id`.
4. Put both values in `<hub home>/.env` (`HUB_TELEGRAM_TOKEN=...`, `HUB_TELEGRAM_CHAT_ID=...`) and restart `hub serve`.

A tap counts only when both the chat id and the user id match `HUB_TELEGRAM_CHAT_ID` (use a private chat with the bot); anything else is ignored. Messages: a new open card with **Approve**, **Reject** and **Details** buttons (once per finding: if a finding's card goes obsolete and the finding comes back, the new card shows on the dashboard but is not messaged again); the result of a worker (done or failed); a failed review run; a usage-limit pause; and a daily summary at 08:00 built from the data (no LLM, no tokens), ending with the supervisor's incidents of the last 24 h (see Supervisor job). Supervisor alerts, "Resolved" messages and fix outcomes are listed under Supervisor job. Both values are known secrets to the redactor. `hub setup` shows whether Telegram is on.

Read-only commands (the poller registers them with `setMyCommands` when `hub serve` starts; a failure is only logged). They answer only the owner (same chat id and user id check as the buttons; anyone else is logged and never answered), change nothing, pass through the redactor, and stay under Telegram's 4096-char limit (long lists end in "+N more"):

| Command | Reply |
|---|---|
| `/status` | Worker running, or halted with reason and since; running cards with elapsed time; approved queue size; done/failed today (local day); `hub/integration` vs main (commits ahead, age of the oldest) |
| `/queue` | The next 10 approved cards in the worker's order (short id, severity, title) |
| `/open` | Each open card awaiting you as its own message with the **Approve**/**Reject**/**Details** buttons (at most 10, then "+N more") |
| `/help` | The command list (also the answer to any unknown command) |

## Approval cards

After each review the hub creates one card per finding, for good, unless an earlier card for it became obsolete. Cards are not created for Product Owner findings (those are feature work and stay visible as findings).

- **Critical and high** cards open for your decision (below).
- **Medium and low** cards are approved automatically (`decided via auto`, no Telegram message) and run overnight, 20:00–07:59 local time, after any card you approved. Medium runs before low, oldest first. The worker holds them while a scheduled review is due so the review gets the run lock. They show on the Work tab under **Runs overnight**, where **Skip** rejects one before it starts. Each still pushes only its own `hub/*` branch; nothing merges without review. The usage pause and the 3-failure halt apply as for any card.

- At most 10 cards are open at once; the rest are queued and move up, oldest first, as open cards are decided. A freed slot goes to an already queued card before any card created by the same review.
- A card becomes obsolete when its finding resolves (an auto-approved card too, if it has not started).
- The card kind sets the worker: fix, tests or docs go to the fixer, tester or documenter.
- States: queued, open, approved, running, done, failed, rejected, obsolete.

Decide a card in Telegram, on the dashboard's Approvals tab (POST with a same-origin `Origin` and `X-Hub-Action: 1`), or with `hub card approve|reject <id>` on the Mac (counts as an owner decision). `hub card approve <id>` runs the worker now in the CLI process, under the run lock, and prints the status, branch and result. Exit 0 means done, 1 failed or error, 2 still approved (the lock is busy or usage is paused); an approved card then runs when `hub serve` next checks. A separate `hub dashboard` has no worker queue of its own: a card approved there starts within 5 seconds when `hub serve` is running, else waits for it.

## Tasks

Task cards are work you or Claude asked for, not findings. Each has a **source** (`owner` from the dashboard form, or `claude`) and a **runner**:

- **hub**: a hub worker carries it out like a fix card, in a sandboxed `hub/*` worktree, and commits it as `chore(hub): <title>` (so a task alone never triggers a release).
- **claude**: the interactive Claude Code session carries it out. The hub worker queue never picks these up, and `hub card approve` on one only approves it.

Task cards never count toward the 10-open-card cap; Claude may have at most 20 open proposals at a time. The Claude session drives its side with the `hub task` CLI:

| Command | Effect |
|---|---|
| `hub task propose --title T [--detail D] [--runner claude\|hub] [--depends-on ID[,ID…]]` | Files a proposal that waits for you (open). Prints its id. |
| `hub task start --title T [--detail D] [--depends-on ID[,ID…]]` | Records self-directed work as running (refused while a dependency is not done and integrated). Prints its id. |
| `hub task deps <id> [--depends-on ID[,ID…]]` | Sets the dependencies of a queued, open or approved card (any kind); without a list it clears them. Prints what it waits for. |
| `hub task next` | Prints `<id>\t<title>` of the oldest approved Claude-session task whose dependencies are satisfied; exit 3 when there is none. |
| `hub task claim <id>` | Approved → running (refused while a dependency waits). |
| `hub task note <id> <text…>` | Adds a progress note (shown on the card and under Now). |
| `hub task done\|fail <id> [--branch B] --result R` | Ends the task with its branch and result line. |
| `hub task list` | Open, approved and running tasks, with `(depends on …)` when they have dependencies. |

### Card dependencies

A card can wait for other cards: a plan filed as numbered cards ("Time machine 1…10") with a **Depends on** column. A dependency is **satisfied** once its card is `done` and its work reached hub/integration: the result says `integrated` (not `not integrated`; docs-only cards are integrated too), or `merged by session` when the Claude session merged it by hand. An unknown id is never satisfied.

- **Approve gate:** approving a card whose dependencies are not satisfied is refused everywhere: the dashboard API answers 409 `{ "error": "waiting_on", "waitingOn": [{ "id", "title", "status", "reason", "detail" }] }` (`reason`: `missing`, `not done`, or `done, not integrated` with `detail` the short failure, e.g. `backend-tests failed`), `hub card approve` exits 1 naming them, Telegram answers "Waits for another card…". Reject still works.
- **Queue gate:** the worker never starts an approved card (approved by hand or before this gate) whose dependencies are not satisfied. It stays approved and the next eligible card runs, in the same module too; it starts once they land.
- **Dashboard:** an open card shows **Waits for: `<id> <title> (<status>)`**, its Approve button and tick box are disabled (the tooltip says why), and **Select all** leaves it out; bulk approve skips such cards and reports "N waiting on dependencies, skipped". An approved card held back shows **Approved · waiting for `<id>`**.

Filing a plan: file the cards in plan order and pass each card's **Depends on** column as ids (or prefixes of at least 4 hex characters; an unknown or ambiguous one is an error and nothing is filed):

```sh
one=$(npm run -s hub -- task propose --title "Time machine 1: schema")
two=$(npm run -s hub -- task propose --title "Time machine 2: API" --depends-on "$one")
npm run -s hub -- task propose --title "Time machine 3: UI" --depends-on "$one,$two"
# Wire cards filed earlier (or clear with no --depends-on):
npm run -s hub -- task deps 9f3a1c2e --depends-on 4b7d,77e0aa10
```

Only depend on what the card really needs: the owner then approves each step once the step before it is merged into hub/integration, and the worker never builds a step on a base without its prerequisites.

## Workers and branches

Approving a card starts a worker:

1. The hub creates a git worktree at `<dataDir>/worktrees/<id>` on a new branch `hub/<id>-<slug>`.
2. The worker agent runs inside Claude Code's sandbox: it can write only in that worktree, has no network, and cannot read `<hub home>/.env` (sandbox `denyRead` plus a `Read()` deny rule). Its edits are scoped to the worktree.
3. The hub, not the agent, commits. It verifies the worktree's `.git` file bytes, rejects nested repos, gitlinks and symlinks that escape the worktree, scans staged changes for secrets and credential markers (file names like `.env`, `*.pem`, `*.key`, `id_rsa` are refused, but `*.example`, `*.sample` and `*.template` pass the name check; their content is still scanned), and commits as `Development Hub <hub@development-hub.invalid>` with `Hub-Card: <id>` and `Finding: <fingerprint>` trailers.
4. It runs the checks under macOS Seatbelt: no network except localhost, and never the dashboard port (so agent-written code cannot approve cards); writes only in the worktree and temp; no reading `<hub home>/.env` or anything under `dataDir` (hub.db, other cards' worktrees, the observed clone) except its own worktree.
5. It pushes only `refs/heads/hub/<name>:refs/heads/hub/<name>`, with no force, through one guarded function (`pushHubBranch`). It never merges.

`observedRepoPath` and `dataDir` are refused under temp directories (see Where data lives).

Fetch worker branches into your checkout, then review and merge them yourself:

```bash
git fetch origin 'refs/heads/hub/*:refs/remotes/origin/hub/*'
git branch -r --list 'origin/hub/*'
```

To stop a worker, stop `hub serve` (`launchctl bootout gui/$(id -u)/com.development-hub`, or Ctrl+C; the dashboard agent `com.development-hub.dashboard` keeps running and shows the worker as gone); shutdown closes the worker queue first. A worker run in progress stops at its next step (after the agent, before commit, before or between checks, before push): the card fails with `interrupted: hub stopped during the worker run`, nothing is pushed and the worktree is kept. A card still `running` after a crash or kill is marked failed (`interrupted: hub stopped while the worker was running`), and the owner is told, on the next `hub serve` start; that recovery is skipped while another process (a `hub card approve`) holds the run lock. A failed card keeps its worktree under `<hub home>/data/worktrees/<id>` for inspection, except when the worker made no changes or usage paused (both are cleaned up; a usage pause puts the card back to approved). An interrupted card's worktree may remain there and is cleared on that card's next run. A failed card whose worker changed nothing and committed nothing (an agent error such as an expired login, or a worktree that could not be created) has its worktree and local branch removed at once: each is a full checkout plus `node_modules`, about 1.3 GB. A failed agent call keeps the agent's own message in the card result and the run summary (for example `worker ended with status error: Failed to authenticate: OAuth session expired…`); the run page shows it as **Why it failed**.

**Halt after failures in a row:** after 3 failed cards in a row (`HALT_AFTER`), the worker queue stops taking cards and records why in `hub_state` (`worker_halt`). The Now strip shows "Worker stopped … after 3 failed cards in a row. Last error: …" with **Resume worker** (`POST /api/worker/resume`, same guard as the other write routes); approved cards wait meanwhile. A card that ends done resets the count.

## Releases

The hub proposes releases of the observed repo from its conventional commits; it never decides one by itself.

**How a proposal happens.** After each review the hub (code, not an agent) compares `origin/main` with the newest `vX.Y.Z` tag.

- Below 1.0.0, a `feat` or a breaking change (`!` or a `BREAKING CHANGE:` footer) bumps the minor version and a `fix` or `perf` bumps the patch. From 1.0.0 a breaking change bumps the major version. `docs`, `test`, `chore`, `refactor`, merge commits and non-conventional subjects never trigger a release on their own (D1).
- With no tag yet, the first release is `v0.1.0` over all history (D2).
- The tag will point at the `origin/main` commit recorded when the card was proposed (D3).
- At most one release card is active at a time. A proposal needs 7 days since the last tag or done release card and 7 days since the last rejected or failed one (so a failed release is not re-proposed after every review); `hub release propose --force` skips only these day rules (D4).
- A release card is always created `open`, does not count toward the 10-open-card cap, has severity `info` and module `project`, and is run by the `release-manager` role (D5).

**What approval does.** The hub re-checks that the tag is not on origin, that no newer release tag is on `main` and that the target is still on `main`. It then writes `CHANGELOG.md` itself, has the release-manager agent write the notes in `docs/releases/v<version>.md` (no Bash, nothing else), commits, pushes a `hub/<card-id>-release-v<x>-<y>-<z>` branch (e.g. `hub/175f0462-release-v0-2-0`), creates an annotated tag on the target and pushes only that `vX.Y.Z` tag. No checks run on the branch (Markdown only; the hub verifies which files changed).

**`main` is never pushed.** The tag points at the proposed `main` commit, so the tagged tree does not contain its own CHANGELOG entry. The CHANGELOG and notes arrive on the `hub/<card-id>-release-v<x>-<y>-<z>` branch: fetch it and merge it yourself.

```bash
npm run hub -- release status            # last release: v0.1.1 (2026-10-01) / unreleased: 3 commits (2 feat, 1 fix, 0 breaking) / next: v0.2.0 (minor) / active card: <id> <status>
npm run hub -- release propose           # syncs the observed clone under the run lock, then: created card <id> (Release v0.2.0) | skipped: <reason>
npm run hub -- release propose --force   # same, ignoring the 7-day rule
```

`propose` exits 0 whether it created a card or skipped, and 1 on an error (for example the run lock is held by a review or worker). `status` reads the local clone as it is, so it can lag `origin` until the next sync. The dashboard's Overview shows the latest tag with the number of unreleased commits, and a release card on the Approvals tab shows its version and short target sha.

## Dashboard

A web page for the project's health, module scores, agent activity, what is running now, and the work queue. Every endpoint is `GET` except four writes:

| Route | Body | Answers |
|---|---|---|
| `POST /api/approvals/<id>/approve` and `…/reject` | none | 200, 404, 409 |
| `POST /api/reviews/light` and `…/full` | none | 202 started; 409 `busy` (a review or worker holds the run lock); 409 `no_service` (under `hub dashboard` alone) |
| `POST /api/tasks` | JSON `{ "title", "detail", "runner": "claude" \| "hub" }`, at most 16,384 bytes | 201 with the card; 400; 413 |

Every write needs an `Origin` equal to `http://<the Host header>` and an `X-Hub-Action: 1` header, so another site cannot submit it (403 otherwise). Any other non-`GET` request gets 405.

### Access

The dashboard is local-only, at `http://localhost:4400/` on the Mac that runs the hub. There is no access token and no login. It listens on loopback only (`dashboard.host` must be `127.0.0.1`, `::1` or `localhost`; any other value is a config error), and it answers only requests whose `Host` header is `127.0.0.1`, `localhost` or `[::1]` with the port it is bound to (anything else gets `403 {"error":"forbidden host"}`), so a web page cannot reach it through a hostname rebound to 127.0.0.1. Approvals push branches and tags, so they are never exposed to the network.

An approval needs no secret: any local process on the Mac can approve a card through the dashboard, including a release card that pushes a tag. Web pages cannot (the `Host` and `Origin` guards block them), and agent Bash and worker checks run sandboxed with no access to the dashboard port.

To view it from another device, tunnel to the Mac instead of opening the port: `ssh -L 4400:localhost:4400 <mac>`, then open `http://localhost:4400/` on that device.

### Start it and open it

1. Run `npm run hub -- dashboard` (or `hub serve`, which starts it too). It binds `dashboard.port` from the config (default `4400`) and runs until Ctrl+C.
2. It prints `Dashboard: http://localhost:<port>/`. Open that link in a browser on the Mac.

### What each tab shows

The header shows when the last full review ran and when a light run last updated checks and tests (or the last run, on Agent operations). It marks the data **Stale** when the last full review is over 26 hours old, because light runs only carry the judged scores forward. The page refreshes every minute. The conversation view of a run does not auto-refresh; reopen it to refresh.

- **Overview**: overall health score with its change against the previous review, routes built, tests, latest release, health by dimension, top open risks and the release timeline.
- **Modules**: every module scored on domain fit, tests, security and docs. Select a module for its reasons and open findings.
- **Timeline**: a Gantt of every job in the last 6 hours, 24 hours or 7 days (6 h by default), one row per area. A **Waiting to start** tile counts approved jobs that have not started, with how long ago the oldest was approved; it updates with the Now strip. Waiting jobs have no bar until they start.
  - **Rows:** "Reviews (whole project)" for light, full and smoke runs; each module, for hub-worker runs on that module's cards and for Claude-session tasks; and "Whole project" for project-wide cards and tasks.
  - **Bars:** each bar runs from the job's start to its end, and a running job reaches the "now" line. Colour shows the status (running, done, partial, failed, paused), and the legend, tooltip and table view also name it.
  - **Flags:** a "!" marks a stalled job. That is a run with no agent activity for its per-call timeout plus an hour, or a Claude task with no update for 24 hours. A "◂" marks a job that started before the window.
  - **Figures above the chart:** jobs running now, jobs in the window, busy time (job durations summed and clipped to the window) and the number stalled.
  - Overlapping jobs in one area stack into extra rows. The data comes from `GET /api/timeline?hours=6|24|168`. The tab refreshes with the Now strip while anything runs.
- **Team**: who worked with whom in the last 6 hours, 24 hours (default) or 7 days, as a graph in three columns. The columns are You and Schedule, then the Reporter (the orchestrator) above the Cards board, then the reviewer agents and the workers (fixer, tester, documenter, release manager, researcher, Claude session). The Agent operations runs list names each worker run's role (a researcher run carries the "web" badge); open a run to read all its messages, tool calls (web searches and fetches included) and output.
  - Lines show reviews started (dotted), messages between the Reporter and each agent (solid, "sent · back"), and cards and tasks (dashed): cards raised by a reviewer's findings, your decisions, and tasks handed to a worker role. Thicker means more; arrows point the way things flow.
  - A box shows the agent's calls and counted tokens in the window; anything working right now has a dot and "Running now", and its lines are drawn in the accent colour.
  - Select a box or a line to list the latest messages (first 300 characters, as stored, after secret redaction) and tasks below the graph, each with a link to its run. A table view lists every connection. The data comes from `GET /api/team?hours=6|24|168`; the tab refreshes with the Now strip while anything runs.
  - **Play back** replays the window on the graph: a play/pause button, a time slider and a length (the whole window in 30 s, 1 min or 3 min). Lines start empty and their counts grow as the messages, cards and tasks happened; boxes light up while their agent call ran; lines that just carried something turn blue. Above the graph, a line of cumulative counted tokens with a playhead ("Tokens used by 08:33: 2.6M of 3.1M") and the latest five events. **Live view** returns to the live graph. Data: `GET /api/team/playback?hours=6|24|168` (every flow on the same link ids as the graph, and every agent call with start, end and tokens; at most 5,000 messages).
- **Delivery**: see [Delivery](#delivery) below.
- **Agent operations**:
  - **Plan usage**: the 5-hour and 7-day windows as reported by the Claude CLI, with the reset time in your local time. They are account-wide, so they include your own Claude sessions, not only the hub's agents.
  - **Counted tokens per day** for the last 14 days (input + output + cache writes; cache reads are excluded because they don't count against budgets).
  - **Agents**: invocations, failures, counted tokens and API-equivalent per role.
  - **Runs**: newest first. Select one to read its conversation: every message `from → to` in order, and for each reply its status, tokens (cache read listed separately), API-equivalent, duration and the CLI's init line (tools · permission mode · API source). Tool calls and the system prompt are collapsed; tool output over 4,000 characters is cut and marked. Long runs load 200 messages at a time.
- **Now** (above every tab): each running review or worker with its elapsed time and counted tokens against the run's cap; Claude's tasks in progress with their latest note; and up to 5 approved cards waiting to be picked up, with who picks each up. A run older than its type's timeout plus 10 minutes is marked **Stuck?** (a crash can leave a run `running`); a Claude task with no update for 24 hours is marked **No update in 24 h**. Under `hub dashboard` alone it says that approved hub-worker cards wait for `hub serve`. It polls every 10 seconds while anything runs or waits, else every minute.
- **Work** (formerly Approvals): **Run light review** and **Run full review** (the full one asks first: up to 3,000,000 tokens), and a **New task** form (title, what should be done, and who does it: the Claude session or a sandboxed hub worker). Your task is approved as soon as you add it. Below that: cards waiting for you (severity, module, title, worker role, age) with **Approve** and **Reject**. Approve asks once more ("A worker will start now and push a hub/* branch to origin.") before it starts a worker. Tick several cards (or **Select all**) and use **Approve selected** or **Reject selected** to decide them in one go: Approve asks once for the whole selection, saying how many start hub workers, go to the Claude session or start a release; the cards are then decided one by one through the same route, and any that fail keep their reason on the card. Each dashboard decision frees an open slot, and the oldest queued card takes it at once (and is sent to Telegram under `hub serve`) instead of waiting for the next review. Then **Running** (with the branch), **Up next** (approved cards not started yet, in the order they start, each numbered with its turn for the hub worker: "Next for the hub worker", "#2 …"), **Waiting for a free slot** (cards not yet up for your decision, because at most 10 wait for you at a time), and the 50 most recently finished, rejected or resolved cards with their result line. Each card shows its id (for `hub card approve|reject <id>`). A note says whether Telegram is on. Under `hub serve` an approval starts the worker queue at once; under `hub dashboard` alone the card waits for the next `hub serve`.

Before the Reporter's first nightly run, Overview and Modules show "No review yet".

### Delivery

There is no pull-request flow here. A **merge request** is a card branch (`hub/<id>-…`) merged into `hub/integration`, by the worker or by the Claude session ("merged by session" on the card). A **release to main** is main moving: a local fast-forward to `hub/integration`. The Delivery tab counts both over a period: **Today**, **7 days** (default), **30 days** or **All**.

- **Tiles:** non-merge commits on `hub/integration` and on main with lines added and removed; merge requests merged (by the worker or by the session); open merge requests (done cards whose branch is not on `hub/integration`, with the oldest one's age); main moves with the commits they brought; and how far `hub/integration` is ahead of main, with the oldest unmerged commit's age.
- **Charts:** commits on `hub/integration` and merges per day for the period. The tooltip and table view also give main commits and main moves per day.
- **Cards:** the cards approved in the period, and how many of them are done, integrated and on main. Below that, the median lead time from approval to the merge commit (merges in the period) and from the merge to the main move that took it (main moves in the period).
- **Merge requests:** merge conflicts and failed checks reported by hub cards that finished in the period, merges by module, and the top modules by commits. A commit counts for the module of the card whose merge brought it in; direct commits and main syncs count as "Other / direct".
- **Lists:** open merge requests, oldest first, with their reason and a link to the Branches tab, and each main move with its commit count.

The figures come from the same repository and refs as the Branches tab (the observed clone's local origin, else its `origin/*` refs). The tab reads the `hub/integration` first-parent history, its commits with `--numstat`, main's commits, main's reflog (one entry per move) and `main..hub/integration`. Each git call has a timeout, and the result is cached for 60 seconds. Without git, the tab says so and shows only the card figures. Data: `GET /api/delivery?period=today|7d|30d|all`.

The Telegram daily summary adds a `Delivery (24 h)` line (commits, merges, open merge requests, `hub/integration` ahead of main), and `/status` adds the same figures for today.

### "≈ $X API-equivalent · not billed"

Every dollar figure on the dashboard is the Claude CLI's own estimate of what the same tokens would cost at API list prices. The hub runs on your Claude subscription, which is not billed per token, so nothing is charged. Use the figure to compare runs and agents, not as a bill. The limits that actually apply are the plan-usage windows.

### Screenshots

`scripts/dashboard-screenshot.mjs` captures every tab, and the newest run's conversation, at 1280×800 and 390×844 in light and dark mode into `<hub home>/data/screenshots/` (gitignored). It uses Playwright from `e2e/node_modules`; if that is missing it prints how to install it (`cd e2e && npm install && npx playwright install chromium`).

With the dashboard running, from `hub/`:

```bash
HUB_DASHBOARD_URL=http://127.0.0.1:4400 node scripts/dashboard-screenshot.mjs
```

`HUB_DASHBOARD_URL` defaults to `http://127.0.0.1:4400`. It exits 1 if a page logs a JavaScript error or scrolls sideways.

## frontend-build and frontend-smoke checks

After the frontend lint, type-check and tests, the checks run `vite build` (`frontend-build`). If the build passes, `node src/reporter/frontendSmoke.ts dist` (`frontend-smoke`) opens `/login` from the build in headless system Chrome. That is the Chrome Playwright's `chrome` channel uses (`/Applications/Google Chrome.app`); set `HUB_CHROME_PATH` to override it. The smoke check fails on any uncaught page error (including unhandled rejections) or a blank `#root`. It needs no backend and no port. Chrome is driven over a DevTools pipe, and the build is served through the DevTools Fetch domain on `http://127.0.0.1:4173`. Every other request is refused. If Chrome cannot start, the check reports `error`, not `pass`. In worker sandboxes this needs the profile rule that lets checks bind Unix sockets under the temp dir; Chrome's profile singleton needs one.

## Where data lives

`<hub home>/data/hub.db` (SQLite, gitignored), `<hub home>/data/prompts/` (system prompt files per invocation) and `<hub home>/data/worktrees/<card>` (worker worktrees).

`observedRepoPath` and `dataDir` must not be inside a temp directory (`/private/tmp`, `/private/var/folders` or `os.tmpdir()`, after resolving symlinks and letter case). The sandbox that runs worker checks lets them write to those directories, so `hub` refuses such a config with a `ConfigError`, and `createWorktree` refuses it again. The check is skipped only when `VITEST` is set, because the test suite builds its clones in temp directories.
Values from the configured `secretEnvFiles`, plus every `.env` / `.env.*` file (not `*.example`) discovered up to 4 levels under `observedRepoPath`, are redacted before anything is stored or printed, as are credentials inside URLs (`https://user:secret@host`, `https://token@host`). An unreadable env file is an error, not a silent skip.

## Score formulas

All scores are rounded integers clamped to 0..100. Measures come from the repo (`hub/src/reporter/measures.ts`), formulas from `hub/src/reporter/scoring.ts`.

- **tests** = `round(100 × referenced/total × passed/(passed+failed))`. `referenced/total` is the share of the module's existing frontend and backend files whose basename (without extension) appears in some test file. It is 0 when `total` or `passed+failed` is 0.
- **security** = `max(0, 100 − 40·critical − 20·high − 8·medium − 2·low)`.
- **docs** = `round(50 × present/3 + 50 × quality/100)`, where `present` counts which of requirements, plan and spec have at least one `.md` file. When `quality` is null it is `round(100 × present/3)`.
- **overall** = the rounded mean of the non-null dimension scores, or null if there are none.
- **project** = each dimension is the rounded mean over the modules that have it; project `overall` is the mean of the project's domain, tests, security and docs.

## Tests

```bash
npm test
npm run typecheck
```
