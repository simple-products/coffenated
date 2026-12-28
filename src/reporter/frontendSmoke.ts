/**
 * frontend-smoke: serve a built frontend (frontend/dist), open /login in headless system Chrome and fail on any
 * uncaught page error or a blank #root. Catches what unit tests cannot, such as a bundle that throws at load
 * ("global is not defined"). No backend is needed.
 *
 *   node src/reporter/frontendSmoke.ts <distDir>
 *
 * Exit 0 pass, 1 fail (page errors or blank #root), 2 could not run (no dist, no Chrome, timeout). The last stdout
 * line is `SMOKE {"problems":[...]}`. Self-contained (node: imports only, erasable TypeScript) so plain `node` runs it
 * and the hub's check sandbox applies to it and to the Chrome it starts.
 *
 * No ports: Chrome is driven over the DevTools protocol on a pipe (`--remote-debugging-pipe`, as Playwright does),
 * and the static server is the protocol's Fetch domain: requests to APP_ORIGIN are answered from the dist folder
 * (client routes fall back to index.html); every other request is refused, as if no backend were running.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

export const SMOKE_ROUTE = '/login';
export const SMOKE_MARKER = 'SMOKE ';
/** The origin the build is served on (vite preview's default); never actually bound. */
export const APP_ORIGIN = 'http://127.0.0.1:4173';

/** Where Playwright's `channel: 'chrome'` finds the system Chrome; HUB_CHROME_PATH overrides. */
export function chromePath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.HUB_CHROME_PATH) return env.HUB_CHROME_PATH;
  if (platform === 'darwin') return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (platform === 'win32') return path.join(env.PROGRAMFILES ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe');
  return '/opt/google/chrome/chrome';
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.txt': 'text/plain; charset=utf-8',
};

/**
 * The file for a request path inside `root`: the file itself, or index.html for an extension-less path (client
 * routes such as /login). Null for a missing asset or a path that escapes `root`.
 */
export function resolveStatic(root: string, urlPath: string): string | null {
  let rel: string;
  try {
    rel = decodeURIComponent(urlPath.split('?')[0] ?? '/');
  } catch {
    return null;
  }
  const file = path.resolve(root, `.${path.posix.normalize(`/${rel}`)}`);
  if (file !== root && !file.startsWith(`${root}${path.sep}`)) return null;
  if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
  return path.extname(file) === '' ? path.join(root, 'index.html') : null;
}

/** The DevTools reply to a paused request: a file from `root` for APP_ORIGIN, a 404, or a refused connection. */
export function staticResponse(root: string, url: string): { method: string; params: Record<string, unknown> } {
  const u = new URL(url);
  if (u.origin !== APP_ORIGIN) return { method: 'Fetch.failRequest', params: { errorReason: 'ConnectionRefused' } };
  const file = resolveStatic(root, u.pathname);
  if (!file) return { method: 'Fetch.fulfillRequest', params: { responseCode: 404, body: '' } };
  const type = TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  return {
    method: 'Fetch.fulfillRequest',
    params: {
      responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: type }],
      body: fs.readFileSync(file).toString('base64'),
    },
  };
}

interface CdpMessage {
  id?: number;
  method?: string;
  sessionId?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

interface Cdp {
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>;
  onEvent: (fn: (m: CdpMessage) => void) => void;
}

/** DevTools protocol over Chrome's pipe: NUL-terminated JSON messages, written to fd 3 and read from fd 4. */
function pipeCdp(input: Writable, output: Readable): Cdp {
  const pending = new Map<number, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  const listeners: Array<(m: CdpMessage) => void> = [];
  let next = 0;
  let buf = '';
  // A Chrome that failed to start leaves a broken pipe: the exit/error handlers in launchChrome report it.
  input.on('error', () => undefined);
  output.on('error', () => undefined);
  output.on('data', (d: Buffer) => {
    buf += d.toString();
    let end = buf.indexOf('\0');
    while (end >= 0) {
      const m = JSON.parse(buf.slice(0, end)) as CdpMessage;
      buf = buf.slice(end + 1);
      end = buf.indexOf('\0');
      if (m.id === undefined) {
        for (const fn of listeners) fn(m);
        continue;
      }
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p?.reject(new Error(m.error.message ?? 'DevTools error'));
      else p?.resolve(m.result ?? {});
    }
  });
  output.on('close', () => {
    for (const p of pending.values()) p.reject(new Error('Chrome closed the DevTools pipe'));
    pending.clear();
  });
  return {
    send: (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      next += 1;
      pending.set(next, { resolve, reject });
      input.write(`${JSON.stringify({ id: next, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    }),
    onEvent: (fn) => { listeners.push(fn); },
  };
}

/** Headless Chrome on a DevTools pipe; its profile and temp files (singleton socket) stay inside `profile`. */
function launchChrome(chrome: string, profile: string): Promise<{ proc: ChildProcess; cdp: Cdp }> {
  const proc = spawn(chrome, [
    '--headless=new', '--remote-debugging-pipe', `--user-data-dir=${path.join(profile, 'u')}`, '--no-first-run',
    '--no-default-browser-check', '--disable-gpu', '--disable-extensions', '--disable-background-networking',
    '--disable-sync', '--disable-component-update', '--disable-crash-reporter', '--disable-breakpad',
    '--use-mock-keychain', '--password-store=basic', 'about:blank',
  ], {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    // Chrome's own temp dir on macOS (it ignores TMPDIR): keeps its singleton socket dir in our temp profile.
    env: { ...process.env, MAC_CHROMIUM_TMPDIR: profile },
  });
  let log = '';
  proc.stderr?.on('data', (d: Buffer) => { log = `${log}${d.toString()}`.slice(-2000); });
  const cdp = pipeCdp(proc.stdio[3] as Writable, proc.stdio[4] as Readable);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome did not answer in time: ${log.slice(-500)}`)), 30_000);
    proc.once('error', (e) => { clearTimeout(timer); reject(new Error(`could not start Chrome (${chrome}): ${e.message}`)); });
    proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited (${code}): ${log.slice(-500)}`)); });
    cdp.send('Browser.getVersion').then(() => { clearTimeout(timer); resolve({ proc, cdp }); }, () => undefined);
  });
}

/** The uncaught error text from a Runtime.exceptionThrown event (the same errors Playwright reports as pageerror). */
export function exceptionText(params: Record<string, unknown> | undefined): string {
  const d = (params?.exceptionDetails ?? {}) as { text?: string; exception?: { description?: string; value?: unknown } };
  const msg = d.exception?.description ?? (d.exception?.value !== undefined ? String(d.exception.value) : undefined);
  return (msg ?? d.text ?? 'unknown error').split('\n').slice(0, 3).join('\n');
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const ROOT_CHILDREN = "(() => { const r = document.getElementById('root'); return r ? r.childElementCount : -1; })()";

/** Open the route in a new tab and collect problems: page errors, a failed navigation, a missing or blank #root. */
async function inspectPage(cdp: Cdp, root: string, route: string, renderMs: number): Promise<string[]> {
  const problems: string[] = [];
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }) as { sessionId: string };
  let loaded = (): void => undefined;
  const load = new Promise<void>((r) => { loaded = r; });
  cdp.onEvent((m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Runtime.exceptionThrown') problems.push(`pageerror: ${exceptionText(m.params)}`);
    if (m.method === 'Page.loadEventFired') loaded();
    if (m.method === 'Fetch.requestPaused') {
      const p = m.params as { requestId: string; request: { url: string } };
      const reply = staticResponse(root, p.request.url);
      cdp.send(reply.method, { requestId: p.requestId, ...reply.params }, sessionId).catch(() => undefined);
    }
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  const nav = await cdp.send('Page.navigate', { url: `${APP_ORIGIN}${route}` }, sessionId);
  if (typeof nav.errorText === 'string' && nav.errorText) return [...problems, `navigation failed: ${nav.errorText}`];
  await Promise.race([load, sleep(renderMs)]);
  const children = async (): Promise<number> => {
    const r = await cdp.send('Runtime.evaluate', { expression: ROOT_CHILDREN, returnByValue: true }, sessionId);
    const v = (r.result as { value?: unknown } | undefined)?.value;
    return typeof v === 'number' ? v : -1;
  };
  // Lazy routes render a moment after load: poll until #root has content, then give late errors a moment.
  const until = Date.now() + renderMs;
  let n = await children();
  while (n <= 0 && Date.now() < until) {
    await sleep(200);
    n = await children();
  }
  await sleep(500);
  n = await children();
  if (n < 0) problems.push('no #root element in the page');
  else if (n === 0) problems.push('#root is blank (nothing rendered)');
  return problems;
}

/** Ask Chrome to quit (it then removes its singleton socket), killing it if it does not. */
async function stopChrome(proc: ChildProcess, cdp: Cdp | null): Promise<void> {
  proc.removeAllListeners('exit');
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise<void>((r) => proc.once('exit', () => r()));
  cdp?.send('Browser.close').catch(() => undefined);
  await Promise.race([exited, sleep(5000)]);
  if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
}

export interface SmokeOutcome {
  status: 'pass' | 'fail' | 'error';
  problems: string[];
}

/** Serve `distDir`, open SMOKE_ROUTE in headless Chrome and report what went wrong. */
export async function runSmoke(
  distDir: string, opts: { chrome?: string; route?: string; renderMs?: number } = {},
): Promise<SmokeOutcome> {
  const root = path.resolve(distDir);
  if (!fs.existsSync(path.join(root, 'index.html'))) {
    return { status: 'error', problems: [`no build at ${path.join(root, 'index.html')}`] };
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-smoke-'));
  let proc: ChildProcess | null = null;
  let cdp: Cdp | null = null;
  try {
    ({ proc, cdp } = await launchChrome(opts.chrome ?? chromePath(), profile));
    const problems = await inspectPage(cdp, root, opts.route ?? SMOKE_ROUTE, opts.renderMs ?? 8000);
    return { status: problems.length ? 'fail' : 'pass', problems };
  } catch (err) {
    return { status: 'error', problems: [err instanceof Error ? err.message : String(err)] };
  } finally {
    if (proc) await stopChrome(proc, cdp);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

const EXIT = { pass: 0, fail: 1, error: 2 } as const;

async function main(): Promise<number> {
  const dist = process.argv[2];
  if (!dist) {
    console.error('usage: node frontendSmoke.ts <distDir>');
    return EXIT.error;
  }
  const out = await runSmoke(dist);
  for (const p of out.problems) console.log(`- ${p}`);
  console.log(`frontend-smoke ${out.status} (${SMOKE_ROUTE})`);
  console.log(`${SMOKE_MARKER}${JSON.stringify({ problems: out.problems })}`);
  return EXIT[out.status];
}

/** Set (true) only inside the worker-node agent bundle (src/nodes/bundle.ts), where every module shares one file URL. */
declare const __HUB_NODE_BUNDLE__: boolean;

if (typeof __HUB_NODE_BUNDLE__ === 'undefined' && process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then((code) => { process.exit(code); }, (err: unknown) => {
    console.error(String(err));
    process.exit(EXIT.error);
  });
}
