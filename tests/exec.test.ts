import { describe, expect, it } from 'vitest';
import { createExec, isShuttingDown, killAllChildren, resetShuttingDown } from '../src/exec.js';

/** POSIX-only behaviour (signals, file modes). */
const IS_WIN = process.platform === 'win32';

describe('createExec', () => {
  it('captures stdout and exit code', async () => {
    const r = await createExec()('node', ['-e', "process.stdout.write('hi')"], { cwd: process.cwd(), timeoutMs: 10_000 });
    expect(r).toMatchObject({ code: 0, stdout: 'hi', timedOut: false });
  });

  it.skipIf(IS_WIN)('records the signal that ended the child', async () => {
    const r = await createExec()('node', ['-e', "process.kill(process.pid, 'SIGKILL')"], { cwd: process.cwd(), timeoutMs: 10_000 });
    expect(r).toMatchObject({ code: null, signal: 'SIGKILL', timedOut: false });
    const ok = await createExec()('node', ['-e', 'process.exit(3)'], { cwd: process.cwd(), timeoutMs: 10_000 });
    expect(ok).toMatchObject({ code: 3, signal: null });
  });

  it('kills on timeout', async () => {
    const r = await createExec()('node', ['-e', 'setInterval(()=>{},1000)'], { cwd: process.cwd(), timeoutMs: 200 });
    expect(r.timedOut).toBe(true);
  });

  it('kills the whole process group when a grandchild holds stdout open', async () => {
    const grand =
      "require('child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'inherit' }); setInterval(()=>{},1000)";
    const t0 = Date.now();
    const r = await createExec()('node', ['-e', grand], { cwd: process.cwd(), timeoutMs: 200 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(4_000);
  });

  it.skipIf(IS_WIN)('escalates to SIGKILL when the child ignores SIGTERM', async () => {
    const stubborn = "process.on('SIGTERM', () => {}); setInterval(()=>{},1000)";
    const t0 = Date.now();
    const r = await createExec()('node', ['-e', stubborn], { cwd: process.cwd(), timeoutMs: 200 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(5_000);
    expect(Date.now() - t0).toBeLessThan(9_000);
  }, 15_000);

  it('killAllChildren stops a running child and its process group', async () => {
    const p = createExec()('node', ['-e', 'setInterval(()=>{},1000)'], { cwd: process.cwd(), timeoutMs: 30_000 });
    await new Promise((r) => setTimeout(r, 300));
    const t0 = Date.now();
    killAllChildren('SIGTERM');
    const r = await p;
    expect(r.timedOut).toBe(false);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(() => killAllChildren('SIGTERM')).not.toThrow();
    expect(isShuttingDown()).toBe(true);
    resetShuttingDown();
  });
});
