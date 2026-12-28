import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCardStore, type Card } from '../src/approvals/cardStore.js';
import type { AgentCallSpec } from '../src/claude/args.js';
import type { ClaudeRunner } from '../src/claude/runner.js';
import { markShuttingDown, resetShuttingDown, type Exec, type ExecResult } from '../src/exec.js';
import { loadModules } from '../src/modules.js';
import { createOrchestrator } from '../src/orchestrator.js';
import { createRedactor } from '../src/redact.js';
import { parseCommit } from '../src/release/conventional.js';
import { loadRoles } from '../src/roles.js';
import { createReviewStore } from '../src/store/reviewStore.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import type { Notifier } from '../src/telegram/notifier.js';
import type { AgentCallResult } from '../src/types.js';
import { buildReleasePrompt, RELEASE_FILES } from '../src/workers/release.js';
import { runCard } from '../src/workers/runCard.js';
import { fakeNpmExec, git, gitFixture, type ExecCall, type GitFixture } from './workerFixture.js';

const HUB = path.join(import.meta.dirname, '..');
const FIXTURE = path.join(HUB, 'tests', 'fixtures', 'project');
const roles = loadRoles(path.join(HUB, 'agents'), path.join(FIXTURE, 'agents'));
const modules = loadModules(path.join(FIXTURE, 'modules.json'));
const NOTES = 'docs/releases/v0.2.0.md';
const GOOD_NOTES = '# Release v0.2.0\n\n## Highlights\n\n- Depth filter for invoices.\n\n## Changes by module\n\n- invoices: depth filter\n';

function result(over: Partial<AgentCallResult> = {}): AgentCallResult {
  return {
    status: 'ok', text: 'Wrote the notes.', toolCalls: [],
    usage: { input: 10, output: 5, cacheCreation: 0, cacheRead: 0 },
    costUsd: null, durationMs: 1, numTurns: 1, sessionId: null, model: null,
    planUsage: [], limitResetsAt: null, init: null, parseErrors: 0, stderr: '', ...over,
  };
}

type Mode = 'notes' | 'stray' | 'changelog' | 'none' | 'heading' | 'limited' | 'credential' | 'ignored';
let mode: Mode;
let specs: AgentCallSpec[];
let calls: ExecCall[];
let fx: GitFixture;
let target: string;
let override: ((args: string[]) => ExecResult | undefined) | undefined;

function writeNotes(dir: string, content: string): void {
  mkdirSync(path.join(dir, 'docs', 'releases'), { recursive: true });
  writeFileSync(path.join(dir, NOTES), content);
}

const runner: ClaudeRunner = {
  run: vi.fn(async (spec: AgentCallSpec) => {
    specs.push(spec);
    calls.push({ cmd: '<agent>', args: [], cwd: spec.cwd });
    if (mode === 'limited') return result({ status: 'usage_limited', text: '', limitResetsAt: 4_000_000_000 });
    if (mode === 'none') return result();
    if (mode === 'heading') writeNotes(spec.cwd, '# Release 0.2.0\n\nStuff.\n');
    else if (mode === 'credential') writeNotes(spec.cwd, `${GOOD_NOTES}\nSee https://bob:hunter2pass@example.com/x\n`);
    else writeNotes(spec.cwd, GOOD_NOTES);
    if (mode === 'stray') {
      mkdirSync(path.join(spec.cwd, 'frontend', 'src'), { recursive: true });
      writeFileSync(path.join(spec.cwd, 'frontend', 'src', 'x.ts'), 'export {};\n');
    }
    if (mode === 'ignored') writeFileSync(path.join(spec.cwd, 'docs', 'releases', '.gitignore'), '*\n');
    if (mode === 'changelog') writeFileSync(path.join(spec.cwd, 'CHANGELOG.md'), '# Changelog\n\nrewritten\n');
    return result();
  }),
};

/** The hub-config prefix (`-c core.hooksPath=… -c core.fsmonitor=false`) stripped from a git call. */
const sub = (c: ExecCall): string[] => (c.cmd === 'git' ? c.args.slice(4) : []);
const at = (pred: (s: string[]) => boolean): number => calls.findIndex((c) => pred(sub(c)));
const pushes = () => calls.filter((c) => c.cmd === 'git' && c.args.includes('push'));
const wtDir = (id: string) => path.join(fx.cfg.dataDir, 'worktrees', id);

function setup() {
  const db = openDatabase(':memory:');
  const r = createRedactor([]);
  const store = createTraceStore(db, r);
  const cards = createCardStore(db, r);
  const notified: Card[] = [];
  const notifier = {
    workerResult: vi.fn(async (c: Card) => void notified.push(c)),
    paused: vi.fn(async () => undefined),
  } as unknown as Notifier;
  const orchestrator = createOrchestrator({ config: fx.cfg, store, runner, roles });
  const base = fakeNpmExec(calls);
  const exec: Exec = async (cmd, args, opts) => {
    const o = cmd === 'git' ? override?.(args.slice(4)) : undefined;
    if (!o) return base(cmd, args, opts);
    calls.push({ cmd, args, cwd: opts.cwd });
    return o;
  };
  const created = cards.createRelease({ version: '0.2.0', target, title: 'Release v0.2.0', detail: 'feat(invoices)' });
  if (!created) throw new Error('createRelease failed');
  const decided = cards.decide(created.id, 'approve', 'dashboard');
  if (!decided.ok) throw new Error('decide failed');
  const deps = {
    config: fx.cfg, store, review: createReviewStore(db, r), orchestrator, modules, reviewers: [], exec,
    now: () => Date.parse('2026-10-30T12:00:00Z'), cards, notifier,
  };
  const runRow = (id: string | null) =>
    db.prepare('SELECT status, summary FROM runs WHERE id = ?').get(id) as { status: string; summary: string } | undefined;
  return { deps, card: decided.card, notified, runRow };
}

beforeEach(() => {
  fx = gitFixture('release-');
  git(fx.work, 'tag', 'v0.1.0');
  git(fx.work, 'push', 'origin', 'refs/tags/v0.1.0');
  writeFileSync(path.join(fx.work, 'invoices.ts'), 'export const depth = 1;\n');
  git(fx.work, 'add', '.');
  git(fx.work, 'commit', '-m', 'feat(invoices): add depth filter');
  git(fx.work, 'push', 'origin', 'main');
  target = fx.originMain();
  mode = 'notes';
  override = undefined;
  specs = [];
  calls = [];
  vi.mocked(runner.run).mockClear();
});

afterEach(() => resetShuttingDown());

describe('release run', () => {
  it('happy path: changelog branch, notes, annotated tag on the target, both pushed in order', async () => {
    const s = setup();
    const out = await runCard(s.deps, s.card);
    const branch = `hub/${s.card.id}-release-v0-2-0`;
    const notesFile = path.join(fx.cfg.dataDir, `release-notes-${s.card.id}.md`);
    expect(out.status).toBe('done');
    expect(out.result).toBe(`tag v0.2.0 → ${target.slice(0, 7)} · branch ${branch} · 1 commits`);
    expect(s.runRow(out.runId)?.status).toBe('ok');

    const order = [
      at((a) => a[0] === 'ls-remote'),
      at((a) => a[0] === 'merge-base' && a[1] === '--is-ancestor'),
      at((a) => a[0] === 'worktree' && a[1] === 'add'),
      calls.findIndex((c) => c.cmd === '<agent>'),
      at((a) => a.includes('commit')),
      at((a) => a.at(-1) === `refs/heads/${branch}:refs/heads/${branch}`),
      at((a) => a.includes('tag') && a.includes('-a')),
      at((a) => a.at(-1) === 'refs/tags/v0.2.0:refs/tags/v0.2.0'),
    ];
    expect(order.every((i) => i >= 0), order.join(',')).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);

    expect(sub(calls.find((c) => sub(c)[0] === 'ls-remote')!)).toEqual(['ls-remote', '--tags', 'origin', 'refs/tags/v0.2.0']);
    expect(sub(calls.find((c) => sub(c)[0] === 'merge-base')!)).toEqual(['merge-base', '--is-ancestor', target, 'origin/main']);
    const tag = calls.find((c) => sub(c).includes('-a'))!;
    expect(sub(tag)).toEqual(['-c', 'tag.gpgSign=false', 'tag', '-a', '--cleanup=verbatim', 'v0.2.0', '-F', notesFile, target]);
    expect(tag.cwd).toBe(fx.cfg.observedRepoPath);
    expect(pushes().at(-1)).toEqual({
      cmd: 'git',
      args: [
        '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'push.followTags=false',
        'push', 'origin', 'refs/tags/v0.2.0:refs/tags/v0.2.0',
      ],
      cwd: fx.cfg.observedRepoPath,
    });
    expect(pushes()).toHaveLength(2);

    expect(fx.originRefs().sort()).toEqual([`refs/heads/${branch}`, 'refs/heads/main', 'refs/tags/v0.1.0', 'refs/tags/v0.2.0']);
    expect(fx.originMain()).toBe(target);
    expect(git(fx.origin, 'cat-file', '-t', 'v0.2.0').trim()).toBe('tag');
    expect(git(fx.origin, 'rev-parse', 'v0.2.0^{commit}').trim()).toBe(target);
    expect(git(fx.origin, 'tag', '-l', '--format=%(contents)', 'v0.2.0')).toContain('# Release v0.2.0');
    expect(git(fx.origin, 'tag', '-l', '--format=%(taggername)', 'v0.2.0').trim()).toBe('Development Hub');
    const msg = git(fx.origin, 'log', '-1', '--format=%B', branch);
    expect(msg).toBe(`release(hub): v0.2.0\n\nHub-Card: ${s.card.id}\nRelease: v0.2.0\nRelease-Target: ${target}\n\n`);
    expect(git(fx.origin, 'diff', '--name-only', `main..${branch}`).trim().split('\n').sort()).toEqual(RELEASE_FILES('0.2.0'));
    const changelog = git(fx.origin, 'show', `${branch}:CHANGELOG.md`);
    expect(changelog).toContain('## [0.2.0] - 2026-10-30');
    expect(changelog).toContain('- **invoices:** add depth filter');

    expect(existsSync(notesFile)).toBe(false);
    expect(existsSync(wtDir(s.card.id))).toBe(false);
    expect(specs[0]?.cwd).toBe(wtDir(s.card.id));
    for (const want of [NOTES, '# Release v0.2.0', '## Highlights', '## Changes by module', 'only describe commits listed here']) {
      expect(specs[0]?.prompt).toContain(want);
    }
    expect(s.notified.map((c) => c.status)).toEqual(['done']);
  });

  it('the tag message holds the redacted notes', async () => {
    mode = 'credential';
    const s = setup();
    const out = await runCard(s.deps, s.card);
    expect(out.status).toBe('done');
    const message = git(fx.origin, 'tag', '-l', '--format=%(contents)', 'v0.2.0');
    expect(message).toContain('https://bob:[REDACTED]@example.com/x');
    expect(message).not.toContain('hunter2pass');
  });

  it('superseded: the tag already exists on origin; no worktree, no push', async () => {
    override = (a) => (a[0] === 'ls-remote' ? { code: 0, stdout: `${target}\trefs/tags/v0.2.0\n`, stderr: '', timedOut: false } : undefined);
    const s = setup();
    const out = await runCard(s.deps, s.card);
    expect(out.status).toBe('failed');
    expect(out.result).toBe('superseded: tag v0.2.0 already on origin');
    expect(at((a) => a[0] === 'worktree' && a[1] === 'add')).toBe(-1);
    expect(pushes()).toEqual([]);
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('superseded: a newer release tag arrived with the sync; no worktree, no push', async () => {
    git(fx.work, 'tag', 'v0.3.0');
    git(fx.work, 'push', 'origin', 'refs/tags/v0.3.0');
    const s = setup();
    const out = await runCard(s.deps, s.card);
    expect(out.status).toBe('failed');
    expect(out.result).toBe('superseded: origin already has v0.3.0');
    expect(at((a) => a[0] === 'worktree' && a[1] === 'add')).toBe(-1);
    expect(pushes()).toEqual([]);
  });

  it('a stale local-only tag of the version (an earlier crash) is deleted, and the release proceeds', async () => {
    git(fx.cfg.observedRepoPath, 'tag', 'v0.2.0', 'HEAD');
    const s = setup();
    const out = await runCard(s.deps, s.card);
    expect(out.status).toBe('done');
    expect(git(fx.origin, 'rev-parse', 'v0.2.0^{commit}').trim()).toBe(target);
  });

  it('target no longer on origin/main: failed, no worktree, no push', async () => {
    override = (a) => (a[0] === 'merge-base' ? { code: 1, stdout: '', stderr: '', timedOut: false } : undefined);
    const s = setup();
    const out = await runCard(s.deps, s.card);
    expect(out.status).toBe('failed');
    expect(out.result).toBe(`target ${target.slice(0, 7)} is no longer on origin/main`);
    expect(at((a) => a[0] === 'worktree' && a[1] === 'add')).toBe(-1);
    expect(pushes()).toEqual([]);
  });

  it('merge-base failing for another reason fails the card with the git error', async () => {
    override = (a) => (a[0] === 'merge-base' ? { code: 128, stdout: '', stderr: 'fatal: bad object', timedOut: false } : undefined);
    const s = setup();
    const out = await runCard(s.deps, s.card);
    expect(out.status).toBe('failed');
    expect(out.result).toMatch(/merge-base .*exit 128.*fatal: bad object/);
    expect(pushes()).toEqual([]);
  });

  it('tag push rejected: failed with the branch named, local tag deleted, worktree kept', async () => {
    override = (a) => (a.at(-1) === 'refs/tags/v0.2.0:refs/tags/v0.2.0'
      ? { code: 1, stdout: '', stderr: '! [rejected] v0.2.0 (already exists)\n', timedOut: false } : undefined);
    const s = setup();
    const out = await runCard(s.deps, s.card);
    const branch = `hub/${s.card.id}-release-v0-2-0`;
    expect(out.status).toBe('failed');
    expect(out.result).toBe(`branch ${branch} pushed; tag push failed: ! [rejected] v0.2.0 (already exists)`);
    const tagPush = at((a) => a.at(-1) === 'refs/tags/v0.2.0:refs/tags/v0.2.0');
    const del = at((a) => a[0] === 'tag' && a[1] === '-d' && a[2] === 'v0.2.0');
    expect(del).toBeGreaterThan(tagPush);
    expect(git(fx.cfg.observedRepoPath, 'tag', '-l', 'v0.2.0').trim()).toBe('');
    expect(existsSync(wtDir(s.card.id))).toBe(true);
    expect(fx.originRefs()).toContain(`refs/heads/${branch}`);
    expect(fx.originRefs()).not.toContain('refs/tags/v0.2.0');
    expect(existsSync(path.join(fx.cfg.dataDir, `release-notes-${s.card.id}.md`))).toBe(false);
  });

  it('tag -a failing after the branch push: "branch … pushed; tag failed", no tag push, no local tag, no temp file', async () => {
    override = (a) => (a.includes('tag') && a.includes('-a')
      ? { code: 128, stdout: '', stderr: 'fatal: tag failed on purpose', timedOut: false } : undefined);
    const s = setup();
    const out = await runCard(s.deps, s.card);
    const branch = `hub/${s.card.id}-release-v0-2-0`;
    expect(out.status).toBe('failed');
    expect(out.result?.startsWith(`branch ${branch} pushed; tag failed:`)).toBe(true);
    expect(out.result).toContain('fatal: tag failed on purpose');
    expect(pushes()).toHaveLength(1);
    expect(at((a) => a.at(-1) === 'refs/tags/v0.2.0:refs/tags/v0.2.0')).toBe(-1);
    expect(git(fx.cfg.observedRepoPath, 'tag', '-l', 'v0.2.0').trim()).toBe('');
    expect(existsSync(path.join(fx.cfg.dataDir, `release-notes-${s.card.id}.md`))).toBe(false);
    expect(fx.originRefs()).toContain(`refs/heads/${branch}`);
    expect(fx.originRefs()).not.toContain('refs/tags/v0.2.0');
    expect(s.runRow(out.runId)?.status).toBe('failed');
  });

  it('hub stopping after the branch push: "branch … pushed; interrupted", no tag', async () => {
    const s = setup();
    override = (a) => {
      if (a.includes('push') && a.at(-1)?.startsWith('refs/heads/hub/')) markShuttingDown();
      return undefined;
    };
    const out = await runCard(s.deps, s.card);
    const branch = `hub/${s.card.id}-release-v0-2-0`;
    expect(out.status).toBe('failed');
    expect(out.result).toBe(`branch ${branch} pushed; interrupted: hub stopped before the tag push`);
    expect(at((a) => a.includes('tag') && a.includes('-a'))).toBe(-1);
    expect(pushes()).toHaveLength(1);
  });

  it('notes hidden by an agent .gitignore: "release notes not committed", no push of any kind', async () => {
    mode = 'ignored';
    const s = setup();
    const out = await runCard(s.deps, s.card);
    expect(out.status).toBe('failed');
    expect(out.result).toBe('release notes not committed (ignored?): CHANGELOG.md');
    expect(pushes()).toEqual([]);
    expect(at((a) => a.includes('tag') && a.includes('-a'))).toBe(-1);
    expect(fx.originRefs().filter((r) => r.startsWith('refs/heads/hub/'))).toEqual([]);
  });

  it.each([
    ['a file outside the release files', 'stray' as const, 'release run changed unexpected files: frontend/src/x.ts'],
    ['an edited CHANGELOG.md', 'changelog' as const, 'CHANGELOG.md was modified by the agent'],
  ])('%s fails the card; no commit, no push', async (_n, m, want) => {
    mode = m;
    const s = setup();
    const out = await runCard(s.deps, s.card);
    expect(out.status).toBe('failed');
    expect(out.result).toBe(want);
    expect(at((a) => a.includes('commit'))).toBe(-1);
    expect(pushes()).toEqual([]);
    expect(fx.originRefs()).not.toContain('refs/tags/v0.2.0');
  });

  it.each([
    ['missing', 'none' as const],
    ['with the wrong heading', 'heading' as const],
  ])('release notes %s fail the card; no commit, no push', async (_n, m) => {
    mode = m;
    const s = setup();
    const out = await runCard(s.deps, s.card);
    expect(out.status).toBe('failed');
    expect(out.result).toMatch(/release notes docs\/releases\/v0\.2\.0\.md/);
    expect(at((a) => a.includes('commit'))).toBe(-1);
    expect(pushes()).toEqual([]);
  });

  it('usage-limited agent: card requeued, worktree removed, no tag and no push', async () => {
    mode = 'limited';
    const s = setup();
    const out = await runCard(s.deps, s.card);
    expect(out.status).toBe('approved');
    expect(existsSync(wtDir(s.card.id))).toBe(false);
    expect(at((a) => a.includes('tag') && a.includes('-a'))).toBe(-1);
    expect(pushes()).toEqual([]);
    expect(s.notified).toEqual([]);
  });
});

describe('buildReleasePrompt', () => {
  it('names the file, the headings, the commits and the rule', () => {
    const card = { id: 'abcd1234', title: 'Release v0.2.0', release: { version: '0.2.0', target: 'f'.repeat(40) } } as Card;
    const commits = [parseCommit('1234567'.padEnd(40, '0'), 'feat(invoices): add depth filter', '')];
    const p = buildReleasePrompt(card, '## [0.2.0] - 2026-10-30\n', commits);
    for (const want of [NOTES, '# Release v0.2.0', '## Highlights', '## Changes by module',
      'only describe commits listed here', '1234567 feat(invoices): add depth filter', '## [0.2.0] - 2026-10-30']) {
      expect(p).toContain(want);
    }
    expect(readFileSync(path.join(HUB, 'agents', 'release-manager.md'), 'utf8')).toContain('docs/releases/');
  });
});
