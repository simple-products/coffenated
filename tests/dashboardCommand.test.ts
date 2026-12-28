import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.js';

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'dashcmd-'));
  mkdirSync(path.join(root, 'repo'));
  writeFileSync(path.join(root, 'repo', 'CLAUDE.md'), 'RULES');
  const configPath = path.join(root, 'hub.config.json');
  writeFileSync(configPath, JSON.stringify({
    observedRepoPath: 'repo', dataDir: 'data', dashboard: { host: '127.0.0.1', port: 0 },
  }));
  writeFileSync(path.join(root, 'modules.json'), '[]');
  const out: string[] = [];
  const err: string[] = [];
  return { configPath, out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

describe('dashboard command', () => {
  it('starts with an empty env, prints exactly one localhost URL line, and closes on stop', async () => {
    const { configPath, io, out, err } = setup();
    const code = await main(['dashboard', '--config', configPath], io, { env: {}, stop: Promise.resolve() });
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/^Dashboard: http:\/\/localhost:\d+\/$/);
    expect(err).toEqual([]);
  });
});

// Fixed local 21:30: no full (02-07), light (even hours 08-20) or daily (08) slot is due, so the scheduler stays quiet.
const QUIET_NOW = new Date(2026, 0, 15, 21, 30).getTime();

describe('serve command', () => {
  it('starts the dashboard with an empty env alongside the scheduler', async () => {
    const { configPath, io, err, out } = setup();
    const code = await main(['serve', '--config', configPath], io, {
      env: {}, stop: new Promise((r) => setTimeout(r, 30)), now: () => QUIET_NOW,
      runReview: async () => ({ runId: null, status: 'skipped', summary: 's' }),
    });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out[0]).toMatch(/^Dashboard: http:\/\/localhost:\d+\/$/);
    expect(out.some((l) => l.startsWith('Scheduler running'))).toBe(true);
  });

  it('keeps the scheduler running when the dashboard port is in use', async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const port = (blocker.address() as AddressInfo).port;
    try {
      const { configPath, io, err, out } = setup();
      writeFileSync(configPath, JSON.stringify({
        observedRepoPath: 'repo', dataDir: 'data', dashboard: { host: '127.0.0.1', port },
      }));
      const code = await main(['serve', '--config', configPath], io, {
        env: {}, stop: new Promise((r) => setTimeout(r, 30)), now: () => QUIET_NOW,
        runReview: async () => ({ runId: null, status: 'skipped', summary: 's' }),
      });
      expect(code).toBe(0);
      expect(err.some((l) => l.startsWith('Dashboard not started:') && l.includes('EADDRINUSE'))).toBe(true);
      expect(out.some((l) => l.startsWith('Scheduler running'))).toBe(true);
    } finally {
      blocker.close();
    }
  });

  it('runs dashboard and scheduler together and stops both on stop', async () => {
    const { configPath, io, out } = setup();
    const code = await main(['serve', '--config', configPath], io, {
      env: {}, stop: new Promise((r) => setTimeout(r, 30)), now: () => QUIET_NOW,
      runReview: async () => ({ runId: null, status: 'skipped', summary: 's' }),
    });
    expect(code).toBe(0);
    expect(out[0]).toMatch(/^Dashboard: http:\/\/localhost:\d+\/$/);
    expect(out.some((l) => l.startsWith('Scheduler running'))).toBe(true);
  });
});

describe('dashboard and serve as separate processes', () => {
  async function waitFor<T>(fn: () => T | undefined): Promise<T> {
    for (let i = 0; i < 100; i += 1) {
      const v = fn();
      if (v !== undefined) return v;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('timed out');
  }

  it('hub dashboard alone shows no worker and answers no_service until hub serve beats', async () => {
    const { configPath, io, out } = setup();
    let stop: () => void = () => {};
    const running = main(['dashboard', '--config', configPath], io, { env: {}, stop: new Promise<void>((r) => { stop = r; }) });
    const base = (await waitFor(() => out.find((l) => l.startsWith('Dashboard: '))))?.slice('Dashboard: '.length).replace(/\/$/, '');
    expect(await (await fetch(`${base}/api/now`)).json()).toMatchObject({ workerQueue: false });
    const host = new URL(base!).host;
    const r = await fetch(`${base}/api/reviews/light`, { method: 'POST', headers: { Origin: base!, Host: host, 'X-Hub-Action': '1' } });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: 'no_service' });

    // A hub serve without its own dashboard, on the same data: the dashboard sees it within a request.
    const serveOut: string[] = [];
    let stopServe: () => void = () => {};
    const serving = main(['serve', '--no-dashboard', '--config', configPath], { out: (l) => serveOut.push(l), err: () => {} }, {
      env: {}, stop: new Promise<void>((res) => { stopServe = res; }),
      runReview: async () => ({ runId: null, status: 'skipped', summary: 's' }),
    });
    await waitFor(() => serveOut.find((l) => l.startsWith('Scheduler running')));
    expect(serveOut.some((l) => l.startsWith('Dashboard: '))).toBe(false);
    expect(serveOut).toContain('Dashboard off: run `hub dashboard` as its own process');
    expect(await (await fetch(`${base}/api/now`)).json()).toMatchObject({ workerQueue: true });
    stopServe();
    expect(await serving).toBe(0);
    expect(await (await fetch(`${base}/api/now`)).json()).toMatchObject({ workerQueue: false });
    stop();
    expect(await running).toBe(0);
  });
});
