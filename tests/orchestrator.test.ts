import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createOrchestrator, HubPausedError, RunBudgetExceededError } from '../src/orchestrator.js';
import { createRedactor } from '../src/redact.js';
import { loadRoles } from '../src/roles.js';
import { openStore } from '../src/store/traceStore.js';
import type { AgentCallSpec } from '../src/claude/args.js';
import type { ClaudeRunner } from '../src/claude/runner.js';
import type { AgentCallResult, HubConfig } from '../src/types.js';

const roles = loadRoles(path.join(import.meta.dirname, '..', 'agents'));

function result(over: Partial<AgentCallResult> = {}): AgentCallResult {
  return {
    status: 'ok', text: 'pong', toolCalls: [],
    usage: { input: 10, output: 5, cacheCreation: 0, cacheRead: 100 },
    costUsd: null, durationMs: 1, numTurns: 1, sessionId: null, model: null,
    planUsage: [], limitResetsAt: null, init: null, parseErrors: 0, stderr: '', ...over,
  };
}

function setup(res: AgentCallResult = result(), budget = { maxTokensPerRun: 1000, maxTokensPerAgent: 800, timeoutMs: 5000 }) {
  const root = mkdtempSync(path.join(tmpdir(), 'orch-'));
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  writeFileSync(path.join(repo, 'CLAUDE.md'), 'PROJECT RULES');
  const b = budget;
  const config: HubConfig = {
    projectId: 'example',
    services: [],
    observedRepoPath: repo, observedBranch: 'main', observedRemote: null, workerSlots: 1,dataDir: path.join(root, 'data'),
    claudeBin: 'claude', contextFiles: ['CLAUDE.md'], secretEnvFiles: [],
    budgets: { smoke: b, light: b, full: b, worker: b, onboard: b, learn: b },
    dashboard: { host: '127.0.0.1', port: 0 },
    release: { minDaysBetween: 7 },
    scratchDb: null,
  };
  const specs: AgentCallSpec[] = [];
  const runner: ClaudeRunner = { run: vi.fn(async (s: AgentCallSpec) => { specs.push(s); return res; }) };
  const store = openStore(':memory:', createRedactor([]));
  const runId = store.createRun('smoke', 't');
  return { config, runner, store, runId, specs };
}

const input = (runId: string, to = 'echo') =>
  ({ runId, runType: 'smoke' as const, from: 'system', to, prompt: 'say pong', parentMessageId: null });

describe('orchestrator', () => {
  it('send records request, invocation and reply', async () => {
    const { config, runner, store, runId, specs } = setup();
    const orch = createOrchestrator({ config, store, runner, roles });
    const reply = await orch.send(input(runId));
    const thread = store.getThread(runId);
    expect(thread).toHaveLength(2);
    expect(thread[0]).toMatchObject({ fromAgent: 'system', toAgent: 'echo' });
    expect(thread[1]).toMatchObject({ fromAgent: 'echo', toAgent: 'system', body: 'pong' });
    const sp = thread[1]?.invocation?.systemPrompt ?? '';
    expect(sp).toContain(roles.get('echo')!.prompt);
    expect(sp).toContain('## Project context: CLAUDE.md');
    expect(sp).toContain('PROJECT RULES');
    expect(specs[0]?.cwd).toBe(config.observedRepoPath);
    expect(readFileSync(specs[0]!.systemPromptFile, 'utf8')).toBe(sp);
    expect(reply.result.text).toBe('pong');
  });

  it('uses status and stderr as reply body when text is empty', async () => {
    const { config, runner, store, runId } = setup(result({ status: 'timeout', text: '', stderr: 'boom' }));
    await createOrchestrator({ config, store, runner, roles }).send(input(runId));
    expect(store.getThread(runId)[1]?.body).toBe('[timeout] boom');
  });

  it('passes min(agent, remaining run) budget', async () => {
    const { config, runner, store, runId, specs } = setup();
    const req = store.addMessage({ runId, fromAgent: 'system', toAgent: 'echo', body: 'x', parentId: null });
    const inv = store.createInvocation({ runId, role: 'echo', requestMessageId: req, systemPrompt: 'p' });
    const rep = store.addMessage({ runId, fromAgent: 'echo', toAgent: 'system', body: 'y', parentId: req });
    store.finishInvocation(inv, result({ usage: { input: 400, output: 100, cacheCreation: 0, cacheRead: 9999 } }), rep);
    await createOrchestrator({ config, store, runner, roles }).send(input(runId));
    expect(specs[0]?.tokenBudget).toBe(500);
    expect(specs[0]?.timeoutMs).toBe(5000);
  });

  it('refuses when run budget spent', async () => {
    const { config, runner, store, runId } = setup(result(), { maxTokensPerRun: 15, maxTokensPerAgent: 800, timeoutMs: 1 });
    const orch = createOrchestrator({ config, store, runner, roles });
    await orch.send(input(runId));
    await expect(orch.send(input(runId))).rejects.toBeInstanceOf(RunBudgetExceededError);
    expect(runner.run).toHaveBeenCalledTimes(1);
  });

  it('usage limit pauses and persists', async () => {
    const limited = result({
      status: 'usage_limited',
      planUsage: [
        { window: 'five_hour', utilization: 1, status: 'rejected', resetsAt: 2000 },
        { window: 'seven_day', utilization: 0.2, status: 'allowed', resetsAt: 9000 },
      ],
    });
    const { config, runner, store, runId } = setup(limited);
    let t = 1_000_000;
    const orch = createOrchestrator({ config, store, runner, roles, now: () => t });
    await orch.send(input(runId));
    const err = await orch.send(input(runId)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HubPausedError);
    expect((err as HubPausedError).resumeAt).toBe(2_000_000);
    const fresh = createOrchestrator({ config, store, runner, roles, now: () => t });
    await expect(fresh.send(input(runId))).rejects.toBeInstanceOf(HubPausedError);
    t = 2_000_001;
    await expect(fresh.send(input(runId))).resolves.toBeDefined();
  });

  it('usage limit without rejected sample pauses 5h', async () => {
    const { config, runner, store, runId } = setup(result({ status: 'usage_limited' }));
    const orch = createOrchestrator({ config, store, runner, roles, now: () => 1000 });
    await orch.send(input(runId));
    const err = await orch.send(input(runId)).catch((e: unknown) => e);
    expect((err as HubPausedError).resumeAt).toBe(1000 + 5 * 3600 * 1000);
  });

  it('rejected sample with resetsAt 0 still pauses 5h (fails closed)', async () => {
    const limited = result({
      status: 'usage_limited',
      planUsage: [{ window: 'five_hour', utilization: 1, status: 'rejected', resetsAt: 0 }],
    });
    const { config, runner, store, runId } = setup(limited);
    const orch = createOrchestrator({ config, store, runner, roles, now: () => 1_000_000 });
    await orch.send(input(runId));
    expect(store.getState('paused_until')).toBe(String(1_000_000 + 5 * 3600 * 1000));
    await expect(orch.send(input(runId))).rejects.toBeInstanceOf(HubPausedError);
  });

  it('rejected sample in the past pauses 5h; top-level limitResetsAt wins when later', async () => {
    const past = result({
      status: 'usage_limited',
      planUsage: [{ window: 'five_hour', utilization: 1, status: 'rejected', resetsAt: 10 }],
    });
    const a = setup(past);
    const orchA = createOrchestrator({ config: a.config, store: a.store, runner: a.runner, roles, now: () => 1_000_000 });
    await orchA.send(input(a.runId));
    expect(a.store.getState('paused_until')).toBe(String(1_000_000 + 5 * 3600 * 1000));
    const b = setup(result({ status: 'usage_limited', limitResetsAt: 3000 }));
    const orchB = createOrchestrator({ config: b.config, store: b.store, runner: b.runner, roles, now: () => 1_000_000 });
    await orchB.send(input(b.runId));
    expect(b.store.getState('paused_until')).toBe('3000000');
  });

  it('unknown role writes nothing', async () => {
    const { config, runner, store, runId } = setup();
    const orch = createOrchestrator({ config, store, runner, roles });
    await expect(orch.send(input(runId, 'nope'))).rejects.toThrow(/nope/);
    expect(store.getThread(runId)).toHaveLength(0);
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('missing context file throws naming it before any write', async () => {
    const { config, runner, store, runId } = setup();
    config.contextFiles = ['MISSING.md'];
    const orch = createOrchestrator({ config, store, runner, roles });
    await expect(orch.send(input(runId))).rejects.toThrow(/MISSING\.md/);
    expect(store.getThread(runId)).toHaveLength(0);
    expect(existsSync(path.join(config.dataDir, 'prompts'))).toBe(false);
  });

  it('corrupt paused_until fails closed', async () => {
    const { config, runner, store, runId } = setup();
    store.setState('paused_until', 'garbage');
    const orch = createOrchestrator({ config, store, runner, roles, now: () => 1000 });
    const err = await orch.send(input(runId)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HubPausedError);
    expect(store.getState('paused_until')).toBe(String(1000 + 5 * 3600 * 1000));
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('records an error reply when a step after createInvocation throws', async () => {
    const { config, runner, store, runId } = setup();
    const blocker = path.join(config.dataDir, '..', 'blocker');
    writeFileSync(blocker, 'x');
    config.dataDir = path.join(blocker, 'data');
    const orch = createOrchestrator({ config, store, runner, roles });
    await expect(orch.send(input(runId))).rejects.toThrow();
    const thread = store.getThread(runId);
    expect(thread).toHaveLength(2);
    expect(thread[1]?.body).toMatch(/^\[error\] /);
    expect(thread[1]?.invocation?.status).toBe('error');
    expect(runner.run).not.toHaveBeenCalled();
  });
});

describe('orchestrator cwd', () => {
  it('defaults to the observed clone and accepts a dir under <dataDir>/worktrees/', async () => {
    const { config, runner, store, runId, specs } = setup();
    const orch = createOrchestrator({ config, store, runner, roles });
    await orch.send(input(runId));
    const wt = path.join(config.dataDir, 'worktrees', 'abcd1234');
    await orch.send({ ...input(runId), cwd: wt });
    await orch.send({ ...input(runId), cwd: config.observedRepoPath });
    expect(specs.map((s) => s.cwd)).toEqual([config.observedRepoPath, wt, config.observedRepoPath]);
  });

  it.each([
    ['outside both roots', () => tmpdir()],
    ['the worktrees root itself', (c: HubConfig) => path.join(c.dataDir, 'worktrees')],
    ['an escape via ..', (c: HubConfig) => path.join(c.dataDir, 'worktrees', '..', 'x')],
    ['the data dir', (c: HubConfig) => c.dataDir],
    ['inside the observed clone', (c: HubConfig) => path.join(c.observedRepoPath, 'frontend')],
  ])('throws for a cwd %s and records nothing', async (_n, cwdOf: (c: HubConfig) => string) => {
    const { config, runner, store, runId } = setup();
    const orch = createOrchestrator({ config, store, runner, roles });
    await expect(orch.send({ ...input(runId), cwd: cwdOf(config) })).rejects.toThrow(/cwd/);
    expect(runner.run).not.toHaveBeenCalled();
    expect(store.getThread(runId)).toHaveLength(0);
  });
});

describe('orchestrator editing roles', () => {
  it('requires a cwd under <dataDir>/worktrees/ and sandboxes the call', async () => {
    const { config, runner, store, runId, specs } = setup();
    const orch = createOrchestrator({ config, store, runner, roles });
    const fixer = { ...input(runId, 'fixer'), runType: 'worker' as const };
    await expect(orch.send(fixer)).rejects.toThrow(/needs a cwd/);
    await expect(orch.send({ ...fixer, cwd: config.observedRepoPath })).rejects.toThrow(/needs a cwd/);
    await expect(orch.send({ ...fixer, cwd: tmpdir() })).rejects.toThrow(/needs a cwd/);
    expect(runner.run).not.toHaveBeenCalled();
    expect(store.getThread(runId)).toHaveLength(0);
    const wt = path.join(config.dataDir, 'worktrees', 'abcd1234');
    await orch.send({ ...fixer, cwd: wt });
    expect(specs[0]).toMatchObject({ cwd: wt, sandbox: true, allowedTools: roles.get('fixer')!.allowedTools });
  });

  it('does not sandbox read-only roles', async () => {
    const { config, runner, store, runId, specs } = setup();
    await createOrchestrator({ config, store, runner, roles }).send(input(runId));
    expect(specs[0]?.sandbox).toBe(false);
  });
});
