import { describe, expect, it } from 'vitest';
import { createCardStore } from '../src/approvals/cardStore.js';
import type { PayloadDeps } from '../src/dashboard/payloads.js';
import { buildTeam, buildTeamPlayback, PREVIEW_CHARS } from '../src/dashboard/team.js';
import { createRedactor } from '../src/redact.js';
import { createOpsReads } from '../src/store/opsReads.js';
import { createReviewStore } from '../src/store/reviewStore.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import type { HubConfig } from '../src/types.js';

const NOW = new Date('2026-11-02T12:00:00.000Z');
const H = 3_600_000;
const iso = (msAgo: number) => new Date(NOW.getTime() - msAgo).toISOString();

function setup() {
  const db = openDatabase(':memory:');
  const r = createRedactor([]);
  const trace = createTraceStore(db, r);
  const review = createReviewStore(db, r);
  const cards = createCardStore(db, r);
  const deps: PayloadDeps = { config: {} as HubConfig, review, ops: createOpsReads(db), trace, modules: [], cards };
  const run = (type: 'light' | 'full' | 'worker', trigger: string, ago: number, status = 'ok') => {
    const id = trace.createRun(type, trigger);
    db.prepare('UPDATE runs SET started_at = ?, status = ?, finished_at = ? WHERE id = ?')
      .run(iso(ago), status, status === 'running' ? null : iso(ago - 60_000), id);
    return id;
  };
  const msg = (runId: string, from: string, to: string, body: string, ago: number) => {
    const id = trace.addMessage({ runId, fromAgent: from, toAgent: to, body, parentId: null });
    db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(iso(ago), id);
    return id;
  };
  const call = (runId: string, role: string, ago: number, status: string) => {
    const id = trace.createInvocation({ runId, role, requestMessageId: msg(runId, 'reporter', role, 'go', ago), systemPrompt: 's' });
    db.prepare('UPDATE invocations SET started_at = ?, status = ? WHERE id = ?').run(iso(ago), status, id);
  };
  const stamp = (id: string, cols: Record<string, string>) => {
    for (const [k, v] of Object.entries(cols)) db.prepare(`UPDATE approvals SET ${k} = ? WHERE id = ?`).run(v, id);
  };
  return {
    db, review, cards, trace, run, msg, call, stamp, build: (hours = 24) => buildTeam(deps, NOW, hours),
    playback: (hours = 24, maxMessages?: number) => buildTeamPlayback(deps, NOW, hours, maxMessages),
  };
}

const link = (t: ReturnType<typeof buildTeam>, source: string, target: string) =>
  t.links.find((l) => l.source === source && l.target === target);

describe('buildTeam', () => {
  it('always shows You, Schedule, Reporter, Cards and the Claude session, in their columns', () => {
    const t = setup().build();
    expect(t.nodes.map((n) => [n.id, n.column])).toEqual([['owner', 0], ['schedule', 0], ['reporter', 1], ['board', 1], ['claude-session', 2]]);
    expect(t.nodes.find((n) => n.id === 'claude-session')).toMatchObject({ group: 'workers', calls: 0, active: false, waiting: null });
    expect(t.links).toEqual([]);
    expect(t.hours).toBe(24);
  });

  it('links who started each review: the schedule, or you from the dashboard or CLI', () => {
    const s = setup();
    s.run('full', 'schedule full', 3 * H);
    s.run('light', 'schedule light', 2 * H);
    s.run('full', 'dashboard full', H);
    s.run('full', 'schedule full', 30 * H); // before the window
    const t = s.build();
    expect(link(t, 'schedule', 'reporter')).toMatchObject({ kind: 'runs', forward: 2, back: 0, summary: '2 reviews started' });
    expect(link(t, 'owner', 'reporter')).toMatchObject({ kind: 'runs', forward: 1, summary: '1 review started' });
    expect(link(t, 'schedule', 'reporter')?.items[0]).toMatchObject({ title: 'Light review', detail: 'schedule light · ok' });
  });

  it('merges both message directions on one link from the Reporter, with newest previews first', () => {
    const s = setup();
    const r = s.run('full', 'schedule full', 5 * H);
    s.msg(r, 'reporter', 'security', 'Review   the\n\ninvoices module', 4 * H);
    s.msg(r, 'security', 'reporter', 'x'.repeat(500), 3 * H);
    s.msg(r, 'reporter', 'reporter', 'self note', 3 * H);
    const t = s.build();
    const l = link(t, 'reporter', 'security');
    expect(l).toMatchObject({ kind: 'messages', forward: 1, back: 1, summary: '1 message sent · 1 reply' });
    expect(l?.items.map((i) => i.title)).toEqual(['Security → Reporter', 'Reporter → Security']);
    expect(l?.items[1]?.detail).toBe('Review the invoices module');
    expect(l?.items[0]?.detail).toHaveLength(PREVIEW_CHARS + 1);
    expect(l?.items[0]?.runId).toBe(r);
    expect(t.links.some((x) => x.source === 'reporter' && x.target === 'reporter')).toBe(false);
    expect(t.nodes.find((n) => n.id === 'security')).toMatchObject({ column: 2, group: 'reviewers' });
  });

  it('puts worker roles after reviewers, and links the cards board to the role that ran each card', () => {
    const s = setup();
    const card = s.cards.createTask({ title: 'Fix writes', detail: '', runner: 'hub', source: 'owner', status: 'approved', moduleId: 'project' });
    const w = s.run('worker', `card ${card.id}`, H, 'failed');
    s.msg(w, 'reporter', 'fixer', 'fix it', H);
    const r = s.run('full', 'schedule full', 5 * H);
    s.msg(r, 'reporter', 'qa', 'review', 4 * H);
    const t = s.build();
    expect(t.nodes.filter((n) => n.column === 2).map((n) => [n.id, n.group])).toEqual([['qa', 'reviewers'], ['fixer', 'workers'], ['claude-session', 'workers']]);
    expect(link(t, 'board', 'fixer')).toMatchObject({ kind: 'tasks', forward: 1, summary: '1 task handed out' });
    expect(link(t, 'board', 'fixer')?.items[0]).toMatchObject({ title: 'Fix writes', detail: 'worker run failed', runId: w });
  });

  it('shows a researcher as a worker, linked from the cards board to its run conversation', () => {
    const s = setup();
    const card = s.cards.createTask({
      title: 'Market scan', detail: '', runner: 'hub', source: 'owner', status: 'approved', moduleId: 'project', role: 'researcher',
    });
    const w = s.run('worker', `card ${card.id}`, H, 'running');
    s.call(w, 'researcher', H / 2, 'running');
    s.msg(w, 'researcher', 'reporter', 'Report written', H / 4);
    const t = s.build();
    expect(t.nodes.find((n) => n.id === 'researcher'))
      .toMatchObject({ column: 2, group: 'workers', label: 'Researcher (web)', active: true, calls: 1 });
    expect(link(t, 'board', 'researcher')?.items[0]).toMatchObject({ title: 'Market scan', runId: w });
    expect(link(t, 'reporter', 'researcher')?.items.map((i) => [i.detail, i.runId])).toContainEqual(['Report written', w]);
  });

  it('links each reviewer to the cards its findings raised, and you to the cards you decided', () => {
    const s = setup();
    const r = s.run('full', 'schedule full', 5 * H);
    for (const fp of ['a', 'b']) {
      s.review.upsertFinding({ runId: r, moduleId: 'invoices', severity: 'high', title: `T${fp}`, detail: 'd', agent: 'security', fingerprint: fp });
    }
    const [c1, c2] = s.review.openFindings().map((f) => s.cards.createForFinding(f)!);
    s.cards.decide(c1!.id, 'approve', 'dashboard');
    s.cards.decide(c2!.id, 'reject', 'telegram');
    s.cards.createTask({ title: 'Mine', detail: '', runner: 'claude', source: 'owner', status: 'approved', moduleId: 'project', via: 'dashboard' });
    for (const c of s.cards.list()) s.stamp(c.id, { created_at: iso(2 * H), decided_at: iso(H) });
    const t = s.build();
    expect(link(t, 'security', 'board')).toMatchObject({ kind: 'cards', forward: 2, summary: '2 cards raised' });
    expect(link(t, 'owner', 'board')).toMatchObject({ kind: 'decisions', forward: 3, summary: '1 approved · 1 rejected · 1 task added' });
  });

  it('links the board and the Claude session both ways: tasks taken, proposals filed', () => {
    const s = setup();
    const taken = s.cards.createTask({ title: 'Do A', detail: '', runner: 'claude', source: 'owner', status: 'approved', moduleId: 'project' });
    s.cards.claim(taken.id);
    const idea = s.cards.createTask({ title: 'Idea B', detail: '', runner: 'claude', source: 'claude', status: 'open', moduleId: 'project' });
    s.stamp(taken.id, { created_at: iso(3 * H), started_at: iso(2 * H) });
    s.stamp(idea.id, { created_at: iso(H) });
    const t = s.build();
    expect(link(t, 'board', 'claude-session')).toMatchObject({ kind: 'tasks', forward: 1, back: 1, summary: '1 task taken · 1 proposal filed' });
    expect(t.nodes.find((n) => n.id === 'claude-session')).toMatchObject({ column: 2, group: 'workers', active: true });
  });

  it('says what waits: Claude-session tasks need a session, worker cards are next or queued', () => {
    const s = setup();
    for (const title of ['A', 'B']) s.cards.createTask({ title, detail: '', runner: 'claude', source: 'owner', status: 'approved', moduleId: 'project' });
    const r = s.run('full', 'schedule full', 5 * H);
    for (const [fp, severity] of [['m', 'medium'], ['l', 'low'], ['h', 'high']] as const) {
      s.review.upsertFinding({ runId: r, moduleId: 'invoices', severity, title: `T${fp}`, detail: 'd', agent: 'security', fingerprint: fp });
    }
    const made = s.review.openFindings().map((f) => s.cards.createForFinding(f)!);
    s.cards.decide(made.find((c) => c.severity === 'high')!.id, 'approve', 'dashboard');
    const t = s.build();
    expect(t.nodes.find((n) => n.id === 'claude-session')?.waiting).toBe('2 waiting · needs a session');
    expect(t.nodes.find((n) => n.id === 'fixer')).toMatchObject({ column: 2, group: 'workers', waiting: '1 next · 2 queued' });
  });

  it('counts the Claude session\'s tasks worked in the window as its calls', () => {
    const s = setup();
    const a = s.cards.createTask({ title: 'Do A', detail: '', runner: 'claude', source: 'owner', status: 'approved', moduleId: 'project' });
    s.cards.claim(a.id);
    s.stamp(a.id, { started_at: iso(2 * H) });
    expect(s.build().nodes.find((n) => n.id === 'claude-session')).toMatchObject({ calls: 1, active: true });
  });

  it('rings an agent only while its call and run are running; the Reporter while any run runs', () => {
    const s = setup();
    const stale = s.run('full', 'schedule full', 3 * H, 'failed');
    s.call(stale, 'qa', 3 * H, 'running');
    const live = s.run('worker', 'card x', H, 'running');
    s.call(live, 'fixer', H / 2, 'running');
    const t = s.build();
    const node = (id: string) => t.nodes.find((n) => n.id === id);
    expect(node('qa')?.active).toBe(false);
    expect(node('fixer')).toMatchObject({ active: true, calls: 1 });
    expect(node('reporter')?.active).toBe(true);
    expect(t.totals).toMatchObject({ messages: 2, calls: 2 });
  });
});

describe('buildTeamPlayback', () => {
  it('lists every flow on the same link ids as the graph, oldest first, with its direction', () => {
    const s = setup();
    const r = s.run('full', 'schedule full', 5 * H);
    s.msg(r, 'reporter', 'qa', 'brief', 4 * H);
    s.msg(r, 'qa', 'reporter', 'reply', 3 * H);
    const card = s.cards.createTask({ title: 'Fix', detail: '', runner: 'hub', source: 'owner', status: 'approved', moduleId: 'project' });
    s.stamp(card.id, { created_at: iso(2.5 * H) });
    s.run('worker', `card ${card.id}`, 2 * H);
    const p = s.playback();
    const ids = new Set(s.build().links.map((l) => l.id));
    expect(p.flows.map((f) => [f.link, f.dir, f.at])).toEqual([
      ['schedule~reporter', 'f', iso(5 * H)], ['reporter~qa', 'f', iso(4 * H)], ['reporter~qa', 'b', iso(3 * H)],
      ['owner~board', 'f', iso(2.5 * H)], ['board~fixer', 'f', iso(2 * H)],
    ]);
    for (const f of p.flows) expect(ids.has(f.link), f.link).toBe(true);
    expect(p).toMatchObject({ hours: 24, from: iso(24 * H), to: NOW.toISOString(), truncated: false });
  });

  it('plays the Claude session as working from each task\'s start to its finish', () => {
    const s = setup();
    const a = s.cards.createTask({ title: 'Do A', detail: '', runner: 'claude', source: 'owner', status: 'approved', moduleId: 'project' });
    s.cards.claim(a.id);
    s.cards.finish(a.id, 'done', 'ok');
    s.stamp(a.id, { started_at: iso(3 * H), finished_at: iso(2 * H) });
    const b = s.cards.createTask({ title: 'Do B', detail: '', runner: 'claude', source: 'owner', status: 'approved', moduleId: 'project' });
    s.cards.claim(b.id);
    s.stamp(b.id, { started_at: iso(H) });
    expect(s.playback().calls).toEqual([
      { node: 'claude-session', start: iso(3 * H), end: iso(2 * H), tokens: 0 },
      { node: 'claude-session', start: iso(H), end: null, tokens: 0 },
    ]);
  });

  it('lists agent calls with start, end and tokens, and says when messages were capped', () => {
    const s = setup();
    const r = s.run('full', 'schedule full', 5 * H, 'running');
    s.call(r, 'qa', 4 * H, 'running');
    s.msg(r, 'qa', 'reporter', 'reply', 3 * H);
    const p = s.playback(24, 1);
    expect(p.calls).toEqual([{ node: 'qa', start: iso(4 * H), end: null, tokens: 0 }]);
    expect(p.truncated).toBe(true);
    expect(p.flows.filter((f) => f.link === 'reporter~qa')).toHaveLength(1);
  });
});
