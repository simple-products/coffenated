import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bootstrap } from '../src/bootstrap.js';
import { main } from '../src/cli.js';
import type { ClaudeRunner } from '../src/claude/runner.js';
import type { Card } from '../src/approvals/cardStore.js';
import type { ReviewOutcome } from '../src/reporter/run.js';
import { HEARTBEAT_KEY } from '../src/serveLink.js';
import type { GitSnapshot } from '../src/dashboard/branchGit.js';
import { openDatabase } from '../src/store/traceStore.js';
import type { AgentCallResult, InitInfo } from '../src/types.js';

const GOOD_INIT: InitInfo = {
  tools: ['Read'], plugins: ['cc-plugin-sec-default'], permissionMode: 'dontAsk', apiSource: 'none',
  claudeCodeVersion: '2.1.310', memoryPaths: false,
};

function result(over: Partial<AgentCallResult> = {}): AgentCallResult {
  return {
    status: 'ok', text: 'OK',
    toolCalls: [], usage: { input: 10, output: 5, cacheCreation: 20, cacheRead: 900 },
    costUsd: 0.0123, durationMs: 42, numTurns: 1, sessionId: null, model: null,
    planUsage: [], limitResetsAt: null, init: GOOD_INIT, parseErrors: 0, stderr: '', ...over,
  };
}

const SECRET = 'live-secret-value-77';

function setup(res: AgentCallResult = result()) {
  const root = mkdtempSync(path.join(tmpdir(), 'cli-'));
  mkdirSync(path.join(root, 'repo'));
  writeFileSync(path.join(root, 'repo', 'CLAUDE.md'), 'RULES');
  writeFileSync(path.join(root, 'repo', '.env'), `API_TOKEN=${SECRET}\n`);
  const configPath = path.join(root, 'hub.config.json');
  const b = { maxTokensPerRun: 1000, maxTokensPerAgent: 800, timeoutMs: 5000 };
  writeFileSync(configPath, JSON.stringify({
    observedRepoPath: 'repo', observedRemote: 'https://example.com/app.git', dataDir: 'data', contextFiles: ['CLAUDE.md'],
    budgets: { smoke: b, light: b, full: b, worker: b },
  }));
  const runner: ClaudeRunner = { run: vi.fn(async () => res) };
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
  return { configPath, runner, io, out, err };
}

beforeEach(() => {
  // Never reach the real Telegram API from a developer shell that exports these.
  vi.stubEnv('HUB_TELEGRAM_TOKEN', '');
  vi.stubEnv('HUB_TELEGRAM_CHAT_ID', '');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('cli', () => {
  it('smoke with fake runner prints OK and exits 0', async () => {
    const { configPath, runner, io, out } = setup();
    const code = await main(['smoke', '--config', configPath], io, { runner });
    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('status ok');
    expect(text).toContain('reply OK');
    expect(text).toContain('cost ≈ $0.0123 API-equivalent · not billed');
    const runId = /^run (\S+)/m.exec(text)![1]!;
    const { store } = bootstrap(configPath, { runner });
    expect(store.getThread(runId)).toHaveLength(2);
    store.close();
  });

  it('smoke exits 1 when the agent fails', async () => {
    const { configPath, runner, io } = setup(result({ status: 'timeout', text: '', stderr: 'boom' }));
    expect(await main(['smoke', '--config', configPath], io, { runner })).toBe(1);
  });

  it('trace output contains "system → echo" and "echo → system"', async () => {
    const { configPath, runner, io, out } = setup();
    await main(['smoke', '--config', configPath], io, { runner });
    const runId = /^run (\S+)/m.exec(out.join('\n'))![1]!;
    out.length = 0;
    expect(await main(['trace', runId, '--config', configPath], io, { runner })).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('system → echo');
    expect(text).toContain('echo → system');
    expect(text).toContain('cache read 900');
    expect(text).toContain('$0.0123');
  });

  it('trace of unknown run prints no such run and exits 1', async () => {
    const { configPath, runner, io, err } = setup();
    expect(await main(['trace', 'nope', '--config', configPath], io, { runner })).toBe(1);
    expect(err.join('\n')).toContain('no such run nope');
  });

  it('paused hub exits 2', async () => {
    const { configPath, runner, io, err } = setup();
    const { store } = bootstrap(configPath, { runner });
    store.setState('paused_until', String(Date.now() + 3_600_000));
    store.close();
    expect(await main(['smoke', '--config', configPath], io, { runner })).toBe(2);
    expect(err.join('\n')).toContain('paused until');
  });

  it('smoke fails (exit 1) when init apiKeySource is not none, even if the call was ok', async () => {
    const { configPath, runner, io, err } = setup(result({ init: { ...GOOD_INIT, apiSource: 'ANTHROPIC_API_KEY' } }));
    expect(await main(['smoke', '--config', configPath], io, { runner })).toBe(1);
    expect(err.join('\n')).toContain('apiKeySource=ANTHROPIC_API_KEY');
  });

  it('smoke fails when init tools include a tool outside the echo role tools', async () => {
    const { configPath, runner, io, err } = setup(result({ init: { ...GOOD_INIT, tools: ['Read', 'Bash'] } }));
    expect(await main(['smoke', '--config', configPath], io, { runner })).toBe(1);
    expect(err.join('\n')).toMatch(/isolation.*Bash/);
  });

  it('smoke fails when auto-memory or a non-policy plugin was loaded', async () => {
    for (const init of [{ ...GOOD_INIT, memoryPaths: true }, { ...GOOD_INIT, plugins: ['cc-plugin-sec-default', 'superpowers'] }]) {
      const { configPath, runner, io, err } = setup(result({ init }));
      expect(await main(['smoke', '--config', configPath], io, { runner })).toBe(1);
      expect(err.join('\n')).toMatch(/isolation: (auto-memory loaded|plugins loaded: superpowers)/);
    }
  });

  it('smoke fails when no init event was seen (isolation unverifiable)', async () => {
    const { configPath, runner, io, err } = setup(result({ init: null }));
    expect(await main(['smoke', '--config', configPath], io, { runner })).toBe(1);
    expect(err.join('\n')).toContain('init');
  });

  it('smoke never prints raw secrets from text or stderr', async () => {
    const { configPath, runner, io, out, err } = setup(
      result({ status: 'error', text: `leak ${SECRET}`, stderr: `boom ${SECRET}` }),
    );
    await main(['smoke', '--config', configPath], io, { runner });
    const all = [...out, ...err].join('\n');
    expect(all).not.toContain(SECRET);
    expect(all).toContain('[REDACTED]');
  });

  it('trace shows a one-line init summary', async () => {
    const { configPath, runner, io, out } = setup();
    await main(['smoke', '--config', configPath], io, { runner });
    const runId = /^run (\S+)/m.exec(out.join('\n'))![1]!;
    out.length = 0;
    await main(['trace', runId, '--config', configPath], io, { runner });
    expect(out.join('\n')).toMatch(/init v2\.1\.310 \| auth none \| perm dontAsk \| tools Read \| plugins 1 \| memory no/);
  });

  describe('run', () => {
    const outcome = (status: ReviewOutcome['status'], summary = 'sum'): ReviewOutcome => ({ runId: status === 'skipped' ? null : 'r-1', status, summary });

    it('prints status, run and summary; skipped exits 0', async () => {
      const { configPath, runner, io, out } = setup();
      const runReview = vi.fn(async () => outcome('skipped', 'Nothing changed'));
      expect(await main(['run', 'light', '--config', configPath], io, { runner, runReview })).toBe(0);
      expect(out).toEqual(['status skipped', 'run none', 'Nothing changed']);
      expect(runReview).toHaveBeenCalledWith(expect.anything(), 'light', 'cli run', { force: false });
    });

    it('passes --force and maps exit codes', async () => {
      const { configPath, runner, io } = setup();
      const codes: number[] = [];
      for (const status of ['ok', 'partial', 'failed', 'paused'] as const) {
        const runReview = vi.fn(async () => outcome(status));
        codes.push(await main(['run', 'full', '--force', '--config', configPath], io, { runner, runReview }));
        expect(runReview).toHaveBeenCalledWith(expect.anything(), 'full', 'cli run', { force: true });
      }
      expect(codes).toEqual([0, 1, 1, 2]);
    });

    it('redacts the summary', async () => {
      const { configPath, runner, io, out } = setup();
      const runReview = vi.fn(async () => outcome('ok', `leak ${SECRET}`));
      await main(['run', 'light', '--config', configPath], io, { runner, runReview });
      expect(out.join('\n')).not.toContain(SECRET);
    });

    it('rejects an unknown run type with usage', async () => {
      const { configPath, runner, io, err } = setup();
      const runReview = vi.fn(async () => outcome('ok'));
      expect(await main(['run', 'weekly', '--config', configPath], io, { runner, runReview })).toBe(1);
      expect(err[0]).toMatch(/^usage:.*hub run light\|full/);
      expect(runReview).not.toHaveBeenCalled();
    });
  });

  describe('cards', () => {
    function seed(configPath: string, runner: ClaudeRunner, n = 2): Card[] {
      const boot = bootstrap(configPath, { runner });
      const runId = boot.store.createRun('full', 't');
      const out: Card[] = [];
      for (let i = 0; i < n; i++) {
        boot.review.upsertFinding({ runId, moduleId: 'billing', severity: 'high', title: `Fix ${i}\nnow`, detail: 'd', agent: 'security', fingerprint: `fp${i}` });
      }
      for (const f of boot.review.openFindings()) out.push(boot.cards.createForFinding(f)!);
      boot.store.close();
      return out;
    }

    it('hub cards prints one line per live card', async () => {
      const { configPath, runner, io, out } = setup();
      const [a, b] = seed(configPath, runner);
      expect(await main(['cards', '--config', configPath], io, { runner, env: {} })).toBe(0);
      expect(out).toHaveLength(2);
      for (const c of [a!, b!]) {
        expect(out).toContainEqual(expect.stringMatching(new RegExp(`^${c.id} open high billing fixer Fix \\d now$`)));
      }
    });

    it('hub card approve on an unknown id exits 1 with card not found', async () => {
      const { configPath, runner, io, err } = setup();
      const runCard = vi.fn();
      expect(await main(['card', 'approve', 'deadbeef', '--config', configPath], io, { runner, env: {}, runCard })).toBe(1);
      expect(err).toContain('card not found');
      expect(runCard).not.toHaveBeenCalled();
    });

    it('hub card approve decides via cli and runs the card in the foreground', async () => {
      const { configPath, runner, io, out } = setup();
      const [a] = seed(configPath, runner, 1);
      const runCard = vi.fn(async (_d: unknown, c: Card): Promise<Card> => ({ ...c, status: 'done', branch: 'hub/x', result: 'checks passed' }));
      expect(await main(['card', 'approve', a!.id, '--config', configPath], io, { runner, env: {}, runCard })).toBe(0);
      expect(runCard).toHaveBeenCalledTimes(1);
      expect(runCard.mock.calls[0]![1]).toMatchObject({ id: a!.id, status: 'approved', decidedVia: 'cli' });
      expect(out).toContain('status done');
      expect(out).toContain('checks passed');
    });

    it('hub card approve only records the decision while hub serve is alive (serve runs the card)', async () => {
      const { configPath, runner, io, out } = setup();
      const [a] = seed(configPath, runner, 1);
      const boot = bootstrap(configPath, { runner });
      boot.store.setState(HEARTBEAT_KEY, new Date().toISOString());
      boot.store.close();
      const runCard = vi.fn(async (_d: unknown, c: Card): Promise<Card> => c);
      expect(await main(['card', 'approve', a!.id, '--config', configPath], io, { runner, env: {}, runCard })).toBe(0);
      expect(runCard).not.toHaveBeenCalled();
      expect(out.join('\n')).toMatch(/hub serve will run it/);
      const after = bootstrap(configPath, { runner });
      expect(after.cards.get(a!.id)).toMatchObject({ status: 'approved', decidedVia: 'cli' });
      expect(after.ops.runningRuns().filter((r) => r.type === 'worker')).toEqual([]);
      after.store.close();
    });

    it('hub card reject, then approving again prints the reason and exits 1', async () => {
      const { configPath, runner, io, out, err } = setup();
      const [a] = seed(configPath, runner, 1);
      expect(await main(['card', 'reject', a!.id, '--config', configPath], io, { runner, env: {} })).toBe(0);
      expect(out).toContain(`card ${a!.id} rejected`);
      expect(await main(['card', 'approve', a!.id, '--config', configPath], io, { runner, env: {} })).toBe(1);
      expect(err).toContain('card already decided');
    });

    it('hub card without a decision prints usage', async () => {
      const { configPath, runner, io, err } = setup();
      expect(await main(['card', 'maybe', 'x', '--config', configPath], io, { runner, env: {} })).toBe(1);
      expect(err[0]).toMatch(/hub card approve\|reject <id>/);
    });

    it('hub run creates cards after the review (telegram off is recorded)', async () => {
      const { configPath, runner, io } = setup();
      const runReview = vi.fn(async (deps: { review: { upsertFinding: (f: object) => void }; store: { createRun: (t: string, x: string) => string } }) => {
        const runId = deps.store.createRun('full', 'x');
        deps.review.upsertFinding({ runId, moduleId: 'billing', severity: 'critical', title: 't', detail: 'd', agent: 'security', fingerprint: 'z' });
        return { runId, status: 'ok' as const, summary: 's' };
      });
      expect(await main(['run', 'full', '--config', configPath], io, { runner, env: {}, runReview: runReview as never })).toBe(0);
      const boot = bootstrap(configPath, { runner });
      const cards = boot.cards.list();
      expect(cards).toHaveLength(1);
      expect(cards[0]!.status).toBe('open');
      boot.store.close();
    });
  });

  it('serve starts the queue and the Telegram poller, and stops cleanly', async () => {
    const { configPath, runner, io, out } = setup();
    const boot = bootstrap(configPath, { runner });
    const runId = boot.store.createRun('full', 't');
    boot.review.upsertFinding({ runId, moduleId: 'billing', severity: 'high', title: 't', detail: 'd', agent: 'security', fingerprint: 'q' });
    const card = boot.cards.createForFinding(boot.review.openFindings()[0]!)!;
    boot.cards.decide(card.id, 'approve', 'dashboard');
    boot.store.close();
    const methods: string[] = [];
    const telegramFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const method = String(url).split('/').pop()!;
      methods.push(method);
      if (method === 'getUpdates') {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 20);
          init?.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); });
        });
        return new Response(JSON.stringify({ ok: true, result: [] }));
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
    });
    const runCard = vi.fn(async (d: { cards: { finish: (id: string, s: 'done', r: string) => void } }, c: Card): Promise<Card> => {
      d.cards.finish(c.id, 'done', 'ok');
      return { ...c, status: 'done' };
    });
    const runReview = vi.fn(async () => ({ runId: null, status: 'skipped' as const, summary: 's' }));
    const env = { HUB_TELEGRAM_TOKEN: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', HUB_TELEGRAM_CHAT_ID: '4242' };
    const stop = new Promise<void>((r) => setTimeout(r, 80));
    const code = await main(['serve', '--config', configPath], io, {
      runner, env, stop, runCard, runReview, telegramFetch: telegramFetch as unknown as typeof fetch,
      now: () => new Date(2026, 5, 10, 10).getTime(),
    });
    expect(code).toBe(0);
    expect(out).toContain('Telegram on');
    expect(methods).toContain('getUpdates');
    expect(runCard).toHaveBeenCalledTimes(1);
    expect(runReview).toHaveBeenCalledTimes(1);
  });
});

describe('hub cards audit', () => {
  const git = (sha: string, inIntegration: boolean | null) => ({ sha, committedAt: null, ahead: null, inIntegration, onMain: false });
  const snapshot = (head: string | null) => async (): Promise<GitSnapshot> => ({
    shared: new Map([['hub/a', git('a'.repeat(40), true)], ['hub/b', git('b'.repeat(40), false)]]),
    local: new Map(), integration: { head, main: null, ahead: null, behind: null },
    source: 'observed', repo: '/r', integrationRef: 'x', mainRef: 'y', checkedAt: 'now',
  });

  function seed(configPath: string, runner: ClaudeRunner): Record<string, string> {
    const boot = bootstrap(configPath, { runner });
    const ids: Record<string, string> = {};
    for (const name of ['a', 'b', 'c', 'none']) {
      const c = boot.cards.createTask({ title: `card ${name}`, detail: '', runner: 'hub', source: 'owner', status: 'approved' });
      if (name !== 'none') boot.cards.markRunning(c.id, `run-${name}`, `hub/${name}`);
      ids[name] = c.id;
    }
    const claude = boot.cards.createTask({ title: 'session work', detail: '', runner: 'claude', source: 'owner', status: 'running' });
    boot.cards.finishTask(claude.id, 'done', 'no change');
    boot.store.close();
    // As the 1 Dec audit found them: marked done whatever reached hub/integration.
    const db = openDatabase(path.join(boot.config.dataDir, 'hub.db'));
    db.prepare("UPDATE approvals SET status = 'done', result = 'checks passed · integrated' WHERE runner = 'hub'").run();
    db.close();
    return ids;
  }

  it('lists done worker cards whose branch is not merged, missing, or absent, and exits 1', async () => {
    const { configPath, runner, io, out } = setup();
    const ids = seed(configPath, runner);
    expect(await main(['cards', 'audit', '--config', configPath], io, { runner, gitSnapshot: snapshot('i'.repeat(40)) })).toBe(1);
    const lines = out.join('\n');
    expect(lines).toContain(`${ids.b} `);
    expect(lines).toContain('branch hub/b not merged into hub/integration');
    expect(lines).toContain('branch hub/c missing');
    expect(lines).toMatch(new RegExp(`${ids.none} .* no branch`));
    expect(lines).not.toContain(`${ids.a} `);
    expect(lines).not.toContain('session work');
    expect(out.at(-1)).toBe('3 of 4 done worker cards are not on hub/integration (1 with no branch)');
  });

  it('exits 0 with nothing to report, and 2 without hub/integration', async () => {
    const { configPath, runner, io, out, err } = setup();
    expect(await main(['cards', 'audit', '--config', configPath], io, { runner, gitSnapshot: snapshot('i'.repeat(40)) })).toBe(0);
    expect(out.at(-1)).toBe('0 of 0 done worker cards are not on hub/integration (0 with no branch)');
    expect(await main(['cards', 'audit', '--config', configPath], io, { runner, gitSnapshot: snapshot(null) })).toBe(2);
    expect(err.join('\n')).toContain('hub/integration not found');
  });
});

describe('hub release', () => {
  const TARGET = 'b'.repeat(40);
  const commit = (type: string | null, breaking = false) =>
    ({ sha: 'x', type, scope: null, breaking, description: 'd', subject: 's' });
  const analysis = (over: Record<string, unknown> = {}) => ({
    lastTag: 'v0.1.1', lastTagDate: '2026-10-01T10:00:00+07:00', target: TARGET,
    commits: [commit('feat'), commit('feat'), commit('fix')], bump: 'minor' as const, next: '0.2.0', ...over,
  });

  it('status prints the four lines, with the active card', async () => {
    const { configPath, runner, io, out } = setup();
    const boot = bootstrap(configPath, { runner });
    const card = boot.cards.createRelease({ version: '0.2.0', target: TARGET, title: 'Release v0.2.0', detail: 'd' })!;
    boot.store.close();
    const analyze = vi.fn(async () => analysis());
    expect(await main(['release', 'status', '--config', configPath], io, { runner, env: {}, releaseOps: { analyze } })).toBe(0);
    expect(out).toEqual([
      'last release: v0.1.1 (2026-10-01)',
      'unreleased: 3 commits (2 feat, 1 fix, 0 breaking)',
      'next: v0.2.0 (minor)',
      `active card: ${card.id} open`,
    ]);
  });

  it('status warns first when the last tag fetch failed', async () => {
    const { configPath, runner, io, out } = setup();
    const boot = bootstrap(configPath, { runner });
    boot.store.setState('tag_fetch_error', 'git fetch failed (exit 1): would clobber existing tag');
    boot.store.close();
    const analyze = async () => analysis();
    expect(await main(['release', 'status', '--config', configPath], io, { runner, env: {}, releaseOps: { analyze } })).toBe(0);
    expect(out[0]).toBe('warning: last tag fetch failed, tags may be stale: git fetch failed (exit 1): would clobber existing tag');
    expect(out).toHaveLength(5);
  });

  it('status prints none for everything when there is no tag, release or card', async () => {
    const { configPath, runner, io, out } = setup();
    const analyze = async () => analysis({ lastTag: null, lastTagDate: null, commits: [], bump: null, next: null });
    expect(await main(['release', 'status', '--config', configPath], io, { runner, env: {}, releaseOps: { analyze } })).toBe(0);
    expect(out).toEqual([
      'last release: none', 'unreleased: 0 commits (0 feat, 0 fix, 0 breaking)', 'next: none', 'active card: none',
    ]);
  });

  it('propose syncs, prints the skip reason and exits 0', async () => {
    const { configPath, runner, io, out } = setup();
    const sync = vi.fn(async () => undefined);
    const propose = vi.fn(async (_d: unknown, _o: { force: boolean }) => ({ skipped: 'no releasable commits' }));
    expect(await main(['release', 'propose', '--config', configPath], io, { runner, env: {}, releaseOps: { sync, propose } })).toBe(0);
    expect(out).toEqual(['skipped: no releasable commits']);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(propose.mock.calls[0]![1]).toEqual({ force: false });
  });

  it('propose --force prints the created card', async () => {
    const { configPath, runner, io, out } = setup();
    const propose = vi.fn(async (_d: unknown, _o: { force: boolean }) => ({
      created: { id: 'abc123', title: 'Release v0.2.0' } as Card,
    }));
    const code = await main(['release', 'propose', '--force', '--config', configPath], io,
      { runner, env: {}, releaseOps: { sync: async () => undefined, propose } });
    expect(code).toBe(0);
    expect(out).toEqual(['created card abc123 (Release v0.2.0)']);
    expect(propose.mock.calls[0]![1]).toEqual({ force: true });
  });

  it('propose exits 1 when the sync fails', async () => {
    const { configPath, runner, io, err } = setup();
    const sync = async (): Promise<void> => { throw new Error('fetch failed'); };
    expect(await main(['release', 'propose', '--config', configPath], io, { runner, env: {}, releaseOps: { sync } })).toBe(1);
    expect(err.join('\n')).toContain('fetch failed');
  });

  it('an unknown release subcommand prints usage', async () => {
    const { configPath, runner, io, err } = setup();
    expect(await main(['release', 'nope', '--config', configPath], io, { runner, env: {} })).toBe(1);
    expect(err[0]).toMatch(/hub release status/);
  });
});
