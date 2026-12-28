import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createExec, type Exec } from '../src/exec.js';
import { analyzeRelease } from '../src/release/analyze.js';
import { git, gitFixture } from './workerFixture.js';

const SHA = 'a'.repeat(40);
const ok = (stdout: string) => ({ code: 0, stdout, stderr: '', timedOut: false });

function fake(tags: string[], log: string): { exec: Exec; calls: string[][] } {
  const calls: string[][] = [];
  const exec: Exec = async (_cmd, args) => {
    const a = args.slice(4);
    calls.push(a);
    if (a[0] === 'for-each-ref') return ok(tags.join('\n') + '\n');
    if (a[0] === 'log') return ok(log);
    if (a[0] === 'rev-parse') return ok(`${SHA}\n`);
    return { code: 1, stdout: '', stderr: 'unexpected', timedOut: false };
  };
  return { exec, calls };
}

const rec = (sha: string, s: string, b = '') => `${sha}\x1f${s}\x1f${b}\x1e`;

describe('analyzeRelease', () => {
  it('picks the newest vX.Y.Z tag, reads commits since it, and computes the next version', async () => {
    const f = fake(
      ['v0.2.0-rc.1\x1f2026-10-01T00:00:00+00:00', 'release-old\x1f2026-01-01T00:00:00+00:00',
        'v0.1.1\x1f2026-10-02T10:00:00+00:00', 'v0.1.0\x1f2026-09-01T00:00:00+00:00'],
      rec('1'.repeat(40), 'feat(x): add y') + '\n' + rec('2'.repeat(40), 'docs: tweak'),
    );
    const r = await analyzeRelease('/repo', f.exec);
    expect(r).toMatchObject({ lastTag: 'v0.1.1', lastTagDate: '2026-10-02T10:00:00+00:00', target: SHA, bump: 'minor', next: '0.2.0' });
    expect(r.commits).toHaveLength(2);
    const log = f.calls.find((c) => c[0] === 'log')!;
    expect(log).toEqual(['log', '--no-merges', '--format=%H%x1f%s%x1f%b%x1e', 'v0.1.1..origin/main']);
    expect(f.calls.find((c) => c[0] === 'for-each-ref')!.slice(0, 5))
      .toEqual(['for-each-ref', '--merged', 'origin/main', '--sort=-v:refname', expect.stringContaining('--format=')]);
    expect(f.calls.find((c) => c[0] === 'rev-parse')).toEqual(['rev-parse', 'origin/main^{commit}']);
  });

  it('with no tags logs the ref alone and proposes 0.1.0', async () => {
    const f = fake([], rec('1'.repeat(40), 'fix: a'));
    const r = await analyzeRelease('/repo', f.exec);
    expect(r).toMatchObject({ lastTag: null, lastTagDate: null, bump: 'patch', next: '0.1.0' });
    expect(f.calls.find((c) => c[0] === 'log')!.at(-1)).toBe('origin/main');
  });

  it('has no next version when nothing is releasable', async () => {
    const f = fake(['v1.0.0\x1f2026-10-02T10:00:00+00:00'], rec('1'.repeat(40), 'docs: a'));
    const r = await analyzeRelease('/repo', f.exec);
    expect(r).toMatchObject({ bump: null, next: null });
  });

  it('throws when git fails', async () => {
    const exec: Exec = async () => ({ code: 128, stdout: '', stderr: 'fatal', timedOut: false });
    await expect(analyzeRelease('/repo', exec)).rejects.toThrow(/fatal/);
  });
});

describe('analyzeRelease with real git', () => {
  it('finds the last release tag and the commits since it', async () => {
    const fx = gitFixture('analyze-');
    git(fx.work, 'tag', 'v0.1.0');
    writeFileSync(path.join(fx.work, 'x.ts'), 'x\n');
    git(fx.work, 'add', '.');
    git(fx.work, 'commit', '-m', 'feat(invoices): add x');
    git(fx.work, 'push', 'origin', 'main', 'refs/tags/v0.1.0');
    git(fx.cfg.observedRepoPath, 'fetch', 'origin', 'main', '--tags');
    const r = await analyzeRelease(fx.cfg.observedRepoPath, createExec());
    expect(r).toMatchObject({ lastTag: 'v0.1.0', target: fx.originMain(), bump: 'minor', next: '0.2.0' });
    expect(r.lastTagDate).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(r.commits.map((c) => c.subject)).toEqual(['feat(invoices): add x']);
  });
});
