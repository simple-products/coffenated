# Worker nodes

A worker node is another machine that runs hub cards with **its own Claude login and CPU**. The coordinator is the
machine running `hub serve` with the database; it keeps every card, review, run and token count, and hands nodes
cards to run. Nodes never see the coordinator's database, secrets files or Telegram settings.

## Set up

On the coordinator:

1. Turn the node API on in the hub config and restart `hub serve`. The simplest private setup is Tailscale: the API
   listens on this machine only and `tailscale serve` gives it HTTPS on your tailnet (no firewall rule needed):

   ```json
   "nodes": { "host": "127.0.0.1", "port": 4410, "url": "https://<machine>.<tailnet>.ts.net:4410" }
   ```

   ```sh
   tailscale serve --bg --https=4410 http://127.0.0.1:4410
   ```

   `url` is the address nodes use; without it, `http://host:port` (then bind `host` to a LAN or VPN address and allow
   the port in the firewall). The API is a bearer-token API: never expose it to the internet.
2. Register the node: `hub nodes add mac`. The token is shown once (`hub nodes rotate mac` makes a new one), with the
   install command.

On the node (macOS or Linux), with git and Claude Code installed and logged in, and git able to push to the projects'
remotes:

```sh
curl -fsSL https://<machine>.<tailnet>.ts.net:4410/node/v1/install.sh | sh            # 2 slots
curl -fsSL https://<machine>.<tailnet>.ts.net:4410/node/v1/install.sh | sh -s -- --slots 3
```

No clone of the hub is needed. The installer:
- installs Node.js 26 from nodejs.org (checksum-verified) into `~/.coffenated-node/node` when no Node 26+ is on PATH;
- asks for the token on the terminal and keeps it in `~/.config/coffenated/node.env` (mode 600);
- downloads the agent (one bundled file, built by the coordinator from its own source: `GET /node/v1/agent.mjs`, token
  required, checked against its `X-Hub-Agent-Version`);
- runs it as a login service that restarts it: a LaunchAgent `com.coffenated.node` on macOS (log
  `~/Library/Logs/coffenated-node.log`), a systemd user unit `coffenated-node` on Linux (`journalctl --user`).

Run the installer again to change the slots or after a token rotation; `… | sh -s -- --uninstall` removes it all.
A node installed before the rename to Coffenated keeps working under its old names (`~/.development-hub-node`,
`com.development-hub.node`); run the installer again to move its folder and token to the new names and remove the old
service.
The agent **updates itself**: each heartbeat reply names the coordinator's agent version; when it differs, the node
downloads it, checks it, replaces its file, finishes its running cards and exits, and the service starts the new one.

From a clone of the hub, `hub node --coordinator <url> --slots 2 [--data <dir>] [--sandbox none|seatbelt]` (token in
`HUB_NODE_TOKEN`) still works, without self-update.

`hub nodes list` on the coordinator shows each node, whether it is online, its slots, subscription use, cards running,
and programs it lacks.

## What happens

- **Heartbeat** (every 30 s): the node reports its OS, slots, sandbox (`seatbelt` on macOS, else `none`), its subscription windows, and which of the
  programs the coordinator asks about (`git` and every enabled project's check programs) it has on PATH. The
  heartbeat renews the leases of the cards it is running.
- **Lease**: with a free slot, the node asks for a card. The coordinator picks among projects the node can run (the
  project has a git remote, the node has all its check programs, the project is not at its daily cap), lowest
  spend-for-priority first, the same order the hub's own worker slots use. When the node's own subscription is at 80%
  or more, only P0/P1 projects. Release cards always run on the coordinator. A leased card is `running` with
  `node_id` set to the node's name.
- **Run**: the node clones the project into its data dir (once), writes the agents, modules, profile and conventions
  the coordinator sent, and runs the card with the hub's own card runner: worktree, worker agent (with the owner's
  comments on the card), commit, checks, push of the `hub/*` branch. It does not merge.
- **Finish**: the node reports the outcome and its token use. The coordinator records the tokens as invocations of a
  worker run of that project (so budgets, caps and the Usage view count them; the node's subscription windows do not
  count as the coordinator's pressure), merges a branch whose checks passed into `hub/integration`, and finishes the
  card. A conflict requeues the card once, as for local cards. A node that hit its usage limit puts the card back.
- **Leases expire** after 10 minutes without a heartbeat: the card goes back to approved for anyone to take. A hub
  restart does not fail cards that nodes hold.

## Limits (for later)

- No TLS of its own: use a private network, or HTTPS through `tailscale serve` as above.
- A node runs only projects with a git remote (the configured project needs `observedRemote`).
- Database migrations for scratch databases (`scratchDb`) are not available on nodes.
- The dashboard does not yet show nodes; use `hub nodes list`.
