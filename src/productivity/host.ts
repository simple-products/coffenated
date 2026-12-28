import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import type { ProductivityWrites } from './store.js';

const SAMPLE_EVERY_MS = 60_000;
const KEEP_DAYS = 90;

/** Swap in use, in MB: `vm.swapusage` on macOS, /proc/meminfo on Linux, 0 where unknown. */
export function readSwapUsedMb(): number {
  try {
    if (process.platform === 'darwin') {
      const out = execFileSync('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], { encoding: 'utf8', timeout: 2000 });
      const m = /used = ([\d.]+)([MGK])/.exec(out);
      if (!m) return 0;
      const n = Number(m[1]);
      return Math.round(m[2] === 'G' ? n * 1024 : m[2] === 'K' ? n / 1024 : n);
    }
    const info = readFileSync('/proc/meminfo', 'utf8');
    const kb = (key: string): number => Number(new RegExp(`${key}:\\s+(\\d+)`).exec(info)?.[1] ?? 0);
    return Math.round((kb('SwapTotal') - kb('SwapFree')) / 1024);
  } catch {
    return 0;
  }
}

export interface HostSampler {
  stop(): void;
}

/** One sample a minute (load, free memory, swap, cards running); old samples are pruned. Timer is unref'd. */
export function startHostSampler(
  writes: Pick<ProductivityWrites, 'sampleHost' | 'pruneHostSamples'>, running: () => number, nodeId = 'local',
): HostSampler {
  const take = (): void => {
    const at = new Date();
    writes.sampleHost({
      at: at.toISOString().slice(0, 16) + ':00.000Z', nodeId, load1: Math.round((os.loadavg()[0] ?? 0) * 100) / 100,
      memFreeMb: Math.round(os.freemem() / 1_048_576), swapUsedMb: readSwapUsedMb(), running: running(),
    });
    writes.pruneHostSamples(new Date(at.getTime() - KEEP_DAYS * 86_400_000).toISOString());
  };
  take();
  const timer = setInterval(take, SAMPLE_EVERY_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
