import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createCardStore, createNotificationStore, type Card } from '../src/approvals/cardStore.js';
import type { AgentCallSpec } from '../src/claude/args.js';
import type { ClaudeRunner } from '../src/claude/runner.js';
import type { Exec } from '../src/exec.js';
import { createOrchestrator } from '../src/orchestrator.js';
import { createRedactor } from '../src/redact.js';
import { loadRoles } from '../src/roles.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import { readAiLedger } from '../src/supervisor/aiLedger.js';
import { aiPass, type AiPassDeps } from '../src/supervisor/aiPass.js';
import { runAiFix, type AiRunDeps } from '../src/supervisor/aiRun.js';
import type { Snapshot } from '../src/supervisor/checks.js';
import { superviseOnce } from '../src/supervisor/supervise.js';
import { DEFAULT_SUPERVISOR_AI, DEFAULT_SUPERVISOR_THRESHOLDS } from '../src/supervisor/thresholds.js';
import type { TelegramClient } from '../src/telegram/client.js';
import { createNotifier } from '../src/telegram/notifier.js';
import type { AgentCallResult } from '../src/types.js';
import { HALT_KEY, workerHalt } from '../src/workers/halt.js';
import { SANDBOX_EXEC } from '../src/workers/seatbelt.js';
import { fakeNpmExec, git, gitFixture, type ExecCall, type GitFixture } from './workerFixture.js';

/**
 * Replay of the 2026-12-01 incident with a fake Claude CLI: a new bundled plugin loads in every worker call, three
 * cards fail the isolation check, the worker halts. Tier 0 alerts at once; 20 min on, tier 2 starts the AI
 * supervisor, which adds the plugin to the block list; the hub commits, checks, finds it tighten-only, holds the
 * queue, ships at the boundary (hub/integration, main fast-forwarded, serve kickstarted) and resumes the worker.
 */

const HUB = path.join(import.meta.dirname, '..');
const roles = loadRoles(path.join(HUB, 'agents'));
const MIN = 60_000;
const T0 = Date.parse('2026-12-01T01:58:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const PLUGIN = 'cc-plugin-newverb';
const BREACH = `worker isolation breach: plugins loaded: ${PLUGIN}`;

const ARGS_TS = `export const BUILTIN_PLUGINS = [
  'diff', 'verbs',
  'cc-plugin-verbs',
] as const;

export const NO_PLUGINS = Object.fromEntries(BUILTIN_PLUGINS.map((name) => [\`\${name}@builtin\`, false]));
`;
const PARSER_TS = `export const ALLOWED_AGENT_PLUGINS: readonly string[] = ['cc-plugin-sec-default', 'cc-plugin-privacy'];
`;

type Mode = 'block' | 'allow' | 'product' | 'none' | 'error';

function result(over: Partial<AgentCallResult> = {}): AgentCallResult {
  return {
    status: 'ok', text: `Cause: ${PLUGIN} loads in every call. Added it to BUILTIN_PLUGINS; ran npx vitest.`, toolCalls: [],
    usage: { input: 10, output: 5, cacheCreation: 0, cacheRead: 0 },
    costUsd: null, durationMs: 1, numTurns: 1, sessionId: null, model: null, planUsage: [], limitResetsAt: null,
    // The supervisor's own call loads the plugin too: that is the incident.
    init: { tools: [], plugins: [PLUGIN], permissionMode: 'default', apiSource: 'none', claudeCodeVersion: '2.1.333', memoryPaths: false },
    parseErrors: 0, stderr: '', ...over,
  };
}

/** The fake Claude CLI: edits the worktree as the mode says. */
function fakeCli(mode: () => Mode, specs: AgentCallSpec[]): ClaudeRunner {
  return {
    run: async (spec) => {
      specs.push(spec);
      const file = (rel: string): string => path.join(spec.cwd, rel);
      if (mode() === 'error') return result({ status: 'error', text: 'API Error: overloaded' });
      if (mode() === 'block') {
        writeFileSync(file('hub/src/claude/args.ts'), readFileSync(file('hub/src/claude/args.ts'), 'utf8')
          .replace("  'cc-plugin-verbs',\n", `  'cc-plugin-verbs', '${PLUGIN}',\n`));
      }
      if (mode() === 'allow') {
        writeFileSync(file('hub/src/claude/streamParser.ts'), readFileSync(file('hub/src/claude/streamParser.ts'), 'utf8')
          .replace("'cc-plugin-privacy']", `'cc-plugin-privacy', '${PLUGIN}']`));
      }
      if (mode() === 'product') {
        mkdirSync(file('frontend/src'), { recursive: true });
        writeFileSync(file('frontend/src/x.ts'), 'export const x = 1;\n');
      }
      return result(mode() === 'none' ? { text: 'Cause: the owner\'s login expired; nothing to change in hub/.' } : {});
    },
  };
}

interface Harness {
  fx: GitFixture;
  deps: AiPassDeps & AiRunDeps;
  sent: string[];
  calls: ExecCall[];
  specs: AgentCallSpec[];
  spawned: string[];
  setMode: (m: Mode) => void;
  hubTestsFail: (v: boolean) => void;
  snapAt: (ms: number) => Snapshot;
}

function harness(): Harness {
  const fx = gitFixture('sup-ai-run-');
  mkdirSync(path.join(fx.work, 'hub', 'src', 'claude'), { recursive: true });
  writeFileSync(path.join(fx.work, 'hub', 'src', 'claude', 'args.ts'), ARGS_TS);
  writeFileSync(path.join(fx.work, 'hub', 'src', 'claude', 'streamParser.ts'), PARSER_TS);
  writeFileSync(path.join(fx.work, 'hub', 'package.json'), '{"name":"hub"}\n');
  git(fx.work, 'add', '.');
  git(fx.work, 'commit', '-m', 'hub');
  git(fx.work, 'push', 'origin', 'main');
  const db = openDatabase(':memory:');
  const redactor = createRedactor([]);
  const store = createTraceStore(db, redactor);
  const cards = createCardStore(db, redactor);
  const sent: string[] = [];
  const client = { sendMessage: async (text: string) => { sent.push(text); return 1; } } as unknown as TelegramClient;
  const notifier = createNotifier(client, createNotificationStore(db), () => undefined);
  const calls: ExecCall[] = [];
  const base = fakeNpmExec(calls);
  let failHubTests = false;
  // launchctl is recorded, never run; the hub's own vitest in the worktree fails on request.
  const exec: Exec = async (cmd, args, opts) => {
    if (cmd === 'launchctl') {
      calls.push({ cmd, args, cwd: opts.cwd });
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    }
    if ((cmd === SANDBOX_EXEC || cmd === 'npx') && failHubTests && args.includes('vitest') && opts.cwd.endsWith(`${path.sep}hub`)) {
      calls.push({ cmd, args, cwd: opts.cwd });
      return { code: 1, stdout: '1 failed', stderr: '', timedOut: false };
    }
    return base(cmd, args, opts);
  };
  let mode: Mode = 'block';
  const specs: AgentCallSpec[] = [];
  let clock = T0;
  const config = {
    ...fx.cfg, supervisor: { ...DEFAULT_SUPERVISOR_THRESHOLDS, ai: { ...DEFAULT_SUPERVISOR_AI, enabled: true, maxTokens: 77_000 } },
  };
  const orchestrator = createOrchestrator({ config, store, roles, runner: fakeCli(() => mode, specs), now: () => clock });
  const spawned: string[] = [];
  const deps = {
    config, store, cards, exec, notifier, orchestrator, redact: (s: string) => s, uid: 501, platform: 'darwin' as const,
    spawnRun: (id: string) => { spawned.push(id); }, now: () => clock,
  };
  const hubCards = (): Card[] => [
    ...cards.list({ statuses: ['running'] }), ...cards.list({ statuses: ['done', 'failed'], order: 'activity' }),
  ].filter((c) => c.runner === 'hub');
  return {
    fx, deps, sent, calls, specs, spawned,
    setMode: (m) => { mode = m; },
    hubTestsFail: (v) => { failHubTests = v; },
    snapAt: (ms) => {
      clock = ms;
      return {
        nowMs: ms, serveHeartbeat: iso(ms), dashboard: null, halt: workerHalt(store), pausedUntil: null, readyCards: [],
        cards: hubCards(), runningRuns: [], integrationAhead: null,
      };
    },
  };
}

/** Three worker cards fail the isolation check and the worker halts (as queue.ts does). */
function incident(h: Harness): void {
  for (const title of ['Fix login', 'Add AFE tests', 'Docs: units']) {
    const c = h.deps.cards.createTask({ title, detail: 'd', runner: 'hub', source: 'owner', status: 'approved', via: 'cli' });
    h.deps.cards.markRunning(c.id, 'run', `hub/${c.id}`);
    h.deps.cards.finish(c.id, 'failed', BREACH);
  }
  h.deps.store.setState(HALT_KEY, JSON.stringify({ at: iso(T0), failures: 3, reason: BREACH }));
}

/** Alert, then the tier 2 start 20 min later; returns the supervisor card id. */
async function alertAndStart(h: Harness): Promise<string> {
  incident(h);
  const r = await superviseOnce(h.deps, h.snapAt(T0 + 2 * MIN));
  expect(r.raised.map((a) => `${a.kind}:${a.subject}`)).toEqual(['halted:worker', `repeatedFailure:isolation:${BREACH}`]);
  expect(await aiPass(h.deps, h.snapAt(T0 + 12 * MIN), r.open)).toEqual([]);
  const started = await aiPass(h.deps, h.snapAt(T0 + 23 * MIN), r.open);
  expect(started).toMatchObject([{ kind: 'start', ok: true }]);
  expect(h.spawned).toEqual([started[0]!.cardId]);
  return started[0]!.cardId;
}

const show = (h: Harness, ref: string, file: string): string => git(h.fx.origin, 'show', `${ref}:${file}`);

// Real git end to end (fixture, worktree, push, merge, fast-forward): ~3 s alone, more on a loaded machine.
describe('tier 2 replay: the 2026-12-01 plugin incident', { timeout: 30_000 }, () => {
  let h: Harness;
  beforeEach(() => { h = harness(); });

  it('alerts at once, then ships a block-list fix and resumes the worker without the owner', async () => {
    const mainBefore = h.fx.originMain();
    const id = await alertAndStart(h);
    expect(h.sent[0]).toMatch(/^Hub alert · Worker halted/);

    expect(await runAiFix(h.deps, id)).toBe('ready');
    // The supervisor role ran in the card's own worktree with its own token budget.
    expect(h.specs).toHaveLength(1);
    expect(h.specs[0]!.cwd).toBe(path.join(h.fx.cfg.dataDir, 'worktrees', id));
    expect(h.specs[0]!.tokenBudget).toBe(77_000);
    expect(h.specs[0]!.allowedTools).toContain('Edit(./hub/**)');
    expect(h.specs[0]!.prompt).toContain(BREACH);
    const notes = h.deps.cards.notes(id).map((n) => n.text);
    expect(notes.some((n) => n.includes(`plugins loaded: ${PLUGIN} (noted`))).toBe(true);
    expect(notes).toContain('guard policy: tighten-only');
    expect(notes).toContain('hub checks passed; checks passed');
    // Hub tests and the full checks ran in the worktree (sandboxed on macOS; directly with sandbox none elsewhere).
    const checkCmd = process.platform === 'darwin' ? SANDBOX_EXEC : 'npx';
    expect(h.calls.some((c) => c.cmd === checkCmd && c.args.includes('vitest') && c.cwd.endsWith(`${id}${path.sep}hub`))).toBe(true);
    expect(h.calls.some((c) => c.cmd === checkCmd && c.args.includes('eslint'))).toBe(true);
    expect(h.fx.originMain()).toBe(mainBefore);

    // First pass after: the incident's halt holds the queue; the next one ships.
    expect(await aiPass(h.deps, h.snapAt(T0 + 40 * MIN), [])).toMatchObject([{ kind: 'hold' }]);
    expect(h.fx.originMain()).toBe(mainBefore);
    const shipped = await aiPass(h.deps, h.snapAt(T0 + 45 * MIN), []);
    expect(shipped).toMatchObject([{ kind: 'ship', ok: true }]);

    expect(show(h, 'refs/heads/main', 'hub/src/claude/args.ts')).toContain(`'cc-plugin-verbs', '${PLUGIN}',`);
    expect(show(h, 'refs/heads/hub/integration', 'hub/src/claude/args.ts')).toContain(PLUGIN);
    expect(h.calls.some((c) => c.cmd === 'launchctl' && c.args.join(' ') === 'kickstart -k gui/501/com.development-hub')).toBe(true);
    expect(workerHalt(h.deps.store)).toBeNull();
    const card = h.deps.cards.get(id)!;
    expect(card.status).toBe('done');
    expect(card.result).toMatch(/^shipped [0-9a-f]{8} \(hub\/.+\): integrated, main at [0-9a-f]{8}, serve restarted, worker resumed$/);
    expect(h.sent.some((t) => t.startsWith('Hub fix shipped · Supervisor AI: halted (worker)'))).toBe(true);
    expect(existsSync(path.join(h.fx.cfg.dataDir, 'worktrees', id))).toBe(false);
    expect(readAiLedger(h.deps.store).ship).toBeNull();
    // The run is spent: no second one for this incident.
    expect(await aiPass(h.deps, h.snapAt(T0 + 50 * MIN), [{ kind: 'halted', subject: 'worker', text: 't', since: iso(T0 + 2 * MIN) }])).toEqual([]);
  });

  it('an ALLOWED_AGENT_PLUGINS addition is never shipped: an open owner card and an alert', async () => {
    h.setMode('allow');
    const mainBefore = h.fx.originMain();
    const id = await alertAndStart(h);
    expect(await runAiFix(h.deps, id)).toBe('owner');
    const owner = h.deps.cards.list({ statuses: ['open'] })[0]!;
    expect(owner).toMatchObject({ title: 'Review supervisor fix: halted (worker)', runner: 'claude', status: 'open' });
    expect(owner.detail).toContain(`adds to allow list ALLOWED_AGENT_PLUGINS: ${PLUGIN}`);
    expect(owner.detail).toContain('(pushed to the local origin)');
    expect(h.deps.cards.get(id)).toMatchObject({ status: 'done', result: expect.stringContaining(`needs the owner: card ${owner.id}`) });
    expect(h.sent.some((t) => t.startsWith('Hub fix needs the owner · Review supervisor fix'))).toBe(true);
    // The branch is there for review; main and hub/integration are untouched, the halt stays.
    const branch = h.deps.cards.get(id)!.branch!;
    expect(h.fx.originRefs()).toContain(`refs/heads/${branch}`);
    expect(h.fx.originRefs()).not.toContain('refs/heads/hub/integration');
    expect(h.fx.originMain()).toBe(mainBefore);
    expect(workerHalt(h.deps.store)?.reason).toBe(BREACH);
    expect(await aiPass(h.deps, h.snapAt(T0 + 40 * MIN), [])).toEqual([]);
  });

  it('a block-list fix whose hub tests fail goes to the owner', async () => {
    h.hubTestsFail(true);
    const id = await alertAndStart(h);
    expect(await runAiFix(h.deps, id)).toBe('owner');
    expect(h.deps.cards.list({ statuses: ['open'] })[0]!.detail).toContain('hub checks failed: hub-tests');
    expect(readAiLedger(h.deps.store).ship).toBeNull();
  });

  it('a product-code change goes to the owner', async () => {
    h.setMode('product');
    const id = await alertAndStart(h);
    expect(await runAiFix(h.deps, id)).toBe('owner');
    expect(h.deps.cards.list({ statuses: ['open'] })[0]!.detail).toContain('frontend/src/x.ts: outside hub/ (product code)');
  });

  it('no change: the diagnosis is the result, the worktree goes, the owner is told', async () => {
    h.setMode('none');
    const id = await alertAndStart(h);
    expect(await runAiFix(h.deps, id)).toBe('no-fix');
    expect(h.deps.cards.get(id)).toMatchObject({ status: 'done', result: expect.stringContaining("the owner's login expired") });
    expect(existsSync(path.join(h.fx.cfg.dataDir, 'worktrees', id))).toBe(false);
    expect(h.sent.some((t) => t.startsWith('Hub AI fix failed · Supervisor AI: halted (worker)'))).toBe(true);
  });

  it('a failed agent call fails the card; a second call for the same card does nothing', async () => {
    h.setMode('error');
    const id = await alertAndStart(h);
    expect(await runAiFix(h.deps, id)).toBe('failed');
    expect(h.deps.cards.get(id)?.result).toContain('worker ended with status error: API Error: overloaded');
    expect(await runAiFix(h.deps, id)).toBeNull();
    expect(h.specs).toHaveLength(1);
  });
});
