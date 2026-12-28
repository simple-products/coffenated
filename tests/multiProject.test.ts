import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Card } from '../src/approvals/cardStore.js';
import { bootstrap } from '../src/bootstrap.js';
import { startHubServices, type Telegram } from '../src/cli/services.js';
import { projectsCommand } from '../src/cli/projects.js';
import type { OnboardingRecord } from '../src/onboarding/onboard.js';
import { bootstrapProject, readSettings, writeSettings, type ProjectRuntime } from '../src/projects/runtime.js';
import { usageReport } from '../src/projects/usage.js';
import type { Notifier } from '../src/telegram/notifier.js';
import type { WorkerDeps } from '../src/workers/queue.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const quiet = (): void => undefined;

function notifier(): Notifier {
  return {
    cardOpened: vi.fn(async () => undefined), workerResult: vi.fn(async () => undefined), runFailed: vi.fn(async () => undefined),
    paused: vi.fn(async () => undefined), dailySummary: vi.fn(async () => undefined), supervisorAlert: vi.fn(async () => undefined),
    supervisorResolved: vi.fn(async () => undefined), supervisorFixFailed: vi.fn(async () => undefined), supervisorAi: vi.fn(async () => undefined),
  };
}

/** A hub with its configured project plus one active onboarded project, `geo`, whose files sit in a temp hub home. */
function setup(slots = 1) {
  const root = mkdtempSync(path.join(tmpdir(), 'multi-'));
  mkdirSync(path.join(root, 'repo'));
  const configPath = path.join(root, 'hub.config.json');
  writeFileSync(configPath, JSON.stringify({ observedRepoPath: 'repo', observedRemote: 'https://example.com/app.git', dataDir: 'data', secretEnvFiles: [], workerSlots: slots }));
  const boot = bootstrap(configPath, { env: {} });
  const projectsRoot = path.join(root, 'home', 'projects');
  const dir = path.join(projectsRoot, 'geo');
  mkdirSync(path.join(dir, 'agents'), { recursive: true });
  const json = (f: string, v: unknown): void => writeFileSync(path.join(dir, f), JSON.stringify(v));
  json('profile.json', { id: 'geo', name: 'Geo', packages: [{ id: 'api', dir: '.', checks: [] }] });
  json('modules.json', [{ id: 'maps', name: 'Maps', frontendPaths: [], backendPaths: ['src'], docsPaths: [] }]);
  json('reviewers.json', [{ role: 'architect', dimension: null, modules: '*', cadence: 'full' }]);
  json('workflow.json', { autoApprove: ['low'], reviewCadence: 'weekly' });
  const rec: OnboardingRecord = {
    id: 'geo', name: 'Geo', repoUrl: 'https://example.com/geo.git', branch: 'main', priority: 'P0', status: 'active', at: new Date().toISOString(),
  };
  boot.db.prepare('INSERT INTO projects (id, name, repo_url, enabled, settings_json, created_at) VALUES (?, ?, ?, 1, ?, ?)')
    .run('geo', 'Geo', rec.repoUrl, JSON.stringify({ priority: 'P0', onboarding: { status: 'active' } }), rec.at);
  const geo = bootstrapProject(boot, rec, projectsRoot);
  const runtimes: ProjectRuntime[] = [{ id: boot.config.projectId, boot, cadence: 'every2h', primary: true }, geo];
  const tg: Telegram = { client: null, chatId: null, notifier: notifier() };
  return { boot, geo, runtimes, tg };
}

const approvedTask = (b: { cards: { createTask: (p: never) => Card } }, title: string): Card =>
  b.cards.createTask({ title, detail: 'd', source: 'owner', runner: 'hub', status: 'approved', via: 'dashboard' } as never);

describe('one serve, several projects', () => {
  it('loads an onboarded project with its own files, data dir, stores and review cadence', () => {
    const { boot, geo } = setup();
    expect(geo.cadence).toBe('weekly');
    expect(geo.boot.config.projectId).toBe('geo');
    expect(geo.boot.config.dataDir).toBe(path.join(boot.config.dataDir, 'projects', 'geo'));
    expect(geo.boot.config.observedRepoPath).toBe(path.join(boot.config.dataDir, 'projects', 'geo', 'observed'));
    expect(geo.boot.modules.map((m) => m.id)).toEqual(['maps']);
    const c = approvedTask(geo.boot, 'geo work');
    expect(c.projectId).toBe('geo');
    expect(boot.cards.list().map((x) => x.id)).not.toContain(c.id);
    // State is private: a halt in geo does not halt the configured project.
    geo.boot.store.setState('worker_halt', '{"at":"x"}');
    expect(boot.store.getState('worker_halt')).toBeNull();
    // Auto-approve follows the project's workflow: only low.
    const runId = geo.boot.store.createRun('light', 't', 'geo');
    const f = { id: '', runId, moduleId: 'maps', title: 't', detail: 'd', agent: 'qa', status: 'open' as const, firstSeenAt: '', lastSeenAt: '' };
    expect(geo.boot.cards.createForFinding({ ...f, severity: 'medium', fingerprint: 'm' })?.status).toBe('open');
    expect(geo.boot.cards.createForFinding({ ...f, severity: 'low', fingerprint: 'l' })?.status).toBe('approved');
    expect(boot.cards.createForFinding({ ...f, severity: 'medium', fingerprint: 'm' })?.status).toBe('approved');
    boot.store.close();
  });

  it('runs approved cards of every project through one shared slot', async () => {
    const { boot, geo, runtimes, tg } = setup(1);
    const order: string[] = [];
    let live = 0;
    let peak = 0;
    const runCard = vi.fn(async (d: WorkerDeps, card: Card) => {
      live++;
      peak = Math.max(peak, live);
      order.push(`${card.projectId}:${card.title}`);
      await sleep(15);
      boot.db.prepare("UPDATE approvals SET status = 'done', finished_at = ? WHERE id = ?").run(new Date().toISOString(), card.id);
      live--;
      return d.cards.get(card.id) as Card;
    });
    approvedTask(boot, 'e1');
    approvedTask(boot, 'e2');
    approvedTask(geo.boot, 'g1');
    approvedTask(geo.boot, 'g2');
    const now = (): number => new Date(2026, 5, 10, 9, 30).getTime(); // no review due
    const services = startHubServices(boot, now, tg, quiet, { runtimes, runCard, runReview: vi.fn(), tickMs: 60_000, retryMs: 20 });
    expect(services.projects).toEqual(['example', 'geo']);
    for (let i = 0; i < 100 && order.length < 4; i++) await sleep(20);
    await services.stop();
    expect(order).toHaveLength(4);
    expect(peak).toBe(1);
    expect(new Set(order)).toEqual(new Set(['example:e1', 'example:e2', 'geo:g1', 'geo:g2']));
    expect(services.capacity().projects.map((p) => [p.id, p.weight])).toEqual([['example', 2], ['geo', 8]]);
    boot.store.close();
  });

  it('a project activated while serve runs starts on the next kick, and its approved card runs', async () => {
    const { boot, geo, runtimes, tg } = setup(1);
    const ran: string[] = [];
    const runCard = vi.fn(async (d: WorkerDeps, card: Card) => {
      ran.push(`${card.projectId}:${card.title}`);
      boot.db.prepare("UPDATE approvals SET status = 'done', finished_at = ? WHERE id = ?").run(new Date().toISOString(), card.id);
      return d.cards.get(card.id) as Card;
    });
    let activated = false;
    const discover = vi.fn((known: Set<string>) => (activated && !known.has('geo') ? [geo] : []));
    const now = (): number => new Date(2026, 5, 10, 9, 30).getTime();
    const services = startHubServices(boot, now, tg, quiet, {
      runtimes: [runtimes[0] as ProjectRuntime], discover, runCard, runReview: vi.fn(), tickMs: 60_000, retryMs: 20,
    });
    expect(services.projects).toEqual(['example']);
    approvedTask(geo.boot, 'homepage');
    services.kick();
    await sleep(50);
    expect(ran).toEqual([]); // not active yet: nothing runs it
    activated = true;
    services.kick();
    for (let i = 0; i < 50 && ran.length < 1; i++) await sleep(20);
    services.kick(); // already started: not started twice
    await services.stop();
    expect(ran).toEqual(['geo:homepage']);
    expect(services.projects).toEqual(['example', 'geo']);
    expect(services.capacity().projects.map((p) => p.id)).toEqual(['example', 'geo']);
    boot.store.close();
  });

  it('a project at its daily cap waits while the others run', async () => {
    const { boot, geo, runtimes, tg } = setup(2);
    // geo already spent 1M tokens today; cap it at 500k.
    const runId = geo.boot.store.createRun('worker', 'w', 'geo');
    boot.db.prepare(`INSERT INTO messages (id, run_id, from_agent, to_agent, body, seq, created_at)
      VALUES ('m1', ?, 'hub', 'fixer', 'b', 1, 'x')`).run(runId);
    boot.db.prepare(`INSERT INTO invocations (id, run_id, role, request_message_id, system_prompt, status, started_at, input_tokens, output_tokens)
      VALUES ('i1', ?, 'fixer', 'm1', '', 'ok', ?, 900000, 100000)`).run(runId, new Date().toISOString());
    writeSettings(boot.db, 'geo', { dailyTokenCap: 500_000 });
    const ran: string[] = [];
    const runCard = vi.fn(async (d: WorkerDeps, card: Card) => {
      ran.push(card.projectId);
      boot.db.prepare("UPDATE approvals SET status = 'done' WHERE id = ?").run(card.id);
      return d.cards.get(card.id) as Card;
    });
    approvedTask(boot, 'e1');
    approvedTask(geo.boot, 'g1');
    const now = (): number => new Date(2026, 5, 10, 9, 30).getTime();
    const services = startHubServices(boot, now, tg, quiet, { runtimes, runCard, runReview: vi.fn(), tickMs: 60_000, retryMs: 20 });
    await sleep(200);
    expect(services.capacity().projects.find((p) => p.id === 'geo')?.blocked).toBe('cap');
    await services.stop();
    expect(ran).toEqual(['example']);
    const usage = usageReport(boot.db, new Date());
    expect(usage.projects.find((p) => p.id === 'geo')).toMatchObject({ spent24h: 1_000_000, capped: true, approved: 1, priority: 'P0' });
    boot.store.close();
  });

  it('hub project set and usage', async () => {
    const { boot } = setup();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    expect(await projectsCommand(boot, ['set', 'geo'], { priority: 'P3', cap: '2_000_000' }, io)).toBe(0);
    expect(readSettings(boot.db, 'geo')).toEqual({ priority: 'P3', dailyTokenCap: 2_000_000 });
    expect(await projectsCommand(boot, ['set', 'geo'], { cap: 'none' }, io)).toBe(0);
    expect(readSettings(boot.db, 'geo').dailyTokenCap).toBeNull();
    expect(await projectsCommand(boot, ['set', 'geo'], { priority: 'P7' }, io)).toBe(1);
    expect(await projectsCommand(boot, ['set', 'nope'], { priority: 'P1' }, io)).toBe(1);
    expect(await projectsCommand(boot, ['usage'], {}, io)).toBe(0);
    expect(out.some((l) => l.startsWith('geo ') && l.includes('P3'))).toBe(true);
    boot.store.close();
  });
});

describe('a fresh install', () => {
  it('leaves a project with no repository off: no reviews and no worker slots', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'fresh-'));
    const configPath = path.join(root, 'hub.config.json');
    writeFileSync(configPath, JSON.stringify({ observedRepoPath: 'repo', dataDir: 'data', secretEnvFiles: [] }));
    const boot = bootstrap(configPath, { env: {} });
    const { projectHasRepository } = await import('../src/projects/repository.js');
    expect(projectHasRepository(boot.db, boot.config.projectId, boot.config)).toBe(false);
    boot.db.prepare('UPDATE projects SET repo_url = ? WHERE id = ?').run('https://example.com/app.git', boot.config.projectId);
    expect(projectHasRepository(boot.db, boot.config.projectId, boot.config)).toBe(true);
  });
});

describe('startupHints', () => {
  it('asks for a first project, and off macOS for the sandbox choice', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hints-'));
    const configPath = path.join(root, 'hub.config.json');
    writeFileSync(configPath, JSON.stringify({ observedRepoPath: 'repo', dataDir: 'data', secretEnvFiles: [] }));
    const boot = bootstrap(configPath, { env: {} });
    const { startupHints } = await import('../src/cli.js');
    const win = startupHints(boot, 'win32');
    expect(win.some((l) => l.includes('"sandbox": "none"'))).toBe(true);
    expect(win.some((l) => l.includes('Add a project'))).toBe(true);
    expect(startupHints(boot, 'darwin').some((l) => l.includes('sandbox'))).toBe(false);
    boot.db.prepare('UPDATE projects SET repo_url = ? WHERE id = ?').run('https://example.com/app.git', boot.config.projectId);
    expect(startupHints(boot, 'darwin')).toEqual([]);
  });
});
