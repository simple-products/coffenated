# Onboarding and running many projects

The target workflow: give the hub a git repository; it analyses the repository, proposes the project's config,
agents and workflow; after one approval by the owner the project is run automatically, and the hub shares its
resources between projects by priority.

## 1. Onboarding a repository

| Step | What happens | Agent tokens |
|---|---|---|
| Register | `hub project add <git-url> --priority P2` or "Add project" on the dashboard. A read-only clone in `data/projects/<id>/observed`. | none |
| Scan | A deterministic scan records facts: languages, manifests (`package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`, `*.csproj`, `pom.xml`), scripts, CI workflows, Dockerfiles, docs, an existing `CLAUDE.md`/README. | none |
| Analyse | A read-only onboarding agent reads the facts and the code and proposes, as JSON the hub validates: modules, packages with their check commands, domain areas, reviewers and cadence, domain expert prompts, fixer conventions, and the workflow (review cadence, auto-approve policy). Generated agents pass the same rules as hand-written ones (`roles.ts`: read-only reviewers cannot edit; Bash only through listed command patterns). | one run |
| Baseline | The hub runs the proposed checks on the clean clone. Checks that cannot run are dropped; failures already present are recorded as the baseline so they do not become a flood of cards. | none |
| Owner approval | The proposal is shown as an onboarding card listing every generated file; the owner edits or approves it. Required once: generated prompts and command allow-lists decide what agents run, and some nodes (Windows) have no OS sandbox. | none |
| Activate | Files go to `<hub home>/projects/<id>/`, the project is enabled, a first light review calibrates it. | review |
| Re-analyse | When the repository changes shape (a new package, manifest or toolchain) the hub proposes a config update as a card. | on change |

Generated project context stays in the hub (`projects/<id>/`); proposing a `CLAUDE.md` to the repository as a card
branch can come later.

### Checks as data

Checks move from the hard-coded frontend/backend list (`src/reporter/checks.ts`) to the project profile, per package:

```json
{ "id": "api", "dir": "services/api", "stack": "python",
  "checks": [{ "name": "lint", "cmd": "ruff", "args": ["check", "."], "parser": "exit-code" },
             { "name": "tests", "cmd": "pytest", "args": ["--junitxml={out}"], "parser": "junit-xml" }] }
```

Only parsers stay in code (eslint-json, tsc, vitest/jest-json, junit-xml, exit-code), so most new stacks are data.

## 2. Running projects automatically

- Per-project approval policy (proposed at onboarding, confirmed by the owner): for example low and medium findings
  auto-approved within budget; high, critical and schema changes wait for the owner.
- Per-project schedule, halt, integration branch and state: one failing repository never stops the others.
- Feedback: comments and "request changes" on a card rerun it with the owner's note. Repeated reasons become a
  per-project conventions file, proposed as a config update card.

## 3. Resources by priority

Resources: Claude subscription capacity (5-hour and 7-day windows, per node), worker slots, review runs.

- Each project has a priority tier, P0 to P3, with a weight behind it (P0 8, P1 4, P2 2, P3 1), and optionally a daily
  token cap and a minimum share.
- Next job: weighted fair queuing. The eligible project with the lowest recent token spend divided by its weight goes
  next; within a project, severity then age. P0 work jumps the queue but never stops a running job.
- Admission: a card's token cost is estimated from history (Productivity records tokens, size and complexity per card);
  a card that would break its project's cap waits.
- Under pressure (a subscription window above about 80%): only higher tiers get work, full reviews move to off-hours,
  low tiers get light reviews only.
- Placement across nodes: project requirements (sandbox, toolchain, OS) matched against node capabilities, preferring
  the node with the most subscription window left.

## Delivery order

1. Project context and project-scoped data: every write tagged with its project, project state namespaced, legacy data
   adopted by the configured project. **Done:** card, review and run writes carry `project_id`; card and review stores
   read only their project (card ids stay hub-wide); migration v15 makes findings and live cards unique per project;
   project-owned `hub_state` keys live under `p:<id>:` (`src/projects/state.ts`), hub-wide ones (subscription pause,
   heartbeat, Telegram, supervisor ledgers) do not; `adoptLegacyProject` moves pre-project rows and keys to the
   configured project once.
2. Checks from the project profile. **Done:** `<hub home>/projects/<id>/profile.json` (optional; validated by
   `loadConfig`, a broken one is a config error) lists packages and their checks; without it the built-in
   frontend/backend profile runs the same checks as before. Reviews, worker cards, the integration branch, the AI
   supervisor and dependency installs all take their packages from it. Parsers: `eslint-json`, `tsc`, `jest-json`,
   `junit-xml`, `smoke`, `exit-code`. A `tests` check is named `tests` or `*-tests`; only failed test checks are rerun.
   Dependency installs are still npm (packages with a `package-lock.json`); other package managers come with stack
   packs (roadmap slice 7). Example:

   ```json
   { "id": "geo", "name": "Geo", "noCheckSuffixes": [".md"],
     "packages": [
       { "id": "api", "dir": "services/api", "checks": [
         { "name": "lint", "kind": "lint", "cmd": "ruff", "args": ["check", "."], "parser": "exit-code" },
         { "name": "tests", "kind": "tests", "cmd": "pytest", "args": ["-q", "--junitxml={out}"], "parser": "junit-xml" } ] },
       { "id": "web", "dir": ".", "checks": [
         { "name": "build", "kind": "build", "cmd": "npm", "args": ["run", "build"], "parser": "exit-code" } ] } ] }
   ```

   Placeholders in args: `{out}` (report file), `{testWorkers}`, `{smokeScript}`. `cmd` is a program on PATH, run
   without a shell; `needs` names an earlier check in the same package; `optional` checks run only when asked.
3. Onboarding: scan, onboarding agent, baseline, approval card, activation; "Add project" on the dashboard.
   **Done:** `hub project add <git-url> [--id] [--branch] [--priority P0-P3]`, `hub project list|show|approve|reject|retry`,
   and the same on the dashboard's Projects tab (add form, proposal files, Approve/Reject; one job at a time).
   Code in `src/onboarding/` (scan, proposal, onboard), the read-only `agents/onboarder.md` role, run type `onboard`
   with its own budget. Order changed for safety: **the owner approves before anything from the proposal runs**;
   approval then installs dependencies, runs the baseline, drops checks that error, records already-failing ones, and
   copies the files to `<hub home>/projects/<id>/` (enabled in the `projects` table). Generated agents are written by
   the hub with fixed read-only frontmatter (Read/Grep/Glob, no edit, no Bash); the agent supplies only their name,
   description and prompt, and may not reuse a hub role name. `conventions.md` is added to every agent's system
   prompt for that project.
4. Priority scheduler across projects, budgets, a Usage view; per-project approval policy. **Done:** `hub serve` runs
   the configured project plus every active onboarded project (`src/projects/runtime.ts`), each with its own worker
   queue, review scheduler, state, halt and data dir (`<data dir>/projects/<id>/`: clone, worktrees, run lock,
   dependency cache); a project whose files fail to load is logged and skipped. Shared once: Telegram poller, daily
   summary and serve link (configured project), host sampler. `src/projects/capacity.ts` shares the hub:
   - worker slots (`workerSlots`, hub-wide): a free slot goes to the project with a ready card and the lowest
     (24 h counted tokens + 200k per running card) ÷ weight; a released slot kicks the projects that wait;
   - reviews: one at a time hub-wide; among projects with one due, the highest weight first; the owner's dashboard
     button waits only for a review already running;
   - daily cap (`dailyTokenCap`, rolling 24 h of input + output + cache-creation tokens): a capped project starts
     neither cards nor scheduled reviews;
   - pressure: when a subscription window sampled in the last hour is at 80% or more and several projects share the
     hub, only P0/P1 start new work.
   Review cadence comes from `workflow.json`: `daily`, `weekdays` or `weekly` (Mondays) means one light review at
   10:00 and a full review on Sunday 02:00–07:59 (6-day cooldown); the configured project keeps every-2-hours.
   `workflow.json`'s `autoApprove` decides which severities skip the owner (critical and high never do). Priority and
   cap live in `projects.settings_json`: `hub project set <id> [--priority P0-P3] [--cap <tokens>|none]`, or the
   Usage and priority table on the Projects tab (`POST /api/projects/<id>/settings`); serve applies an edit within a
   minute. `hub project usage` and `GET /api/usage` show spend (24 h, 7 days, API-equivalent cost), share against the
   fair share, queue counts and the top roles per project. Not yet: per-card cost estimates for admission, minimum
   shares, moving full reviews to off-hours under pressure.
5. Feedback loop: comments, request changes, learned conventions. **Done:**
   - Per-project views: every dashboard API call takes `?project=<id>` (an active project; 404 otherwise), which swaps
     the config, cards, findings, modules and feedback behind Overview, Modules, Work, Delivery, Branches and Now;
     runs, Timeline, Team and Agent operations stay hub-wide. The header shows a project picker once two projects are
     enabled; new tasks and decisions then go to the chosen project, and its review buttons start its own review.
   - Feedback on any card (table `card_feedback`, migration v16): **comment** (a card not run yet passes it to its
     worker's prompt), **request changes** on a done or failed hub card (opens an approved follow-up task in the same
     project and module, with the owner's words, the original card and its result), and **reject with a reason**.
     Dashboard: the "Give feedback" box on each card (`POST /api/cards/<id>/feedback`); CLI:
     `hub card comment|changes <id> <text>`, `hub card reject <id> [reason]`, `hub card feedback <id>`.
   - Learned conventions (`src/feedback/learn.ts`, table `convention_proposals`): once a project has 3 feedback items
     no proposal has used (at most every 6 h, never while capped or yielding to pressure), hub serve asks the read-only
     `conventions-keeper` agent (run type `learn`, 200k-token budget) to rewrite the project's `conventions.md`.
     One proposal waits at a time; nothing changes until the owner accepts it on the Projects tab or with
     `hub project conventions <id> accept|reject` (`learn` asks now; no argument shows the file and the proposal).
     A reply that teaches nothing general marks the feedback used without a proposal. The accepted file goes to the
     project's directory (`projects/<id>/conventions.md`), which every agent of the project already reads.
6. Nodes: worker processes that lease jobs; machines that bring their own subscription. **Done:** see
   [nodes.md](nodes.md). The coordinator is the machine running `hub serve`; a node contributes its own Claude login
   and CPU (`hub node`), leases cards by project priority and its tools, pushes the branch, and the coordinator merges
   it and records the node's tokens against the project. Registered with `hub nodes add <name>` (token, hashed).
