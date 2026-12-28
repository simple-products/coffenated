# Security

The hub runs AI agents that write and run code on your machine, so its safety rules are part of the product.

## What the hub does

- **Agents work in their own git worktree**, never in your checkout, and the hub, not the agent, commits. Every commit is
  scanned for known secrets before it is made, and the hub pushes only `hub/*` branches and release tags. It never pushes `main` to a remote (the optional AI supervisor may fast-forward `main` only in a local origin).
- **Worker agents may run only an allow-list of commands** (tests, type-check, lint, `git status`, `git diff`). Anything
  else is denied without asking. They cannot edit `.git` or read the hub's own `.env` (for example a Telegram bot token).
- **On macOS**, the checks the hub runs (lint, tests, build) and the commands workers run are sandboxed with
  `sandbox-exec`: no network beyond localhost, and writes only inside the card's worktree.
- **The dashboard listens on 127.0.0.1 only.** Other devices reach it only through a private HTTPS proxy you run (for
  example Tailscale) and only after pairing; a worker node authenticates with its own token.

## What it does not do

- **On Windows there is no OS sandbox** (`"sandbox": "none"`). The checks and the commands workers run execute directly
  as your user, with your network access. The allow-list and deny rules above still apply.
- **Linux has no checks sandbox either**; the hub is not tested there.
- It cannot make an untrusted repository safe. Its own tests, scripts and build run on your machine. Only add
  repositories you trust.

## Reporting a vulnerability

Report it privately through GitHub's "Report a vulnerability" on this repository. Please do not open a public issue for
it. Never put tokens, keys or customer data in an issue or pull request.
