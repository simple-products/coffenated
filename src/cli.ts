import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { worktreesRoot } from './workers/paths.js';
import { projectsCommand } from './cli/projects.js';
import { cardFeedbackCommand } from './cli/feedback.js';
import { nodeCommand, nodesCommand } from './cli/nodes.js';
import { devicesCommand, pushTestCommand } from './cli/devices.js';
import { parseArgs } from 'node:util';
import { createExec, installKillOnSignal, type Exec } from './exec.js';
import { runSetup, runSetupSupervisor } from './setup.js';
import { bootstrap, DEFAULT_CONFIG_PATH, type Bootstrapped } from './bootstrap.js';
import { projectHasRepository } from './projects/repository.js';
import type { ClaudeRunner } from './claude/runner.js';
import { isolationViolation } from './claude/streamParser.js';
import { runDashboard, signalPromise, startDashboard } from './dashboard/command.js';
import { HubPausedError } from './orchestrator.js';
import { runReview, type ReviewOutcome } from './reporter/run.js';
import { auditCards, decideCard, listCards, type GitSnapshotReader } from './cli/cards.js';
import { releaseCommand, type ReleaseOps } from './cli/release.js';
import {
  afterReviewSafe, createTelegram, dashboardLinkHooks, startHubServices, type HubServices, type ServiceOverrides,
} from './cli/services.js';
import { aiRunCommand, superviseCommand, telegramCommand } from './cli/supervise.js';
import { taskCommand, type TaskFlags } from './cli/tasks.js';
import type { ThreadEntry } from './store/traceStore.js';
import type { RoleDefinition } from './roles.js';
import { countedTokens, type AgentCallResult, type InitInfo } from './types.js';

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface CliOverrides {
  runner?: ClaudeRunner;
  now?: () => number;
  /** Dashboard command: environment Telegram settings are read from (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Dashboard/serve command: resolves to shut the server down (default SIGINT/SIGTERM). */
  stop?: Promise<void>;
  /** `hub run`: replaces the real review pipeline (tests). */
  runReview?: typeof runReview;
  /** `hub card approve` / `hub serve`: replaces the real worker run (tests). */
  runCard?: ServiceOverrides['runCard'];
  /** Telegram HTTP (tests); never the real API in tests. */
  telegramFetch?: typeof fetch;
  /** `hub cards audit`: the git refs read (tests). */
  gitSnapshot?: GitSnapshotReader;
  /** `hub release …`: replaces analysis, proposal and the locked sync (tests). */
  releaseOps?: ReleaseOps;
  /** `hub supervise`: the dashboard ping's HTTP (tests). */
  dashboardFetch?: typeof fetch;
  /** `hub supervise`: the Postgres/Redis port probe and tier 1's wait (tests). */
  probePort?: (port: number) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  /** `hub supervise`: starts the detached tier 2 run (tests); default a detached `hub supervise --ai-run`. */
  spawnRun?: (cardId: string) => void;
  /** `hub telegram chat-id`: the .env file written (tests); default hub/.env. */
  hubEnvFile?: string;
  /** `hub setup supervisor`: launchctl (tests); default the real exec. */
  exec?: Exec;
  /** `hub setup supervisor`: home whose Library/LaunchAgents gets the plist (tests); default the user's home. */
  home?: string;
  /** `hub setup supervisor` / `hub supervise`: LaunchAgents or Task Scheduler (tests); default this platform. */
  platform?: NodeJS.Platform;
}

const fmtCost = (c: number | null): string => (c === null ? 'n/a' : `≈ $${c.toFixed(4)} API-equivalent · not billed`);

function fmtInit(i: InitInfo): string {
  return `init v${i.claudeCodeVersion ?? '?'} | auth ${i.apiSource ?? '?'} | perm ${i.permissionMode ?? '?'}`
    + ` | tools ${i.tools.join(',') || '-'} | plugins ${i.plugins.length} | memory ${i.memoryPaths ? 'yes' : 'no'}`;
}

export function formatThread(entries: ThreadEntry[]): string {
  return entries.map((e) => {
    const lines = [`[${e.createdAt}] ${e.fromAgent} → ${e.toAgent}`, e.body];
    const inv = e.invocation;
    if (inv) {
      const t = inv.tokens;
      lines.push(
        `  status ${inv.status} | tokens in ${t.input} out ${t.output} cache-create ${t.cacheCreation}`
        + ` (cache read ${t.cacheRead}) | cost ${fmtCost(inv.costUsd)} | ${inv.durationMs} ms`,
      );
      if (inv.init) lines.push(`  ${fmtInit(inv.init)}`);
      for (const c of inv.toolCalls) lines.push(`  tool ${c.name}${c.isError ? ' (error)' : ''}`);
    }
    return lines.join('\n');
  }).join('\n\n');
}

/** Subscription-only auth and tool isolation, checked against the CLI's init event. */
function isolationFailure(result: AgentCallResult, role: RoleDefinition | undefined): string | null {
  const init = result.init;
  if (!init) return 'isolation: no system/init event seen; cannot verify auth or tools';
  if (init.apiSource !== 'none') return `isolation: apiKeySource=${init.apiSource ?? 'missing'} (subscription required)`;
  const extra = init.tools.filter((t) => !(role?.tools ?? []).includes(t));
  if (extra.length > 0) return `isolation: init tools not allowed for echo: ${extra.join(', ')}`;
  const setup = isolationViolation(init);
  return setup ? `isolation: ${setup}` : null;
}

async function smoke(configPath: string, io: CliIo, overrides: CliOverrides): Promise<number> {
  const { orchestrator, store, roles, redactor, config } = bootstrap(configPath, overrides);
  try {
    const runId = store.createRun('smoke', 'cli smoke');
    // Before any project is set up there is no clone to run in (a missing working folder fails the spawn on Windows):
    // use an empty folder under the hub's worktrees instead.
    const cwd = existsSync(config.observedRepoPath) ? undefined : path.join(worktreesRoot(config), 'smoke');
    if (cwd) mkdirSync(cwd, { recursive: true });
    try {
      const { result } = await orchestrator.send({
        runId, runType: 'smoke', from: 'system', to: 'echo',
        prompt: 'Reply with exactly: OK', parentMessageId: null, ...(cwd ? { cwd } : {}),
      });
      const breach = result.status === 'ok' ? isolationFailure(result, roles.get('echo')) : null;
      const ok = result.status === 'ok' && breach === null;
      store.finishRun(runId, ok ? 'ok' : 'failed', breach ?? result.status);
      io.out(`run ${runId}`);
      io.out(`status ${result.status}`);
      io.out(`tokens ${countedTokens(result.usage)} (cache read ${result.usage.cacheRead})`);
      io.out(`cost ${fmtCost(result.costUsd)}`);
      io.out(`reply ${redactor.text(result.text)}`);
      if (!ok && result.stderr) io.err(redactor.text(result.stderr));
      if (breach) io.err(redactor.text(breach));
      return ok ? 0 : 1;
    } catch (err) {
      if (err instanceof HubPausedError) {
        store.finishRun(runId, 'paused', 'paused');
        io.err(`paused until ${new Date(err.resumeAt).toISOString()}`);
        return 2;
      }
      store.finishRun(runId, 'failed', err instanceof Error ? err.message : String(err));
      throw err;
    }
  } finally {
    store.close();
  }
}

function trace(configPath: string, runId: string, io: CliIo, overrides: CliOverrides): number {
  const { store } = bootstrap(configPath, overrides);
  try {
    const entries = store.getThread(runId);
    if (entries.length === 0) {
      io.err(`no such run ${runId}`);
      return 1;
    }
    io.out(formatThread(entries));
    return 0;
  } finally {
    store.close();
  }
}

const RUN_EXIT: Record<ReviewOutcome['status'], number> = { ok: 0, skipped: 0, failed: 1, partial: 1, paused: 2 };

async function runCommand(configPath: string, type: string, force: boolean, io: CliIo, overrides: CliOverrides): Promise<number> {
  if (type !== 'light' && type !== 'full') {
    io.err(USAGE);
    return 1;
  }
  const boot = bootstrap(configPath, overrides);
  // Kill agent/check process groups, then let the signal terminate `hub run` as it would have.
  const removeKill = installKillOnSignal((sig) => {
    removeKill();
    process.kill(process.pid, sig);
  });
  try {
    const deps = { ...boot, now: overrides.now ?? Date.now };
    const outcome = await (overrides.runReview ?? runReview)(deps, type, 'cli run', { force });
    const tg = createTelegram(boot, overrides.env ?? process.env, io.err, overrides.telegramFetch);
    await afterReviewSafe({ ...deps, notifier: tg.notifier }, outcome, io.err);
    io.out(`status ${outcome.status}`);
    io.out(`run ${outcome.runId ?? 'none'}`);
    io.out(boot.redactor.text(outcome.summary));
    return RUN_EXIT[outcome.status];
  } finally {
    removeKill();
    boot.store.close();
  }
}

/**
 * `hub serve` runs under launchd KeepAlive, so a dashboard that cannot start (port in use)
 * is logged and the scheduler keeps running instead of exiting into a crash loop.
 */
async function tryStartDashboard(
  configPath: string, boot: ReturnType<typeof bootstrap>, io: CliIo, env: NodeJS.ProcessEnv | undefined,
  services: Pick<HubServices, 'kick' | 'cardsOpened' | 'startReview' | 'startReviewFor'>,
): Promise<{ close(): Promise<void> } | null> {
  try {
    const dashboard = await startDashboard(configPath, boot, io, env, {
      onApproved: services.kick, onCardsOpened: services.cardsOpened, startReview: services.startReview,
      startReviewFor: services.startReviewFor,
    });
    if (!dashboard) io.err('Dashboard not started (see above); the scheduler keeps running');
    return dashboard;
  } catch (err) {
    io.err(`Dashboard not started: ${err instanceof Error ? err.message : String(err)}; the scheduler keeps running`);
    return null;
  }
}

/** What a new install still needs: a first project, and off macOS the sandbox choice. */
export function startupHints(boot: Pick<Bootstrapped, 'config' | 'db'>, platform: NodeJS.Platform = process.platform): string[] {
  const out: string[] = [];
  if (platform !== 'darwin' && boot.config.sandbox !== 'none') {
    out.push(`⚠ Worker cards cannot run yet: the macOS sandbox does not exist on ${platform}. Set "sandbox": "none" in the hub `
      + 'config and restart. Agent-written code then runs as you, without an OS sandbox; only add repositories you trust.');
  }
  const ids = (boot.db.prepare('SELECT id FROM projects').all() as { id: string }[]).map((p) => p.id);
  if (!ids.some((id) => projectHasRepository(boot.db, id, boot.config))) {
    out.push('No project yet: open the dashboard and add one (Projects → Add a project).');
  }
  return out;
}

/** `--no-dashboard`: the dashboard runs as its own `hub dashboard` process and reaches this one through the serve link. */
async function serve(configPath: string, io: CliIo, overrides: CliOverrides, noDashboard = false): Promise<number> {
  const boot = bootstrap(configPath, overrides);
  const removeKill = installKillOnSignal();
  try {
    const tg = createTelegram(boot, overrides.env ?? process.env, io.err, overrides.telegramFetch);
    const services = startHubServices(boot, overrides.now ?? Date.now, tg, io.err, {
      ...(overrides.runReview ? { runReview: overrides.runReview } : {}),
      ...(overrides.runCard ? { runCard: overrides.runCard } : {}),
    });
    const dashboard = noDashboard ? null : await tryStartDashboard(configPath, boot, io, overrides.env, services);
    if (noDashboard) io.out('Dashboard off: run `hub dashboard` as its own process');
    io.out('Scheduler running (light every 2 h 08:00-20:00, full 02:00-07:59, daily summary 08:00)');
    io.out(tg.client ? 'Telegram on' : 'Telegram off (set HUB_TELEGRAM_TOKEN and HUB_TELEGRAM_CHAT_ID in the hub home .env)');
    for (const line of startupHints(boot)) io.out(line);
    await (overrides.stop ?? signalPromise());
    await services.stop();
    await dashboard?.close();
    return 0;
  } finally {
    removeKill();
    boot.store.close();
  }
}

async function projectCli(
  configPath: string, args: string[], values: { id?: string | undefined; name?: string | undefined; branch?: string | undefined; priority?: string | undefined; cap?: string | undefined },
  io: CliIo, overrides: CliOverrides,
): Promise<number> {
  const boot = bootstrap(configPath, overrides);
  try {
    return await projectsCommand(boot, args, values, io, overrides.runner);
  } finally {
    boot.store.close();
  }
}

async function cardsCommand(configPath: string, positionals: string[], io: CliIo, overrides: CliOverrides): Promise<number> {
  const [cmd, decision, id] = positionals;
  const feedbackSub = decision === 'comment' || decision === 'changes' || decision === 'feedback' || (decision === 'reject' && positionals.length > 3);
  if (cmd === 'card' && feedbackSub) {
    const boot = bootstrap(configPath, overrides);
    try {
      return cardFeedbackCommand(boot, decision as string, id, positionals.slice(3), io);
    } finally {
      boot.store.close();
    }
  }
  if (cmd === 'card' && !((decision === 'approve' || decision === 'reject') && id)) {
    io.err(USAGE);
    return 1;
  }
  const boot = bootstrap(configPath, overrides);
  try {
    if (cmd === 'cards' && decision === 'audit') {
      return await auditCards(boot, io, new Date(overrides.now?.() ?? Date.now()), overrides.gitSnapshot);
    }
    if (cmd === 'cards') return listCards(boot, io);
    return await decideCard(boot, decision as 'approve' | 'reject', id as string, io, {
      env: overrides.env ?? process.env, now: overrides.now ?? Date.now,
      ...(overrides.runCard ? { runCard: overrides.runCard } : {}),
      ...(overrides.telegramFetch ? { telegramFetch: overrides.telegramFetch } : {}),
    });
  } finally {
    boot.store.close();
  }
}

function tasksCli(configPath: string, args: string[], flags: TaskFlags, io: CliIo, overrides: CliOverrides): number {
  const boot = bootstrap(configPath, overrides);
  try {
    return taskCommand(boot, args, flags, io);
  } finally {
    boot.store.close();
  }
}

async function releaseCli(
  configPath: string, sub: string | undefined, force: boolean, io: CliIo, overrides: CliOverrides,
): Promise<number> {
  const boot = bootstrap(configPath, overrides);
  try {
    return await releaseCommand(boot, sub, force, io, {
      env: overrides.env ?? process.env, now: overrides.now ?? Date.now,
      ...(overrides.releaseOps ? { ops: overrides.releaseOps } : {}),
      ...(overrides.telegramFetch ? { telegramFetch: overrides.telegramFetch } : {}),
    });
  } finally {
    boot.store.close();
  }
}

async function superviseCli(
  configPath: string, once: boolean, aiRun: string | undefined, io: CliIo, overrides: CliOverrides,
): Promise<number> {
  const boot = bootstrap(configPath, overrides);
  try {
    if (aiRun !== undefined) {
      return await aiRunCommand(boot, aiRun, io, {
        env: overrides.env ?? process.env, now: overrides.now ?? Date.now,
        ...(overrides.telegramFetch ? { telegramFetch: overrides.telegramFetch } : {}),
      });
    }
    return await superviseCommand(boot, once, io, {
      env: overrides.env ?? process.env, now: overrides.now ?? Date.now, configPath,
      ...(overrides.spawnRun ? { spawnRun: overrides.spawnRun } : {}),
      ...(overrides.telegramFetch ? { telegramFetch: overrides.telegramFetch } : {}),
      ...(overrides.dashboardFetch ? { dashboardFetch: overrides.dashboardFetch } : {}),
      ...(overrides.probePort ? { probePort: overrides.probePort } : {}),
      ...(overrides.sleep ? { sleep: overrides.sleep } : {}),
      ...(overrides.platform ? { platform: overrides.platform } : {}),
    });
  } finally {
    boot.store.close();
  }
}

const USAGE = 'usage: hub smoke [--config <path>] | hub trace <runId> [--config <path>] | hub dashboard [--config <path>]'
  + ' | hub setup [--no-launchd] [--config <path>] | hub setup supervisor [--uninstall] [--config <path>] | hub serve [--no-dashboard] [--config <path>] | hub run light|full [--force] [--config <path>]'
  + ' | hub cards [audit] [--config <path>] | hub card approve|reject <id> [reason] [--config <path>]'
  + ' | hub card comment|changes <id> <text> | hub card feedback <id>'
  + ' | hub release status [--config <path>] | hub release propose [--force] [--config <path>]'
  + ' | hub project add <git-url> [--id] [--branch] [--priority P0-P3] | hub project list|show|approve|reject|retry|set|usage|conventions [<id>]'
  + ' | hub task propose|start|deps|next|claim|note|done|fail|list … [--config <path>]'
  + ' | hub devices list|pair|revoke [<id>] | hub push test'
  + ' | hub nodes list|add|rotate|remove|enable|disable [<name>] | hub node --coordinator <url> [--slots N] [--data <dir>] [--sandbox none|seatbelt]'
  + ' | hub supervise --once [--config <path>] | hub supervise --ai-run <card> [--config <path>] | hub telegram chat-id';

export async function main(argv: string[], io: CliIo, overrides: CliOverrides = {}): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true,
      options: {
        config: { type: 'string' }, force: { type: 'boolean' }, 'no-launchd': { type: 'boolean' },
        title: { type: 'string' }, detail: { type: 'string' }, runner: { type: 'string' }, role: { type: 'string' },
        module: { type: 'string' }, branch: { type: 'string' }, result: { type: 'string' }, 'no-dashboard': { type: 'boolean' },
        'depends-on': { type: 'string' }, once: { type: 'boolean' }, uninstall: { type: 'boolean' },
        'ai-run': { type: 'string' }, id: { type: 'string' }, name: { type: 'string' }, priority: { type: 'string' }, cap: { type: 'string' },
        // Set by the Windows task launchers so a restart can find the process (winTasks.ts); otherwise unused.
        service: { type: 'string' },
        coordinator: { type: 'string' }, slots: { type: 'string' }, data: { type: 'string' }, sandbox: { type: 'string' },
      },
    });
  } catch (err) {
    // e.g. `hub task note <id> -x …`: a word starting with "-" reads as an unknown option.
    io.err(`${err instanceof Error ? err.message : String(err)}. For text that starts with "-", put -- before it.`);
    return 1;
  }
  const { values, positionals } = parsed;
  const configPath = values.config ?? process.env['HUB_CONFIG'] ?? DEFAULT_CONFIG_PATH;
  const [cmd, arg] = positionals;
  if (cmd === 'smoke') return smoke(configPath, io, overrides);
  if (cmd === 'trace' && arg) return trace(configPath, arg, io, overrides);
  if (cmd === 'run') return runCommand(configPath, arg ?? '', values.force ?? false, io, overrides);
  if (cmd === 'serve') return serve(configPath, io, overrides, values['no-dashboard'] ?? false);
  if (cmd === 'cards' || cmd === 'card') return cardsCommand(configPath, positionals, io, overrides);
  if (cmd === 'project') return projectCli(configPath, positionals.slice(1), values, io, overrides);
  if (cmd === 'nodes') {
    const boot = bootstrap(configPath, overrides);
    try {
      return nodesCommand(boot, positionals.slice(1), io);
    } finally {
      boot.store.close();
    }
  }
  if (cmd === 'devices' || (cmd === 'push' && positionals[1] === 'test')) {
    const boot = bootstrap(configPath, overrides);
    try {
      return cmd === 'devices' ? devicesCommand(boot, positionals.slice(1), io) : await pushTestCommand(boot, io);
    } finally {
      boot.store.close();
    }
  }
  if (cmd === 'node') return nodeCommand(values, overrides.env ?? process.env, io, overrides.stop ? { stop: overrides.stop } : {});
  if (cmd === 'task') return tasksCli(configPath, positionals.slice(1), values, io, overrides);
  if (cmd === 'release') return releaseCli(configPath, arg, values.force ?? false, io, overrides);
  if (cmd === 'supervise') return superviseCli(configPath, values.once ?? false, values['ai-run'], io, overrides);
  if (cmd === 'telegram') {
    return telegramCommand(arg, io, {
      env: overrides.env ?? process.env,
      ...(overrides.hubEnvFile ? { envFile: overrides.hubEnvFile } : {}),
      ...(overrides.telegramFetch ? { telegramFetch: overrides.telegramFetch } : {}),
    }, (s) => s);
  }
  if (cmd === 'setup' && arg === 'supervisor') {
    return runSetupSupervisor(configPath, values.uninstall ?? false, io, {
      exec: overrides.exec ?? createExec(), home: overrides.home ?? homedir(), uid: process.getuid?.() ?? 0,
      ...(overrides.platform ? { platform: overrides.platform } : {}),
    });
  }
  if (cmd === 'setup' && arg === undefined) {
    return runSetup(configPath, io, {
      launchd: !(values['no-launchd'] ?? false), exec: createExec(), home: homedir(), uid: process.getuid?.() ?? 0,
    });
  }
  if (cmd === 'dashboard') {
    const env = overrides.env ?? process.env;
    return runDashboard(configPath, io, {
      ...(overrides.env ? { env: overrides.env } : {}),
      ...(overrides.stop ? { stop: overrides.stop } : {}),
      hooks: (boot) => dashboardLinkHooks(boot, env, io.err),
    });
  }
  io.err(USAGE);
  return 1;
}
