import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadHubEnv } from '../src/env.js';
import { commandEnv, type Exec, type ExecResult } from '../src/exec.js';
import { runChecks } from '../src/reporter/checks.js';
import { syncObserved } from '../src/reporter/observed.js';
import { runSetup } from '../src/setup.js';
import type { HubConfig } from '../src/types.js';

const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '', timedOut: false });
const saved = { ...process.env };

beforeEach(() => {
  const d = mkdtempSync(path.join(tmpdir(), 'envkeys-'));
  writeFileSync(path.join(d, '.env'), 'HUB_SECRET_FOR_TEST=s3cret\n');
  loadHubEnv(d);
  process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test';
  process.env['HUB_DASHBOARD_TOKEN'] = 'x'.repeat(40);
  // A parent shell may already export it (Claude Code does); only commandEnv('git') may add it.
  delete process.env['GIT_TERMINAL_PROMPT'];
});
afterEach(() => {
  process.env = { ...saved };
});

type Seen = { cmd: string; env: NodeJS.ProcessEnv | undefined }[];
function recorder(seen: Seen, reply: (cmd: string, args: string[]) => ExecResult = () => ok('1')): Exec {
  return async (cmd, args, opts) => {
    seen.push({ cmd, env: opts.env });
    return reply(cmd, args);
  };
}

function expectClean(env: NodeJS.ProcessEnv | undefined): void {
  expect(env).toBeDefined();
  expect(env?.['HUB_SECRET_FOR_TEST']).toBeUndefined();
  expect(env?.['ANTHROPIC_API_KEY']).toBeUndefined();
  expect(env?.['HUB_DASHBOARD_TOKEN']).toBeUndefined();
  expect(env?.['PATH']).toBe(process.env['PATH']);
}

describe('hub-spawned commands do not inherit hub secrets', () => {
  it('commandEnv strips secrets, keeps PATH, adds GIT_TERMINAL_PROMPT for git', () => {
    expect(process.env['HUB_SECRET_FOR_TEST']).toBe('s3cret');
    expectClean(commandEnv('npx'));
    expect(commandEnv('git')['GIT_TERMINAL_PROMPT']).toBe('0');
    expect(commandEnv('npx')['GIT_TERMINAL_PROMPT']).toBeUndefined();
  });

  it('checks get a clean env with CI=1', async () => {
    const seen: Seen = [];
    await runChecks('/repo/x', recorder(seen, () => ok('[]')));
    expect(seen.length).toBe(7); // frontend-smoke is off (SMOKE_BY_DEFAULT)
    for (const s of seen) {
      expectClean(s.env);
      expect(s.env?.['CI']).toBe('1');
    }
  });

  it('observed sync: git gets GIT_TERMINAL_PROMPT=0, npm ci a clean env', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'envobs-'));
    mkdirSync(path.join(root, '.git'), { recursive: true });
    writeFileSync(path.join(root, '.git', 'hub-observed'), 'x');
    mkdirSync(path.join(root, 'frontend'));
    writeFileSync(path.join(root, 'frontend', 'package-lock.json'), '{}');
    const cfg = { observedRepoPath: root, observedBranch: 'main' } as HubConfig;
    const seen: Seen = [];
    const state = { getState: () => null, setState: () => {} };
    await syncObserved(cfg, recorder(seen, () => ok('abc\n')), state);
    for (const s of seen) expectClean(s.env);
    expect(seen.filter((s) => s.cmd === 'git').every((s) => s.env?.['GIT_TERMINAL_PROMPT'] === '0')).toBe(true);
    expect(seen.some((s) => s.cmd === 'npm')).toBe(true);
  });

  it('setup probes, git and launchctl get a clean env', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'envsetup-'));
    const observed = path.join(root, 'observed');
    mkdirSync(path.join(observed, '.git'), { recursive: true });
    writeFileSync(path.join(observed, '.git', 'hub-observed'), 'x');
    const cfgPath = path.join(root, 'hub.config.json');
    writeFileSync(cfgPath, JSON.stringify({ observedRepoPath: observed, dataDir: path.join(root, 'data'), observedRemote: 'unused' }));
    const seen: Seen = [];
    const exec = recorder(seen, (cmd) => (cmd === 'node' ? ok('v26.1.0') : ok('abc\n')));
    const code = await runSetup(cfgPath, { out: () => {}, err: () => {} },
      { launchd: true, exec, home: path.join(root, 'home'), uid: 501, platform: 'darwin' });
    expect(code).toBe(0);
    expect(seen.map((s) => s.cmd)).toEqual(expect.arrayContaining(['node', 'git', process.platform === 'win32' ? 'claude.exe' : 'claude', 'docker', 'launchctl']));
    for (const s of seen) expectClean(s.env);
  });
});
