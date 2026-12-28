import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadHubEnv } from '../src/env.js';

describe('loadHubEnv', () => {
  it('loads variables from <dir>/.env without overriding existing variables', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hubenv-'));
    writeFileSync(path.join(dir, '.env'), 'HUB_TEST_LOADED=from-file\nHUB_TEST_PRESET=from-file\n');
    delete process.env['HUB_TEST_LOADED'];
    process.env['HUB_TEST_PRESET'] = 'from-process';
    try {
      loadHubEnv(dir);
      expect(process.env['HUB_TEST_LOADED']).toBe('from-file');
      expect(process.env['HUB_TEST_PRESET']).toBe('from-process');
    } finally {
      delete process.env['HUB_TEST_LOADED'];
      delete process.env['HUB_TEST_PRESET'];
    }
  });
  it('returns the keys it found, including ones already set in the process', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hubenv-'));
    writeFileSync(path.join(dir, '.env'), 'HUB_TEST_A=1\nHUB_TEST_B=2\n');
    process.env['HUB_TEST_B'] = 'preset';
    try {
      expect(loadHubEnv(dir)).toEqual(['HUB_TEST_A', 'HUB_TEST_B']);
    } finally {
      delete process.env['HUB_TEST_A'];
      delete process.env['HUB_TEST_B'];
    }
  });
  it('strips a leading UTF-8 BOM so the first key is intact', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hubenv-'));
    writeFileSync(path.join(dir, '.env'), '\uFEFFHUB_TEST_FIRST=ok\nHUB_TEST_SECOND=2\n');
    delete process.env['HUB_TEST_FIRST'];
    try {
      expect(loadHubEnv(dir)).toEqual(['HUB_TEST_FIRST', 'HUB_TEST_SECOND']);
      expect(process.env['HUB_TEST_FIRST']).toBe('ok');
    } finally {
      delete process.env['HUB_TEST_FIRST'];
      delete process.env['HUB_TEST_SECOND'];
    }
  });
  it('returns an empty list when the file is missing', () => {
    expect(loadHubEnv(mkdtempSync(path.join(tmpdir(), 'hubenv-')))).toEqual([]);
  });
  it('is a no-op when the file is missing', () => {
    expect(() => loadHubEnv(mkdtempSync(path.join(tmpdir(), 'hubenv-')))).not.toThrow();
  });
});
