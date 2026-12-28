import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { buildChildEnv } from './claude/runner.js';
import { resolveSpawn } from './winCommand.js';

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The signal that ended the child (code is then null); absent or null when it exited by itself. */
  signal?: NodeJS.Signals | null;
}

export type Exec = (
  cmd: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv },
) => Promise<ExecResult>;

/**
 * Environment for every hub-spawned command (checks, npm, git, probes): the parent's minus billing credentials,
 * and every hub/.env key (see buildChildEnv), plus `extra`. Git commands also get
 * GIT_TERMINAL_PROMPT=0 so a missing credential fails instead of waiting on a prompt.
 */
export function commandEnv(cmd: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const git = path.basename(cmd) === 'git' ? { GIT_TERMINAL_PROMPT: '0' } : {};
  return { ...buildChildEnv(process.env), ...git, ...extra };
}

/**
 * `-c` options in front of EVERY hub git command: no hooks (a worker could plant them) and no fsmonitor
 * daemon, so git never runs code from a repository the hub operates on.
 */
export const HUB_GIT_CONFIG: readonly string[] = Object.freeze([
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
]);

/** `git` argv for a hub git command: HUB_GIT_CONFIG then the subcommand and its args. */
export function hubGitArgs(args: string[]): string[] {
  return [...HUB_GIT_CONFIG, ...args];
}

const MAX_STREAM_BYTES = 20 * 1024 * 1024;
const KILL_GRACE_MS = 5_000;

function collector(): { push(chunk: Buffer): void; text(): string } {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    push(chunk) {
      if (size >= MAX_STREAM_BYTES) return;
      const room = MAX_STREAM_BYTES - size;
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      chunks.push(part);
      size += part.length;
    },
    text: () => Buffer.concat(chunks).toString('utf8'),
  };
}

const CLOSE_GRACE_MS = 2_000;

/** Pids of live detached children (each leads its own process group). */
const liveChildren = new Set<number>();

let shuttingDown = false;

/** Thrown by work that must not start (or continue to a push) once the hub is stopping. */
export class HubStoppingError extends Error {
  constructor() {
    super('hub is stopping');
    this.name = 'HubStoppingError';
  }
}

/** True once the hub began stopping (SIGINT/SIGTERM via installKillOnSignal, or killAllChildren). */
export function isShuttingDown(): boolean {
  return shuttingDown;
}

/** Mark the process as stopping; killAllChildren does this. */
export function markShuttingDown(): void {
  shuttingDown = true;
}

/** Tests only: clear the stopping flag. */
export function resetShuttingDown(): void {
  shuttingDown = false;
}

/** Throws HubStoppingError when the hub is stopping. */
export function assertNotShuttingDown(): void {
  if (shuttingDown) throw new HubStoppingError();
}

/**
 * Mark the process as stopping, then signal the process group of every live child (errors ignored: the group may
 * already be gone). Work in flight sees isShuttingDown() and stops before its next step (no commit, no push).
 */
export function killAllChildren(signal: NodeJS.Signals): void {
  markShuttingDown();
  for (const pid of liveChildren) killTree(pid, signal, true);
}

/** Kill all children on SIGINT/SIGTERM; `then` runs after (default: nothing). Returns a remover. */
export function installKillOnSignal(then?: (signal: NodeJS.Signals) => void): () => void {
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
  const handlers = signals.map((sig) => {
    const h = (): void => {
      killAllChildren('SIGTERM');
      then?.(sig);
    };
    process.on(sig, h);
    return h;
  });
  return () => signals.forEach((sig, i) => process.off(sig, handlers[i] as () => void));
}

const IS_WINDOWS = process.platform === 'win32';

/**
 * Signal `pid`'s whole process tree. POSIX: the process group it leads. Windows has neither groups nor
 * catchable signals: `taskkill /T /F` ends the tree at once (any signal acts as SIGKILL); `sync` waits for it
 * (shutdown), otherwise it runs in the background.
 */
function killTree(pid: number, signal: NodeJS.Signals, sync = false): void {
  if (IS_WINDOWS) {
    const args = ['/pid', String(pid), '/T', '/F'];
    try {
      if (sync) spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
      else spawn('taskkill', args, { stdio: 'ignore', windowsHide: true }).on('error', () => undefined);
    } catch {
      /* taskkill missing or the tree already gone */
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    /* ESRCH: group already gone */
  }
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid !== undefined) killTree(pid, signal);
}

/**
 * Shell-less command runner: no shell, per-stream 20 MB cap. The child leads its own process group; on timeout
 * the whole group gets SIGTERM, then SIGKILL after 5 s, and the call settles 2 s later even if a stray
 * descendant still holds stdout/stderr open.
 */
export function createExec(): Exec {
  return (cmd, args, opts) =>
    new Promise<ExecResult>((resolve) => {
      const out = collector();
      const err = collector();
      let timedOut = false;
      let settled = false;
      const timers: NodeJS.Timeout[] = [];
      const env = opts.env ?? commandEnv(cmd);
      // Windows: npm/npx are .cmd shims, run through cmd.exe with every argument quoted (see winCommand.ts).
      const run = resolveSpawn(cmd, args, env, opts.cwd);
      const child = spawn(run.cmd, run.args, {
        cwd: opts.cwd,
        env,
        shell: false,
        // POSIX: own process group, so a timeout kills the whole tree. Windows: no groups (taskkill /T does that),
        // and a detached child has no console at all, which loses the output of .cmd -> node chains (npm, npx).
        detached: !IS_WINDOWS,
        windowsHide: true,
        ...(run.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (child.pid !== undefined) liveChildren.add(child.pid);
      const finish = (code: number | null, extra = '', signal: NodeJS.Signals | null = null): void => {
        if (settled) return;
        settled = true;
        if (child.pid !== undefined) liveChildren.delete(child.pid);
        timers.forEach((t) => clearTimeout(t));
        resolve({ code, stdout: out.text(), stderr: err.text() + extra, timedOut, signal });
      };
      const forceSettle = (): void => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(null);
      };
      const onKillGrace = (): void => {
        killGroup(child.pid, 'SIGKILL');
        timers.push(setTimeout(forceSettle, CLOSE_GRACE_MS));
      };
      timers.push(
        setTimeout(() => {
          timedOut = true;
          killGroup(child.pid, 'SIGTERM');
          timers.push(setTimeout(onKillGrace, KILL_GRACE_MS));
        }, opts.timeoutMs),
      );
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d: Buffer) => err.push(d));
      child.on('error', (e) => finish(null, e.message));
      child.on('close', (code, signal) => finish(code, '', signal));
    });
}
