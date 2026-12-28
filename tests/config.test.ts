import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertNotInTempDir, ConfigError, loadConfig } from '../src/config.js';
import { countedTokens } from '../src/types.js';

function writeCfg(obj: unknown): string {
  const f = path.join(mkdtempSync(path.join(tmpdir(), 'hubcfg-')), 'hub.config.json');
  writeFileSync(f, JSON.stringify(obj));
  return f;
}

describe('temp dir refusal', () => {
  const withoutVitest = (fn: () => void): void => {
    const saved = process.env.VITEST;
    delete process.env.VITEST;
    try {
      fn();
    } finally {
      process.env.VITEST = saved;
    }
  };

  it('refuses an observed clone or data dir under a temp dir outside vitest', () => {
    withoutVitest(() => {
      expect(() => loadConfig(writeCfg({ observedRepoPath: path.join(tmpdir(), 'obs'), dataDir: '/Users/x/data' })))
        .toThrow(/observedRepoPath .* temp directory/);
      if (process.platform === 'darwin') {
        expect(() => loadConfig(writeCfg({ observedRepoPath: '/Users/x/obs', dataDir: '/private/tmp/hub-data' })))
          .toThrow(ConfigError);
        expect(() => loadConfig(writeCfg({ observedRepoPath: '/Users/x/obs', dataDir: '/tmp/hub-data' })))
          .toThrow(/dataDir/);
      }
      expect(loadConfig(writeCfg({ observedRepoPath: '/Users/x/obs', dataDir: '/Users/x/data' })).dataDir).toBe(path.resolve('/Users/x/data'));
    });
  });

  it.skipIf(!existsSync('/PRIVATE/TMP'))('refuses a case-variant temp path (APFS is case-insensitive)', () => {
    withoutVitest(() => {
      expect(() => loadConfig(writeCfg({ observedRepoPath: '/Users/x/obs', dataDir: '/PRIVATE/TMP/hub-data' })))
        .toThrow(/dataDir .* temp directory/);
      const upperTmp = realpathSync(tmpdir()).toUpperCase();
      expect(() => assertNotInTempDir(path.join(upperTmp, 'obs'), 'observedRepoPath')).toThrow(ConfigError);
    });
  });

  it('allows temp dirs under vitest', () => {
    expect(process.env.VITEST).toBeTruthy();
    expect(() => assertNotInTempDir(path.join(tmpdir(), 'x'), 'dataDir')).not.toThrow();
  });
});

describe('loadConfig', () => {
  it('loads defaults', () => {
    const c = loadConfig(writeCfg({ observedRepoPath: '/r' }));
    expect(c.observedBranch).toBe('main');
    expect(c.observedRemote).toBeNull();
    expect(c.contextFiles).toEqual(['CLAUDE.md']);
    expect(c.budgets.smoke.maxTokensPerAgent).toBe(50000);
    expect(c.budgets.full.timeoutMs).toBe(3_600_000);
    expect(c.workerSlots).toBe(1);
  });

  it('reads workerSlots (1 to 4)', () => {
    expect(loadConfig(writeCfg({ observedRepoPath: '/r', workerSlots: 2 })).workerSlots).toBe(2);
    expect(() => loadConfig(writeCfg({ observedRepoPath: '/r', workerSlots: 0 }))).toThrow();
    expect(() => loadConfig(writeCfg({ observedRepoPath: '/r', workerSlots: 9 }))).toThrow();
  });

  it('claudeBin per platform', () => {
    const f = writeCfg({ observedRepoPath: '/r' });
    expect(loadConfig(f, 'win32').claudeBin).toBe('claude.exe');
    expect(loadConfig(f, 'darwin').claudeBin).toBe('claude');
  });

  it('resolves relative paths', () => {
    const f = writeCfg({ observedRepoPath: '..' });
    expect(loadConfig(f).observedRepoPath).toBe(path.resolve(path.dirname(f), '..'));
  });

  it('caps timeoutMs at the setTimeout maximum (2147483647)', () => {
    const f = (timeoutMs: number): string => writeCfg({ observedRepoPath: '/r', budgets: { smoke: { timeoutMs } } });
    expect(loadConfig(f(2_147_483_647)).budgets.smoke.timeoutMs).toBe(2_147_483_647);
    expect(() => loadConfig(f(2_147_483_648))).toThrow(/budgets\.smoke\.timeoutMs/);
  });

  it('rejects bad budget', () => {
    const f = writeCfg({
      observedRepoPath: '/r',
      budgets: { smoke: { maxTokensPerAgent: -1 } },
    });
    expect(() => loadConfig(f)).toThrow(ConfigError);
    expect(() => loadConfig(f)).toThrow(/budgets\.smoke\.maxTokensPerAgent/);
  });
});

describe('observedRemote', () => {
  it('passes through when set', () => {
    const c = loadConfig(writeCfg({ observedRepoPath: '/r', observedRemote: 'git@x:y.git' }));
    expect(c.observedRemote).toBe('git@x:y.git');
  });
});

describe('release config', () => {
  it('defaults minDaysBetween to 7 and rejects out-of-range values', () => {
    expect(loadConfig(writeCfg({ observedRepoPath: '/r' })).release).toEqual({ minDaysBetween: 7 });
    expect(loadConfig(writeCfg({ observedRepoPath: '/r', release: { minDaysBetween: 0 } })).release.minDaysBetween).toBe(0);
    expect(() => loadConfig(writeCfg({ observedRepoPath: '/r', release: { minDaysBetween: -1 } }))).toThrow(ConfigError);
    expect(() => loadConfig(writeCfg({ observedRepoPath: '/r', release: { minDaysBetween: 366 } }))).toThrow(ConfigError);
  });
});

describe('countedTokens', () => {
  it('excludes cacheRead', () => {
    expect(countedTokens({ input: 2, output: 4, cacheCreation: 3129, cacheRead: 17443 })).toBe(3135);
  });
});

describe('dashboard host', () => {
  const host = (h: string): string => writeCfg({ observedRepoPath: '/r', dashboard: { host: h } });

  it('defaults to 127.0.0.1', () => {
    expect(loadConfig(writeCfg({ observedRepoPath: '/r' })).dashboard).toEqual({ host: '127.0.0.1', port: 4400, remoteOrigin: null });
  });

  it('accepts loopback hosts', () => {
    for (const h of ['127.0.0.1', '::1', 'localhost']) expect(loadConfig(host(h)).dashboard.host).toBe(h);
  });

  it('rejects any other host with the local-only message', () => {
    for (const h of ['0.0.0.0', '10.0.0.5']) {
      expect(() => loadConfig(host(h))).toThrow(ConfigError);
      expect(() => loadConfig(host(h))).toThrow(
        'dashboard.host must be 127.0.0.1, ::1 or localhost (the dashboard has no access token, so it is local-only)',
      );
    }
  });
});
