import type { Card } from '../approvals/cardStore.js';
import type { PayloadDeps } from './payloads.js';

/** Window lengths the Team tab offers (hours); the first is the default (reviews run nightly). */
export const TEAM_HOURS = [24, 6, 168] as const;
export const PREVIEW_CHARS = 300;
const ITEMS_PER_LINK = 5;

export type TeamGroup = 'people' | 'orchestrator' | 'board' | 'reviewers' | 'workers';
export type TeamLinkKind = 'runs' | 'messages' | 'cards' | 'decisions' | 'tasks';

export interface TeamNode {
  id: string;
  label: string;
  /** 0: You and Schedule; 1: Reporter and Cards; 2: reviewer agents, then worker roles and the Claude session (always shown). */
  column: 0 | 1 | 2;
  group: TeamGroup;
  calls: number;
  tokens: number;
  failures: number;
  /** Doing work right now (an agent call running in a running run; any run for the Reporter). */
  active: boolean;
  /** Approved work not started yet, in a few words ("2 waiting · needs a session"); null when none. */
  waiting: string | null;
}

export interface TeamItem { at: string; title: string; detail: string; runId: string | null }

export interface TeamLink {
  id: string;
  source: string;
  target: string;
  kind: TeamLinkKind;
  /** source → target, and target → source (replies, proposals). */
  forward: number;
  back: number;
  summary: string;
  lastAt: string;
  /** Newest first, at most 5. */
  items: TeamItem[];
}

export interface TeamPayload {
  generatedAt: string;
  from: string;
  to: string;
  hours: number;
  nodes: TeamNode[];
  links: TeamLink[];
  totals: { messages: number; calls: number; tokens: number; tasks: number };
}

/** Every flow in the window, oldest first, for replaying the graph; link ids match TeamPayload.links. */
export interface TeamPlayback {
  generatedAt: string;
  from: string;
  to: string;
  hours: number;
  /** f: source → target; b: target → source (a reply, a proposal). */
  flows: Array<{ link: string; at: string; dir: 'f' | 'b' }>;
  /** Agent calls overlapping the window; tokens count once the call ends. */
  calls: Array<{ node: string; start: string; end: string | null; tokens: number }>;
  /** More messages than PLAYBACK_MESSAGES: the newest were left out. */
  truncated: boolean;
}

export const PLAYBACK_MESSAGES = 5000;

const WORKER_ORDER = ['fixer', 'tester', 'documenter', 'release-manager', 'researcher'];
const FIXED: Array<Pick<TeamNode, 'id' | 'label' | 'column' | 'group'>> = [
  { id: 'owner', label: 'You', column: 0, group: 'people' },
  { id: 'schedule', label: 'Schedule', column: 0, group: 'people' },
  { id: 'reporter', label: 'Reporter', column: 1, group: 'orchestrator' },
  { id: 'board', label: 'Cards', column: 1, group: 'board' },
];
const CLAUDE = 'claude-session';
const RUN_TITLES: Record<string, string> = { light: 'Light review', full: 'Full review', smoke: 'Smoke test' };
const CARD_TRIGGER = /^card ([0-9a-f]{8})$/;

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const joinParts = (parts: Array<string | null>): string => parts.filter(Boolean).join(' · ');
const LABELS: Record<string, string> = { [CLAUDE]: 'Claude session', qa: 'QA', researcher: 'Researcher (web)' };
const nodeLabel = (id: string): string => FIXED.find((f) => f.id === id)?.label
  ?? LABELS[id] ?? (id.charAt(0).toUpperCase() + id.slice(1)).replace(/-/g, ' ');

/** Whitespace collapsed, cut to PREVIEW_CHARS with an ellipsis. */
export function preview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS)}…` : flat;
}

/** Collects links by (source, target); items are sorted and capped at the end. */
function linkBag() {
  const bag = new Map<string, Omit<TeamLink, 'summary'>>();
  const add = (source: string, target: string, kind: TeamLinkKind, dir: 'forward' | 'back', item: TeamItem) => {
    const id = `${source}~${target}`;
    const l = bag.get(id) ?? { id, source, target, kind, forward: 0, back: 0, lastAt: item.at, items: [] };
    l[dir] += 1;
    if (item.at > l.lastAt) l.lastAt = item.at;
    l.items.push(item);
    bag.set(id, l);
  };
  return { bag, add };
}

function addRuns(d: PayloadDeps, fromIso: string, add: ReturnType<typeof linkBag>['add']): void {
  for (const r of d.ops.runsSince(fromIso)) {
    if (r.startedAt < fromIso) continue;
    const item = { at: r.startedAt, runId: r.id };
    if (r.type !== 'worker') {
      const who = r.trigger.startsWith('schedule') ? 'schedule' : 'owner';
      add(who, 'reporter', 'runs', 'forward', { ...item, title: RUN_TITLES[r.type] ?? r.type, detail: `${r.trigger} · ${r.status}` });
      continue;
    }
    const id = CARD_TRIGGER.exec(r.trigger)?.[1];
    const card = id ? d.cards.get(id) : null;
    if (card) add('board', card.workerRole, 'tasks', 'forward', { ...item, title: card.title, detail: `worker run ${r.status}` });
  }
}

/** A message link runs from the Reporter, else from the alphabetically first agent. */
const messageEnds = (from: string, to: string): [string, string] =>
  (from === 'reporter' || (to !== 'reporter' && from < to) ? [from, to] : [to, from]);

function addMessages(d: PayloadDeps, fromIso: string, add: ReturnType<typeof linkBag>['add']): void {
  for (const m of d.ops.recentMessages(fromIso, ITEMS_PER_LINK)) {
    const [source, target] = messageEnds(m.from, m.to);
    add(source, target, 'messages', m.from === source ? 'forward' : 'back', {
      at: m.at, title: `${nodeLabel(m.from)} → ${nodeLabel(m.to)}`, detail: preview(m.body), runId: m.runId,
    });
  }
}

function addCards(d: PayloadDeps, fromIso: string, add: ReturnType<typeof linkBag>['add']): void {
  for (const c of d.ops.cardsRaised(fromIso)) {
    add(c.agent, 'board', 'cards', 'forward', { at: c.at, title: c.title, detail: `card ${c.cardId} · ${c.status}`, runId: null });
  }
  for (const c of d.cards.list()) addCardFlows(c, fromIso, add);
}

function addCardFlows(c: Card, fromIso: string, add: ReturnType<typeof linkBag>['add']): void {
  const decision = (detail: string, at: string) => add('owner', 'board', 'decisions', 'forward', { at, title: c.title, detail, runId: null });
  if (c.source === 'owner' && c.createdAt >= fromIso) {
    decision(`task added for the ${c.runner === 'claude' ? 'Claude session' : 'hub worker'}`, c.createdAt);
  } else if (c.decidedAt && c.decidedAt >= fromIso && c.decidedVia && c.source !== 'owner') {
    decision(`${c.status === 'rejected' ? 'rejected' : 'approved'} via ${c.decidedVia}`, c.decidedAt);
  }
  if (c.kind !== 'task' || c.runner !== 'claude') return;
  if (c.startedAt && c.startedAt >= fromIso) {
    add('board', CLAUDE, 'tasks', 'forward', { at: c.startedAt, title: c.title, detail: `task ${c.status}`, runId: null });
  }
  if (c.source === 'claude' && c.createdAt >= fromIso) {
    add('board', CLAUDE, 'tasks', 'back', { at: c.createdAt, title: c.title, detail: `proposal ${c.status}`, runId: null });
  }
}

function summary(l: Omit<TeamLink, 'summary'>): string {
  const approved = l.items.filter((i) => i.detail.startsWith('approved')).length;
  const rejected = l.items.filter((i) => i.detail.startsWith('rejected')).length;
  switch (l.kind) {
    case 'runs': return `${plural(l.forward, 'review')} started`;
    case 'cards': return `${plural(l.forward, 'card')} raised`;
    case 'messages': return joinParts([l.forward ? `${plural(l.forward, 'message')} sent` : null, l.back ? plural(l.back, 'reply', 'replies') : null]);
    case 'decisions': return joinParts([approved ? `${approved} approved` : null, rejected ? `${rejected} rejected` : null,
      l.forward - approved - rejected ? `${plural(l.forward - approved - rejected, 'task')} added` : null]);
    case 'tasks': return l.target === CLAUDE
      ? joinParts([l.forward ? `${plural(l.forward, 'task')} taken` : null, l.back ? `${plural(l.back, 'proposal')} filed` : null])
      : `${plural(l.forward, 'task')} handed out`;
  }
}

/** Claude-session tasks worked in the window (started, or still running), with their start and end. */
function claudeTasks(d: PayloadDeps, fromIso: string): Array<{ start: string; end: string | null }> {
  return d.cards.list({ kinds: ['task'], statuses: ['running', 'done', 'failed'] })
    .filter((c): c is Card & { startedAt: string } => c.runner === 'claude' && c.startedAt !== null)
    .filter((c) => c.status === 'running' || (c.finishedAt ?? '') >= fromIso)
    .map((c) => ({ start: c.startedAt, end: c.status === 'running' ? null : c.finishedAt }))
    .sort((a, b) => a.start.localeCompare(b.start));
}

/** Per node, the approved work that has not started: Claude-session tasks, and hub cards by worker role. */
function waitingFor(d: PayloadDeps): Map<string, string> {
  const approved = d.cards.list({ statuses: ['approved'] });
  const out = new Map<string, string>();
  const claude = approved.filter((c) => c.runner === 'claude').length;
  if (claude > 0) out.set(CLAUDE, `${claude} waiting · needs a session`);
  const roles = new Map<string, { next: number; auto: number }>();
  for (const c of approved.filter((x) => x.runner !== 'claude')) {
    const r = roles.get(c.workerRole) ?? { next: 0, auto: 0 };
    r[c.decidedVia === 'auto' ? 'auto' : 'next'] += 1;
    roles.set(c.workerRole, r);
  }
  for (const [role, r] of roles) {
    out.set(role, joinParts([r.next ? `${r.next} next` : null, r.auto ? `${r.auto} queued` : null]));
  }
  return out;
}

function nodesFor(d: PayloadDeps, now: Date, fromIso: string, links: TeamLink[]): TeamNode[] {
  const calls = new Map(d.ops.agentCalls(fromIso).map((c) => [c.role, c]));
  const waiting = waitingFor(d);
  const tasks = claudeTasks(d, fromIso).length;
  const seen = new Set([...links.flatMap((l) => [l.source, l.target]), ...calls.keys(), ...waiting.keys(), CLAUDE]);
  const fixed = new Set(FIXED.map((f) => f.id));
  const workers = [...WORKER_ORDER, ...[...seen].filter((id) => id !== CLAUDE && !WORKER_ORDER.includes(id) && waiting.has(id)), CLAUDE]
    .filter((id) => seen.has(id));
  const reviewers = [...seen].filter((id) => !fixed.has(id) && !workers.includes(id))
    .sort((a, b) => Number(a === 'checks') - Number(b === 'checks') || a.localeCompare(b));
  const runRunning = d.ops.runningRuns().length > 0;
  const claudeRunning = d.cards.list({ kinds: ['task'], statuses: ['running'] }).some((c) => c.runner === 'claude');
  const node = (base: Pick<TeamNode, 'id' | 'column' | 'group'>): TeamNode => {
    const c = calls.get(base.id);
    const active = base.id === 'reporter' ? runRunning : base.id === CLAUDE ? claudeRunning : c?.active ?? false;
    return {
      ...base, label: nodeLabel(base.id), calls: base.id === CLAUDE ? tasks : c?.calls ?? 0, tokens: c?.tokens ?? 0,
      failures: c?.failures ?? 0, active, waiting: waiting.get(base.id) ?? null,
    };
  };
  return [
    ...FIXED.map(node),
    ...reviewers.map((id) => node({ id, column: 2, group: 'reviewers' })),
    ...workers.map((id) => node({ id, column: 2, group: 'workers' })),
  ];
}

/** Who worked with whom in the last `hours` hours: nodes in three columns, links with counts and recent items. */
export function buildTeam(d: PayloadDeps, now: Date, hours: number): TeamPayload {
  const fromIso = new Date(now.getTime() - hours * 3_600_000).toISOString();
  const { bag, add } = linkBag();
  addRuns(d, fromIso, add);
  addMessages(d, fromIso, add);
  addCards(d, fromIso, add);
  // Message counts come from the full tally; the bag only holds the newest few per direction.
  for (const m of d.ops.messageLinks(fromIso)) {
    const l = bag.get(`${m.from}~${m.to}`) ?? bag.get(`${m.to}~${m.from}`);
    if (l) l[l.source === m.from ? 'forward' : 'back'] = m.count;
  }
  // Summaries count every item; only then are the items cut to the newest few.
  const links = [...bag.values()].map((l) => ({
    ...l, summary: summary(l), items: l.items.sort((a, b) => b.at.localeCompare(a.at)).slice(0, ITEMS_PER_LINK),
  }));
  const nodes = nodesFor(d, now, fromIso, links);
  return {
    generatedAt: now.toISOString(), from: fromIso, to: now.toISOString(), hours, nodes, links,
    totals: {
      messages: d.ops.messageLinks(fromIso).reduce((s, m) => s + m.count, 0),
      calls: nodes.reduce((s, n) => s + n.calls, 0),
      tokens: nodes.reduce((s, n) => s + n.tokens, 0),
      tasks: links.filter((l) => l.kind === 'tasks').reduce((s, l) => s + l.forward, 0),
    },
  };
}

/** Every flow and agent call in the last `hours` hours, for the Team tab's playback. */
export function buildTeamPlayback(d: PayloadDeps, now: Date, hours: number, maxMessages = PLAYBACK_MESSAGES): TeamPlayback {
  const fromIso = new Date(now.getTime() - hours * 3_600_000).toISOString();
  const flows: TeamPlayback['flows'] = [];
  const add = (source: string, target: string, _k: TeamLinkKind, dir: 'forward' | 'back', item: TeamItem) => {
    flows.push({ link: `${source}~${target}`, at: item.at, dir: dir === 'forward' ? 'f' : 'b' });
  };
  addRuns(d, fromIso, add);
  addCards(d, fromIso, add);
  const messages = d.ops.messageTimes(fromIso, maxMessages);
  for (const m of messages) {
    const [source, target] = messageEnds(m.from, m.to);
    flows.push({ link: `${source}~${target}`, at: m.at, dir: m.from === source ? 'f' : 'b' });
  }
  flows.sort((a, b) => a.at.localeCompare(b.at));
  return {
    generatedAt: now.toISOString(), from: fromIso, to: now.toISOString(), hours, flows,
    calls: [
      ...d.ops.callTimes(fromIso).map((c) => ({ node: c.role, start: c.start, end: c.end, tokens: c.tokens })),
      ...claudeTasks(d, fromIso).map((t) => ({ node: CLAUDE, start: t.start, end: t.end, tokens: 0 })),
    ],
    truncated: messages.length >= maxMessages,
  };
}
