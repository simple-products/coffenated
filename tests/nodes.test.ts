import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Card } from '../src/approvals/cardStore.js';
import { bootstrap, type Bootstrapped } from '../src/bootstrap.js';
import { nodesCommand } from '../src/cli/nodes.js';
import { startNodeAgent, type NodeAgent } from '../src/nodes/agent.js';
import { createCoordinator, LEASE_MS, type CoordinatorDeps } from '../src/nodes/coordinator.js';
import { createNodeRegistry, type HubNode } from '../src/nodes/registry.js';
import { createNodeServer } from '../src/nodes/server.js';
import type { OnboardingRecord } from '../src/onboarding/onboard.js';
import { createCapacity, createCapacityReads } from '../src/projects/capacity.js';
import { bootstrapProject } from '../src/projects/runtime.js';
import type { Notifier } from '../src/telegram/notifier.js';
import type { AgentCallResult } from '../src/types.js';
import type { WorkerDeps } from '../src/workers/cardRun.js';
import { getSandboxMode, setSandboxMode } from '../src/workers/seatbelt.js';

const servers: Server[] = [];
const agents: NodeAgent[] = [];
afterEach(async () => {
  await Promise.all(agents.splice(0).map((a) => a.stop()));
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections(); })));
});

const notifier = new Proxy({} as Notifier, { get: () => async () => undefined });

/** A hub whose configured project has no git remote (nodes cannot take it) and an onboarded project `geo` that has one. */
function setup(over: Partial<CoordinatorDeps> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'nodes-'));
  mkdirSync(path.join(root, 'repo'));
  const configPath = path.join(root, 'hub.config.json');
  writeFileSync(configPath, JSON.stringify({ observedRepoPath: 'repo', dataDir: 'data', secretEnvFiles: [] }));
  const boot = bootstrap(configPath, { env: {} });
  const projectsRoot = path.join(root, 'home', 'projects');
  const dir = path.join(projectsRoot, 'geo');
  mkdirSync(path.join(dir, 'agents'), { recursive: true });
  const json = (f: string, v: unknown): void => writeFileSync(path.join(dir, f), JSON.stringify(v));
  json('profile.json', { id: 'geo', name: 'Geo', packages: [{ id: 'api', dir: '.', checks: [
    { name: 'tests', kind: 'tests', cmd: 'pytest', args: ['-q'], parser: 'exit-code' }] }] });
  json('modules.json', [{ id: 'maps', name: 'Maps', frontendPaths: [], backendPaths: ['src'], docsPaths: [] }]);
  json('reviewers.json', [{ role: 'architect', dimension: null, modules: '*', cadence: 'full' }]);
  writeFileSync(path.join(dir, 'conventions.md'), '- Small changes\n');
  const at = new Date().toISOString();
  boot.db.prepare('INSERT INTO projects (id, name, repo_url, enabled, settings_json, created_at) VALUES (?, ?, ?, 1, ?, ?)')
    .run('geo', 'Geo', 'https://example.com/geo.git', JSON.stringify({ priority: 'P1', onboarding: { status: 'active', at } }), at);
  const rec: OnboardingRecord = { id: 'geo', name: 'Geo', repoUrl: 'https://example.com/geo.git', branch: 'main', priority: 'P1', status: 'active', at };
  const geo = bootstrapProject(boot, rec, projectsRoot).boot;
  let clock = Date.now();
  const now = (): number => clock;
  const capacity = createCapacity({ slots: 1, reads: createCapacityReads(boot.db), now });
  capacity.register({ id: 'example', weight: 2, dailyTokenCap: null }, () => undefined);
  capacity.register({ id: 'geo', weight: 4, dailyTokenCap: null }, () => undefined);
  const registry = createNodeRegistry(boot.db, () => new Date(clock));
  const integrate = vi.fn(async () => 'merged' as const);
  const coordinator = createCoordinator({
    db: boot.db, registry, projects: () => [boot, geo], weight: (id) => (id === 'geo' ? 4 : 2),
    blocked: (id) => capacity.blocked(id), rank: (ids) => capacity.rank(ids), notifier, now: () => new Date(clock),
    integrate, projectFiles: (id) => path.join(projectsRoot, id), ...over,
  });
  return { root, boot, geo, registry, coordinator, integrate, capacity, advance: (ms: number) => { clock += ms; } };
}

const approved = (b: Bootstrapped, title: string): Card =>
  b.cards.createTask({ title, detail: 'd', source: 'owner', runner: 'hub', status: 'approved', via: 'cli' });

function heartbeat(s: ReturnType<typeof setup>, node: HubNode, tools: Record<string, boolean> = { git: true, pytest: true }): HubNode {
  s.registry.heartbeat(node.id, { os: 'linux', arch: 'x64', slots: 1, sandbox: 'none', tools }, [], new Date());
  return s.registry.get(node.id) as HubNode;
}

describe('node registry', () => {
  it('keeps only the token hash; a disabled node or a wrong token does not authenticate', () => {
    const s = setup();
    const { node, token } = s.registry.add('laptop');
    expect(token).toMatch(/^hubn_/);
    expect(JSON.stringify(s.boot.db.prepare('SELECT * FROM nodes').all())).not.toContain(token);
    expect(s.registry.authenticate(token)?.id).toBe(node.id);
    expect(s.registry.authenticate(`${token}x`)).toBeNull();
    expect(() => s.registry.add('laptop')).toThrow(/already exists/);
    expect(() => s.registry.add('Bad Name')).toThrow();
    s.registry.setEnabled('laptop', false);
    expect(s.registry.authenticate(token)).toBeNull();
    const fresh = (s.registry.setEnabled('laptop', true), s.registry.rotate('laptop'));
    expect(s.registry.authenticate(token)).toBeNull();
    expect(s.registry.authenticate(fresh)?.name).toBe('laptop');
  });
});

describe('coordinator', () => {
  it('leases only cards a node can run: a git remote, every check program, not a release', () => {
    const s = setup();
    approved(s.boot, 'no remote here');
    const g = approved(s.geo, 'geo work');
    const bare = s.registry.add('bare').node;
    expect(s.coordinator.lease(bare)).toBeNull(); // no heartbeat yet: unknown capabilities
    expect(s.coordinator.wantTools()).toEqual(expect.arrayContaining(['git', 'pytest', 'npx'])); // every project's programs
    expect(s.coordinator.lease(heartbeat(s, bare, { git: true, pytest: false }))).toBeNull();
    const job = s.coordinator.lease(heartbeat(s, bare));
    expect(job).toMatchObject({ card: { id: g.id, status: 'running', nodeId: 'bare' }, project: { id: 'geo', repoUrl: 'https://example.com/geo.git', conventions: '- Small changes\n' } });
    expect(job?.roles.some((r) => r.scope === 'hub' && r.file === 'fixer.md')).toBe(true);
    expect(s.coordinator.lease(s.registry.get(bare.id) as HubNode)).toBeNull(); // its one slot is taken
  });

  it('a lease not renewed expires back to approved; renew reports cards the node lost', () => {
    const s = setup();
    const g = approved(s.geo, 'geo work');
    const node = heartbeat(s, s.registry.add('n1').node);
    s.coordinator.lease(node);
    s.advance(LEASE_MS / 2);
    expect(s.coordinator.renew(node, [g.id, 'deadbeef'])).toEqual(['deadbeef']);
    s.advance(LEASE_MS - 1000);
    expect(s.coordinator.expire()).toEqual([]);
    s.advance(LEASE_MS);
    expect(s.coordinator.expire()).toEqual([g.id]);
    expect(s.geo.cards.get(g.id)).toMatchObject({ status: 'approved', nodeId: null });
    // A hub restart does not fail a card a node holds.
    s.coordinator.lease(node);
    expect(s.geo.cards.failInterrupted()).toEqual([]);
  });

  it('finish merges a passing branch; a conflict requeues once; failed checks and pauses are honoured', async () => {
    const s = setup();
    const node = heartbeat(s, s.registry.add('n1').node);
    const ok = { status: 'done' as const, result: 'branch hub/x · checks passed', handoff: { branch: 'hub/x', sha: 'a'.repeat(40), checksPassed: true }, invocations: [] };
    const a = approved(s.geo, 'a');
    s.coordinator.lease(node);
    expect((await s.coordinator.finish(node, a.id, ok))).toMatchObject({ status: 'done', result: expect.stringContaining('on node n1 · integrated') });
    expect(s.integrate).toHaveBeenCalledWith(s.geo, 'hub/x', 'a'.repeat(40));
    await expect(s.coordinator.finish(node, a.id, ok)).rejects.toMatchObject({ status: 409 });

    const b = approved(s.geo, 'b');
    s.integrate.mockResolvedValue('conflict' as never);
    s.coordinator.lease(node);
    expect((await s.coordinator.finish(node, b.id, ok)).status).toBe('approved'); // redo once
    s.coordinator.lease(node);
    expect((await s.coordinator.finish(node, b.id, ok))).toMatchObject({ status: 'failed', result: expect.stringContaining('conflicts with hub/integration') });

    const c = approved(s.geo, 'c');
    s.coordinator.lease(node);
    expect((await s.coordinator.finish(node, c.id, { ...ok, handoff: { ...ok.handoff, checksPassed: false } }))).toMatchObject({ status: 'failed', result: expect.stringContaining('checks failed') });
    const d = approved(s.geo, 'd');
    s.coordinator.lease(node);
    expect((await s.coordinator.finish(node, d.id, { status: 'paused', result: '', invocations: [] })).status).toBe('approved');
  });
});

function req(base: string, p: string, token: string | null, body: unknown): Promise<{ status: number; body: any }> {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: Number(port), method: 'POST', path: p, headers: {
      'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += String(c); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : null }));
    });
    r.on('error', reject);
    r.end(JSON.stringify(body));
  });
}

describe('node API and a node end to end', () => {
  async function serve(s: ReturnType<typeof setup>) {
    const server = createNodeServer({ registry: s.registry, coordinator: s.coordinator, log: vi.fn() });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('refuses requests without a valid token and malformed bodies', async () => {
    const s = setup();
    const base = await serve(s);
    const { token } = s.registry.add('n1');
    expect((await req(base, '/node/v1/lease', null, {})).status).toBe(401);
    expect((await req(base, '/node/v1/lease', 'hubn_nope', {})).status).toBe(401);
    expect((await req(base, '/node/v1/heartbeat', token, { capabilities: { os: 'x' } })).status).toBe(400);
    expect((await req(base, '/node/v1/cards/0000abcd/finish', token, { status: 'done', handoff: { branch: 'main', sha: 'x', checksPassed: true } })).status).toBe(400);
    expect((await req(base, '/node/v1/cards/0000abcd/finish', token, { status: 'failed', result: 'x' })).status).toBe(404);
    expect((await req(base, '/node/v1/lease', token, {})).status).toBe(204);
  });

  it('a node leases a card, runs it with its own runner, hands off the branch; the coordinator merges and records its tokens', async () => {
    const s = setup();
    const base = await serve(s);
    const { token } = s.registry.add('laptop');
    const card = approved(s.geo, 'Add tiles');
    s.geo.feedback!.add({ cardId: card.id, kind: 'comment', text: 'vector tiles only', via: 'cli' });
    const seen: { prompt?: string[]; profile?: unknown; conventions?: string } = {};
    const runCard = vi.fn(async (d: WorkerDeps, c: Card) => {
      seen.prompt = d.feedback?.forCard(c.id).map((f) => f.text);
      seen.profile = d.config.profile;
      seen.conventions = d.config.conventionsFile;
      const runId = d.store.createRun('worker', `card ${c.id}`, c.projectId);
      const ask = d.store.addMessage({ runId, fromAgent: 'hub', toAgent: 'fixer', body: 'go', parentId: null });
      const inv = d.store.createInvocation({ runId, role: 'fixer', requestMessageId: ask, systemPrompt: 's' });
      const reply = d.store.addMessage({ runId, fromAgent: 'fixer', toAgent: 'hub', body: 'done', parentId: ask });
      d.store.finishInvocation(inv, {
        status: 'ok', text: 'done', toolCalls: [], usage: { input: 1000, output: 500, cacheCreation: 0, cacheRead: 9000 }, costUsd: 0.05,
        durationMs: 10, numTurns: 3, sessionId: null, model: 'm', planUsage: [], limitResetsAt: null, init: null, parseErrors: 0, stderr: '',
      } as AgentCallResult, reply);
      d.handoff?.({ branch: `hub/${c.id}-add-tiles`, sha: 'b'.repeat(40), checks: 'checks passed (1)', result: `branch hub/${c.id}-add-tiles · checks passed (1)` });
      return c;
    });
    const logs: string[] = [];
    setSandboxMode('seatbelt');
    const agent = startNodeAgent({
      coordinator: base, token, dataDir: path.join(s.root, 'node'), slots: 1, sandbox: 'none', heartbeatMs: 60_000,
      onPath: () => true, skipClone: true, runCard, log: (l) => logs.push(l),
    });
    agents.push(agent);
    for (let i = 0; i < 100 && s.geo.cards.get(card.id)?.status !== 'done'; i++) await new Promise((r) => setTimeout(r, 30));
    expect(s.geo.cards.get(card.id)).toMatchObject({ status: 'done', nodeId: expect.any(String), result: expect.stringContaining('on node laptop · integrated') });
    expect(seen.prompt).toEqual(['vector tiles only']);
    expect(seen.profile).toMatchObject({ id: 'geo' });
    expect(seen.conventions).toMatch(/conventions\.md$/);
    const tokens = s.boot.db.prepare(`SELECT SUM(i.input_tokens + i.output_tokens) AS n, MAX(i.cost_usd) AS c FROM invocations i JOIN runs r ON r.id = i.run_id
      WHERE r.project_id = 'geo' AND r.trigger LIKE '%on node laptop'`).get() as { n: number; c: number };
    expect(tokens).toEqual({ n: 1500, c: 0.05 });
    expect(s.boot.db.prepare('SELECT COUNT(*) AS n FROM plan_usage').get()).toEqual({ n: 0 });
    expect(s.registry.list()[0]).toMatchObject({ capabilities: { tools: { git: true, pytest: true } } });
    // The node sets the checks sandbox itself (it never bootstraps): --sandbox none must not ask for sandbox-exec.
    expect(getSandboxMode()).toBe('none');
  });

  it('hub nodes add and list', () => {
    const s = setup();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    expect(nodesCommand(s.boot, ['add', 'laptop'], io)).toBe(0);
    expect(out.some((l) => /^hubn_/.test(l))).toBe(true);
    expect(nodesCommand(s.boot, ['list'], io)).toBe(0);
    expect(out.some((l) => l.startsWith('laptop') && l.includes('never seen'))).toBe(true);
    expect(out.some((l) => l.includes('the node API is off'))).toBe(true);
    expect(nodesCommand(s.boot, ['remove', 'nope'], io)).toBe(1);
  });
});
