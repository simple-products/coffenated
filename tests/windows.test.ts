import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentSettings } from '../src/claude/args.js';
import { loadConfig } from '../src/config.js';
import { createExec, type Exec, type ExecResult } from '../src/exec.js';
import { serveRestart } from '../src/serviceRestart.js';
import { runSetup, runSetupSupervisor } from '../src/setup.js';
import { escapeCmdArg, resolveSpawn, whichWindows } from '../src/winCommand.js';
import {
  launcherCmd, LEGACY_WIN_TASKS, restartCommands, SERVICE_MARKER, taskXml, WIN_DASHBOARD_TASK, WIN_SERVE_TASK, WIN_SUPERVISOR_TASK,
} from '../src/winTasks.js';
import { getSandboxMode, SANDBOX_EXEC, sandboxed, SandboxUnavailableError, setSandboxMode } from '../src/workers/seatbelt.js';

const IS_WIN = process.platform === 'win32';
const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '', timedOut: false });

describe('winCommand', () => {
  function binDir(files: string[]): string {
    const d = mkdtempSync(path.join(tmpdir(), 'wincmd-'));
    for (const f of files) writeFileSync(path.join(d, f), '');
    return d;
  }

  it('finds a bare name on PATH with PATHEXT, preferring the PATHEXT order', () => {
    const d = binDir(['npm.cmd', 'tool.exe', 'tool.cmd']);
    const env = { Path: d, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
    expect(whichWindows('npm', env, d)).toBe(path.join(d, 'npm.cmd'));
    expect(whichWindows('tool', env, d)).toBe(path.join(d, 'tool.exe'));
    expect(whichWindows('missing', env, d)).toBeNull();
  });

  it('leaves real executables and non-Windows platforms alone', () => {
    const d = binDir(['git.exe', 'npm.cmd']);
    const env = { PATH: d };
    expect(resolveSpawn('git', ['status'], env, d, 'win32')).toEqual({ cmd: 'git', args: ['status'] });
    expect(resolveSpawn('npm', ['ci'], env, d, 'darwin')).toEqual({ cmd: 'npm', args: ['ci'] });
  });

  it('runs a .cmd shim through cmd.exe with every argument quoted and metacharacters escaped', () => {
    const d = binDir(['npm.cmd']);
    const r = resolveSpawn('npm', ['ci', 'a b', 'x&y', '50%'], { PATH: d, ComSpec: 'C:\\Windows\\cmd.exe' }, d, 'win32');
    expect(r.cmd).toBe('C:\\Windows\\cmd.exe');
    expect(r.windowsVerbatimArguments).toBe(true);
    expect(r.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    const line = r.args[3] as string;
    expect(line.startsWith('"') && line.endsWith('"')).toBe(true);
    expect(line).toContain('^"ci^"');
    expect(line).toContain('^"a^ b^"');
    expect(line).toContain('^"x^&y^"');
    expect(line).toContain('^"50^%^"');
  });

  it('doubles backslashes before a quote and escapes embedded quotes', () => {
    expect(escapeCmdArg('say "hi"', false)).toBe('^"say^ \\^"hi\\^"^"');
    expect(escapeCmdArg('dir\\', false)).toBe('^"dir\\\\^"');
    expect(escapeCmdArg('a&b', true)).toBe('^^^"a^^^&b^^^"');
  });

  it.skipIf(!IS_WIN)('createExec runs npm (a .cmd shim on Windows) and passes arguments intact', async () => {
    const exec = createExec();
    const r = await exec('npm', ['--version'], { cwd: process.cwd(), timeoutMs: 60_000 });
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    const echo = await exec('node', ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', 'a b', 'x&y', '"q"'],
      { cwd: process.cwd(), timeoutMs: 30_000 });
    expect(JSON.parse(echo.stdout)).toEqual(['a b', 'x&y', '"q"']);
  });

  it.skipIf(!IS_WIN)('kills a timed-out child and its grandchildren on Windows', async () => {
    const grand = "require('child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'inherit' }); setInterval(()=>{},1000)";
    const t0 = Date.now();
    const r = await createExec()('node', ['-e', grand], { cwd: process.cwd(), timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(8_000);
  });
});

describe('winTasks', () => {
  const base = {
    nodePath: 'C:\\nvm\\node.exe', hubDir: 'C:\\hub', task: WIN_SERVE_TASK, logFile: 'C:\\hub\\data\\logs\\serve.log',
    path: 'C:\\nvm;C:\\100%\\bin', args: ['serve', '--no-dashboard', '--config', 'C:\\hub\\config\\hub.config.json'],
  };

  it('writes a keep-alive launcher that sets PATH, logs, and tags the command with --service', () => {
    const cmd = launcherCmd({ ...base, keepAlive: true, claudeConfigDir: 'C:\\Users\\me\\.claude' });
    expect(cmd).toContain('\r\n');
    expect(cmd).toContain('set "PATH=C:\\nvm;C:\\100%%\\bin"');
    expect(cmd).toContain('set "CLAUDE_CONFIG_DIR=C:\\Users\\me\\.claude"');
    expect(cmd).toContain('"C:\\nvm\\node.exe" "C:\\hub\\node_modules\\tsx\\dist\\cli.mjs" "C:\\hub\\src\\main.ts" "serve" "--no-dashboard"');
    expect(cmd).toContain(`"--service" "${SERVICE_MARKER[WIN_SERVE_TASK] as string}" >> "C:\\hub\\data\\logs\\serve.log" 2>&1`);
    expect(cmd).toMatch(/:loop\r\n.*\r\ntimeout \/t 10 \/nobreak >nul\r\ngoto loop/);
    expect(cmd).not.toContain('HUB_HOME');
  });

  it('runs once without the loop, and refuses quotes', () => {
    const once = launcherCmd({ ...base, task: WIN_SUPERVISOR_TASK, args: ['supervise', '--once'], keepAlive: false });
    expect(once).not.toContain('goto loop');
    expect(() => launcherCmd({ ...base, path: 'C:\\a"b', keepAlive: true })).toThrow(/quote/);
  });

  it('task XML: logon trigger, current user, no time limit; the supervisor repeats every 5 min', () => {
    const xml = taskXml({ user: 'PC\\me & you', launcher: 'C:\\hub\\data\\launch\\hub-serve.cmd', hubDir: 'C:\\hub', description: 'd' });
    expect(xml).toContain('<LogonTrigger>');
    expect(xml).toContain('<UserId>PC\\me &amp; you</UserId>');
    expect(xml).toContain('<LogonType>InteractiveToken</LogonType>');
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
    expect(xml).toContain('<Command>conhost.exe</Command>');
    expect(xml).toContain('<Arguments>--headless cmd.exe /d /c &quot;C:\\hub\\data\\launch\\hub-serve.cmd&quot;</Arguments>');
    const sup = taskXml({ user: 'me', launcher: 'x.cmd', hubDir: 'C:\\hub', description: 'd', intervalSeconds: 300, now: new Date(2026, 11, 6, 8, 5, 9) });
    expect(sup).toContain('<Interval>PT5M</Interval>');
    expect(sup).toContain('<StartBoundary>2026-12-06T08:05:09</StartBoundary>');
    expect(sup).toContain('<ExecutionTimeLimit>PT30M</ExecutionTimeLimit>');
  });

  it('markers are distinct and none is a prefix of another', () => {
    const markers = Object.values(SERVICE_MARKER);
    expect(new Set(markers).size).toBe(markers.length);
    for (const a of markers) for (const b of markers) if (a !== b) expect(b.startsWith(a)).toBe(false);
    expect(Object.keys(SERVICE_MARKER).sort()).toEqual([WIN_DASHBOARD_TASK, WIN_SERVE_TASK, WIN_SUPERVISOR_TASK].sort());
  });

  it('a restart kills the tagged process tree, then runs the task', () => {
    const [kill, run] = restartCommands(WIN_SERVE_TASK);
    expect(kill?.cmd).toBe('powershell.exe');
    expect(kill?.args.join(' ')).toContain("'*--service hub-serve*'");
    expect(kill?.args.join(' ')).toContain('taskkill.exe /PID $_.ProcessId /T /F');
    expect(run).toEqual({ cmd: 'schtasks', args: ['/Run', '/TN', WIN_SERVE_TASK] });
  });

  it('serveRestart picks launchctl on macOS, the task on Windows, nothing elsewhere', () => {
    expect(serveRestart(501, 'darwin')?.commands).toEqual([{ cmd: 'launchctl', args: ['kickstart', '-k', 'gui/501/com.coffenated'] }]);
    expect(serveRestart(0, 'win32')?.commands.at(-1)).toEqual({ cmd: 'schtasks', args: ['/Run', '/TN', WIN_SERVE_TASK] });
    expect(serveRestart(0, 'linux')).toBeNull();
  });
});

describe('sandbox mode', () => {
  const policy = { writableRoot: tmpdir(), hubDir: tmpdir(), dataDir: tmpdir(), dashboardPort: 4400 };
  const saved = getSandboxMode();
  afterEach(() => setSandboxMode(saved));

  it('none runs the command as is; seatbelt off macOS refuses instead of running unsandboxed', () => {
    setSandboxMode('none');
    expect(sandboxed('npx', ['vitest'], policy, 'win32')).toEqual({ cmd: 'npx', args: ['vitest'] });
    setSandboxMode('seatbelt');
    expect(() => sandboxed('npx', ['vitest'], policy, 'win32')).toThrow(SandboxUnavailableError);
    expect(() => sandboxed('npx', ['vitest'], policy, 'linux')).toThrow(/"sandbox": "none"/);
  });

  it.skipIf(process.platform !== 'darwin')('seatbelt on macOS wraps in sandbox-exec', () => {
    setSandboxMode('seatbelt');
    expect(sandboxed('npx', ['vitest'], policy).cmd).toBe(SANDBOX_EXEC);
  });

  it('config: sandbox defaults to seatbelt, accepts none, rejects anything else', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'sbcfg-'));
    const write = (o: object): string => {
      const f = path.join(d, `${String(Math.random()).slice(2)}.json`);
      writeFileSync(f, JSON.stringify({ observedRepoPath: 'obs', ...o }));
      return f;
    };
    expect(loadConfig(write({})).sandbox).toBe('seatbelt');
    expect(loadConfig(write({ sandbox: 'none' })).sandbox).toBe('none');
    expect(() => loadConfig(write({ sandbox: 'off' }))).toThrow(/sandbox/);
  });

  it('editing calls without the Claude sandbox keep the deny rules and drop the sandbox block', () => {
    const s = JSON.parse(agentSettings({ editing: true, cwd: 'C:\\work' })) as Record<string, unknown>;
    expect(s['sandbox']).toBeUndefined();
    expect((s['permissions'] as { deny: string[] }).deny).toContain('Edit(//c/work/.git)');
    const sb = JSON.parse(agentSettings({ sandbox: true, editing: true, cwd: 'C:\\work' })) as Record<string, unknown>;
    expect(sb['sandbox']).toBeDefined();
    expect(JSON.parse(agentSettings({ cwd: 'C:\\work' })) as Record<string, unknown>).not.toHaveProperty('permissions');
  });
});

describe('hub setup on Windows', () => {
  function hubRoot(sandbox?: string): { root: string; cfgPath: string; observed: string } {
    const root = mkdtempSync(path.join(tmpdir(), 'winsetup-'));
    const observed = path.join(root, 'observed');
    mkdirSync(path.join(observed, '.git'), { recursive: true });
    writeFileSync(path.join(observed, '.git', 'hub-observed'), 'x');
    const cfgPath = path.join(root, 'hub.config.json');
    writeFileSync(cfgPath, JSON.stringify({
      observedRepoPath: observed, dataDir: path.join(root, 'data'), observedRemote: 'unused', ...(sandbox ? { sandbox } : {}),
    }));
    return { root, cfgPath, observed };
  }
  /** Records every command; `legacy: false` answers that no task from before the rename is registered. */
  const recorder = (calls: string[][], { legacy = true } = {}): Exec => async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (!legacy && cmd === 'schtasks' && args[0] === '/Query') return { code: 1, stdout: '', stderr: 'not found', timedOut: false };
    return cmd === 'node' ? ok('v26.1.0') : ok('abc\n');
  };

  it('refuses without "sandbox": "none", before any probe', async () => {
    const { cfgPath } = hubRoot();
    const calls: string[][] = [];
    const errs: string[] = [];
    const code = await runSetup(cfgPath, { out: () => {}, err: (l) => errs.push(l) },
      { launchd: false, exec: recorder(calls), home: tmpdir(), uid: 0, platform: 'win32', telegramOn: false });
    expect(code).toBe(1);
    expect(errs.join('\n')).toContain('"sandbox": "none"');
    expect(calls).toEqual([]);
  });

  it('installs and starts the serve and dashboard tasks, replacing a running one first', async () => {
    const { root, cfgPath } = hubRoot('none');
    const calls: string[][] = [];
    const out: string[] = [];
    const code = await runSetup(cfgPath, { out: (l) => out.push(l), err: (l) => out.push(l) }, {
      launchd: true, exec: recorder(calls), home: tmpdir(), uid: 0, platform: 'win32', telegramOn: false,
      nodePath: 'C:\\nvm\\node.exe', pathEnv: 'C:\\nvm', windowsUser: 'PC\\me',
    });
    expect(code, out.join('\n')).toBe(0);
    const sch = calls.filter((c) => c[0] === 'schtasks').map((c) => c.slice(1, 3).join(' '));
    // Each old development-hub task is ended, its launcher loop killed, and deleted before the new one is made.
    expect(sch).toEqual([
      `/Query /TN`, `/End /TN`, `/Delete /TN`, `/End /TN`, `/Create /XML`, `/Run /TN`,
      `/Query /TN`, `/End /TN`, `/Delete /TN`, `/End /TN`, `/Create /XML`, `/Run /TN`,
    ]);
    expect(calls.filter((c) => c[0] === 'schtasks' && c[1] === '/Delete').map((c) => c[3]))
      .toEqual([LEGACY_WIN_TASKS[WIN_SERVE_TASK], LEGACY_WIN_TASKS[WIN_DASHBOARD_TASK]]);
    expect(calls.some((c) => c[0] === 'powershell.exe' && c.at(-1)!.includes("\\launch\\hub-serve.cmd"))).toBe(true);
    expect(out).toContain('Old scheduled task removed: development-hub serve');
    expect(calls.filter((c) => c[0] === 'schtasks' && c[1] === '/Run').map((c) => c[3])).toEqual([WIN_SERVE_TASK, WIN_DASHBOARD_TASK]);
    const launcher = readFileSync(path.join(root, 'data', 'launch', 'hub-serve.cmd'), 'utf8');
    expect(launcher).toContain('"serve" "--no-dashboard" "--config"');
    const xml = readFileSync(path.join(root, 'data', 'launch', 'hub-serve.xml'));
    expect([xml[0], xml[1]]).toEqual([0xff, 0xfe]);
    expect(xml.subarray(2).toString('utf16le')).toContain('<UserId>PC\\me</UserId>');
    expect(out.some((l) => l.startsWith(`Scheduled task installed and started: ${WIN_DASHBOARD_TASK}`))).toBe(true);
    expect(calls.some((c) => c[0] === 'launchctl')).toBe(false);
    expect(out.join('\n')).not.toContain('pmset');
  });

  it('setup supervisor installs a repeating task and uninstalls it', async () => {
    const { root, cfgPath } = hubRoot('none');
    const calls: string[][] = [];
    const io = { out: () => {}, err: () => {} };
    expect(await runSetupSupervisor(cfgPath, false, io, { exec: recorder(calls), home: tmpdir(), uid: 0, platform: 'win32', windowsUser: 'me' })).toBe(0);
    const xml = readFileSync(path.join(root, 'data', 'launch', 'hub-supervisor.xml')).subarray(2).toString('utf16le');
    expect(xml).toContain('<Interval>PT5M</Interval>');
    expect(readFileSync(path.join(root, 'data', 'launch', 'hub-supervisor.cmd'), 'utf8')).not.toContain('goto loop');
    calls.length = 0;
    expect(await runSetupSupervisor(cfgPath, true, io, { exec: recorder(calls), home: tmpdir(), uid: 0, platform: 'win32' })).toBe(0);
    expect(calls.filter((c) => c[1] === '/Delete')).toEqual([
      ['schtasks', '/Delete', '/TN', 'development-hub supervisor', '/F'], ['schtasks', '/Delete', '/TN', WIN_SUPERVISOR_TASK, '/F']]);
  });

  it('with no task from before the rename, setup only queries for it', async () => {
    const { cfgPath } = hubRoot('none');
    const calls: string[][] = [];
    const code = await runSetup(cfgPath, { out: () => {}, err: () => {} }, {
      launchd: true, exec: recorder(calls, { legacy: false }), home: tmpdir(), uid: 0, platform: 'win32', telegramOn: false,
      nodePath: 'C:\\nvm\\node.exe', pathEnv: 'C:\\nvm', windowsUser: 'PC\\me',
    });
    expect(code).toBe(0);
    expect(calls.filter((c) => c[0] === 'schtasks').map((c) => c[1])).toEqual(
      ['/Query', '/End', '/Create', '/Run', '/Query', '/End', '/Create', '/Run']);
  });
});
