import type { Card, CardStore } from '../approvals/cardStore.js';
import { RELEASE_ACTIVE } from '../approvals/cardStore.js';
import type { Exec } from '../exec.js';
import type { Notifier } from '../telegram/notifier.js';
import type { HubConfig } from '../types.js';
import { analyzeRelease, type ReleaseAnalysis } from './analyze.js';
import { renderSection } from './changelog.js';

export interface ProposeDeps {
  config: HubConfig;
  exec: Exec;
  cards: CardStore;
  notifier: Notifier;
  now: () => number;
}

export type ProposeResult = { created: Card } | { skipped: string };

const DAY_MS = 86_400_000;
const MAX_SECTION_LINES = 60;

const daysSince = (now: number, iso: string): number => Math.floor((now - Date.parse(iso)) / DAY_MS);

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function summaryLine(a: ReleaseAnalysis): string {
  const feats = a.commits.filter((c) => c.type === 'feat').length;
  const fixes = a.commits.filter((c) => c.type === 'fix').length;
  const parts: string[] = [];
  if (feats > 0) parts.push(plural(feats, 'feature', 'features'));
  if (fixes > 0) parts.push(plural(fixes, 'fix', 'fixes'));
  if (parts.length === 0) parts.push(plural(a.commits.length, 'change', 'changes'));
  const since = a.lastTag ?? 'the start';
  return `${parts.join(', ')} since ${since} (target ${a.target.slice(0, 7)}).`;
}

function detailFor(a: ReleaseAnalysis, next: string, now: number): string {
  const section = renderSection({
    version: next, date: new Date(now).toISOString().slice(0, 10), previousTag: a.lastTag, commits: a.commits,
  });
  const lines = section.replace(/\n+$/, '').split('\n');
  const shown = lines.length > MAX_SECTION_LINES
    ? [...lines.slice(0, MAX_SECTION_LINES), `… (${lines.length - MAX_SECTION_LINES} more)`]
    : lines;
  return `${summaryLine(a)}\n\n${shown.join('\n')}`;
}

/** Days since the latest release (tag or done release card), or null when there has been none. */
function lastReleaseAge(d: ProposeDeps, a: ReleaseAnalysis): number | null {
  const stamps: number[] = [];
  if (a.lastTagDate) stamps.push(Date.parse(a.lastTagDate));
  const done = d.cards.list({ kinds: ['release'], statuses: ['done'], limit: 1, order: 'activity' })[0];
  if (done?.decidedAt) stamps.push(Date.parse(done.decidedAt));
  const valid = stamps.filter((t) => !Number.isNaN(t));
  return valid.length === 0 ? null : Math.floor((d.now() - Math.max(...valid)) / DAY_MS);
}

function dayRuleSkip(d: ProposeDeps, a: ReleaseAnalysis): string | null {
  const min = d.config.release.minDaysBetween;
  const age = lastReleaseAge(d, a);
  if (age !== null && age < min) return `last release ${age} d ago (< ${min})`;
  for (const status of ['rejected', 'failed'] as const) {
    const last = d.cards.list({ kinds: ['release'], statuses: [status], limit: 1, order: 'activity' })[0];
    if (!last?.decidedAt) continue;
    const n = daysSince(d.now(), last.decidedAt);
    if (n < min) return `${status} ${n} d ago (< ${min})`;
  }
  return null;
}

/** Opens a release approval card when the observed branch holds releasable commits. Never tags or pushes. */
export async function proposeRelease(d: ProposeDeps, opts: { force?: boolean } = {}): Promise<ProposeResult> {
  const a = await analyzeRelease(d.config.observedRepoPath, d.exec, `origin/${d.config.observedBranch}`);
  if (a.next === null) return { skipped: 'no releasable commits' };
  const active = d.cards.list({ kinds: ['release'], statuses: RELEASE_ACTIVE, limit: 1 })[0];
  if (active) return { skipped: `release card active: ${active.id}` };
  if (!opts.force) {
    const why = dayRuleSkip(d, a);
    if (why) return { skipped: why };
  }
  const done = d.cards.list({ kinds: ['release'], statuses: ['done'] })
    .find((c) => c.release?.version === a.next && c.release.target === a.target);
  if (done) return { skipped: `already released: ${done.id}` };
  const card = d.cards.createRelease({
    version: a.next, target: a.target, title: `Release v${a.next}`, detail: detailFor(a, a.next, d.now()),
  });
  if (!card) return { skipped: 'release card active' };
  await d.notifier.cardOpened(card);
  return { created: card };
}
