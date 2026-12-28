import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Card } from '../src/approvals/cardStore.js';
import { bootstrap, type Bootstrapped } from '../src/bootstrap.js';
import { cardFeedbackCommand, conventionsCommand } from '../src/cli/feedback.js';
import { resetLearning } from '../src/dashboard/feedbackRoutes.js';
import { createDashboardServer } from '../src/dashboard/server.js';
import { comment, FeedbackError, rejectWithReason, requestChanges, workerFeedback } from '../src/feedback/actions.js';
import { decideConventions, LEARN_MIN, proposeConventions, type LearnDeps } from '../src/feedback/learn.js';
import type { OnboardingRecord } from '../src/onboarding/onboard.js';
import { bootstrapProject, projectBoot } from '../src/projects/runtime.js';
import { buildWorkerPrompt } from '../src/workers/runCard.js';

const servers: Server[] = [];
afterEach(async () => {
  resetLearning();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections(); })));
});

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'feedback-'));
  mkdirSync(path.join(root, 'repo'));
  const configPath = path.join(root, 'hub.config.json');
  writeFileSync(configPath, JSON.stringify({ observedRepoPath: 'repo', dataDir: 'data', secretEnvFiles: [] }));
  const boot = bootstrap(configPath, { env: {} });
  const projectsRoot = path.join(root, 'home', 'projects');
  const dir = path.join(projectsRoot, 'geo');
  mkdirSync(path.join(dir, 'agents'), { recursive: true });
  const json = (f: string, v: unknown): void => writeFileSync(path.join(dir, f), JSON.stringify(v));
  json('profile.json', { id: 'geo', name: 'Geo', packages: [{ id: 'api', dir: '.', checks: [] }] });
  json('modules.json', [{ id: 'maps', name: 'Maps', frontendPaths: [], backendPaths: ['src'], docsPaths: [] }]);
  json('reviewers.json', [{ role: 'architect', dimension: null, modules: '*', cadence: 'full' }]);
  const at = new Date().toISOString();
  boot.db.prepare('INSERT INTO projects (id, name, repo_url, enabled, settings_json, created_at) VALUES (?, ?, ?, 1, ?, ?)')
    .run('geo', 'Geo', 'https://example.com/geo.git', JSON.stringify({ priority: 'P1', onboarding: { status: 'active', at } }), at);
  const rec: OnboardingRecord = { id: 'geo', name: 'Geo', repoUrl: 'https://example.com/geo.git', branch: 'main', priority: 'P1', status: 'active', at };
  const geo = bootstrapProject(boot, rec, projectsRoot).boot;
  return { root, boot, geo, projectsRoot };
}

const task = (b: Bootstrapped, title: string, status: 'open' | 'approved' = 'approved'): Card =>
  b.cards.createTask({ title, detail: 'do it', source: 'owner', runner: 'hub', status, ...(status === 'approved' ? { via: 'cli' as const } : {}) });

function finish(b: Bootstrapped, c: Card, status: 'done' | 'failed', result = 'integrated: branch hub/x'): Card {
  b.db.prepare('UPDATE approvals SET status = ?, result = ?, finished_at = ? WHERE id = ?').run(status, result, new Date().toISOString(), c.id);
  return b.cards.get(c.id) as Card;
}

const reply = (text: string, status = 'ok') => ({ result: { status, text } });
const learner = (b: Bootstrapped, text: string, status = 'ok') =>
  ({ ...b, orchestrator: { send: vi.fn(async () => reply(text, status)) } }) as unknown as LearnDeps['boot'];

describe('feedback on cards', () => {
  it('comments reach the worker prompt; changes open an approved follow-up in the same project', () => {
    const { geo } = setup();
    const fb = { cards: geo.cards, feedback: geo.feedback! };
    const open = task(geo, 'Add map tiles');
    comment(fb, open.id, 'Use the vector tiles,\nnot raster', 'dashboard');
    expect(buildWorkerPrompt(open, geo.modules, false, workerFeedback(geo.feedback, open.id)))
      .toContain("Owner's comments on this card (follow them):\n- Use the vector tiles, not raster");

    expect(() => requestChanges(fb, open.id, 'more', 'cli')).toThrow(FeedbackError); // not finished yet
    const done = finish(geo, open, 'done');
    const { followUp, feedback } = requestChanges(fb, done.id, 'Also cache them for an hour', 'dashboard');
    expect(followUp).toMatchObject({ status: 'approved', projectId: 'geo', title: 'Changes: Add map tiles', source: 'owner', runner: 'hub' });
    expect(followUp.detail).toContain("Owner's requested changes:\nAlso cache them for an hour");
    expect(followUp.detail).toContain('Its result:\nintegrated: branch hub/x');
    expect(feedback.followUpId).toBe(followUp.id);
    expect(geo.feedback!.forCard(done.id).map((f) => f.kind)).toEqual(['comment', 'changes']);
    // A follow-up of a follow-up does not stack "Changes: " prefixes.
    const again = requestChanges(fb, finish(geo, followUp, 'failed').id, 'try once more', 'cli').followUp;
    expect(again.title).toBe('Changes: Add map tiles');
  });

  it('reject keeps the reason; a card of another project is refused', () => {
    const { boot, geo } = setup();
    const open = task(geo, 'Rename everything', 'open');
    const r = rejectWithReason({ cards: geo.cards, feedback: geo.feedback! }, open.id, 'Too broad: one module per card', 'cli');
    expect(r.ok).toBe(true);
    expect(geo.cards.get(open.id)?.status).toBe('rejected');
    expect(geo.feedback!.unlearned().map((f) => [f.kind, f.cardTitle])).toEqual([['reject', 'Rename everything']]);
    expect(() => comment({ cards: boot.cards, feedback: boot.feedback! }, open.id, 'x', 'cli')).toThrow(/no card/);
  });

  it('hub card comment|changes|reject|feedback find the card in its own project', () => {
    const { boot, geo, projectsRoot } = setup();
    void projectsRoot;
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    const mine = task(boot, 'Fix login');
    expect(cardFeedbackCommand(boot, 'comment', mine.id.slice(0, 6), ['keep', 'the', 'old', 'API'], io)).toBe(0);
    expect(boot.feedback!.forCard(mine.id)[0]?.text).toBe('keep the old API');
    expect(cardFeedbackCommand(boot, 'changes', mine.id, ['x'], io)).toBe(1); // not finished
    expect(cardFeedbackCommand(boot, 'comment', mine.id, [], io)).toBe(1);
    expect(cardFeedbackCommand(boot, 'feedback', mine.id, [], io)).toBe(0);
    expect(out.some((l) => l.includes('comment (cli): keep the old API'))).toBe(true);
    // geo is active only under the test's projects root, which the CLI does not know: refused, not crashed.
    const g = task(geo, 'Geo card');
    expect(cardFeedbackCommand(boot, 'comment', g.id, ['hi'], io)).toBe(1);
    expect(out.at(-1)).toMatch(/not active/);
  });
});

describe('learned conventions', () => {
  it('waits for enough feedback, proposes, and writes conventions.md only when accepted', async () => {
    const { root, geo } = setup();
    const file = path.join(root, 'conv', 'conventions.md');
    const c = task(geo, 'Card');
    const fb = { cards: geo.cards, feedback: geo.feedback! };
    comment(fb, c.id, 'Keep PRs small', 'cli');
    const text = '```json\n{"conventions":"# Rules\\n- Keep changes to one module","changes":["added: one module per change (3 comments)"]}\n```';
    const deps: LearnDeps = { boot: learner(geo, text), conventionsPath: file };
    expect(await proposeConventions(deps)).toMatchObject({ status: 'skipped', reason: expect.stringContaining(`${LEARN_MIN} needed`) });
    comment(fb, c.id, 'One module at a time', 'cli');
    comment(fb, c.id, 'Smaller please', 'cli');
    const o = await proposeConventions(deps);
    expect(o.status).toBe('proposed');
    if (o.status !== 'proposed') return;
    expect(o.proposal.changes).toEqual(['added: one module per change (3 comments)']);
    expect(geo.feedback!.unlearned()).toEqual([]);
    expect(await proposeConventions(deps, { force: true })).toMatchObject({ status: 'skipped', reason: expect.stringContaining('waiting') });
    const prompt = (deps.boot.orchestrator.send as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as { prompt: string; to: string; runType: string };
    expect(prompt).toMatchObject({ to: 'conventions-keeper', runType: 'learn' });
    expect(prompt.prompt).toContain('- Comment on "Card": Keep PRs small');
    expect(() => readFileSync(file)).toThrow();
    expect(decideConventions(deps, o.proposal.id, 'accept')?.status).toBe('accepted');
    expect(readFileSync(file, 'utf8')).toBe('# Rules\n- Keep changes to one module\n');
    expect(decideConventions(deps, o.proposal.id, 'reject')).toBeNull(); // no longer waiting
  });

  it('an unchanged or invalid reply proposes nothing; unchanged feedback is not asked about again', async () => {
    const { root, geo } = setup();
    const file = path.join(root, 'conventions.md');
    writeFileSync(file, '# Rules\n- Be careful\n');
    const c = task(geo, 'Card');
    comment({ cards: geo.cards, feedback: geo.feedback! }, c.id, 'nice work', 'cli');
    const bad = await proposeConventions({ boot: learner(geo, 'no json here'), conventionsPath: file }, { force: true });
    expect(bad).toMatchObject({ status: 'failed', reason: expect.stringContaining('invalid reply') });
    expect(geo.feedback!.unlearned()).toHaveLength(1);
    const same = '```json\n{"conventions":"# Rules\\n- Be careful","changes":[]}\n```';
    expect((await proposeConventions({ boot: learner(geo, same), conventionsPath: file }, { force: true })).status).toBe('unchanged');
    expect(geo.feedback!.unlearned()).toEqual([]);
    expect(geo.feedback!.pending()).toBeNull();
  });

  it('hub project conventions shows, learns and decides', async () => {
    const { boot } = setup();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    expect(await conventionsCommand(boot, 'nope', undefined, io)).toBe(1);
    expect(await conventionsCommand(boot, boot.config.projectId, 'accept', io)).toBe(1); // nothing waiting
    expect(await conventionsCommand(boot, boot.config.projectId, 'learn', io)).toBe(0); // no feedback: skipped
    expect(out.at(-1)).toMatch(/^skipped: 0 new feedback/);
  });
});

function req(base: string, method: string, p: string, body?: unknown, action = true): Promise<{ status: number; body: any }> {
  const { port, host } = new URL(base);
  const headers: http.OutgoingHttpHeaders = { Host: host, Origin: base, 'Content-Type': 'application/json', ...(action ? { 'X-Hub-Action': '1' } : {}) };
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: Number(port), method, path: p, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += String(c); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : null }));
    });
    r.on('error', reject);
    r.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

describe('dashboard: per-project views and feedback', () => {
  async function start() {
    const s = setup();
    const publicDir = path.join(s.root, 'public');
    mkdirSync(path.join(publicDir, 'assets'), { recursive: true });
    writeFileSync(path.join(publicDir, 'index.html'), '<html></html>');
    const onApproved = vi.fn();
    const scope = (id: string) => {
      const pb = projectBoot(s.boot, id, s.projectsRoot);
      return pb ? { config: pb.config, review: pb.review, cards: pb.cards, modules: pb.modules, feedback: pb.feedback!, learner: pb } : null;
    };
    const server = createDashboardServer({
      config: s.boot.config, review: s.boot.review, ops: s.boot.ops, trace: s.boot.store, modules: s.boot.modules, cards: s.boot.cards,
      exec: async () => ({ stdout: '' }), publicDir, log: vi.fn(), feedback: s.boot.feedback!, learner: s.boot, forProject: scope, onApproved,
      conventionsPath: (id: string) => path.join(s.root, 'conv', id, 'conventions.md'),
    } as unknown as Parameters<typeof createDashboardServer>[0]);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    return { ...s, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, onApproved };
  }

  it('?project= switches the Work view; feedback goes to the card\'s own project', async () => {
    const { base, boot, geo, onApproved } = await start();
    const mine = task(boot, 'Mine', 'open');
    const theirs = finish(geo, task(geo, 'Theirs'), 'done');
    const own = (await req(base, 'GET', '/api/approvals')).body;
    expect(own.open.map((c: Card) => c.id)).toEqual([mine.id]);
    const other = (await req(base, 'GET', '/api/approvals?project=geo')).body;
    expect(other.history.map((c: Card) => c.id)).toEqual([theirs.id]);
    expect(other.open).toEqual([]);
    expect((await req(base, 'GET', '/api/approvals?project=nope')).status).toBe(404);

    expect((await req(base, 'POST', `/api/cards/${theirs.id}/feedback`, { kind: 'changes', text: 'x' }, false)).status).toBe(403);
    expect((await req(base, 'POST', `/api/cards/${theirs.id}/feedback`, { kind: 'shout', text: 'x' })).status).toBe(400);
    const changed = await req(base, 'POST', `/api/cards/${theirs.id}/feedback`, { kind: 'changes', text: 'Handle the empty map' });
    expect(changed.status).toBe(201);
    expect(geo.cards.get(changed.body.followUp.id)).toMatchObject({ projectId: 'geo', status: 'approved' });
    expect(onApproved).toHaveBeenCalled();
    const after = (await req(base, 'GET', '/api/approvals?project=geo')).body;
    expect(after.history.find((c: { id: string }) => c.id === theirs.id).feedback).toMatchObject([{ kind: 'changes', text: 'Handle the empty map' }]);
    expect((await req(base, 'POST', `/api/cards/${mine.id}/feedback`, { kind: 'changes', text: 'y' })).status).toBe(409); // open card
    const rej = await req(base, 'POST', `/api/cards/${mine.id}/feedback`, { kind: 'reject', text: 'not needed' });
    expect(rej).toMatchObject({ status: 200, body: { rejected: mine.id } });
  });

  it('conventions: view, decide a proposal, per project', async () => {
    const { base, root, geo } = await start();
    const c = task(geo, 'Card');
    geo.feedback!.add({ cardId: c.id, kind: 'comment', text: 'tests first', via: 'cli' });
    const p = geo.feedback!.propose({ conventions: '# Geo\n- Write the test first\n', changes: ['added: tests first'], runId: null, feedbackIds: [] });
    const view = (await req(base, 'GET', '/api/conventions?project=geo')).body;
    expect(view).toMatchObject({ projectId: 'geo', conventions: '', unlearned: 1, pending: { id: p.id }, learning: false });
    expect((await req(base, 'GET', '/api/conventions')).body).toMatchObject({ projectId: 'example', pending: null });
    expect((await req(base, 'POST', `/api/conventions/${p.id}/accept`)).status).toBe(409); // not this project's proposal
    expect((await req(base, 'POST', `/api/conventions/${p.id}/accept?project=geo`, undefined, false)).status).toBe(403);
    expect((await req(base, 'POST', `/api/conventions/${p.id}/accept?project=geo`)).body.proposal.status).toBe('accepted');
    expect(readFileSync(path.join(root, 'conv', 'geo', 'conventions.md'), 'utf8')).toBe('# Geo\n- Write the test first\n');
  });
});
