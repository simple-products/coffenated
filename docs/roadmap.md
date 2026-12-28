# Roadmap

Delivered in vertical slices, each merged and visible on the dashboard.

| # | Slice | Result |
|---|---|---|
| 1 | Analytics and projects | Phase timings, change size and complexity per card, backfill, Productivity and Projects tabs, slow-week alert, project profile. **Done.** |
| 2 | Own repository | The hub lives in its own repository, with its home (`HUB_HOME`) and projects kept apart from the code. **In progress.** |
| 3 | Nodes | A node API with leases, a local node first, then a separate `hub-node` process with a sandbox provider per platform; placement; a Nodes tab. |
| 4 | Batching | Node-owned batches: each coded card is pushed as a checkpoint, the node merges and lands its own batch by compare-and-swap, a land lease after repeated lost races, an audit tripwire, a Batches view. |
| 5 | Host move | Coordinator and database on another machine, with this one re-enrolled as a node. |
| 6 | Many projects | Onboarding by git URL, priority-based scheduling across projects, per-project isolation. Ordered before nodes; see [onboarding.md](onboarding.md) for the design and its own delivery order. **Steps 1–5 done (project-scoped data, checks from the profile, onboarding, one serve running every project with priority-weighted slots, daily caps and a Usage view, per-project dashboard with feedback on cards and learned conventions, worker nodes that lease cards with their own subscription: [nodes.md](nodes.md)). The dashboard is an installable app with an all-projects Home, phone access through a private HTTPS proxy with paired devices, and Web Push: [app.md](app.md).** |
| 7 | Stacks | Stack packs (languages and toolchains), capabilities, provisioning approved by the owner, stack-aware sandbox and verification, safe profile changes. Checks from the project profile are pulled forward into slice 6. |

## Principles

- Recording never fails a job: timing data is optional.
- Migrations are additive and run on a copy first.
- Anything that changes behaviour is behind a config flag until it has run for a day.
- The coordinator is the only writer of shared state; nodes never touch the database.
