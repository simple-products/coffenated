import { mkdirSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';

/**
 * Windows background services: Task Scheduler tasks, the counterpart of the macOS LaunchAgents (setup.ts).
 *
 * Each task runs a launcher `.cmd` in `<dataDir>/launch/` under `conhost.exe --headless` (no console window), as the
 * logged-on user (InteractiveToken: the user's own Claude Code login and git credentials, no stored password, no
 * admin rights needed). A keep-alive launcher loops, restarting the hub command 10 s after it exits (launchd's
 * KeepAlive); the supervisor's launcher runs once and the task repeats it every 5 minutes.
 *
 * Ending a task does not end the processes it started, so a restart (kickstart) kills the hub process tree found by
 * its `--service <label>` argument and lets the launcher loop start it again (see restartCommands).
 */

/** Task names (root folder of Task Scheduler) and `--service` markers. */
export const WIN_SERVE_TASK = 'coffenated serve';
export const WIN_DASHBOARD_TASK = 'coffenated dashboard';
export const WIN_SUPERVISOR_TASK = 'coffenated supervisor';
/** Task names from before the rename to Coffenated; setup removes them (setup.ts removeLegacyTask). */
export const LEGACY_WIN_TASKS: Readonly<Record<string, string>> = Object.freeze({
  [WIN_SERVE_TASK]: 'development-hub serve',
  [WIN_DASHBOARD_TASK]: 'development-hub dashboard',
  [WIN_SUPERVISOR_TASK]: 'development-hub supervisor',
});

/** `--service` marker of each task's hub command (unique, none a prefix of another). */
export const SERVICE_MARKER: Readonly<Record<string, string>> = Object.freeze({
  [WIN_SERVE_TASK]: 'hub-serve',
  [WIN_DASHBOARD_TASK]: 'hub-dashboard',
  [WIN_SUPERVISOR_TASK]: 'hub-supervisor',
});

const xmlEscape = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** `DOMAIN\user` of the current user, as Task Scheduler names principals. */
export function currentWindowsUser(env: NodeJS.ProcessEnv = process.env): string {
  const user = env['USERNAME'] ?? userInfo().username;
  const domain = env['USERDOMAIN'];
  return domain ? `${domain}\\${user}` : user;
}

/** A value for `set "NAME=value"` in a .cmd file: `%` doubled (no expansion); quotes and newlines refused. */
function cmdValue(v: string): string {
  if (/["\r\n]/.test(v)) throw new Error(`launcher value contains a quote or newline: ${v}`);
  return v.replace(/%/g, '%%');
}

/** A double-quoted .cmd token (paths and arguments); `%` doubled. */
function cmdQuote(v: string): string {
  if (/["\r\n]/.test(v)) throw new Error(`launcher argument contains a quote or newline: ${v}`);
  return `"${v.replace(/%/g, '%%')}"`;
}

export interface LauncherOpts {
  nodePath: string;
  hubDir: string;
  /** Hub CLI arguments after main.ts (the `--service` marker is added). */
  args: string[];
  /** The task name; its SERVICE_MARKER entry is the `--service` argument. */
  task: string;
  logFile: string;
  /** PATH for the hub and everything it spawns (the shell running setup), like the LaunchAgent's. */
  path: string;
  hubHome?: string;
  claudeConfigDir?: string;
  /** Restart the command 10 s after it exits (serve, dashboard); false: run once (the supervisor). */
  keepAlive: boolean;
}

/** The launcher .cmd text (CRLF line endings, as cmd.exe expects). */
export function launcherCmd(o: LauncherOpts): string {
  const marker = SERVICE_MARKER[o.task];
  if (!marker) throw new Error(`unknown hub task ${o.task}`);
  const cmd = [o.nodePath, path.win32.join(o.hubDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.win32.join(o.hubDir, 'src', 'main.ts'),
    ...o.args, '--service', marker].map(cmdQuote).join(' ');
  const lines = [
    '@echo off',
    'setlocal',
    `set "PATH=${cmdValue(o.path)}"`,
    ...(o.hubHome ? [`set "HUB_HOME=${cmdValue(o.hubHome)}"`] : []),
    ...(o.claudeConfigDir ? [`set "CLAUDE_CONFIG_DIR=${cmdValue(o.claudeConfigDir)}"`] : []),
    `cd /d ${cmdQuote(o.hubDir)}`,
  ];
  const run = `${cmd} >> ${cmdQuote(o.logFile)} 2>&1`;
  if (o.keepAlive) {
    lines.push(':loop', run, 'timeout /t 10 /nobreak >nul', 'goto loop');
  } else {
    lines.push(run);
  }
  return `${lines.join('\r\n')}\r\n`;
}

export interface TaskXmlOpts {
  user: string;
  launcher: string;
  hubDir: string;
  description: string;
  /** Repeat every N seconds from registration on (the supervisor); omitted: start at logon and keep running. */
  intervalSeconds?: number;
  /** Registration time, for the repeating trigger's start boundary. */
  now?: Date;
}

/** Local time without zone, as Task Scheduler's StartBoundary takes it. */
function localIso(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Task Scheduler XML (schema 1.2) for one hub task. */
export function taskXml(o: TaskXmlOpts): string {
  const user = xmlEscape(o.user);
  const repeating = o.intervalSeconds !== undefined;
  const minutes = Math.max(1, Math.round((o.intervalSeconds ?? 60) / 60));
  const triggers = repeating
    ? [
      `    <TimeTrigger>\n      <Repetition><Interval>PT${String(minutes)}M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>\n`
        + `      <StartBoundary>${localIso(o.now ?? new Date())}</StartBoundary>\n      <Enabled>true</Enabled>\n    </TimeTrigger>`,
      `    <LogonTrigger>\n      <Enabled>true</Enabled>\n      <UserId>${user}</UserId>\n    </LogonTrigger>`,
    ]
    : [`    <LogonTrigger>\n      <Enabled>true</Enabled>\n      <UserId>${user}</UserId>\n    </LogonTrigger>`];
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    `  <RegistrationInfo>\n    <Description>${xmlEscape(o.description)}</Description>\n  </RegistrationInfo>`,
    `  <Triggers>\n${triggers.join('\n')}\n  </Triggers>`,
    '  <Principals>',
    `    <Principal id="Author">\n      <UserId>${user}</UserId>\n      <LogonType>InteractiveToken</LogonType>\n      <RunLevel>LeastPrivilege</RunLevel>\n    </Principal>`,
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    `    <ExecutionTimeLimit>${repeating ? 'PT30M' : 'PT0S'}</ExecutionTimeLimit>`,
    '    <IdleSettings>\n      <StopOnIdleEnd>false</StopOnIdleEnd>\n      <RestartOnIdle>false</RestartOnIdle>\n    </IdleSettings>',
    '    <Enabled>true</Enabled>',
    '  </Settings>',
    '  <Actions Context="Author">',
    `    <Exec>\n      <Command>conhost.exe</Command>\n      <Arguments>${xmlEscape(`--headless cmd.exe /d /c "${o.launcher}"`)}</Arguments>\n`
      + `      <WorkingDirectory>${xmlEscape(o.hubDir)}</WorkingDirectory>\n    </Exec>`,
    '  </Actions>',
    '</Task>',
    '',
  ].join('\n');
}

/** Write the launcher and the task XML (UTF-16 LE with BOM, which schtasks /XML expects); returns both paths. */
export function writeTaskFiles(launchDir: string, task: string, launcher: string, xml: (launcherPath: string) => string): { launcherPath: string; xmlPath: string } {
  mkdirSync(launchDir, { recursive: true });
  const base = SERVICE_MARKER[task] ?? task.replace(/[^a-z0-9-]+/gi, '-');
  const launcherPath = path.join(launchDir, `${base}.cmd`);
  const xmlPath = path.join(launchDir, `${base}.xml`);
  writeFileSync(launcherPath, launcher);
  writeFileSync(xmlPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml(launcherPath), 'utf16le')]));
  return { launcherPath, xmlPath };
}

/**
 * Commands that restart a hub task: kill the process tree of its hub command (found by `--service <marker>`; the
 * launcher loop starts it again), then `schtasks /Run` in case the launcher itself is gone (IgnoreNew makes this a
 * no-op while it runs).
 */
export function restartCommands(task: string): { cmd: string; args: string[] }[] {
  const marker = SERVICE_MARKER[task];
  if (!marker) throw new Error(`unknown hub task ${task}`);
  const ps = "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like "
    + `'*--service ${marker}*' } | ForEach-Object { taskkill.exe /PID $_.ProcessId /T /F | Out-Null }`;
  return [
    { cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', ps] },
    { cmd: 'schtasks', args: ['/Run', '/TN', task] },
  ];
}

/** Kill a task's launcher loop (the headless console running `<marker>.cmd`) with everything under it. */
export function launcherKillCommand(task: string): { cmd: string; args: string[] } {
  const marker = SERVICE_MARKER[task];
  if (!marker) throw new Error(`unknown hub task ${task}`);
  const ps = "Get-CimInstance Win32_Process -Filter \"Name='conhost.exe' OR Name='cmd.exe'\" | Where-Object { $_.CommandLine -like "
    + `'*\\launch\\${marker}.cmd*' } | ForEach-Object { taskkill.exe /PID $_.ProcessId /T /F | Out-Null }`;
  return { cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', ps] };
}
