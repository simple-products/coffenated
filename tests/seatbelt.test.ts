import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createExec, type Exec } from '../src/exec.js';
import { runChecks } from '../src/reporter/checks.js';
import { checksProfile, SANDBOX_EXEC, sandboxed, sandboxEnv, type SandboxPolicy } from '../src/workers/seatbelt.js';

/** macOS-only behaviour (Seatbelt, launchd, POSIX signals and modes). */
const NOT_MAC = process.platform !== 'darwin';

/** A policy whose hub dir and data dir are fresh temp dirs; the worktree is `<data>/worktrees/a`. */
function tempPolicy(prefix: string, dashboardPort = 0): SandboxPolicy {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  const dataDir = path.join(base, 'data');
  const writableRoot = path.join(dataDir, 'worktrees', 'a');
  mkdirSync(writableRoot, { recursive: true });
  mkdirSync(path.join(base, 'hub'));
  return { writableRoot, hubDir: path.join(base, 'hub'), dataDir, dashboardPort };
}

describe('seatbelt profile and env', () => {
  it.skipIf(NOT_MAC)('denies network and writes except the worktree, temp dirs and /dev/null|tty', () => {
    const pol = tempPolicy('sb-');
    const root = pol.writableRoot;
    const p = checksProfile(pol);
    expect(p.startsWith('(version 1) (allow default) (deny network*)')).toBe(true);
    expect(p).toContain('(allow network* (remote ip "localhost:*"))');
    expect(p).toContain('(deny file-write*)');
    expect(p).toContain(
      '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.coreservices.appleevents"))');
    expect(p).toContain('(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/osascript"))');
    expect(p).toContain(`(subpath "${realpathSync(root)}")`);
    expect(p).toContain(`(subpath "${realpathSync(os.tmpdir())}")`);
    expect(p).toContain('(literal "/dev/null") (literal "/dev/tty"))');
  });

  it.skipIf(NOT_MAC)('denies reading hub/.env and the data dir except the worktree, and the dashboard port after the localhost allow', () => {
    const pol = tempPolicy('sb-rd-', 4400);
    const p = checksProfile(pol);
    expect(p).toContain(
      `(deny file-read-data (literal "${path.join(pol.hubDir, '.env')}") (subpath "${pol.dataDir}"))`);
    expect(p).toContain(`(allow file-read-data (subpath "${pol.writableRoot}") (subpath "${path.join(pol.dataDir, 'depcache')}"))`);
    expect(p).not.toContain('(allow file-read-data (subpath "' + pol.dataDir + '"))');
    expect(p.indexOf('(allow file-read-data')).toBeGreaterThan(p.indexOf('(deny file-read-data'));
    const deny = '(deny network-outbound (remote ip "*:4400"))';
    expect(p).toContain(deny);
    expect(p.indexOf(deny)).toBeGreaterThan(p.indexOf('(allow network* (local ip "localhost:*"))'));
    expect(checksProfile({ ...pol, dashboardPort: 0 })).not.toContain('deny network-outbound');
  });

  it.skipIf(NOT_MAC)('lets code bind (not connect to) Unix sockets under the temp dir only, after the network deny', () => {
    const p = checksProfile(tempPolicy('sb-unix-'));
    const rule = `(allow network-bind network-inbound (local unix-socket (subpath "${realpathSync(os.tmpdir())}")))`;
    expect(p).toContain(rule);
    expect(p.indexOf(rule)).toBeGreaterThan(p.indexOf('(deny network*)'));
    expect(p).not.toMatch(/network-outbound \(remote unix-socket/);
  });

  it.skipIf(NOT_MAC)('escapes quotes and backslashes in paths', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'sb "q\\'));
    expect(checksProfile({ ...tempPolicy('sb-'), writableRoot: root })).toContain(`(subpath "${realpathSync(root).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}")`);
  });

  it('drops ssh-agent and askpass variables', () => {
    const before = { ...process.env };
    Object.assign(process.env, { SSH_AUTH_SOCK: '/x', GIT_ASKPASS: 'a', SSH_ASKPASS: 'b' });
    try {
      const env = sandboxEnv('npx', { CI: '1' });
      expect(env.SSH_AUTH_SOCK).toBeUndefined();
      expect(env.GIT_ASKPASS).toBeUndefined();
      expect(env.SSH_ASKPASS).toBeUndefined();
      expect(env.CI).toBe('1');
    } finally {
      for (const k of ['SSH_AUTH_SOCK', 'GIT_ASKPASS', 'SSH_ASKPASS']) {
        if (before[k] === undefined) delete process.env[k];
        else process.env[k] = before[k];
      }
    }
  });

  it.skipIf(NOT_MAC)('runChecks with a sandbox wraps every check; without one it does not', async () => {
    const calls: { cmd: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
    const exec: Exec = async (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts.env });
      return { code: 0, stdout: '[]', stderr: '', timedOut: false };
    };
    const pol = tempPolicy('sb-checks-');
    const root = pol.writableRoot;
    await runChecks(root, exec, { sandbox: pol, smoke: true });
    expect(calls).toHaveLength(8);
    for (const c of calls) {
      expect(c.cmd).toBe(SANDBOX_EXEC);
      expect(c.args.slice(0, 1)).toEqual(['-p']);
      expect(c.args[2]).toBe(c.args[3]?.endsWith('frontendSmoke.ts') ? 'node' : 'npx');
    }
    calls.length = 0;
    await runChecks(root, exec, { smoke: true });
    expect(calls.every((c) => c.cmd === (c.args[0]?.endsWith('frontendSmoke.ts') ? 'node' : 'npx'))).toBe(true);
  });
});

describe.skipIf(!existsSync(SANDBOX_EXEC))('seatbelt, real (macOS)', () => {
  const runIn = async (root: string, cmd: string, args: string[]) => {
    const c = sandboxed(cmd, args, { ...tempPolicy('sb-pol-'), writableRoot: root });
    return createExec()(c.cmd, c.args, { cwd: root, timeoutMs: 30_000, env: sandboxEnv(cmd) });
  };

  it('blocks osascript and open, also a copy of open (LaunchServices lookup denied)', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sb-ipc-')));
    const osa = await runIn(root, '/usr/bin/osascript', ['-e', 'return 1+1']);
    expect(osa.code).not.toBe(0);
    expect(osa.stdout.trim()).not.toBe('2');
    expect((await runIn(root, '/usr/bin/open', ['-g', '-R', '/'])).code).not.toBe(0);
    const copy = path.join(root, 'open-copy');
    copyFileSync('/usr/bin/open', copy);
    expect((await runIn(root, copy, ['-g', '-R', '/'])).code).not.toBe(0);
  });

  it('blocks network and writes outside the worktree, allows writes inside it', async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'sb-real-')));
    const home = path.join(os.homedir(), `hub-seatbelt-test-${process.pid}`);
    const script = `
      const fs = require('fs');
      const out = {};
      for (const [k, p] of [['home', ${JSON.stringify(home)}], ['inside', ${JSON.stringify(path.join(root, 'inside.txt'))}]]) {
        try { fs.writeFileSync(p, 'x'); out[k] = 'wrote'; } catch (e) { out[k] = e.code; }
      }
      fetch('https://example.com').then(() => { out.net = 'open'; }, () => { out.net = 'blocked'; })
        .finally(() => console.log(JSON.stringify(out)));
    `;
    const c = sandboxed(process.execPath, ['-e', script], { ...tempPolicy('sb-pol-'), writableRoot: root });
    try {
      const r = await createExec()(c.cmd, c.args, { cwd: root, timeoutMs: 30_000, env: sandboxEnv('node') });
      expect(JSON.parse(r.stdout.trim())).toEqual({ home: 'EPERM', inside: 'wrote', net: 'blocked' });
      expect(existsSync(home)).toBe(false);
    } finally {
      rmSync(home, { force: true });
    }
  });

  it('cannot read hub/.env, hub.db or another card\'s worktree; can read its own worktree', async () => {
    const pol = tempPolicy('sb-read-');
    const files: Record<string, string> = {
      env: path.join(pol.hubDir, '.env'),
      db: path.join(pol.dataDir, 'hub.db'),
      other: path.join(pol.dataDir, 'worktrees', 'b', 'f.txt'),
      own: path.join(pol.writableRoot, 'f.txt'),
    };
    mkdirSync(path.dirname(files.other as string), { recursive: true });
    for (const f of Object.values(files)) writeFileSync(f, 'HUB_DASHBOARD_TOKEN=x');
    const script = `
      const fs = require('fs');
      const out = {};
      for (const [k, p] of Object.entries(${JSON.stringify(files)})) {
        try { fs.readFileSync(p, 'utf8'); out[k] = 'read'; } catch (e) { out[k] = e.code; }
      }
      console.log(JSON.stringify(out));
    `;
    const c = sandboxed(process.execPath, ['-e', script], pol);
    const r = await createExec()(c.cmd, c.args, { cwd: pol.writableRoot, timeoutMs: 30_000, env: sandboxEnv('node') });
    expect(JSON.parse(r.stdout.trim())).toEqual({ env: 'EPERM', db: 'EPERM', other: 'EPERM', own: 'read' });
  });

  it('can listen on its own Unix socket under the temp dir, not in the worktree', async () => {
    // Worker worktrees live in the hub data dir, outside the temp dir (which the socket rule allows): so here too.
    const base = realpathSync(mkdtempSync(path.join(process.cwd(), '.sb-sock-')));
    const writableRoot = path.join(base, 'data', 'worktrees', 'a');
    mkdirSync(writableRoot, { recursive: true });
    mkdirSync(path.join(base, 'hub'));
    const pol: SandboxPolicy = { writableRoot, hubDir: path.join(base, 'hub'), dataDir: path.join(base, 'data'), dashboardPort: 0 };
    const script = `
      const net = require('net'); const path = require('path'); const fs = require('fs'); const os = require('os');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's-'));
      const tryl = (p) => new Promise((r) => {
        const s = net.createServer(); s.on('error', (e) => r(e.code)); s.listen(p, () => { s.close(); r('ok'); });
      });
      (async () => {
        const out = [await tryl(path.join(tmp, 'S')), await tryl(path.join(process.cwd(), 'S'))];
        fs.rmSync(tmp, { recursive: true, force: true });
        console.log(JSON.stringify(out));
      })();
    `;
    const c = sandboxed(process.execPath, ['-e', script], pol);
    try {
      const r = await createExec()(c.cmd, c.args, { cwd: pol.writableRoot, timeoutMs: 30_000, env: sandboxEnv('node') });
      expect(JSON.parse(r.stdout.trim())).toEqual(['ok', 'EPERM']);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('cannot connect to the dashboard port on localhost; another localhost port still works', async () => {
    const servers: net.Server[] = [];
    const listen = (port: number, host: string): Promise<number> => new Promise((resolve, reject) => {
      const s = net.createServer((sock) => sock.end());
      servers.push(s);
      s.once('error', reject);
      s.listen(port, host, () => resolve((s.address() as net.AddressInfo).port));
    });
    try {
      const dash = await listen(0, '127.0.0.1');
      const other = await listen(0, '127.0.0.1');
      const v6 = await listen(dash, '::1').then(() => true, () => false);
      const targets: [string, number][] = [['127.0.0.1', dash], ['localhost', dash], ['127.0.0.1', other]];
      targets.push(['::ffff:127.0.0.1', dash]);
      if (v6) targets.push(['::1', dash]);
      const script = `
        const net = require('net');
        const tryc = (h, p) => new Promise((r) => {
          const s = net.connect(p, h); s.on('connect', () => { s.destroy(); r('ok'); }); s.on('error', (e) => r(e.code));
        });
        (async () => {
          const out = [];
          for (const [h, p] of ${JSON.stringify(targets)}) out.push(await tryc(h, p));
          console.log(JSON.stringify(out));
        })();
      `;
      const pol = tempPolicy('sb-net-', dash);
      const c = sandboxed(process.execPath, ['-e', script], pol);
      const r = await createExec()(c.cmd, c.args, { cwd: pol.writableRoot, timeoutMs: 30_000, env: sandboxEnv('node') });
      const out = JSON.parse(r.stdout.trim()) as string[];
      expect(out[2]).toBe('ok');
      for (const i of [0, 1, 3, ...(v6 ? [4] : [])]) expect(out[i]).toBe('EPERM');
    } finally {
      for (const s of servers) s.close();
    }
  });
});
