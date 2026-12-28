import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootstrap, telegramConfigured, type Bootstrapped } from '../bootstrap.js';
import { usageReport } from '../projects/usage.js';
import { projectBoot } from '../projects/runtime.js';
import { createDashboardServer, type DashboardServerDeps, type ProjectScope } from './server.js';
import { createDeviceStore } from './devices.js';
import { buildHome } from './home.js';
import { createPushSender, pushSubject } from '../push/push.js';

export interface DashboardIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface DashboardOptions {
  env?: NodeJS.ProcessEnv;
  /** Resolves when the server should shut down; defaults to the first SIGINT/SIGTERM. */
  stop?: Promise<void>;
  /** Hooks for a dashboard in its own process (heartbeat, review requests, Telegram); built from the stores. */
  hooks?: (boot: Bootstrapped) => DashboardExtra;
}

/** Other projects' stores for `?project=`, built once per project (a project that fails to load is logged, then 404). */
function projectScopes(boot: Bootstrapped, log: (line: string) => void): (id: string) => ProjectScope | null {
  const cache = new Map<string, ProjectScope | null>();
  return (id) => {
    if (cache.has(id)) return cache.get(id) ?? null;
    let scope: ProjectScope | null = null;
    try {
      const pb = projectBoot(boot, id);
      scope = pb ? { config: pb.config, review: pb.review, cards: pb.cards, modules: pb.modules, ...(pb.feedback ? { feedback: pb.feedback } : {}), learner: pb } : null;
    } catch (err) {
      log(`dashboard: project ${id} did not load: ${boot.redactor.text(err instanceof Error ? err.message : String(err))}`);
    }
    // An inactive project is not cached: it may be approved while the dashboard runs.
    if (scope) cache.set(id, scope);
    return scope;
  };
}

export type DashboardExtra = Pick<DashboardServerDeps, 'onApproved' | 'onCardsOpened' | 'startReview' | 'workerAttached' | 'startReviewFor'>;

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dashboard', 'public');

/**
 * Resolves on SIGINT/SIGTERM. Signal listeners do not keep Node running, and `hub serve
 * --no-dashboard` has no server socket (its timers are unref'd), so a ref'd timer holds the
 * process open until the signal arrives.
 */
export function signalPromise(): Promise<void> {
  return new Promise((resolve) => {
    const hold = setInterval(() => {}, 1 << 30);
    const done = () => { clearInterval(hold); resolve(); };
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
}

const listen = (server: ReturnType<typeof createDashboardServer>, port: number, host: string): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

const close = (server: ReturnType<typeof createDashboardServer>): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

export interface RunningDashboard {
  close(): Promise<void>;
}

/**
 * Listen (loopback only, see config) and print the startup link. The caller owns the bootstrapped stores.
 */
export async function startDashboard(
  configPath: string, boot: Bootstrapped, io: DashboardIo, env: NodeJS.ProcessEnv = process.env,
  extra: DashboardExtra = {},
): Promise<RunningDashboard> {
  const modules = boot.modules; // the project's own modules.json, already loaded by bootstrap
  const server = createDashboardServer({
    config: boot.config, review: boot.review, ops: boot.ops, trace: boot.store, modules,
    cards: boot.cards, productivity: boot.productivity.reads, projects: boot.projects, telegramOn: telegramConfigured(env),
    publicDir: PUBLIC_DIR, redact: (s) => boot.redactor.text(s), log: io.err,
    usage: (now) => usageReport(boot.db, now),
    ...(boot.feedback ? { feedback: boot.feedback } : {}), learner: boot,
    forProject: projectScopes(boot, io.err),
    app: {
      devices: createDeviceStore(boot.db), remoteOrigin: boot.config.dashboard.remoteOrigin ?? null, home: (now) => buildHome(boot.db, now, { workerSlots: boot.config.workerSlots, config: boot.config }),
      push: createPushSender({ db: boot.db, subject: pushSubject(boot.config.dashboard), log: (l) => io.err(boot.redactor.text(l)) }),
    },
    onboarding: { config: boot.config, db: boot.db, store: boot.store, exec: boot.exec, log: (l) => io.out(`onboarding: ${boot.redactor.text(l)}`) },
    ...(extra.onApproved ? { onApproved: extra.onApproved } : {}),
    ...(extra.onCardsOpened ? { onCardsOpened: extra.onCardsOpened } : {}),
    ...(extra.startReview ? { startReview: extra.startReview } : {}),
    ...(extra.startReviewFor ? { startReviewFor: extra.startReviewFor } : {}),
    ...(extra.workerAttached ? { workerAttached: extra.workerAttached } : {}),
  });
  const { host, port } = boot.config.dashboard;
  await listen(server, port, host);
  const bound = (server.address() as AddressInfo).port;
  io.out(`Dashboard: http://localhost:${bound}/`);
  if (boot.config.dashboard.remoteOrigin) io.out(`App for paired devices: ${boot.config.dashboard.remoteOrigin}/ (pair one from Home → Devices)`);
  return { close: () => close(server) };
}

/** Run the read-only dashboard until `stop` resolves; returns the process exit code. */
export async function runDashboard(configPath: string, io: DashboardIo, opts: DashboardOptions = {}): Promise<number> {
  const boot = bootstrap(configPath);
  try {
    const running = await startDashboard(configPath, boot, io, opts.env, opts.hooks?.(boot) ?? {});
    await (opts.stop ?? signalPromise());
    await running.close();
    return 0;
  } finally {
    boot.store.close();
  }
}
