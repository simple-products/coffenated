import { afterReview } from '../approvals/afterReview.js';
import { INTERRUPTED_RESULT, type Card } from '../approvals/cardStore.js';
import { ownerAlive, type ProcessOwner } from '../processOwner.js';
import { requestReview, serveAlive, startServeLink } from '../serveLink.js';
import type { DashboardServerDeps } from '../dashboard/server.js';
import { telegramConfigured, type Bootstrapped } from '../bootstrap.js';
import type { ReviewOutcome } from '../reporter/run.js';
import { reviewDue, startScheduler, storedPause, type RunNowResult, type Scheduler, type SchedulerOptions } from '../scheduler.js';
import { projectHasRepository } from '../projects/repository.js';
import { createCapacity, createCapacityReads, type CapacitySnapshot } from '../projects/capacity.js';
import { LEARN_MIN, proposeConventions } from '../feedback/learn.js';
import { createCoordinator, type Coordinator } from '../nodes/coordinator.js';
import { createNodeRegistry } from '../nodes/registry.js';
import { createNodeServer, NODE_API_PREFIX } from '../nodes/server.js';
import { lazyAgentBuild } from '../nodes/bundle.js';
import { installScript, nodeApiUrl } from '../nodes/installScript.js';
import { activeProjects, bootstrapProject, readSettings, weightOf, type ProjectRuntime } from '../projects/runtime.js';
import { createTelegramClient, type TelegramClient } from '../telegram/client.js';
import { acquireRunLock } from '../runLock.js';
import { integrationAhead } from '../supervisor/supervise.js';
import { deliveryHeadline } from '../dashboard/delivery.js';
import { buildDailySummary } from '../telegram/dailySummary.js';
import { createNotifier, type Notifier } from '../telegram/notifier.js';
import { conventionsMessage, createPushSender, projectNames, pushSubject, withPush, type PushSender } from '../push/push.js';
import { startTelegramPoller } from '../telegram/poller.js';
import { freeBytesAt } from '../workers/disk.js';
import { caffeinate } from '../workers/keepAwake.js';
import { backfillSizes } from '../productivity/backfill.js';
import { startHostSampler } from '../productivity/host.js';
import { startWorkerQueue, type WorkerDeps, type WorkerQueue } from '../workers/queue.js';

export interface Telegram {
  client: TelegramClient | null;
  chatId: string | null;
  notifier: Notifier;
  /** Web Push to the app on this machine and paired devices (no subscriptions = nothing sent). */
  push?: PushSender;
}

export interface ServiceOverrides {
  /** Telegram HTTP (tests); default global fetch. */
  telegramFetch?: typeof fetch;
  /** Worker run (tests); default runCard. */
  runCard?: (d: WorkerDeps, card: Card) => Promise<Card>;
  /** Review run (tests). */
  runReview?: SchedulerOptions['runReview'];
  /** Worker-queue retry delay (tests). */
  retryMs?: number;
  /** Scheduler tick (tests). */
  tickMs?: number;
  /** Serve-link poll (tests). */
  linkPollMs?: number;
  /** Whether a run's owner process is still there (tests); default ownerAlive. */
  ownerAlive?: (o: ProcessOwner) => boolean;
  /** The projects to run (tests); default the configured project plus every active onboarded one. */
  runtimes?: ProjectRuntime[];
  /**
   * Projects activated while serve runs (not in `known`), started on the next kick. Default: active onboarded
   * projects that load; none when `runtimes` is given (tests).
   */
  discover?: (known: Set<string>) => ProjectRuntime[];
}

/** Telegram is on only when both the bot token and the owner chat id are set. */
export function createTelegram(
  boot: Bootstrapped, env: NodeJS.ProcessEnv, log: (line: string) => void, fetchImpl?: typeof fetch,
): Telegram {
  const token = env['HUB_TELEGRAM_TOKEN'] ?? '';
  const chatId = env['HUB_TELEGRAM_CHAT_ID'] ?? '';
  const redact = (s: string): string => boot.redactor.text(s);
  const client = telegramConfigured(env)
    ? createTelegramClient({ token, chatId, redact, ...(fetchImpl ? { fetch: fetchImpl } : {}) })
    : null;
  const names = new Map(boot.modules.map((m) => [m.id, m.name]));
  const push = createPushSender({ db: boot.db, subject: pushSubject(boot.config.dashboard), log: (l) => log(redact(l)) });
  const notifier = withPush(createNotifier(client, boot.notes, (l) => log(redact(l)), {
    moduleName: (id) => names.get(id) ?? id, redact,
  }), push, projectNames(boot.db));
  return { client, chatId: client ? chatId : null, notifier, push };
}

/** afterReview with the stored pause; errors are logged (redacted), never thrown. */
export async function afterReviewSafe(
  deps: WorkerDeps & { redactor: Bootstrapped['redactor'] }, outcome: ReviewOutcome, log: (line: string) => void,
): Promise<void> {
  try {
    const release = { config: deps.config, exec: deps.exec, now: deps.now };
    const res = await afterReview({ ...deps, release }, outcome, storedPause(deps.store));
    if (res.release && 'created' in res.release) {
      log(deps.redactor.text(`release proposed: card ${res.release.created.id} (${res.release.created.title})`));
    } else if (res.release?.skipped.startsWith('error:')) {
      log(deps.redactor.text(`release proposal failed: ${res.release.skipped.slice('error:'.length).trim()}`));
    }
  } catch (err) {
    log(`after-review failed: ${deps.redactor.text(err instanceof Error ? err.message : String(err))}`);
  }
}

export const INTERRUPTED_RUN_SUMMARY = 'interrupted: hub stopped while this run was going';
/** `hub smoke` takes no run lock; a smoke run younger than this may still be live in another process. */
const SMOKE_GRACE_MS = 10 * 60_000;

/**
 * Cards left `running` by a crash or SIGKILL become failed (their run rows too); the owner is told.
 * Call before the worker queue starts. Only while the run lock is free: a held lock means a `hub card approve`
 * in another process is running its card right now, so recovery is skipped (and logged).
 */
export function recoverInterrupted(boot: Bootstrapped, notifier: Notifier, log: (line: string) => void): Card[] {
  const lock = acquireRunLock(boot.config.dataDir);
  if (!lock) {
    log('run lock held by another process; skipped recovering interrupted cards');
    return [];
  }
  let cards: Card[];
  let orphans: string[];
  try {
    cards = boot.cards.failInterrupted();
    for (const c of cards) if (c.runId) boot.store.finishRun(c.runId, 'failed', c.result ?? 'interrupted');
    // Any run still `running` while we hold the lock was left by a crash, kill or reboot (reviews have no card).
    orphans = boot.store.failRunningRuns(
      INTERRUPTED_RUN_SUMMARY, new Date(Date.now() - SMOKE_GRACE_MS).toISOString(),
    );
  } finally {
    lock.release();
  }
  for (const id of orphans) log(`run ${id} was interrupted (hub stopped while it ran); marked failed`);
  for (const c of cards) {
    log(`card ${c.id} was interrupted (hub stopped while its worker ran); marked failed`);
    notifier.workerResult(c).catch((err: unknown) => {
      log(`card ${c.id}: interrupted notice failed: ${boot.redactor.text(err instanceof Error ? err.message : String(err))}`);
    });
  }
  return cards;
}

/**
 * Runs (and invocations) left `running` by a process that is gone, e.g. a stopped `hub card approve`, become failed
 * with INTERRUPTED_RUN_SUMMARY; a hub card still `running` on such a run fails too and the owner is told. hub serve
 * calls this on every queue tick, so the dashboard never shows a run nobody is doing. Needs no run lock: a live
 * owner (this process included) is never touched. Returns the failed run ids.
 */
export function reapOrphanedRuns(
  boot: Bootstrapped, notifier: Notifier, log: (line: string) => void, alive: (o: ProcessOwner) => boolean = ownerAlive,
): string[] {
  const ids = boot.store.failOrphanedRuns(INTERRUPTED_RUN_SUMMARY, alive);
  for (const id of ids) log(`run ${id} was interrupted (its process is gone); marked failed`);
  failCardsOfRuns(boot, ids, notifier, log);
  return ids;
}

/** Hub cards of `boot`'s project still `running` on one of the failed runs `ids` fail too; the owner is told. */
export function failCardsOfRuns(boot: Bootstrapped, ids: string[], notifier: Notifier, log: (line: string) => void): void {
  if (ids.length === 0) return;
  const gone = new Set(ids);
  const cards = boot.cards.list({ statuses: ['running'] }).filter((c) => c.runner === 'hub' && c.runId && gone.has(c.runId));
  for (const c of cards) {
    boot.cards.finish(c.id, 'failed', INTERRUPTED_RESULT);
    log(`card ${c.id} was interrupted (its worker process is gone); marked failed`);
    const after = boot.cards.get(c.id) ?? c;
    notifier.workerResult(after).catch((err: unknown) => {
      log(`card ${c.id}: interrupted notice failed: ${boot.redactor.text(err instanceof Error ? err.message : String(err))}`);
    });
  }
}

export interface HubServices {
  /** Kicks every project's worker queue (pass to the dashboard as onApproved). */
  kick(): void;
  /** Send cards a dashboard decision opened to Telegram, as a review's promotions are. */
  cardsOpened(cards: Card[]): void;
  /** Start a review of the configured project now (the dashboard's buttons); see Scheduler.runNow. */
  startReview(type: 'light' | 'full'): RunNowResult;
  /** Start a review of project `id` now; busy when this serve does not run it. */
  startReviewFor(id: string, type: 'light' | 'full'): RunNowResult;
  /** The projects this serve runs (the configured one first). */
  projects: string[];
  /** Live capacity: slots, running cards, spend and waits per project. */
  capacity(): CapacitySnapshot;
  stop(): Promise<void>;
}

interface Started {
  rt: ProjectRuntime;
  queue: WorkerQueue;
  scheduler: Scheduler;
  log: (line: string) => void;
}

/** projects.enabled (`hub project enable|disable`); a project with no row is on. */
/** Switched on, and with a repository to work on (a fresh install's placeholder project has none). */
function projectEnabled(boot: Bootstrapped, id: string): boolean {
  const r = boot.db.prepare('SELECT enabled FROM projects WHERE id = ?').get(id) as { enabled: number } | undefined;
  return (r === undefined || Number(r.enabled) === 1) && projectHasRepository(boot.db, id, boot.config);
}

/** The configured project plus every active onboarded project that loads; a project that does not load is logged. */
function loadRuntimes(boot: Bootstrapped, log: (line: string) => void): ProjectRuntime[] {
  const out: ProjectRuntime[] = [{ id: boot.config.projectId, boot, cadence: 'every2h', primary: true }];
  for (const rec of activeProjects(boot)) {
    try {
      out.push(bootstrapProject(boot, rec));
    } catch (err) {
      log(`project ${rec.id}: not started: ${boot.redactor.text(err instanceof Error ? err.message : String(err))}`);
    }
  }
  return out;
}

/**
 * Every project's worker queue and review scheduler, sharing one capacity (worker slots by priority, one review at a
 * time); the Telegram poller, daily summary, serve link and host sampler once, for the configured project.
 */
export function startHubServices(
  boot: Bootstrapped, now: () => number, tg: Telegram, log: (line: string) => void, o: ServiceOverrides = {},
): HubServices {
  const runtimes = [...(o.runtimes ?? loadRuntimes(boot, log))];
  const capacity = createCapacity({ slots: boot.config.workerSlots, reads: createCapacityReads(boot.db), now });
  const multi = runtimes.length > 1;
  const dueNow = (): string[] => runtimes.filter((r) => {
    try {
      return reviewDue(r.boot.store, new Date(now()), r.cadence);
    } catch {
      return false;
    }
  }).map((r) => r.id);
  // The dashboard's read-only git exec (default), not the worker's: same cached reads as the Delivery view.
  const deliveryDeps = { config: boot.config, cards: boot.cards, modules: boot.modules };

  const startProject = (rt: ProjectRuntime): Started => {
    const plog = multi ? (line: string): void => log(`[${rt.id}] ${line}`) : log;
    const deps: WorkerDeps = { ...rt.boot, now, notifier: tg.notifier };
    recoverInterrupted(rt.boot, tg.notifier, plog);
    const queue = startWorkerQueue(deps, {
      redactor: boot.redactor, log: plog,
      ...(o.runCard ? {} : { keepAwake: caffeinate, freeBytes: () => freeBytesAt(boot.config.dataDir) }),
      slots: boot.config.workerSlots, capacity: { projectId: rt.id, gate: capacity },
      ...(o.retryMs !== undefined ? { retryMs: o.retryMs } : {}), ...(o.runCard ? { runCard: o.runCard } : {}),
    });
    const settings = readSettings(boot.db, rt.id);
    capacity.register({ id: rt.id, weight: weightOf(settings), dailyTokenCap: settings.dailyTokenCap, off: !projectEnabled(rt.boot, rt.id) }, queue.kick);
    const scheduler = startScheduler(deps, {
      redactor: boot.redactor, log: plog, cadence: rt.cadence,
      reviewTurn: (by) => capacity.tryReview(rt.id, dueNow, by === 'owner'),
      afterReview: (outcome) => afterReviewSafe({ ...deps, redactor: boot.redactor }, outcome, plog),
      onReviewDone: queue.kick,
      ...(rt.primary ? {
        dailySummary: async (day: string, at: Date) => {
          const delivery = await deliveryHeadline(deliveryDeps, at, '24h');
          return tg.notifier.dailySummary(day, buildDailySummary({ ...boot, delivery }, at));
        },
      } : {}),
      ...(o.runReview ? { runReview: o.runReview } : {}), ...(o.tickMs !== undefined ? { tickMs: o.tickMs } : {}),
    });
    return { rt, queue, scheduler, log: plog };
  };

  const started = runtimes.map(startProject);
  const primary = started[0] as Started;
  if (multi) log(`projects: ${runtimes.map((r) => `${r.id} (${readSettings(boot.db, r.id).priority}, ${r.cadence})`).join(', ')}`);
  const projectIds = runtimes.map((r) => r.id);
  // A project approved on the dashboard or with `hub project approve` while serve runs starts here, without a restart.
  const discover = o.discover ?? (o.runtimes ? null : (known: Set<string>): ProjectRuntime[] => {
    const out: ProjectRuntime[] = [];
    for (const rec of activeProjects(boot)) {
      if (known.has(rec.id)) continue;
      try {
        out.push(bootstrapProject(boot, rec));
        notLoaded.delete(rec.id);
      } catch (err) {
        const m = boot.redactor.text(err instanceof Error ? err.message : String(err));
        if (notLoaded.get(rec.id) !== m) log(`project ${rec.id}: not started: ${m}`);
        notLoaded.set(rec.id, m);
      }
    }
    return out;
  });
  const notLoaded = new Map<string, string>();
  const adoptNew = (): void => {
    if (!discover) return;
    for (const rt of discover(new Set(started.map((p) => p.rt.id)))) {
      runtimes.push(rt);
      projectIds.push(rt.id);
      started.push(startProject(rt));
      log(`project ${rt.id}: started (${readSettings(boot.db, rt.id).priority}, ${rt.cadence})`);
    }
  };
  const kickAll = (): void => {
    try {
      adoptNew();
    } catch (err) {
      log(`new project check failed: ${boot.redactor.text(err instanceof Error ? err.message : String(err))}`);
    }
    for (const p of started) p.queue.kick();
  };
  // Learned conventions: a project with enough new feedback asks the conventions-keeper (one at a time per project,
  // never while it is capped or yielding to pressure).
  const learning = new Map<string, Promise<void>>();
  const maybeLearn = (p: Started): void => {
    const fb = p.rt.boot.feedback;
    if (!fb || learning.has(p.rt.id) || capacity.blocked(p.rt.id) !== null) return;
    if (fb.pending() || fb.unlearned(LEARN_MIN).length < LEARN_MIN) return;
    const job = proposeConventions({ boot: p.rt.boot, now, log: p.log })
      .then(async (o) => {
        if (o.status === 'failed') p.log(`learning conventions failed: ${boot.redactor.text(o.reason)}`);
        if (o.status === 'proposed') {
          await tg.push?.notify('conventions', o.proposal.id, conventionsMessage(p.rt.id, projectNames(boot.db)(p.rt.id), o.proposal.changes.length));
        }
      })
      .catch((err: unknown) => { p.log(`learning conventions failed: ${boot.redactor.text(err instanceof Error ? err.message : String(err))}`); })
      .finally(() => { learning.delete(p.rt.id); });
    learning.set(p.rt.id, job);
  };
  // Settings edited from the CLI or dashboard (priority, cap) take effect on the next tick.
  const refreshShares = (): void => {
    for (const p of started) {
      const st = readSettings(boot.db, p.rt.id);
      capacity.update({ id: p.rt.id, weight: weightOf(st), dailyTokenCap: st.dailyTokenCap, off: !projectEnabled(p.rt.boot, p.rt.id) });
    }
  };

  const poller = tg.client && tg.chatId
    ? startTelegramPoller({
      client: tg.client, chatId: tg.chatId, cards: boot.cards, state: boot.store,
      onApproved: kickAll, log: (l) => log(boot.redactor.text(l)),
      redact: (s) => boot.redactor.text(s), now,
      moduleName: (id) => boot.modules.find((m) => m.id === id)?.name ?? id,
      integration: () => integrationAhead(boot.config, boot.exec),
      delivery: () => deliveryHeadline(deliveryDeps, new Date(now()), 'today'),
    })
    : null;
  try {
    const n = backfillSizes(boot.db, new Date(now()));
    if (n > 0) log(`productivity: backfilled the size of ${n} finished cards`);
  } catch (err) {
    log(`productivity backfill failed: ${boot.redactor.text(err instanceof Error ? err.message : String(err))}`);
  }
  const sampler = startHostSampler(boot.productivity.writes, () => boot.ops.runningRuns().filter((r) => r.type === 'worker').length);
  kickAll();
  // Each tick first fails runs whose process is gone (in every project), then looks for approved cards.
  const tick = (): void => {
    try {
      const ids = boot.store.failOrphanedRuns(INTERRUPTED_RUN_SUMMARY, o.ownerAlive ?? ownerAlive);
      for (const id of ids) log(`run ${id} was interrupted (its process is gone); marked failed`);
      for (const p of started) failCardsOfRuns(p.rt.boot, ids, tg.notifier, log);
    } catch (err) {
      log(`orphaned-run check failed: ${boot.redactor.text(err instanceof Error ? err.message : String(err))}`);
    }
    try {
      refreshShares();
    } catch (err) {
      log(`project settings refresh failed: ${boot.redactor.text(err instanceof Error ? err.message : String(err))}`);
    }
    for (const p of started) announceOpen(p.rt.boot, tg, log);
    try {
      nodeApi?.coordinator.expire();
    } catch (err) {
      log(`nodes: lease check failed: ${boot.redactor.text(err instanceof Error ? err.message : String(err))}`);
    }
    kickAll();
    for (const p of started) {
      try {
        maybeLearn(p);
      } catch (err) {
        p.log(`feedback check failed: ${boot.redactor.text(err instanceof Error ? err.message : String(err))}`);
      }
    }
  };
  // Worker nodes (config nodes): leases by priority, merges of their pushed branches; leases expire on the tick.
  const nodeApi = startNodeApi();
  function startNodeApi(): { coordinator: Coordinator; close(): Promise<void> } | null {
    const at = boot.config.nodes;
    if (!at) return null;
    const registry = createNodeRegistry(boot.db);
    const coordinator = createCoordinator({
      db: boot.db, registry, projects: () => started.map((p) => p.rt.boot),
      weight: (id) => weightOf(readSettings(boot.db, id)), blocked: (id) => capacity.blocked(id), rank: (ids) => capacity.rank(ids),
      notifier: tg.notifier, log: (l) => log(`nodes: ${l}`), onChanged: kickAll,
    });
    const agent = lazyAgentBuild();
    const nodeUrl = nodeApiUrl(at);
    const server = createNodeServer({
      registry, coordinator, log, redact: (x) => boot.redactor.text(x), agent, installScript: () => installScript(nodeUrl),
    });
    // Build the agent now, so the first heartbeats already name its version (installed agents update to it).
    agent.get().catch((err: unknown) => log(`nodes: agent build failed: ${err instanceof Error ? err.message : String(err)}`));
    server.on('error', (err) => log(`nodes: API not started on ${at.host}:${at.port}: ${err.message}`));
    server.listen(at.port, at.host, () => log(`nodes: API listening on http://${at.host}:${at.port}${NODE_API_PREFIX}; install a node with: curl -fsSL ${nodeUrl}${NODE_API_PREFIX}/install.sh | sh`));
    return {
      coordinator,
      close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }),
    };
  }
  // For a dashboard in its own process: heartbeat, approved cards picked up within a poll, review requests run.
  const link = startServeLink(boot.store, { kick: tick, runNow: (type) => primary.scheduler.runNow(type), log }, {
    ...(o.linkPollMs !== undefined ? { pollMs: o.linkPollMs } : {}),
  });
  return {
    kick: kickAll,
    cardsOpened: sendOpened(boot, tg, log),
    startReview: (type) => primary.scheduler.runNow(type),
    startReviewFor: (id, type) => {
      const p = started.find((s) => s.rt.id === id);
      return p ? p.scheduler.runNow(type) : { status: 'busy', reason: `project ${id} is not run by this hub serve` };
    },
    projects: projectIds,
    capacity: () => capacity.snapshot(),
    async stop() {
      // Close first: a review finishing during shutdown (onReviewDone) or a late approval must not start a card.
      link.stop();
      sampler.stop();
      for (const p of started) p.queue.close();
      await nodeApi?.close();
      await poller?.stop();
      await Promise.all(started.map((p) => p.scheduler.stop()));
      await Promise.all(started.map((p) => p.queue.stop()));
      await Promise.all(learning.values());
    },
  };
}

/** Send cards a dashboard decision opened to Telegram; a failed send is logged, never thrown. */
function sendOpened(boot: Bootstrapped, tg: Telegram, log: (line: string) => void): (cards: Card[]) => void {
  return (cards) => {
    for (const c of cards) {
      tg.notifier.cardOpened(c).catch((err: unknown) => {
        log(`card ${c.id}: opened notice failed: ${boot.redactor.text(err instanceof Error ? err.message : String(err))}`);
      });
    }
  };
}

/**
 * Cards opened by another process (`hub task propose`, the supervisor) never pass through serve's notifier; each tick
 * sends any open card not yet announced. cardOpened claims per finding, so a card is sent once ever.
 */
export function announceOpen(boot: Bootstrapped, tg: Telegram, log: (line: string) => void): void {
  let open: Card[];
  try {
    open = boot.cards.list({ statuses: ['open'] });
  } catch (err) {
    log(`open-card check failed: ${boot.redactor.text(err instanceof Error ? err.message : String(err))}`);
    return;
  }
  sendOpened(boot, tg, log)(open);
}

/** Why a review start is busy: a light/full run still running (worker runs do not count: reviews run beside them). */
export function runningReview(boot: Pick<Bootstrapped, 'ops'>): string | null {
  const r = boot.ops.runningRuns().find((run) => run.type === 'light' || run.type === 'full');
  return r ? `${r.type} review run ${r.id} (${r.trigger}) since ${r.startedAt} is still running` : null;
}

/**
 * Hooks for `hub dashboard` in its own process: the worker counts as attached while hub serve's heartbeat is
 * fresh, review buttons leave a request for hub serve, and opened cards go to Telegram from here.
 */
export function dashboardLinkHooks(
  boot: Bootstrapped, env: NodeJS.ProcessEnv, log: (line: string) => void,
): Pick<DashboardServerDeps, 'workerAttached' | 'startReview' | 'onCardsOpened'> {
  return {
    workerAttached: () => serveAlive(boot.store, Date.now()),
    startReview: (type) => requestReview(boot.store, type, Date.now(), () => runningReview(boot)),
    onCardsOpened: sendOpened(boot, createTelegram(boot, env, log), log),
  };
}
