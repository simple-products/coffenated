import { spawn } from 'node:child_process';

/**
 * Holds `caffeinate -i -s` (no idle sleep; no system sleep on power) while the worker has cards, released when it
 * goes idle. Closing the lid on battery still sleeps the Mac: macOS does not let an app prevent that.
 * `-w` ties it to this process, so a killed hub never leaves the Mac held awake. No-op off macOS.
 */
export function caffeinate(): () => void {
  if (process.platform !== 'darwin') return () => undefined;
  try {
    const child = spawn('/usr/bin/caffeinate', ['-i', '-s', '-w', String(process.pid)], { stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
    return () => { child.kill(); };
  } catch {
    return () => undefined;
  }
}
