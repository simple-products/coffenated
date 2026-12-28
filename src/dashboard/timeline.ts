import type { Card, WorkerRole } from '../approvals/cardStore.js';
import { PROJECT_MODULE_ID } from '../store/reviewStore.js';
import type { RunType } from '../types.js';
import { ms, runIsStuck, taskIsStale } from './now.js';
import type { PayloadDeps } from './payloads.js';

/** Window lengths the Timeline tab offers (hours); the first is the default. */
export const TIMELINE_HOURS = [6, 24, 168] as const;
export const REVIEWS_LANE = 'reviews';

export type TimelineKind = 'review' | 'worker' | 'task';

export interface TimelineJob {
  id: string;
  kind: TimelineKind;
  lane: string;
  title: string;
  /** Run status (running, ok, partial, failed, paused) or task status (running, done, failed). */
  status: string;
  trigger: string;
  startedAt: string;
  finishedAt: string | null;
  tokens: number | null;
  stuck: boolean;
  stale: boolean;
  cardId: string | null;
  /** The card's worker role (`researcher` shows the "web" badge); null for reviews. */
  workerRole: WorkerRole | null;
}

export interface TimelinePayload {
  generatedAt: string;
  from: string;
  to: string;
  hours: number;
  lanes: Array<{ id: string; name: string }>;
  jobs: TimelineJob[];
  totals: { jobs: number; running: number; stalled: number; busyMs: number };
}

const RUN_TITLES: Record<RunType, string> = { light: 'Light review', full: 'Full review', smoke: 'Smoke test', worker: 'Hub worker', onboard: 'Project onboarding', learn: 'Learning conventions' };
const CARD_TRIGGER = /^card ([0-9a-f]{8})$/;

/** `a` unless missing or before `b` (a bar never ends before it starts). */
const laterOf = (a: string | null, b: string): string => (a !== null && ms(a) >= ms(b) ? a : b);

function runJobs(d: PayloadDeps, now: Date, fromIso: string): TimelineJob[] {
  const jobs: TimelineJob[] = [];
  for (const r of d.ops.runsSince(fromIso)) {
    const running = r.status === 'running';
    const base = {
      id: r.id, status: r.status, trigger: r.trigger, startedAt: r.startedAt, finishedAt: r.finishedAt,
      tokens: r.tokens, stuck: running && runIsStuck(d.config.budgets?.[r.type], r.lastActivityAt, now), stale: false,
    };
    if (r.type !== 'worker') {
      jobs.push({ ...base, kind: 'review', lane: REVIEWS_LANE, title: RUN_TITLES[r.type] ?? r.type, cardId: null, workerRole: null });
      continue;
    }
    // The trigger names the card even after a requeue cleared the card's run_id; a vanished card is skipped.
    const id = CARD_TRIGGER.exec(r.trigger)?.[1];
    const card = id ? d.cards.get(id) : null;
    if (!card) continue;
    // A finished card is never shown running, even if its run row was left `running` (a process stopped mid-run).
    const ended = running && (card.status === 'done' || card.status === 'failed')
      ? { status: card.status, finishedAt: laterOf(card.finishedAt, r.startedAt), stuck: false }
      : {};
    jobs.push({ ...base, ...ended, kind: 'worker', lane: card.moduleId, title: card.title, cardId: card.id, workerRole: card.workerRole });
  }
  return jobs;
}

function taskJobs(d: PayloadDeps, now: Date, fromMs: number): TimelineJob[] {
  return d.cards.list({ kinds: ['task'], statuses: ['running', 'done', 'failed'] })
    .filter((c): c is Card & { startedAt: string } => c.runner === 'claude' && c.startedAt !== null)
    .filter((c) => c.finishedAt === null || ms(c.finishedAt) >= fromMs)
    .map((c) => ({
      id: c.id, kind: 'task' as const, lane: c.moduleId, title: c.title, status: c.status, trigger: 'claude session',
      startedAt: c.startedAt, finishedAt: c.status === 'running' ? null : c.finishedAt, tokens: null,
      stuck: false, stale: c.status === 'running' && taskIsStale(c, now), cardId: c.id, workerRole: c.workerRole,
    }));
}

function lanesFor(d: PayloadDeps, jobs: TimelineJob[]): TimelinePayload['lanes'] {
  const used = new Set(jobs.map((j) => j.lane));
  const lanes: TimelinePayload['lanes'] = [];
  if (used.has(REVIEWS_LANE)) lanes.push({ id: REVIEWS_LANE, name: 'Reviews (whole project)' });
  for (const m of d.modules) if (used.has(m.id)) lanes.push({ id: m.id, name: m.name });
  if (used.has(PROJECT_MODULE_ID)) lanes.push({ id: PROJECT_MODULE_ID, name: 'Whole project' });
  const known = new Set(lanes.map((l) => l.id));
  for (const id of [...used].filter((x) => !known.has(x)).sort()) lanes.push({ id, name: id });
  return lanes;
}

/** Jobs overlapping the last `hours` hours, by area, oldest start first. */
export function buildTimeline(d: PayloadDeps, now: Date, hours: number): TimelinePayload {
  const toMs = now.getTime();
  const fromMs = toMs - hours * 3_600_000;
  const fromIso = new Date(fromMs).toISOString();
  const jobs = [...runJobs(d, now, fromIso), ...taskJobs(d, now, fromMs)]
    .sort((a, b) => ms(a.startedAt) - ms(b.startedAt) || a.id.localeCompare(b.id));
  const busyMs = jobs.reduce((sum, j) => {
    const start = Math.max(ms(j.startedAt), fromMs);
    const end = Math.min(j.finishedAt === null ? toMs : ms(j.finishedAt), toMs);
    return sum + Math.max(0, end - start);
  }, 0);
  const live = jobs.filter((j) => j.finishedAt === null);
  return {
    generatedAt: now.toISOString(), from: fromIso, to: now.toISOString(), hours, lanes: lanesFor(d, jobs), jobs,
    totals: { jobs: jobs.length, running: live.length, stalled: live.filter((j) => j.stuck || j.stale).length, busyMs },
  };
}
