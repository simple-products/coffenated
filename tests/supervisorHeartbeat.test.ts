import { describe, expect, it } from 'vitest';
import { heartbeatText, SUPERVISOR_HELP } from '../dashboard/public/assets/supervisor.js';
import { SUPERVISOR_STALE_MS, supervisorHeartbeat } from '../src/supervisor/alerts.js';

const NOW = Date.parse('2026-12-02T10:00:00.000Z');
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

describe('supervisorHeartbeat', () => {
  it('is never before the first run or on an unreadable time', () => {
    expect(supervisorHeartbeat(null, NOW)).toBe('never');
    expect(supervisorHeartbeat('garbage', NOW)).toBe('never');
  });
  it('is ok up to 15 min (three missed 5-min runs) and stale after', () => {
    expect(SUPERVISOR_STALE_MS).toBe(15 * 60_000);
    expect(supervisorHeartbeat(ago(4 * 60_000), NOW)).toBe('ok');
    expect(supervisorHeartbeat(ago(SUPERVISOR_STALE_MS), NOW)).toBe('ok');
    expect(supervisorHeartbeat(ago(SUPERVISOR_STALE_MS + 1000), NOW)).toBe('stale');
  });
});

describe('dashboard heartbeat line', () => {
  it('says when the supervisor last checked', () => {
    expect(heartbeatText({ checkedAt: ago(3 * 60_000), heartbeat: 'ok' }, NOW)).toBe('Supervisor checked 3 min ago');
  });
  it('tells the owner how to install a supervisor that never ran or stopped', () => {
    expect(heartbeatText({ checkedAt: null, heartbeat: 'never' }, NOW))
      .toBe('Supervisor not installed (optional; it watches the hub and restarts it). Install it with: hub setup supervisor');
    expect(heartbeatText({ checkedAt: ago(2 * 3_600_000), heartbeat: 'stale' }, NOW))
      .toBe('Supervisor not running: last check 2 h ago. Reinstall it with: hub setup supervisor');
  });
  it('draws nothing without data', () => {
    expect(heartbeatText(null, NOW)).toBeNull();
  });
});

describe('dashboard help note', () => {
  it('explains checks, alerts, automatic fixes, the owner guard and the daily incident digest', () => {
    const text = SUPERVISOR_HELP.join('\n');
    expect(text).toContain('Every 5 minutes');
    expect(text).toContain('"resolved"');
    expect(text).toContain('retried (at most twice)');
    expect(text).toContain('never loosens a safety guard');
    expect(text).toContain('how long each took to detect and to fix');
  });
});
