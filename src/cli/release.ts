import { RELEASE_ACTIVE } from '../approvals/cardStore.js';
import type { Bootstrapped } from '../bootstrap.js';
import { analyzeRelease, type ReleaseAnalysis } from '../release/analyze.js';
import { proposeRelease, type ProposeDeps, type ProposeResult } from '../release/propose.js';
import { syncObserved, TAG_FETCH_ERROR } from '../reporter/observed.js';
import { acquireRunLock } from '../runLock.js';
import { createTelegram } from './services.js';

export interface ReleaseIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Replaceable pieces (tests); defaults are the real analysis, proposal and locked sync. */
export interface ReleaseOps {
  analyze?: (repo: string, ref: string) => Promise<ReleaseAnalysis>;
  propose?: (d: ProposeDeps, o: { force: boolean }) => Promise<ProposeResult>;
  sync?: () => Promise<void>;
}

export interface ReleaseCommandOptions {
  env: NodeJS.ProcessEnv;
  now: () => number;
  ops?: ReleaseOps;
  telegramFetch?: typeof fetch;
}

export const RELEASE_USAGE = 'hub release status [--config <path>] | hub release propose [--force] [--config <path>]';

const count = (n: number, label: string): string => `${n} ${label}`;

function statusLines(boot: Bootstrapped, a: ReleaseAnalysis): string[] {
  const feat = a.commits.filter((c) => c.type === 'feat').length;
  const fix = a.commits.filter((c) => c.type === 'fix').length;
  const breaking = a.commits.filter((c) => c.breaking).length;
  const active = boot.cards.list({ kinds: ['release'], statuses: RELEASE_ACTIVE, limit: 1 })[0];
  const tagError = boot.store.getState(TAG_FETCH_ERROR);
  return [
    ...(tagError ? [`warning: last tag fetch failed, tags may be stale: ${tagError}`] : []),
    a.lastTag ? `last release: ${a.lastTag} (${(a.lastTagDate ?? '').slice(0, 10)})` : 'last release: none',
    `unreleased: ${count(a.commits.length, a.commits.length === 1 ? 'commit' : 'commits')}`
      + ` (${feat} feat, ${fix} fix, ${count(breaking, 'breaking')})`,
    a.next ? `next: v${a.next} (${a.bump ?? ''})` : 'next: none',
    active ? `active card: ${active.id} ${active.status}` : 'active card: none',
  ];
}

/** Fetches the observed clone and resets it to origin, holding the run lock so no review or worker overlaps. */
async function lockedSync(boot: Bootstrapped): Promise<void> {
  const lock = acquireRunLock(boot.config.dataDir);
  if (!lock) throw new Error('run lock held by another hub process (a review or worker is running); try again later');
  try {
    await syncObserved(boot.config, boot.exec, boot.store);
  } finally {
    lock.release();
  }
}

/** `hub release status|propose`: read the release state, or open a release card from the synced clone. */
export async function releaseCommand(
  boot: Bootstrapped, sub: string | undefined, force: boolean, io: ReleaseIo, o: ReleaseCommandOptions,
): Promise<number> {
  if (sub !== 'status' && sub !== 'propose') {
    io.err(RELEASE_USAGE);
    return 1;
  }
  const say = (line: string): void => io.out(boot.redactor.text(line));
  try {
    if (sub === 'status') {
      const ref = `origin/${boot.config.observedBranch}`;
      const a = await (o.ops?.analyze ?? ((repo, r) => analyzeRelease(repo, boot.exec, r)))(boot.config.observedRepoPath, ref);
      for (const line of statusLines(boot, a)) say(line);
      return 0;
    }
    await (o.ops?.sync ?? (() => lockedSync(boot)))();
    const tg = createTelegram(boot, o.env, io.err, o.telegramFetch);
    const deps: ProposeDeps = {
      config: boot.config, exec: boot.exec, cards: boot.cards, notifier: tg.notifier, now: o.now,
    };
    const res = await (o.ops?.propose ?? proposeRelease)(deps, { force });
    say('created' in res ? `created card ${res.created.id} (${res.created.title})` : `skipped: ${res.skipped}`);
    return 0;
  } catch (err) {
    io.err(boot.redactor.text(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}
