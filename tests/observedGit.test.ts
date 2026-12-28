import { describe, expect, it } from 'vitest';
import { lockObservedGit, withObservedGit } from '../src/observedGit.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('observed-clone git mutex', () => {
  it('runs holders one at a time, in order', async () => {
    const log: string[] = [];
    const job = (n: string, ms: number) => withObservedGit(async () => { log.push(`${n}+`); await sleep(ms); log.push(`${n}-`); });
    await Promise.all([job('a', 15), job('b', 5), job('c', 1)]);
    expect(log).toEqual(['a+', 'a-', 'b+', 'b-', 'c+', 'c-']);
  });

  it('releases on a throw, and a second release call is harmless', async () => {
    await expect(withObservedGit(async () => { throw new Error('x'); })).rejects.toThrow('x');
    const release = await lockObservedGit();
    release();
    release();
    expect(await withObservedGit(async () => 'free')).toBe('free');
  });
});
