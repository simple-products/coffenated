import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { adoptLegacyProject, scopeProjectState } from './projects/state.js';
import path from 'node:path';
import { HUB_DIR, HUB_HOME, telegramConfigured } from './bootstrap.js';
import type { CliIo } from './cli.js';
import { loadConfig } from './config.js';
import { commandEnv, type Exec, type ExecResult } from './exec.js';
import { acquireRunLock } from './runLock.js';
import { createRedactor } from './redact.js';
import { ensureObservedClone, syncObserved } from './reporter/observed.js';
import { createTraceStore, openDatabase } from './store/traceStore.js';
import {
  currentWindowsUser, launcherCmd, launcherKillCommand, LEGACY_WIN_TASKS, restartCommands, taskXml, WIN_DASHBOARD_TASK, WIN_SERVE_TASK, WIN_SUPERVISOR_TASK, writeTaskFiles,
} from './winTasks.js';

export interface Prereq {
  name: string;
  ok: boolean;
  detail: string;
}

export const LAUNCH_LABEL = 'com.coffenated';
/** The dashboard runs as its own agent, so restarting it never stops a worker (see serveLink.ts). */
export const DASHBOARD_LABEL = 'com.coffenated.dashboard';
/** The supervisor: a one-shot `hub supervise --once` every SUPERVISOR_INTERVAL_S (docs/plans/product-hub/supervisor-plan.md). */
export const SUPERVISOR_LABEL = 'com.coffenated.supervisor';
export const SUPERVISOR_INTERVAL_S = 300;
/** LaunchAgent labels from before the rename to Coffenated; setup boots each out and removes its plist. */
export const LEGACY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  [LAUNCH_LABEL]: 'com.development-hub',
  [DASHBOARD_LABEL]: 'com.development-hub.dashboard',
  [SUPERVISOR_LABEL]: 'com.development-hub.supervisor',
});
const MIN_NODE_MAJOR = 26;
const PROBE_TIMEOUT_MS = 30_000;
const WAKE_COMMAND = 'sudo pmset repeat wakeorpoweron MTWRFSU 01:55:00';
const WIN_WAKE_HINT = 'Settings > System > Power: set sleep to Never while plugged in (or allow wake timers)';

async function probe(exec: Exec, name: string, cmd: string, args: string[]): Promise<{ ok: boolean; text: string }> {
  const r = await exec(cmd, args, { cwd: HUB_DIR, timeoutMs: PROBE_TIMEOUT_MS, env: commandEnv(cmd) });
  const text = (r.code === 0 ? r.stdout : r.stderr || r.stdout).trim().split('\n')[0] ?? '';
  return { ok: r.code === 0, text: text || (r.code === 0 ? name : `exit ${String(r.code)}`) };
}

/** Required: node >= 26, git, claude. docker is only a warning. */
export async function checkPrereqs(exec: Exec, claudeBin = 'claude'): Promise<Prereq[]> {
  const node = await probe(exec, 'node', 'node', ['--version']);
  const major = Number(/v?(\d+)/.exec(node.text)?.[1] ?? 0);
  const nodeOk = node.ok && major >= MIN_NODE_MAJOR;
  const git = await probe(exec, 'git', 'git', ['--version']);
  const claude = await probe(exec, 'claude', claudeBin, ['--version']);
  const docker = await probe(exec, 'docker', 'docker', ['info']);
  return [
    { name: 'node', ok: nodeOk, detail: nodeOk ? node.text : `${node.text} (need >= ${MIN_NODE_MAJOR})` },
    { name: 'git', ok: git.ok, detail: git.text },
    { name: 'claude', ok: claude.ok, detail: claude.text },
    { name: 'docker', ok: true, detail: docker.ok ? 'running' : `not available (warning only): ${docker.text}` },
  ];
}

const xmlEscape = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export function launchAgentPlist(o: {
  label: string; nodePath: string; hubDir: string; logDir: string; path: string; args: string[]; logName: string;
  /** Claude Code's config dir (where its login lives); omitted when unset. */
  claudeConfigDir?: string;
  /** The hub home when it is not the package directory; omitted otherwise. */
  hubHome?: string;
  /** Run every N seconds instead of being kept alive (the supervisor's one-shot job). */
  startInterval?: number;
}): string {
  const s = (v: string): string => `<string>${xmlEscape(v)}</string>`;
  const schedule = o.startInterval === undefined
    ? '  <key>KeepAlive</key>\n  <true/>'
    : `  <key>KeepAlive</key>\n  <false/>\n  <key>StartInterval</key>\n  <integer>${String(Math.trunc(o.startInterval))}</integer>`;
  const log = path.join(o.logDir, o.logName);
  const args = [o.nodePath, path.join(o.hubDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(o.hubDir, 'src', 'main.ts'), ...o.args];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key>\n  ${s(o.label)}`,
    `  <key>ProgramArguments</key>\n  <array>\n${args.map((a) => `    ${s(a)}`).join('\n')}\n  </array>`,
    `  <key>WorkingDirectory</key>\n  ${s(o.hubDir)}`,
    '  <key>RunAtLoad</key>\n  <true/>',
    schedule,
    `  <key>EnvironmentVariables</key>\n  <dict>\n    <key>PATH</key>\n    ${s(o.path)}\n${
      o.hubHome ? `    <key>HUB_HOME</key>\n    ${s(o.hubHome)}\n` : ''}${
      o.claudeConfigDir ? `    <key>CLAUDE_CONFIG_DIR</key>\n    ${s(o.claudeConfigDir)}\n` : ''}  </dict>`,
    `  <key>StandardOutPath</key>\n  ${s(log)}`,
    `  <key>StandardErrorPath</key>\n  ${s(log)}`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export interface SetupOpts {
  launchd: boolean;
  exec: Exec;
  home: string;
  uid: number;
  nodePath?: string;
  pathEnv?: string;
  /** Claude Code's config dir for the agents' login; defaults to CLAUDE_CONFIG_DIR of the shell running setup. */
  claudeConfigDir?: string;
  /** Defaults to telegramConfigured(process.env). */
  telegramOn?: boolean;
  /** Pause between launchctl bootstrap retries; injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** LaunchAgents (darwin) or Task Scheduler tasks (win32); default this process's platform. */
  platform?: NodeJS.Platform;
  /** Task Scheduler principal (win32; tests); default the current user. */
  windowsUser?: string;
}

const BOOTSTRAP_ATTEMPTS = 3;
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** `bootstrap` right after `bootout` can fail while launchd is still tearing the job down: retry 3x, 1 s apart. */
async function bootstrapWithRetry(opts: SetupOpts, domain: string, plist: string): Promise<ExecResult> {
  const sleep = opts.sleep ?? defaultSleep;
  let boot = await opts.exec('launchctl', ['bootstrap', domain, plist], { cwd: HUB_DIR, timeoutMs: PROBE_TIMEOUT_MS, env: commandEnv('launchctl') });
  for (let i = 1; i < BOOTSTRAP_ATTEMPTS && boot.code !== 0; i++) {
    await sleep(1000);
    boot = await opts.exec('launchctl', ['bootstrap', domain, plist], { cwd: HUB_DIR, timeoutMs: PROBE_TIMEOUT_MS, env: commandEnv('launchctl') });
  }
  return boot;
}

function resolveRemote(configured: string | null): string {
  if (configured) return configured;
  throw new Error('observedRemote is not set in the hub config: set it to the git URL of the project to observe');
}

const claudeDir = (opts: SetupOpts): string | undefined => opts.claudeConfigDir ?? process.env['CLAUDE_CONFIG_DIR'];

/** The same agent under its name from before the rename: booted out and its plist removed, if it is still there. */
async function removeLegacyAgent(label: string, io: CliIo, opts: Pick<SetupOpts, 'home' | 'uid' | 'exec'>): Promise<void> {
  const legacy = LEGACY_LABELS[label];
  const plist = legacy && path.join(opts.home, 'Library', 'LaunchAgents', `${legacy}.plist`);
  if (!legacy || !plist || !existsSync(plist)) return;
  await opts.exec('launchctl', ['bootout', `gui/${opts.uid}/${legacy}`], { cwd: HUB_DIR, timeoutMs: PROBE_TIMEOUT_MS, env: commandEnv('launchctl') });
  rmSync(plist, { force: true });
  io.out(`Old LaunchAgent removed: ${legacy}`);
}

/** Write and (re)load one LaunchAgent; the old one is booted out first. */
async function loadAgent(
  label: string, args: string[], logName: string, logDir: string, io: CliIo, opts: SetupOpts, startInterval?: number,
): Promise<number> {
  await removeLegacyAgent(label, io, opts);
  const plist = path.join(opts.home, 'Library', 'LaunchAgents', `${label}.plist`);
  writeFileSync(plist, launchAgentPlist({
    label, nodePath: opts.nodePath ?? process.execPath, hubDir: HUB_DIR, logDir,
    path: opts.pathEnv ?? process.env['PATH'] ?? '', args, logName,
    ...(HUB_HOME !== HUB_DIR ? { hubHome: HUB_HOME } : {}),
    ...(claudeDir(opts) ? { claudeConfigDir: claudeDir(opts) } : {}),
    ...(startInterval === undefined ? {} : { startInterval }),
  }));
  const domain = `gui/${opts.uid}`;
  const env = commandEnv('launchctl');
  await opts.exec('launchctl', ['bootout', `${domain}/${label}`], { cwd: HUB_DIR, timeoutMs: PROBE_TIMEOUT_MS, env });
  const boot = await bootstrapWithRetry(opts, domain, plist);
  if (boot.code !== 0) {
    io.err(`launchctl bootstrap failed for ${label}: ${boot.stderr.trim()}`);
    return 1;
  }
  io.out(`LaunchAgent installed: ${plist}`);
  return 0;
}

/** Two agents: `hub serve --no-dashboard` (scheduler, worker, Telegram) and `hub dashboard`, both on this config. */
async function installLaunchAgents(configPath: string, logDir: string, io: CliIo, opts: SetupOpts): Promise<number> {
  mkdirSync(logDir, { recursive: true });
  mkdirSync(path.join(opts.home, 'Library', 'LaunchAgents'), { recursive: true });
  const config = path.resolve(configPath);
  const serve = await loadAgent(LAUNCH_LABEL, ['serve', '--no-dashboard', '--config', config], 'serve.log', logDir, io, opts);
  if (serve !== 0) return serve;
  return loadAgent(DASHBOARD_LABEL, ['dashboard', '--config', config], 'dashboard.log', logDir, io, opts);
}

const platformOf = (opts: { platform?: NodeJS.Platform }): NodeJS.Platform => opts.platform ?? process.platform;

/**
 * Write and (re)register one Task Scheduler task (Windows; see winTasks.ts), then start it. An installed one is
 * stopped first, its hub process tree included, so it restarts on the new launcher (as bootout/bootstrap does).
 */
async function loadWindowsTask(
  task: string, args: string[], logName: string, dataDir: string, io: CliIo, opts: Omit<SetupOpts, 'launchd' | 'telegramOn'>,
  keepAlive: boolean, intervalSeconds?: number,
): Promise<number> {
  const logDir = path.join(dataDir, 'logs');
  mkdirSync(logDir, { recursive: true });
  const launcher = launcherCmd({
    nodePath: opts.nodePath ?? process.execPath, hubDir: HUB_DIR, args, task, logFile: path.join(logDir, logName),
    path: opts.pathEnv ?? process.env['PATH'] ?? process.env['Path'] ?? '', keepAlive,
    ...(HUB_HOME !== HUB_DIR ? { hubHome: HUB_HOME } : {}),
    ...(claudeDir(opts as SetupOpts) ? { claudeConfigDir: claudeDir(opts as SetupOpts) } : {}),
  });
  const files = writeTaskFiles(path.join(dataDir, 'launch'), task, launcher, (launcherPath) => taskXml({
    user: opts.windowsUser ?? currentWindowsUser(), launcher: launcherPath, hubDir: HUB_DIR,
    description: `coffenated: hub ${args[0] ?? ''} (installed by hub setup)`,
    ...(intervalSeconds === undefined ? {} : { intervalSeconds }),
  }));
  const run = (cmd: string, a: string[]): Promise<ExecResult> =>
    opts.exec(cmd, a, { cwd: HUB_DIR, timeoutMs: PROBE_TIMEOUT_MS, env: commandEnv(cmd) });
  await removeLegacyTask(task, io, run);
  await run('schtasks', ['/End', '/TN', task]);
  for (const c of restartCommands(task).slice(0, 1)) await run(c.cmd, c.args);
  const created = await run('schtasks', ['/Create', '/XML', files.xmlPath, '/TN', task, '/F']);
  if (created.code !== 0) {
    io.err(`schtasks /Create failed for ${task}: ${(created.stderr || created.stdout).trim()}`);
    return 1;
  }
  const started = await run('schtasks', ['/Run', '/TN', task]);
  if (started.code !== 0) {
    io.err(`schtasks /Run failed for ${task}: ${(started.stderr || started.stdout).trim()}`);
    return 1;
  }
  io.out(`Scheduled task installed and started: ${task} (launcher ${files.launcherPath}, log ${path.join(logDir, logName)})`);
  return 0;
}

/**
 * The same task under its name from before the rename, if it is still registered: ended, its launcher loop and hub
 * process tree killed (ending a task leaves them running), and deleted.
 */
async function removeLegacyTask(task: string, io: CliIo, run: (cmd: string, a: string[]) => Promise<ExecResult>): Promise<void> {
  const legacy = LEGACY_WIN_TASKS[task];
  if (!legacy || (await run('schtasks', ['/Query', '/TN', legacy])).code !== 0) return;
  await run('schtasks', ['/End', '/TN', legacy]);
  const kill = launcherKillCommand(task);
  await run(kill.cmd, kill.args);
  await run('schtasks', ['/Delete', '/TN', legacy, '/F']);
  io.out(`Old scheduled task removed: ${legacy}`);
}

/** Windows: two keep-alive tasks, `hub serve --no-dashboard` and `hub dashboard`, started at logon. */
async function installWindowsTasks(configPath: string, dataDir: string, io: CliIo, opts: SetupOpts): Promise<number> {
  const config = path.resolve(configPath);
  const serve = await loadWindowsTask(WIN_SERVE_TASK, ['serve', '--no-dashboard', '--config', config], 'serve.log', dataDir, io, opts, true);
  if (serve !== 0) return serve;
  return loadWindowsTask(WIN_DASHBOARD_TASK, ['dashboard', '--config', config], 'dashboard.log', dataDir, io, opts, true);
}

/**
 * `hub setup supervisor [--uninstall]`: the supervisor's own LaunchAgent (F1), separate from serve so a crashed serve
 * is still seen. It runs `hub supervise --once` at load and every 5 minutes, with serve's PATH, CLAUDE_CONFIG_DIR
 * and config. Uninstall boots it out and removes the plist; serve and the dashboard are never touched.
 */
export async function runSetupSupervisor(
  configPath: string, uninstall: boolean, io: CliIo, opts: Omit<SetupOpts, 'launchd' | 'telegramOn'>,
): Promise<number> {
  if (platformOf(opts) === 'win32') return setupWindowsSupervisor(configPath, uninstall, io, opts);
  const plist = path.join(opts.home, 'Library', 'LaunchAgents', `${SUPERVISOR_LABEL}.plist`);
  if (uninstall) {
    await removeLegacyAgent(SUPERVISOR_LABEL, io, opts);
    await opts.exec('launchctl', ['bootout', `gui/${opts.uid}/${SUPERVISOR_LABEL}`], { cwd: HUB_DIR, timeoutMs: PROBE_TIMEOUT_MS, env: commandEnv('launchctl') });
    rmSync(plist, { force: true });
    io.out(`LaunchAgent removed: ${plist}`);
    return 0;
  }
  let config;
  try {
    config = loadConfig(configPath);
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
  const logDir = path.join(config.dataDir, 'logs');
  mkdirSync(logDir, { recursive: true });
  mkdirSync(path.dirname(plist), { recursive: true });
  const code = await loadAgent(SUPERVISOR_LABEL, ['supervise', '--once', '--config', path.resolve(configPath)],
    'supervisor.log', logDir, io, { ...opts, launchd: true }, SUPERVISOR_INTERVAL_S);
  if (code === 0) io.out(`Supervisor runs every ${SUPERVISOR_INTERVAL_S / 60} min; remove it with: hub setup supervisor --uninstall`);
  return code;
}

/** Windows `hub setup supervisor [--uninstall]`: a task running `hub supervise --once` at logon and every 5 minutes. */
async function setupWindowsSupervisor(
  configPath: string, uninstall: boolean, io: CliIo, opts: Omit<SetupOpts, 'launchd' | 'telegramOn'>,
): Promise<number> {
  if (uninstall) {
    await removeLegacyTask(WIN_SUPERVISOR_TASK, io, (cmd, a) => opts.exec(cmd, a, { cwd: HUB_DIR, timeoutMs: PROBE_TIMEOUT_MS, env: commandEnv(cmd) }));
    const r = await opts.exec('schtasks', ['/Delete', '/TN', WIN_SUPERVISOR_TASK, '/F'], { cwd: HUB_DIR, timeoutMs: PROBE_TIMEOUT_MS, env: commandEnv('schtasks') });
    io.out(r.code === 0 ? `Scheduled task removed: ${WIN_SUPERVISOR_TASK}` : `No scheduled task ${WIN_SUPERVISOR_TASK} to remove`);
    return 0;
  }
  let config;
  try {
    config = loadConfig(configPath);
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
  const code = await loadWindowsTask(WIN_SUPERVISOR_TASK, ['supervise', '--once', '--config', path.resolve(configPath)],
    'supervisor.log', config.dataDir, io, opts, false, SUPERVISOR_INTERVAL_S);
  if (code === 0) io.out(`Supervisor runs every ${SUPERVISOR_INTERVAL_S / 60} min; remove it with: hub setup supervisor --uninstall`);
  return code;
}

export async function runSetup(configPath: string, io: CliIo, opts: SetupOpts): Promise<number> {
  const config = loadConfig(configPath);
  if (platformOf(opts) !== 'darwin' && config.sandbox !== 'none') {
    io.err(`✗ sandbox: sandbox-exec (the worker checks' sandbox) is macOS-only. Set "sandbox": "none" in ${path.resolve(configPath)} `
      + 'to run agent-written code (worker checks, worker agents\' Bash) on this machine without an OS sandbox.');
    return 1;
  }
  if (config.sandbox === 'none') io.out('⚠ sandbox none: worker checks and worker agents\' Bash run without an OS sandbox');
  const prereqs = await checkPrereqs(opts.exec, config.claudeBin ?? 'claude');
  for (const p of prereqs) {
    io.out(p.name === 'docker' && p.detail !== 'running' ? `⚠ ${p.name} ${p.detail}` : `${p.ok ? '✓' : '✗'} ${p.name} ${p.detail}`);
  }
  if (prereqs.some((p) => !p.ok)) return 1;
  io.out((opts.telegramOn ?? telegramConfigured(process.env))
    ? '✓ Telegram on'
    : '⚠ Telegram off — set HUB_TELEGRAM_TOKEN and HUB_TELEGRAM_CHAT_ID in the hub home .env to get approval messages');
  mkdirSync(config.dataDir, { recursive: true });
  const lock = acquireRunLock(config.dataDir);
  if (!lock) {
    io.err('✗ a review is running; try again later');
    return 1;
  }
  const db = openDatabase(path.join(config.dataDir, 'hub.db'));
  adoptLegacyProject(db, config.projectId);
  const store = scopeProjectState(createTraceStore(db, createRedactor([])), config.projectId);
  try {
    // A fresh install has no project yet: projects are added on the dashboard (Projects → Add a project) and get their
    // own clones, so the config's own observed clone is optional.
    if (config.observedRemote) {
      const remote = resolveRemote(config.observedRemote);
      io.out(`observed clone: ${await ensureObservedClone(config, opts.exec, remote)} (${config.observedRepoPath})`);
      const synced = await syncObserved(config, opts.exec, store);
      io.out(`observed synced at ${synced.sha}${synced.installed.length > 0 ? ` (installed: ${synced.installed.join(', ')})` : ''}`);
    } else {
      io.out('· no project repository in the config: add your first project on the dashboard (Projects → Add a project)');
    }
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  } finally {
    store.close();
    lock.release();
  }
  const windows = platformOf(opts) === 'win32';
  if (opts.launchd) {
    const code = windows
      ? await installWindowsTasks(configPath, config.dataDir, io, opts)
      : await installLaunchAgents(configPath, path.join(config.dataDir, 'logs'), io, opts);
    if (code !== 0) return code;
  }
  io.out(`Dashboard: http://localhost:${config.dashboard.port} (hub dashboard)`);
  io.out(windows
    ? `Optional, so the 02:00 review runs while the PC would be asleep: ${WIN_WAKE_HINT}`
    : `Optional, so the 02:00 review runs while the Mac would be asleep: ${WAKE_COMMAND}`);
  return 0;
}
