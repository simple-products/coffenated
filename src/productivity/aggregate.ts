/** Pure aggregation of finished hub cards into the Productivity view: trends, phases, scatter, outliers, groups. */

export type Period = '24h' | '7d' | '30d' | 'all';
export type Bucket = 'hour' | 'day' | 'week';
export const PERIODS: readonly Period[] = ['24h', '7d', '30d', 'all'];
export const MIN_LINES_FOR_RATE = 10;
const MIN = 60_000;

export interface CardRow {
  id: string;
  title: string;
  moduleId: string;
  role: string;
  status: string;
  projectId: string;
  nodeId: string;
  decidedAt: string | null;
  startedAt: string;
  finishedAt: string;
  agentMs: number;
  lines: number | null;
  complexity: number | null;
}

export interface PhaseRow {
  cardId: string;
  phase: string;
  ms: number;
}

export interface Group {
  key: string;
  cards: number;
  failed: number;
  avgMin: number;
  medianMin: number;
  minPer100: number | null;
}

export interface SeriesPoint {
  t: string;
  cards: number;
  failed: number;
  avgMin: number;
  medianMin: number;
  agentMin: number;
  otherMin: number;
  lines: number;
  minPer100: number | null;
}

export interface Outlier {
  id: string;
  title: string;
  minutes: number;
  lines: number;
  minPer100: number;
  ratio: number;
  dominant: { phase: string; minutes: number };
  nodeId: string;
  moduleId: string;
}

export const bucketFor = (p: Period): Bucket => (p === '24h' ? 'hour' : p === 'all' ? 'week' : 'day');

export function sinceFor(p: Period, now: Date): Date {
  const h = p === '24h' ? 24 : p === '7d' ? 24 * 7 : p === '30d' ? 24 * 30 : 0;
  return new Date(h === 0 ? 0 : now.getTime() - h * 3_600_000);
}

export function bucketLabel(iso: string, b: Bucket): string {
  if (b === 'hour') return iso.slice(0, 13);
  if (b === 'day') return iso.slice(0, 10);
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

const round = (n: number, dp = 1): number => Math.round(n * 10 ** dp) / 10 ** dp;
const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
const avg = (xs: number[]): number => (xs.length === 0 ? 0 : sum(xs) / xs.length);

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

const cardMs = (c: CardRow): number => Math.max(0, Date.parse(c.finishedAt) - Date.parse(c.startedAt));
const queuedMs = (c: CardRow): number => (c.decidedAt ? Math.max(0, Date.parse(c.startedAt) - Date.parse(c.decidedAt)) : 0);

/** Minutes per 100 changed lines over cards with enough lines to be meaningful; null when none. */
function ratePer100(cards: CardRow[]): number | null {
  const sized = cards.filter((c) => (c.lines ?? 0) >= MIN_LINES_FOR_RATE);
  const lines = sum(sized.map((c) => c.lines as number));
  return lines === 0 ? null : round((sum(sized.map(cardMs)) / MIN / lines) * 100, 2);
}

function summarize(key: string, cards: CardRow[]): Group {
  const mins = cards.map((c) => cardMs(c) / MIN);
  return {
    key, cards: cards.length, failed: cards.filter((c) => c.status === 'failed').length,
    avgMin: round(avg(mins)), medianMin: round(median(mins)), minPer100: ratePer100(cards),
  };
}

export function groupBy(cards: CardRow[], keyOf: (c: CardRow) => string): Group[] {
  const m = new Map<string, CardRow[]>();
  for (const c of cards) m.set(keyOf(c), [...(m.get(keyOf(c)) ?? []), c]);
  return [...m].map(([k, v]) => summarize(k, v)).sort((a, b) => b.cards - a.cards || a.key.localeCompare(b.key));
}

export function seriesOf(cards: CardRow[], b: Bucket): SeriesPoint[] {
  const m = new Map<string, CardRow[]>();
  for (const c of cards) m.set(bucketLabel(c.finishedAt, b), [...(m.get(bucketLabel(c.finishedAt, b)) ?? []), c]);
  return [...m].sort(([a], [z]) => a.localeCompare(z)).map(([t, cs]) => {
    const g = summarize(t, cs);
    const agent = avg(cs.map((c) => c.agentMs / MIN));
    return {
      t, cards: g.cards, failed: g.failed, avgMin: g.avgMin, medianMin: g.medianMin, agentMin: round(agent),
      otherMin: round(Math.max(0, g.avgMin - agent)), lines: sum(cs.map((c) => c.lines ?? 0)), minPer100: g.minPer100,
    };
  });
}

/** Mean minutes per card for each recorded phase, plus how many cards have any recorded phase. */
export function phaseTotals(cards: CardRow[], phases: PhaseRow[]): { phases: { phase: string; avgMin: number; cards: number }[]; recordedCards: number } {
  const ids = new Set(cards.map((c) => c.id));
  const byPhase = new Map<string, Map<string, number>>();
  for (const p of phases) {
    if (!ids.has(p.cardId)) continue;
    const perCard = byPhase.get(p.phase) ?? new Map<string, number>();
    perCard.set(p.cardId, (perCard.get(p.cardId) ?? 0) + p.ms);
    byPhase.set(p.phase, perCard);
  }
  const recorded = new Set(phases.filter((p) => ids.has(p.cardId)).map((p) => p.cardId));
  const out = [...byPhase].map(([phase, per]) => ({ phase, avgMin: round(avg([...per.values()]) / MIN, 2), cards: per.size }));
  return { phases: out, recordedCards: recorded.size };
}

/** The phase that took longest for one card; without recorded phases, agent versus everything else. */
export function dominantPhase(c: CardRow, phases: PhaseRow[]): { phase: string; minutes: number } {
  const own = phases.filter((p) => p.cardId === c.id);
  if (own.length > 0) {
    const m = new Map<string, number>();
    for (const p of own) m.set(p.phase, (m.get(p.phase) ?? 0) + p.ms);
    const [phase, ms] = [...m].sort((a, b) => b[1] - a[1])[0] as [string, number];
    return { phase, minutes: round(ms / MIN) };
  }
  const total = cardMs(c);
  const other = Math.max(0, total - c.agentMs);
  return other > c.agentMs ? { phase: 'not agent', minutes: round(other / MIN) } : { phase: 'agent', minutes: round(c.agentMs / MIN) };
}

export function outliersOf(cards: CardRow[], phases: PhaseRow[], limit = 10): Outlier[] {
  const sized = cards.filter((c) => (c.lines ?? 0) >= MIN_LINES_FOR_RATE);
  const rates = sized.map((c) => cardMs(c) / MIN / ((c.lines as number) / 100));
  const base = median(rates);
  if (base === 0) return [];
  return sized.map((c, i) => ({ c, rate: rates[i] as number }))
    .map(({ c, rate }) => ({
      id: c.id, title: c.title, minutes: round(cardMs(c) / MIN), lines: c.lines as number, minPer100: round(rate, 2),
      ratio: round(rate / base, 1), dominant: dominantPhase(c, phases), nodeId: c.nodeId, moduleId: c.moduleId,
    }))
    .sort((a, b) => b.ratio - a.ratio).slice(0, limit);
}

export function totalsOf(cards: CardRow[]): {
  cards: number; done: number; failed: number; avgMin: number; medianMin: number; avgAgentMin: number; avgOtherMin: number;
  withSize: number; minPer100: number | null; avgQueueMin: number;
} {
  const mins = cards.map((c) => cardMs(c) / MIN);
  const agent = avg(cards.map((c) => c.agentMs / MIN));
  return {
    cards: cards.length, done: cards.filter((c) => c.status === 'done').length,
    failed: cards.filter((c) => c.status === 'failed').length, avgMin: round(avg(mins)), medianMin: round(median(mins)),
    avgAgentMin: round(agent), avgOtherMin: round(Math.max(0, avg(mins) - agent)),
    withSize: cards.filter((c) => c.lines !== null).length, minPer100: ratePer100(cards),
    avgQueueMin: round(avg(cards.map((c) => queuedMs(c) / MIN)), 0),
  };
}

export const ALERT_RATIO = 1.5;
export const ALERT_RERUN_RATE = 0.2;
const MIN_ALERT_CARDS = 10;

export interface Alert {
  level: 'ok' | 'slow' | 'reruns' | 'both' | 'unknown';
  current: number | null;
  baseline: number | null;
  ratio: number | null;
  rerunRate: number | null;
  text: string;
}

/**
 * Is the last 7 days slower than usual? Compares minutes per 100 changed lines with the median of the four weeks
 * before (needs 10 sized cards in the week and in the baseline), and the share of recorded cards that reran checks.
 */
export function alertOf(cards: CardRow[], phases: PhaseRow[], now: Date): Alert {
  const week = 7 * 86_400_000;
  const t = now.getTime();
  const inRange = (c: CardRow, from: number, to: number): boolean => {
    const f = Date.parse(c.finishedAt);
    return f >= t - to && f < t - from;
  };
  const recent = cards.filter((c) => inRange(c, 0, week));
  const weeks = [1, 2, 3, 4].map((k) => ratePer100(cards.filter((c) => inRange(c, k * week, (k + 1) * week))));
  const base = weeks.filter((w): w is number => w !== null);
  const current = recent.length >= MIN_ALERT_CARDS ? ratePer100(recent) : null;
  const baseline = base.length >= 2 ? round(median(base), 2) : null;
  const ids = new Set(recent.map((c) => c.id));
  const recorded = new Set(phases.filter((p) => ids.has(p.cardId)).map((p) => p.cardId));
  const reran = new Set(phases.filter((p) => ids.has(p.cardId) && p.phase === 'rerun').map((p) => p.cardId));
  const rerunRate = recorded.size >= MIN_ALERT_CARDS ? round(reran.size / recorded.size, 2) : null;
  if (current === null || baseline === null || baseline === 0) {
    return { level: 'unknown', current, baseline, ratio: null, rerunRate, text: 'Not enough sized cards yet to compare with the usual pace.' };
  }
  const ratio = round(current / baseline, 2);
  const slow = ratio >= ALERT_RATIO;
  const reruns = rerunRate !== null && rerunRate > ALERT_RERUN_RATE;
  const level = slow && reruns ? 'both' : slow ? 'slow' : reruns ? 'reruns' : 'ok';
  const parts = [];
  if (slow) parts.push(`${ratio}x the usual minutes per 100 changed lines`);
  if (reruns) parts.push(`${Math.round((rerunRate as number) * 100)}% of cards reran their checks`);
  return { level, current, baseline, ratio, rerunRate, text: parts.length ? `Slower than usual this week: ${parts.join(', ')}.` : 'On pace with the last four weeks.' };
}
