import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCardStore } from '../src/approvals/cardStore.js';
import type { ClaudeRunner } from '../src/claude/runner.js';
import { resetOnboardingJobs } from '../src/dashboard/onboardingRoutes.js';
import { createDashboardServer } from '../src/dashboard/server.js';
import { createExec } from '../src/exec.js';
import { getOnboarding, type OnboardDeps } from '../src/onboarding/onboard.js';
import { createRedactor } from '../src/redact.js';
import { createOpsReads } from '../src/store/opsReads.js';
import { createReviewStore } from '../src/store/reviewStore.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import type { AgentCallResult, HubConfig } from '../src/types.js';

const servers: Server[] = [];
afterEach(async () => {
  resetOnboardingJobs();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections(); })));
});

const PROPOSAL = {
  summary: 'Notes.', domain: 'notes', stack: ['Markdown'],
  profile: { id: 'notes', name: 'Notes', packages: [{ id: 'docs', dir: '.', checks: [
    { name: 'readme', kind: 'other', cmd: 'node', args: ['-e', "require('fs').statSync('README.md')"], parser: 'exit-code' },
  ] }] },
  modules: [{ id: 'notes', name: 'Notes', frontendPaths: [], backendPaths: [], docsPaths: ['README.md'] }],
  reviewers: [{ role: 'docs', dimension: 'docs', modules: '*', cadence: 'full' }],
};

const result = (text: string): AgentCallResult => ({
  status: 'ok', text, toolCalls: [], usage: { input: 1, output: 1, cacheCreation: 0, cacheRead: 0 }, costUsd: null,
  durationMs: 1, numTurns: 1, sessionId: null, model: null, planUsage: [], limitResetsAt: null, init: null, parseErrors: 0, stderr: '',
});

async function start() {
  const root = mkdtempSync(path.join(tmpdir(), 'onb-routes-'));
  const publicDir = path.join(root, 'public');
  mkdirSync(path.join(publicDir, 'assets'), { recursive: true });
  writeFileSync(path.join(publicDir, 'index.html'), '<html></html>');
  const work = path.join(root, 'work');
  mkdirSync(work);
  writeFileSync(path.join(work, 'README.md'), '# Notes\n');
  const git = (cwd: string, ...a: string[]): void => { execFileSync('git', a, { cwd }); };
  git(root, 'init', '-q', '-b', 'main', work);
  git(work, 'add', '.');
  git(work, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init');
  git(root, 'clone', '-q', '--bare', work, path.join(root, 'notes.git'));

  const db = openDatabase(':memory:');
  const redactor = createRedactor([]);
  const trace = createTraceStore(db, redactor);
  const config = {
    observedRepoPath: path.join(root, 'repo'), dataDir: path.join(root, 'data'), projectId: 'example', claudeBin: 'claude',
    contextFiles: [], sandbox: 'none', budgets: { onboard: { maxTokensPerRun: 1e6, maxTokensPerAgent: 1e6, timeoutMs: 60_000 } },
    dashboard: { host: '127.0.0.1', port: 0 }, secretEnvFiles: [],
  } as unknown as HubConfig;
  const runner: ClaudeRunner = { run: vi.fn(async () => result(`\`\`\`json\n${JSON.stringify(PROPOSAL)}\n\`\`\``)) };
  const onboarding: OnboardDeps = { config, db, store: trace, exec: createExec(), runner, projectsRoot: path.join(root, 'home') };
  const server = createDashboardServer({
    config, review: createReviewStore(db, redactor), ops: createOpsReads(db), trace, modules: [], cards: createCardStore(db, redactor),
    exec: async () => ({ stdout: '' }), publicDir, onboarding, log: vi.fn(),
  } as unknown as Parameters<typeof createDashboardServer>[0]);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, db, origin: path.join(root, 'notes.git') };
}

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

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
  expect(check()).toBe(true);
}

describe('onboarding routes', () => {
  it('refuses writes without the dashboard header, and bad input', async () => {
    const { base, origin } = await start();
    expect((await req(base, 'GET', '/api/onboarding')).body).toEqual({ projects: [], running: null });
    expect((await req(base, 'POST', '/api/onboarding', { url: origin }, false)).status).toBe(403);
    expect((await req(base, 'POST', '/api/onboarding', {})).status).toBe(400);
    const bad = await req(base, 'POST', '/api/onboarding', { url: '--upload-pack=x' });
    expect(bad).toMatchObject({ status: 400, body: { message: expect.stringMatching(/not a git remote/) } });
    expect((await req(base, 'POST', '/api/onboarding', { url: origin, priority: 'P9' })).status).toBe(400);
    expect((await req(base, 'GET', '/api/onboarding/nope')).status).toBe(404);
    expect((await req(base, 'POST', '/api/onboarding/nope')).status).toBe(405);
  });

  it('adds a repository, analyses it in the background, shows the files, approves and activates', async () => {
    const { base, db, origin } = await start();
    const added = await req(base, 'POST', '/api/onboarding', { url: origin, priority: 'P0' });
    expect(added).toMatchObject({ status: 202, body: { project: { id: 'notes', status: 'analysing', priority: 'P0', job: 'analysing' } } });
    expect((await req(base, 'POST', '/api/onboarding', { url: origin, id: 'other' })).status).toBe(409);
    await until(() => getOnboarding(db, 'notes')?.status === 'proposed');
    const shown = await req(base, 'GET', '/api/onboarding/notes');
    expect(shown.body.files.map((f: { file: string }) => f.file)).toContain('profile.json');
    const approved = await req(base, 'POST', '/api/onboarding/notes/approve');
    expect(approved.status).toBe(202);
    await until(() => getOnboarding(db, 'notes')?.status === 'active');
    expect(getOnboarding(db, 'notes')?.baseline?.passing).toEqual(['docs-readme']);
    expect((await req(base, 'POST', '/api/onboarding/notes/approve')).status).toBe(409);
  }, 60_000);
});
