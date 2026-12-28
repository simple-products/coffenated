# Architecture

Development Hub is a local service that runs AI coding agents on one or more repositories, with a human in the loop.
This page describes how it is put together. It names no product, machine or network.

## Parts

| Part | What it does |
|---|---|
| **Coordinator** (`hub serve`) | Owns the database and the queue. Schedules reviews, turns findings into approval cards, hands approved cards to workers, integrates results, sends notifications. |
| **Dashboard** (`hub dashboard`) | Local web UI: overview, modules, timeline, team, branches, delivery, agent operations, work, productivity, projects. Read-mostly; decisions are made here or by message. |
| **Supervisor** (`hub supervise`) | Separate scheduled job that checks the coordinator, the dashboard and local services, raises alerts and restarts what it can. |
| **Workers** | Run one card at a time in an isolated git worktree, inside a sandbox, then check, commit, push and integrate. Today the worker runs inside the coordinator process; a separate node process is on the roadmap. |
| **Database** | One SQLite file (WAL), changed only by append-only migrations. Holds cards, runs, messages, findings, scores, phase timings, sizes and host samples. |

## Layout on disk

- **Code**: this repository.
- **Hub home** (`HUB_HOME`, default: the checkout): `.env` (secrets such as a bot token), `config/hub.config.json`,
  `data/` (database, observed clone, worktrees, logs) and `projects/<id>/`.
- **Project** (`projects/<id>/`): `modules.json` (the areas of the repository), `reviewers.json` (who reviews what, how
  often) and optional role prompts in `agents/` that replace or extend the generic ones.

## Flow of one card

1. A reviewer (a scheduled agent run) or a person creates a **card**: a finding, a task, a plan, a research question or a release.
2. A person approves it (dashboard or chat message); low-severity cards can be approved automatically for off-hours.
3. A worker creates a worktree and a branch `hub/<id>-<slug>` from the observed clone.
4. An agent edits inside a sandbox: write access only to the worktree, no network beyond localhost, no access to the hub's secrets.
5. The hub runs the project's checks (lint, type-check, tests, per package) under a sandbox, with one automatic rerun on test failures.
6. The hub, not the agent, commits (after scanning staged changes for secrets) and pushes only the card branch.
7. The branch is merged into `hub/integration`; the integration branch is checked again. Releases are proposed from there.

Every step records its start and end, so the Productivity tab can show where time went (queued, setup, agent, checks,
reruns, push, integration), next to the size and complexity of the change.

## Safety rules

- Agents never push, merge or commit; the hub does, through one guarded push function.
- A worktree is verified before commit: no nested repositories, no gitlinks, no symlinks leaving it, an unchanged `.git` pointer.
- Secrets known to the hub are redacted from everything shown, stored or sent.
- Approvals come only from the dashboard (same origin, custom header) or the owner's chat; agent-written code cannot reach either.
- A usage-limit pause halts the queue and resumes by itself.

## Projects, nodes, batches and stacks (roadmap)

See [roadmap.md](roadmap.md). In short: several projects share one coordinator; workers become separate **nodes** that
lease jobs over an API; a node can run a **batch** of cards (code, test and land them together with checkpoints); and a
project declares its **stacks** (languages and toolchains) in a profile so a new technology is added by data and an
owner-approved provisioning step, not by code.

## Extending

- A new project: add `projects/<id>/` with a `modules.json` and `reviewers.json`, set `projectId` and `observedRemote` in the config.
- A new role: add a Markdown prompt with the frontmatter used by the files in `agents/`.
- A new check profile: see `src/projects/profile.ts` (packages, paths that need no checks).
