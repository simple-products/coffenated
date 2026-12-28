import { describe, it, expect } from 'vitest';
import { readReleases, readUnreleasedCount, type ExecFileFn } from '../src/dashboard/releases.js';

describe('readUnreleasedCount', () => {
  const tags = 'v0.1.0\t2026-09-01T10:00:00+07:00\tA\nbeta\t2026-10-20T10:00:00+07:00\tB\n'
    + 'v0.2.0-rc1\t2026-10-21T10:00:00+07:00\tC\nv0.1.1\t2026-10-01T10:00:00+07:00\tD\n';

  it('counts commits since the newest vX.Y.Z tag, ignoring other tags', async () => {
    const calls: string[][] = [];
    const exec: ExecFileFn = async (_cmd, args) => {
      calls.push(args);
      return { stdout: args.includes('rev-list') ? '3\n' : tags };
    };
    expect(await readUnreleasedCount('/repo', exec)).toBe(3);
    expect(calls.find((a) => a.includes('rev-list'))).toContain('v0.1.1..HEAD');
  });

  it('counts all of HEAD when there is no release tag', async () => {
    const calls: string[][] = [];
    const exec: ExecFileFn = async (_cmd, args) => {
      calls.push(args);
      return { stdout: args.includes('rev-list') ? '12\n' : 'beta\t2026-10-20T10:00:00+07:00\tB\n' };
    };
    expect(await readUnreleasedCount('/repo', exec)).toBe(12);
    expect(calls.find((a) => a.includes('rev-list'))!.slice(-2)).toEqual(['--count', 'HEAD']);
  });

  it('returns null when the tag listing fails even though rev-list would succeed', async () => {
    const exec: ExecFileFn = async (_cmd, args) => {
      if (args.includes('rev-list')) return { stdout: '99\n' };
      throw new Error('for-each-ref failed');
    };
    expect(await readUnreleasedCount('/repo', exec)).toBeNull();
  });

  it('returns null when exec throws or prints garbage', async () => {
    expect(await readUnreleasedCount('/repo', async () => { throw new Error('x'); })).toBeNull();
    expect(await readUnreleasedCount('/repo', async () => ({ stdout: 'oops' }))).toBeNull();
  });
});

describe('readReleases', () => {
  it('parses tab-separated lines and skips malformed ones', async () => {
    const calls: { cmd: string; args: string[]; cwd: string }[] = [];
    const exec: ExecFileFn = async (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts.cwd });
      return { stdout: 'v2\t2026-10-20T10:00:00+07:00\tSecond\nbroken line\nv1\t2026-10-01T10:00:00+07:00\tFirst\n' };
    };
    const r = await readReleases('/repo', exec);
    expect(r).toEqual([
      { tag: 'v2', date: '2026-10-20T10:00:00+07:00', subject: 'Second' },
      { tag: 'v1', date: '2026-10-01T10:00:00+07:00', subject: 'First' },
    ]);
    expect(calls[0]!.cmd).toBe('git');
    expect(calls[0]!.cwd).toBe('/repo');
    expect(calls[0]!.args).toContain('refs/tags');
  });

  it('returns [] when exec rejects', async () => {
    const exec: ExecFileFn = async () => {
      throw new Error('git: not found');
    };
    expect(await readReleases('/repo', exec)).toEqual([]);
  });

  it('returns [] for the real default exec on a non-existent directory', async () => {
    expect(await readReleases('/definitely/not/a/real/path')).toEqual([]);
  });
});
