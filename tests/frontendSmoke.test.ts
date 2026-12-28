import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createExec } from '../src/exec.js';
import { SANDBOX_EXEC, sandboxed, sandboxEnv } from '../src/workers/seatbelt.js';
import {
  APP_ORIGIN, chromePath, exceptionText, resolveStatic, runSmoke, staticResponse,
} from '../src/reporter/frontendSmoke.js';

const tmpRoots: string[] = [];
afterAll(() => { for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true }); });

/** A fake vite build: index.html with #root and one module script. */
function dist(script: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-smoke-dist-'));
  tmpRoots.push(dir);
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'index.html'),
    '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/index.js"></script></body></html>');
  fs.writeFileSync(path.join(dir, 'assets', 'index.js'), script);
  return dir;
}

describe('resolveStatic', () => {
  const root = dist('');
  it('serves files, falls back to index.html for client routes, 404s missing assets', () => {
    expect(resolveStatic(root, '/assets/index.js')).toBe(path.join(root, 'assets', 'index.js'));
    expect(resolveStatic(root, '/login?next=%2F')).toBe(path.join(root, 'index.html'));
    expect(resolveStatic(root, '/')).toBe(path.join(root, 'index.html'));
    expect(resolveStatic(root, '/assets/missing.js')).toBeNull();
  });
  it('never leaves the root', () => {
    expect(resolveStatic(root, '/../../etc/passwd')).not.toMatch(/passwd$/);
    expect(resolveStatic(root, '/%2e%2e/%2e%2e/etc/hosts')).not.toMatch(/hosts$/);
    expect(resolveStatic(root, '/%E0%A4%A')).toBeNull();
  });
});

describe('staticResponse', () => {
  const root = dist('console.log(1);');
  const body = (r: { params: Record<string, unknown> }): string => Buffer.from(String(r.params.body), 'base64').toString();

  it('serves the build on the app origin with the SPA fallback', () => {
    const page = staticResponse(root, `${APP_ORIGIN}/login`);
    expect(page.method).toBe('Fetch.fulfillRequest');
    expect(page.params.responseCode).toBe(200);
    expect(body(page)).toContain('<div id="root">');
    const js = staticResponse(root, `${APP_ORIGIN}/assets/index.js`);
    expect(js.params.responseHeaders).toEqual([{ name: 'Content-Type', value: 'text/javascript; charset=utf-8' }]);
    expect(body(js)).toBe('console.log(1);');
    expect(staticResponse(root, `${APP_ORIGIN}/assets/nope.js`).params.responseCode).toBe(404);
  });

  it('refuses every other origin (no backend, no network)', () => {
    for (const url of ['http://localhost:3001/api/v1/auth/refresh', 'https://tile.openstreetmap.org/1/1/1.png']) {
      expect(staticResponse(root, url)).toEqual({ method: 'Fetch.failRequest', params: { errorReason: 'ConnectionRefused' } });
    }
  });
});

describe('chromePath', () => {
  it("uses the system Chrome (Playwright's 'chrome' channel), overridable", () => {
    expect(chromePath({}, 'darwin')).toBe('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    expect(chromePath({}, 'linux')).toBe('/opt/google/chrome/chrome');
    expect(chromePath({ HUB_CHROME_PATH: '/x/chrome' }, 'darwin')).toBe('/x/chrome');
  });
});

describe('exceptionText', () => {
  it('prefers the exception description, else its value, else the text', () => {
    expect(exceptionText({ exceptionDetails: { text: 'Uncaught', exception: { description: 'ReferenceError: global is not defined\n    at x' } } }))
      .toBe('ReferenceError: global is not defined\n    at x');
    expect(exceptionText({ exceptionDetails: { text: 'Uncaught', exception: { value: 'boom' } } })).toBe('boom');
    expect(exceptionText({ exceptionDetails: { text: 'Uncaught (in promise)' } })).toBe('Uncaught (in promise)');
    expect(exceptionText(undefined)).toBe('unknown error');
  });
});

describe('runSmoke', () => {
  it('is an error (not a pass) without a build', async () => {
    const out = await runSmoke(path.join(os.tmpdir(), 'hub-smoke-missing-dist'));
    expect(out.status).toBe('error');
    expect(out.problems[0]).toContain('no build');
  });

  it('is an error when Chrome cannot start', async () => {
    const out = await runSmoke(dist(''), { chrome: '/nonexistent/chrome' });
    expect(out.status).toBe('error');
    expect(out.problems[0]).toContain('could not start Chrome');
  });

  const chrome = chromePath();
  describe.skipIf(!fs.existsSync(chrome))('in headless system Chrome', () => {
    const opts = { renderMs: 1500 };

    it('passes when /login renders into #root', async () => {
      const out = await runSmoke(dist("document.getElementById('root').innerHTML = '<form>Sign in</form>';"), opts);
      expect(out).toEqual({ status: 'pass', problems: [] });
    }, 60_000);

    it("fails on a page error such as 'global is not defined'", async () => {
      const out = await runSmoke(dist("global.Buffer = 1; document.getElementById('root').innerHTML = '<p>x</p>';"), opts);
      expect(out.status).toBe('fail');
      expect(out.problems.join('\n')).toMatch(/pageerror: ReferenceError: global is not defined/);
      expect(out.problems.join('\n')).toMatch(/#root is blank/);
    }, 60_000);

    it('fails on a blank #root even without an error', async () => {
      const out = await runSmoke(dist('console.log("nothing rendered");'), opts);
      expect(out).toEqual({ status: 'fail', problems: ['#root is blank (nothing rendered)'] });
    }, 60_000);

    // Headless Chrome is killed on start inside the Seatbelt profile (2026-11-08), so frontend-smoke is off
    // (SMOKE_BY_DEFAULT). Unskip together with turning it on.
    it.skip('runs inside the worker check sandbox (exit 1 + SMOKE line on a page error)', async () => {
      const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-smoke-sb-')));
      tmpRoots.push(base);
      const root = path.join(base, 'data', 'worktrees', 'a');
      fs.mkdirSync(path.join(base, 'hub'), { recursive: true });
      fs.cpSync(dist('global.x = 1;'), path.join(root, 'frontend', 'dist'), { recursive: true });
      const script = fileURLToPath(new URL('../src/reporter/frontendSmoke.ts', import.meta.url));
      const c = sandboxed('node', [script, 'dist'], { writableRoot: root, hubDir: path.join(base, 'hub'), dataDir: path.join(base, 'data'), dashboardPort: 0 });
      const r = await createExec()(c.cmd, c.args, { cwd: path.join(root, 'frontend'), timeoutMs: 60_000, env: sandboxEnv('node') });
      expect(r.stdout).toContain('global is not defined');
      expect(r.code).toBe(1);
    }, 90_000);

    it('fails on an unhandled promise rejection', async () => {
      const out = await runSmoke(dist("document.getElementById('root').innerHTML = '<p>x</p>'; Promise.reject(new Error('late'));"), opts);
      expect(out.status).toBe('fail');
      expect(out.problems.join('\n')).toContain('late');
    }, 60_000);
  });
});
