import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createExec, type Exec, type ExecResult } from '../src/exec.js';
import { acquireRunLock } from '../src/runLock.js';
import { main } from '../src/cli.js';
import { checkPrereqs, launchAgentPlist, runSetup, runSetupSupervisor, SUPERVISOR_LABEL } from '../src/setup.js';

/** macOS-only behaviour (Seatbelt, launchd, POSIX signals and modes). */
const NOT_MAC = process.platform !== 'darwin';

const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '', timedOut: false });
const bad = (stderr = 'nope'): ExecResult => ({ code: 1, stdout: '', stderr, timedOut: false });

function fakeExec(node = 'v26.0.0', docker: ExecResult = ok()): Exec {
  return async (cmd) => {
    if (cmd === 'node') return ok(node);
    if (cmd === 'docker') return docker;
    return ok('1.0.0');
  };
}

describe('checkPrereqs', () => {
  it('fails node older than 26', async () => {
    const r = await checkPrereqs(fakeExec('v24.1.0'));
    expect(r.find((p) => p.name === 'node')?.ok).toBe(false);
  });
  it('docker failure is a warning only', async () => {
    const r = await checkPrereqs(fakeExec('v26.0.0', bad('daemon down')));
    const d = r.find((p) => p.name === 'docker');
    expect(d?.ok).toBe(true);
    expect(d?.detail).toContain('daemon down');
    expect(r.every((p) => p.ok)).toBe(true);
  });
});

describe('launchAgentPlist', () => {
  const xml = launchAgentPlist({
    label: 'com.coffenated', nodePath: '/usr/local/bin/node', hubDir: '/a & b/hub', logDir: '/a & b/hub/data/logs', path: '/opt/x:/usr/bin',
    args: ['serve', '--no-dashboard', '--config', '/a & b/hub/data/c.json'], logName: 'serve.log',
  });
  it('leaves CLAUDE_CONFIG_DIR out when it is not set', () => {
    expect(xml).not.toContain('CLAUDE_CONFIG_DIR');
  });
  it.skipIf(NOT_MAC)('is a plist with KeepAlive true and PATH', () => {
    expect(xml).toContain('<?xml');
    expect(xml).toContain('<plist version="1.0">');
    expect(xml).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(xml).toContain('/opt/x:/usr/bin');
    expect(xml).toContain('/a &amp; b/hub/src/main.ts');
    expect(xml).not.toContain('a & b');
  });
  it.skipIf(NOT_MAC)('passes the command and its arguments after main.ts, and logs to the named file', () => {
    expect(xml).toMatch(/main\.ts<\/string>\s*<string>serve<\/string>\s*<string>--no-dashboard<\/string>\s*<string>--config<\/string>\s*<string>\/a &amp; b\/hub\/data\/c\.json<\/string>/);
    expect(xml).toContain('/a &amp; b/hub/data/logs/serve.log');
  });
});

describe('launchAgentPlist with a start interval', () => {
  const xml = launchAgentPlist({
    label: SUPERVISOR_LABEL, nodePath: '/n/node', hubDir: '/h', logDir: '/h/data/logs', path: '/p',
    args: ['supervise', '--once'], logName: 'supervisor.log', startInterval: 300,
  });
  it('runs at load and every interval instead of being kept alive', () => {
    expect(xml).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(xml).toMatch(/<key>KeepAlive<\/key>\s*<false\/>/);
    expect(xml).toMatch(/<key>StartInterval<\/key>\s*<integer>300<\/integer>/);
    expect(xml).not.toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
  });
});

describe('runSetupSupervisor', () => {
  function supRoot(): { root: string; cfgPath: string; home: string } {
    const root = mkdtempSync(path.join(tmpdir(), 'setup-sup-'));
    const cfgPath = path.join(root, 'hub.config.json');
    writeFileSync(cfgPath, JSON.stringify({ observedRepoPath: path.join(root, 'observed'), dataDir: path.join(root, 'data') }));
    return { root, cfgPath, home: path.join(root, 'home') };
  }

  it('installs com.coffenated.supervisor: supervise --once every 300 s with serve\'s env and config', async () => {
    const { root, cfgPath, home } = supRoot();
    const calls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return args[0] === 'bootout' ? bad('not loaded') : ok();
    };
    const out: string[] = [];
    const code = await runSetupSupervisor(cfgPath, false, { out: (l) => out.push(l), err: (l) => out.push(l) },
      { exec, home, uid: 501, platform: 'darwin' as const, nodePath: '/n/node', pathEnv: '/p1:/p2', claudeConfigDir: '/u/.claude-work' });
    expect(code).toBe(0);
    const plist = path.join(home, 'Library', 'LaunchAgents', 'com.coffenated.supervisor.plist');
    const xml = readFileSync(plist, 'utf8');
    expect(xml).toMatch(/<string>supervise<\/string>\s*<string>--once<\/string>\s*<string>--config<\/string>/);
    expect(xml).toContain(`<string>${cfgPath}</string>`);
    expect(xml).toMatch(/<key>StartInterval<\/key>\s*<integer>300<\/integer>/);
    expect(xml).toContain('/p1:/p2');
    expect(xml).toMatch(/<key>CLAUDE_CONFIG_DIR<\/key>\s*<string>\/u\/\.claude-work<\/string>/);
    expect(xml).toContain(path.join(root, 'data', 'logs', 'supervisor.log'));
    expect(existsSync(path.join(root, 'data', 'logs'))).toBe(true);
    // Only the supervisor's job is touched: serve and the dashboard keep running.
    expect(calls).toEqual([
      ['launchctl', 'bootout', 'gui/501/com.coffenated.supervisor'],
      ['launchctl', 'bootstrap', 'gui/501', plist],
    ]);
    expect(out).toContain(`LaunchAgent installed: ${plist}`);
  });

  it('replaces the supervisor agent from before the rename (com.development-hub.supervisor)', async () => {
    const { cfgPath, home } = supRoot();
    const old = path.join(home, 'Library', 'LaunchAgents', 'com.development-hub.supervisor.plist');
    mkdirSync(path.dirname(old), { recursive: true });
    writeFileSync(old, 'x');
    const calls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return ok();
    };
    const out: string[] = [];
    const code = await runSetupSupervisor(cfgPath, false, { out: (l) => out.push(l), err: (l) => out.push(l) },
      { exec, home, uid: 501, platform: 'darwin' as const, nodePath: '/n/node', pathEnv: '/p' });
    expect(code).toBe(0);
    expect(existsSync(old)).toBe(false);
    expect(calls[0]).toEqual(['launchctl', 'bootout', 'gui/501/com.development-hub.supervisor']);
    expect(out).toContain('Old LaunchAgent removed: com.development-hub.supervisor');
    expect(existsSync(path.join(home, 'Library', 'LaunchAgents', 'com.coffenated.supervisor.plist'))).toBe(true);
  });

  it('uninstalls: boots the job out and removes the plist', async () => {
    const { cfgPath, home } = supRoot();
    const plist = path.join(home, 'Library', 'LaunchAgents', 'com.coffenated.supervisor.plist');
    mkdirSync(path.dirname(plist), { recursive: true });
    writeFileSync(plist, 'x');
    const calls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return ok();
    };
    const out: string[] = [];
    const code = await runSetupSupervisor(cfgPath, true, { out: (l) => out.push(l), err: () => {} }, { exec, home, uid: 501, platform: 'darwin' as const });
    expect(code).toBe(0);
    expect(existsSync(plist)).toBe(false);
    expect(calls).toEqual([['launchctl', 'bootout', 'gui/501/com.coffenated.supervisor']]);
    expect(out).toContain(`LaunchAgent removed: ${plist}`);
    // A second uninstall (nothing installed) still succeeds.
    expect(await runSetupSupervisor(cfgPath, true, { out: () => {}, err: () => {} }, { exec, home, uid: 501, platform: 'darwin' as const })).toBe(0);
  });

  it('fails when bootstrap keeps failing, and before any launchctl call when the config is unreadable', async () => {
    const { root, cfgPath, home } = supRoot();
    const errs: string[] = [];
    const exec: Exec = async (_cmd, args) => (args[0] === 'bootstrap' ? bad('Input/output error') : ok());
    const code = await runSetupSupervisor(cfgPath, false, { out: () => {}, err: (l) => errs.push(l) },
      { exec, home, uid: 501, platform: 'darwin' as const, sleep: async () => undefined });
    expect(code).toBe(1);
    expect(errs.some((l) => l.includes('launchctl bootstrap failed for com.coffenated.supervisor'))).toBe(true);
    const calls: string[] = [];
    const spy: Exec = async (cmd) => {
      calls.push(cmd);
      return ok();
    };
    expect(await runSetupSupervisor(path.join(root, 'missing.json'), false, { out: () => {}, err: () => {} },
      { exec: spy, home: path.join(root, 'home2'), uid: 501, platform: 'darwin' as const })).toBe(1);
    expect(calls).toEqual([]);
  });

  it('is reached through `hub setup supervisor [--uninstall]`', async () => {
    const { cfgPath, home } = supRoot();
    const calls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return ok();
    };
    const io = { out: () => {}, err: () => {} };
    expect(await main(['setup', 'supervisor', '--config', cfgPath], io, { exec, home, platform: 'darwin' })).toBe(0);
    expect(existsSync(path.join(home, 'Library', 'LaunchAgents', 'com.coffenated.supervisor.plist'))).toBe(true);
    expect(await main(['setup', 'supervisor', '--uninstall', '--config', cfgPath], io, { exec, home, platform: 'darwin' })).toBe(0);
    expect(existsSync(path.join(home, 'Library', 'LaunchAgents', 'com.coffenated.supervisor.plist'))).toBe(false);
    const errs: string[] = [];
    expect(await main(['setup', 'bogus', '--config', cfgPath], { out: () => {}, err: (l) => errs.push(l) }, { exec, home, platform: 'darwin' })).toBe(1);
    expect(errs.join('\n')).toContain('hub setup supervisor [--uninstall]');
  });
});

function gitIn(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd });
}

describe('runSetup', () => {
  it('creates the observed clone and never calls launchctl when launchd is off', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'setup-'));
    const origin = path.join(root, 'origin.git');
    const work = path.join(root, 'work');
    gitIn(root, 'init', '--bare', '-b', 'main', origin);
    gitIn(root, 'clone', origin, work);
    gitIn(work, 'checkout', '-B', 'main');
    writeFileSync(path.join(work, 'a.txt'), '1');
    gitIn(work, 'add', '.');
    gitIn(work, 'commit', '-m', 'one');
    gitIn(work, 'push', 'origin', 'main');
    const cfgPath = path.join(root, 'hub.config.json');
    writeFileSync(cfgPath, JSON.stringify({
      observedRepoPath: path.join(root, 'observed'), dataDir: path.join(root, 'data'), observedRemote: origin,
    }));
    const real = createExec();
    const cmds: string[] = [];
    const exec: Exec = async (cmd, args, opts) => {
      cmds.push(cmd);
      if (cmd === 'node') return ok('v26.1.0');
      if (cmd === 'claude' || cmd === 'docker' || (cmd === 'git' && args[0] === '--version')) return ok('1');
      return real(cmd, args, opts);
    };
    const out: string[] = [];
    const code = await runSetup(cfgPath, { out: (l) => out.push(l), err: (l) => out.push(l) },
      { launchd: false, exec, home: path.join(root, 'home'), uid: 501, platform: 'darwin' as const, telegramOn: false });
    expect(code).toBe(0);
    expect(out).toContain('⚠ Telegram off — set HUB_TELEGRAM_TOKEN and HUB_TELEGRAM_CHAT_ID in the hub home .env to get approval messages');
    expect(out.some((l) => l.includes('HUB_DASHBOARD_TOKEN'))).toBe(false);
    expect(existsSync(path.join(root, 'observed', '.git', 'hub-observed'))).toBe(true);
    expect(cmds).not.toContain('launchctl');
    expect(out.some((l) => l.startsWith('✓ node'))).toBe(true);
    expect(existsSync(path.join(root, 'home'))).toBe(false);
    expect(readFileSync(path.join(root, 'observed', 'a.txt'), 'utf8')).toBe('1');
  });

  it('writes the plist and bootstraps with launchd on', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'setup-'));
    const observed = path.join(root, 'observed');
    mkdirSync(path.join(observed, '.git'), { recursive: true });
    writeFileSync(path.join(observed, '.git', 'hub-observed'), 'x');
    const cfgPath = path.join(root, 'hub.config.json');
    writeFileSync(cfgPath, JSON.stringify({ observedRepoPath: observed, dataDir: path.join(root, 'data'), observedRemote: 'unused' }));
    const calls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'node') return ok('v26.1.0');
      if (cmd === 'git' && args[0] === 'rev-parse') return ok('abc\n');
      if (cmd === 'launchctl' && args[0] === 'bootout') return bad('not loaded');
      return ok('1');
    };
    const home = path.join(root, 'home');
    const out: string[] = [];
    const code = await runSetup(cfgPath, { out: (l) => out.push(l), err: () => {} },
      { launchd: true, exec, home, uid: 501, platform: 'darwin' as const, nodePath: '/n/node', pathEnv: '/p1:/p2', telegramOn: true, claudeConfigDir: '/u/.claude-work' });
    expect(code).toBe(0);
    expect(out).toContain('✓ Telegram on');
    const plist = path.join(home, 'Library', 'LaunchAgents', 'com.coffenated.plist');
    const dash = path.join(home, 'Library', 'LaunchAgents', 'com.coffenated.dashboard.plist');
    const serveXml = readFileSync(plist, 'utf8');
    const dashXml = readFileSync(dash, 'utf8');
    expect(serveXml).toContain('/p1:/p2');
    expect(serveXml).toMatch(/<string>serve<\/string>\s*<string>--no-dashboard<\/string>\s*<string>--config<\/string>/);
    expect(serveXml).toContain(`<string>${cfgPath}</string>`);
    expect(serveXml).toContain('serve.log');
    expect(dashXml).toMatch(/<string>dashboard<\/string>\s*<string>--config<\/string>/);
    expect(dashXml).toContain(`<string>${cfgPath}</string>`);
    expect(dashXml).toContain('dashboard.log');
    // The agent's login lives in CLAUDE_CONFIG_DIR: without it the worker's claude finds no (or an expired) login.
    for (const xml of [serveXml, dashXml]) expect(xml).toMatch(/<key>CLAUDE_CONFIG_DIR<\/key>\s*<string>\/u\/\.claude-work<\/string>/);
    expect(existsSync(path.join(root, 'data', 'logs'))).toBe(true);
    expect(calls).toContainEqual(['launchctl', 'bootout', 'gui/501/com.coffenated']);
    expect(calls).toContainEqual(['launchctl', 'bootout', 'gui/501/com.coffenated.dashboard']);
    expect(calls).toContainEqual(['launchctl', 'bootstrap', 'gui/501', plist]);
    expect(calls).toContainEqual(['launchctl', 'bootstrap', 'gui/501', dash]);
    expect(out).toContain(`LaunchAgent installed: ${dash}`);
  });

  it('refuses while a review holds the run lock and probes the configured claude binary', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'setup-'));
    const data = path.join(root, 'data');
    const cfgPath = path.join(root, 'hub.config.json');
    writeFileSync(cfgPath, JSON.stringify({
      observedRepoPath: path.join(root, 'observed'), dataDir: data, observedRemote: 'unused', claudeBin: '/x/claude2',
    }));
    const lock = acquireRunLock(data);
    const cmds: string[] = [];
    const exec: Exec = async (cmd) => {
      cmds.push(cmd);
      return cmd === 'node' ? ok('v26.1.0') : ok('1');
    };
    const errs: string[] = [];
    const code = await runSetup(cfgPath, { out: () => {}, err: (l) => errs.push(l) },
      { launchd: false, exec, home: root, uid: 501, platform: 'darwin' as const });
    lock?.release();
    expect(code).toBe(1);
    expect(errs).toContain('✗ a review is running; try again later');
    expect(cmds).toContain('/x/claude2');
    expect(cmds).not.toContain('npm');
  });

  function launchdRoot(): string {
    const root = mkdtempSync(path.join(tmpdir(), 'setup-'));
    const observed = path.join(root, 'observed');
    mkdirSync(path.join(observed, '.git'), { recursive: true });
    writeFileSync(path.join(observed, '.git', 'hub-observed'), 'x');
    writeFileSync(path.join(root, 'hub.config.json'),
      JSON.stringify({ observedRepoPath: observed, dataDir: path.join(root, 'data'), observedRemote: 'unused' }));
    return root;
  }

  it('installs the LaunchAgent without any dashboard token and never mentions one', async () => {
    const root = launchdRoot();
    const cmds: string[] = [];
    const exec: Exec = async (cmd) => {
      cmds.push(cmd);
      return cmd === 'node' ? ok('v26.1.0') : ok('abc\n');
    };
    const lines: string[] = [];
    const sink = (l: string): void => void lines.push(l);
    const prev = process.env['HUB_DASHBOARD_TOKEN'];
    delete process.env['HUB_DASHBOARD_TOKEN'];
    try {
      const code = await runSetup(path.join(root, 'hub.config.json'), { out: sink, err: sink },
        { launchd: true, exec, home: path.join(root, 'home'), uid: 501, platform: 'darwin' as const, telegramOn: true });
      expect(code).toBe(0);
    } finally {
      if (prev !== undefined) process.env['HUB_DASHBOARD_TOKEN'] = prev;
    }
    expect(cmds).toContain('launchctl');
    expect(lines.some((l) => l.includes('HUB_DASHBOARD_TOKEN'))).toBe(false);
  });

  it('retries launchctl bootstrap up to 3 times with 1 s pauses', async () => {
    for (const failures of [2, 3]) {
      const root = launchdRoot();
      let boots = 0;
      const exec: Exec = async (cmd, args) => {
        if (cmd === 'node') return ok('v26.1.0');
        if (cmd === 'launchctl' && args[0] === 'bootstrap') return ++boots <= failures ? bad('Input/output error') : ok();
        return ok('abc\n');
      };
      const sleeps: number[] = [];
      const code = await runSetup(path.join(root, 'hub.config.json'), { out: () => {}, err: () => {} }, {
        launchd: true, exec, home: path.join(root, 'home'), uid: 501, platform: 'darwin' as const,
        sleep: async (ms) => void sleeps.push(ms),
      });
      // The serve agent takes 3 tries; when it loads, the dashboard agent loads first time (a 4th bootstrap).
      expect(boots).toBe(failures === 3 ? 3 : 4);
      expect(sleeps).toEqual([1000, 1000]);
      expect(code).toBe(failures === 3 ? 1 : 0);
    }
  });
});
