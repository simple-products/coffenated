import { execFileSync } from 'node:child_process';

/** The process that owns a `running` run or invocation: its pid and start time (pids get reused). */
export interface ProcessOwner {
  pid: number;
  startedAt: string;
}

const SELF: ProcessOwner = {
  pid: process.pid,
  startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
};

/** This process, as recorded on the runs and invocations it creates. */
export function currentOwner(): ProcessOwner {
  return SELF;
}

/** A process with the owner's pid that started more than this after the owner did is another process. */
const START_SLACK_MS = 10_000;

/** Seconds since start from `ps -o etime=` (`[[dd-]hh:]mm:ss`), or null. */
export function parseEtime(text: string): number | null {
  const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(text);
  if (!m) return null;
  const [, d, h, min, s] = m;
  return Number(d ?? 0) * 86_400 + Number(h ?? 0) * 3_600 + Number(min) * 60 + Number(s);
}

function elapsedSeconds(pid: number): number | null {
  try {
    if (process.platform === 'win32') {
      // No ps: the process's StartTime from PowerShell, as whole seconds since start.
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `[int][math]::Floor(((Get-Date) - (Get-Process -Id ${String(Math.trunc(pid))} -ErrorAction Stop).StartTime).TotalSeconds)`],
      { encoding: 'utf8', timeout: 15_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return /^\d+$/.test(out) ? Number(out) : null;
    }
    return parseEtime(execFileSync('ps', ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 }));
  } catch {
    return null;
  }
}

/**
 * False only when the owner is surely gone: no process has its pid, or the one that has it started later (a reused
 * pid). Anything uncertain (no permission to signal it, ps unavailable) counts as alive.
 */
export function ownerAlive(o: ProcessOwner, nowMs: number = Date.now(), elapsed = elapsedSeconds): boolean {
  if (o.pid === SELF.pid) return o.startedAt === SELF.startedAt;
  try {
    process.kill(o.pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
  }
  const secs = elapsed(o.pid);
  const recorded = Date.parse(o.startedAt);
  if (secs === null || !Number.isFinite(recorded)) return true;
  return nowMs - secs * 1000 <= recorded + START_SLACK_MS;
}
