import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { agentVersion, buildNodeAgent, lazyAgentBuild, type AgentBuild } from '../src/nodes/bundle.js';
import type { Coordinator } from '../src/nodes/coordinator.js';
import { installScript, nodeApiUrl } from '../src/nodes/installScript.js';
import { createNodeRegistry } from '../src/nodes/registry.js';
import { selfUpdate } from '../src/nodes/selfUpdate.js';
import { createNodeServer } from '../src/nodes/server.js';
import { openDatabase } from '../src/store/traceStore.js';

let build: AgentBuild;
beforeAll(async () => { build = await buildNodeAgent(); }, 60_000);

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections(); })));
});

const coordinator = { wantTools: () => ['git'], renew: () => [], lease: () => null } as unknown as Coordinator;

async function serve(agent = lazyAgentBuild(async () => build)) {
  const db = openDatabase(':memory:');
  const registry = createNodeRegistry(db, () => new Date());
  const server = createNodeServer({ registry, coordinator, log: vi.fn(), agent, installScript: () => installScript('https://pc.example.ts.net:4410') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: registry.add('mac').token, agent };
}

describe('installable node agent', () => {
  it('builds one file that runs on plain node and reports its own version', () => {
    expect(build.version).toBe(agentVersion(build.code));
    const dir = mkdtempSync(path.join(tmpdir(), 'agent-'));
    const file = path.join(dir, 'hub-node.mjs');
    writeFileSync(file, build.code);
    const r = spawnSync(process.execPath, [file, '--version'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(build.version);
    // The checks' frontend smoke script is written beside it, and the bundle never runs it as its own main.
    expect(readFileSync(path.join(dir, 'frontendSmoke.ts'), 'utf8')).toContain('SMOKE');
    expect(r.stdout).not.toContain('frontend-smoke');
    expect(spawnSync(process.execPath, [file], { encoding: 'utf8' }).stderr).toMatch(/usage: hub-node/);
  }, 30_000);

  it('serves the installer without a token and the agent only with one; the heartbeat names the agent version', async () => {
    const { base, token, agent } = await serve();
    const sh = await fetch(`${base}/node/v1/install.sh`);
    expect(sh.status).toBe(200);
    const text = await sh.text();
    expect(text).toContain("URL='https://pc.example.ts.net:4410'");
    expect(text).toContain('API="$URL/node/v1"');
    expect(text).not.toContain('\r');
    expect((await fetch(`${base}/node/v1/agent.mjs`)).status).toBe(401);
    expect((await fetch(`${base}/node/v1/agent.mjs`, { headers: { Authorization: 'Bearer hubn_nope' } })).status).toBe(401);
    const a = await fetch(`${base}/node/v1/agent.mjs`, { headers: { Authorization: `Bearer ${token}` } });
    expect(a.status).toBe(200);
    const code = Buffer.from(await a.arrayBuffer());
    expect(a.headers.get('x-hub-agent-version')).toBe(agentVersion(code));
    expect(agent.version()).toBe(build.version);
    const hb = await fetch(`${base}/node/v1/heartbeat`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capabilities: { os: 'darwin', arch: 'arm64', slots: 2, sandbox: 'seatbelt', tools: {}, version: 'old' }, plan: [], running: [] }),
    });
    expect(await hb.json()).toMatchObject({ agentVersion: build.version, wantTools: ['git'] });
    expect((await fetch(`${base}/node/v1/lease`)).status).toBe(405); // other routes stay POST-only
  });

  it('a failed build answers 503 and is retried on the next request', async () => {
    let calls = 0;
    const agent = lazyAgentBuild(async () => { calls += 1; if (calls === 1) throw new Error('boom'); return build; });
    const { base, token } = await serve(agent);
    const get = () => fetch(`${base}/node/v1/agent.mjs`, { headers: { Authorization: `Bearer ${token}` } });
    expect((await get()).status).toBe(503);
    expect((await get()).status).toBe(200);
  });

  it('self-update replaces the bundle only with bytes that hash to the wanted version', async () => {
    const { base, token } = await serve();
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'upd-')), 'hub-node.mjs');
    writeFileSync(file, 'old');
    expect(await selfUpdate({ coordinator: base, token, file, want: '0123456789abcdef' })).toMatchObject({ ok: false });
    expect(readFileSync(file, 'utf8')).toBe('old');
    expect(await selfUpdate({ coordinator: base, token: 'hubn_nope', file, want: build.version })).toEqual({ ok: false, reason: 'download failed (401)' });
    expect(await selfUpdate({ coordinator: base, token, file, want: build.version })).toEqual({ ok: true });
    expect(agentVersion(readFileSync(file))).toBe(build.version);
  });

  it('the installer is valid POSIX sh; the node URL defaults to http://host:port', () => {
    expect(nodeApiUrl({ host: '127.0.0.1', port: 4410 })).toBe('http://127.0.0.1:4410');
    expect(nodeApiUrl({ host: '::1', port: 4410 })).toBe('http://[::1]:4410');
    expect(nodeApiUrl({ host: '127.0.0.1', port: 4410, url: 'https://pc.ts.net:4410' })).toBe('https://pc.ts.net:4410');
    expect(installScript("http://x'y")).toContain("URL='http://x'\\''y'");
    const sh = spawnSync('sh', ['-n'], { input: installScript('https://pc.example.ts.net:4410'), encoding: 'utf8' });
    if (sh.error) return; // no sh on this machine
    expect(sh.status, sh.stderr).toBe(0);
  });
});
