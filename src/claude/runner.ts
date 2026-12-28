import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { Readable, Writable } from 'node:stream';
import type { AgentCallResult } from '../types.js';
import { StreamAccumulator, authViolation } from './streamParser.js';
import { hubEnvKeys } from '../env.js';
import { AGENT_ISOLATION_ENV, buildClaudeArgs, type AgentCallSpec } from './args.js';

export type { AgentCallSpec } from './args.js';

export interface ChildLike {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  kill(signal?: NodeJS.Signals): boolean;
  on(e: 'close', cb: (code: number | null) => void): void;
  on(e: 'error', cb: (err: Error) => void): void;
}

export type SpawnFn = (
  cmd: string,
  args: string[],
  opts: { cwd: string; shell: false; windowsHide: true },
) => ChildLike;

export interface ClaudeRunner {
  run(spec: AgentCallSpec): Promise<AgentCallResult>;
}

const STDERR_CAP = 4000;

const BILLING_ENV = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'HUB_DASHBOARD_TOKEN']);

const BILLING_PREFIX = 'ANTHROPIC_';
const PROVIDER_SWITCHES = new Set(['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']);

/** Keys that stay in the child environment even when hub/.env defines them (BILLING_ENV still wins). */
export const PROTECTED_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL'];

/**
 * Child environment: the parent's minus API-billing credentials (subscription login only), the dashboard
 * token, every `ANTHROPIC_*` key, the provider switches, and every key that hub/.env defined (`hubOnlyKeys`, default: those registered by `loadHubEnv`).
 */
export function buildChildEnv(
  env: NodeJS.ProcessEnv = process.env,
  hubOnlyKeys: readonly string[] = hubEnvKeys(),
): NodeJS.ProcessEnv {
  const hubOnly = hubOnlyKeys.map((k) => k.toUpperCase()).filter((k) => !PROTECTED_ENV.includes(k));
  const blocked = new Set([...BILLING_ENV, ...hubOnly]);
  const isBlocked = (k: string): boolean => {
    const key = k.toUpperCase();
    if (PROTECTED_ENV.includes(key) && !BILLING_ENV.has(key)) return false;
    return blocked.has(key) || key.startsWith(BILLING_PREFIX) || PROVIDER_SWITCHES.has(key);
  };
  return Object.fromEntries(Object.entries(env).filter(([k]) => !isBlocked(k)));
}

/** Environment for a claude agent process: stripped parent env plus the isolation switches. */
export const agentEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => ({
  ...buildChildEnv(env),
  ...AGENT_ISOLATION_ENV,
});

const defaultSpawn: SpawnFn = (cmd, args, opts) =>
  spawn(cmd, args, { ...opts, env: agentEnv(), stdio: ['pipe', 'pipe', 'pipe'] });

function emptyResult(status: AgentCallResult['status'], stderr: string, durationMs: number): AgentCallResult {
  return {
    status,
    text: '',
    toolCalls: [],
    usage: { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 },
    costUsd: null,
    numTurns: 0,
    sessionId: null,
    model: null,
    planUsage: [],
    limitResetsAt: null,
    init: null,
    parseErrors: 0,
    durationMs,
    stderr: stderr.slice(-STDERR_CAP),
  };
}

type KillStatus = 'over_budget' | 'timeout';
const KILL_GRACE_MS = 5000;

/** Per-call state: accumulator, buffers, timers and the exactly-once settle guard. */
class RunState {
  private readonly acc = new StreamAccumulator();
  private readonly started = Date.now();
  private settled = false;
  private killedAs: KillStatus | null = null;
  private buffer = '';
  private readonly outDecoder = new StringDecoder('utf8');
  private readonly errDecoder = new StringDecoder('utf8');
  private stderr = '';
  private timer: ReturnType<typeof setTimeout> | undefined;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly child: ChildLike,
    private readonly spec: AgentCallSpec,
    private readonly resolve: (r: AgentCallResult) => void,
  ) {}

  start(): void {
    this.timer = setTimeout(() => this.killWith('timeout'), this.spec.timeoutMs);
    this.child.stdout.on('data', (c: Buffer | string) => this.onStdout(this.outDecoder.write(toBuf(c))));
    this.child.stderr.on('data', (c: Buffer | string) => this.onStderr(this.errDecoder.write(toBuf(c))));
    this.child.stdin.on('error', () => {
      /* child may exit before reading the prompt */
    });
    this.child.on('error', (err) => this.fail(err));
    this.child.on('close', (code) => this.settle(code));
    this.child.stdin.end(this.spec.prompt);
  }

  onStdout(text: string): void {
    this.buffer += text;
    let nl = this.buffer.indexOf('\n');
    while (nl >= 0) {
      this.pushLine(this.buffer.slice(0, nl));
      this.buffer = this.buffer.slice(nl + 1);
      nl = this.buffer.indexOf('\n');
    }
  }

  onStderr(text: string): void {
    this.stderr = (this.stderr + text).slice(-STDERR_CAP);
  }

  killWith(status: KillStatus): void {
    if (this.killedAs || this.settled) return;
    this.killedAs = status;
    this.tryKill();
    this.graceTimer = setTimeout(() => {
      this.tryKill('SIGKILL');
      this.settle(null);
    }, KILL_GRACE_MS);
  }

  fail(err: unknown): void {
    this.finish(() => emptyResult('error', errMsg(err), Date.now() - this.started));
  }

  settle(code: number | null): void {
    this.finish(() => {
      this.onStdout(this.outDecoder.end());
      this.onStderr(this.errDecoder.end());
      if (this.buffer !== '') this.pushLine(this.buffer);
      this.buffer = '';
      const { resultSeen, ...rest } = this.acc.finish();
      let status = rest.status;
      if (this.killedAs) status = this.killedAs;
      else if (code !== 0 && !resultSeen) status = 'error';
      const violation = authViolation(rest.init);
      if (violation) status = 'error';
      const stderr = violation ? `${violation}\n${this.stderr}` : this.stderr;
      return { ...rest, status, durationMs: Date.now() - this.started, stderr };
    });
  }

  private pushLine(raw: string): void {
    this.acc.push(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
    if (this.acc.countedTokensSoFar() > this.spec.tokenBudget) this.killWith('over_budget');
  }

  private tryKill(signal?: NodeJS.Signals): void {
    // Windows: kill() ends claude.exe only; its Bash tool children would live on. taskkill /T takes the tree.
    const pid = (this.child as { pid?: number }).pid;
    if (process.platform === 'win32' && typeof pid === 'number') {
      try {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => undefined);
      } catch {
        /* fall through to kill() */
      }
    }
    try {
      this.child.kill(signal);
    } catch {
      /* already gone */
    }
  }

  private finish(build: () => AgentCallResult): void {
    if (this.settled) return;
    this.settled = true;
    clearTimeout(this.timer);
    clearTimeout(this.graceTimer);
    this.resolve(build());
  }
}

export function createClaudeRunner(spawnFn: SpawnFn = defaultSpawn): ClaudeRunner {
  return {
    run(spec) {
      return new Promise<AgentCallResult>((resolve) => {
        let child: ChildLike;
        try {
          child = spawnFn(spec.claudeBin, buildClaudeArgs(spec), { cwd: spec.cwd, shell: false, windowsHide: true });
        } catch (err) {
          resolve(emptyResult('error', errMsg(err), 0));
          return;
        }
        new RunState(child, spec, resolve).start();
      });
    },
  };
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toBuf(c: Buffer | string): Buffer {
  return typeof c === 'string' ? Buffer.from(c, 'utf8') : c;
}
