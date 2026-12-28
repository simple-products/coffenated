import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import path from 'node:path';

/** POSIX-only behaviour (signals, file modes). */
const IS_WIN = process.platform === 'win32';

const ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = `
import { signalPromise } from './src/dashboard/command.ts';
await signalPromise();
console.log('stopped');
`;

describe('signalPromise', () => {
  it.skipIf(IS_WIN)('keeps an otherwise idle process alive until SIGTERM', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', SCRIPT], { cwd: ROOT });
    let out = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    const early = await Promise.race([exited.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), 3000))]);
    expect(early).toBe(false);
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(out).toContain('stopped');
  }, 15000);
});
