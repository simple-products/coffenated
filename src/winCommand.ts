import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Windows command resolution for shell-less spawns. `spawn` (CreateProcess) only finds `.exe`/`.com` files, so
 * `npm`/`npx` (which are `npm.cmd`/`npx.cmd` batch shims in a stock Node install) fail with ENOENT, and Node
 * refuses to run a `.cmd`/`.bat` file without a shell (EINVAL since the 2024 batch-file security fix).
 *
 * resolveSpawn finds the command on PATH with PATHEXT; a batch file is run as `cmd.exe /d /s /c "<line>"` with
 * every token quoted and cmd.exe metacharacters caret-escaped (the cross-spawn scheme), so arguments are never
 * parsed by the shell. On other platforms, and for real executables, the command is returned unchanged.
 */

const META = /[()\][%!^"`<>&|;, *?]/g;

/** Quote one argument for CommandLineToArgvW, then caret-escape it for cmd.exe (twice for node_modules/.bin shims). */
export function escapeCmdArg(arg: string, doubleEscape: boolean): string {
  let a = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  a = `"${a}"`.replace(META, '^$&');
  return doubleEscape ? a.replace(META, '^$&') : a;
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

const isFile = (p: string): boolean => {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
};

/** The file Windows would run for `cmd` (PATH x PATHEXT search for a bare name), or null when none is found. */
export function whichWindows(cmd: string, env: NodeJS.ProcessEnv, cwd: string): string | null {
  const exts = (envValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const hasExt = path.extname(cmd) !== '';
  const candidates = (base: string): string[] => (hasExt ? [base] : exts.map((e) => base + e.toLowerCase()));
  if (/[\\/]/.test(cmd)) {
    return candidates(path.resolve(cwd, cmd)).find(isFile) ?? null;
  }
  const dirs = (envValue(env, 'PATH') ?? '').split(';').filter(Boolean);
  for (const dir of dirs) {
    const hit = candidates(path.join(dir, cmd)).find(isFile);
    if (hit) return hit;
  }
  return null;
}

export interface SpawnSpec {
  cmd: string;
  args: string[];
  /** Pass to spawn: the command line is already quoted for cmd.exe. */
  windowsVerbatimArguments?: boolean;
}

/** How to spawn `cmd args` without a shell on `platform` (see the module comment). */
export function resolveSpawn(
  cmd: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, platform: NodeJS.Platform = process.platform,
): SpawnSpec {
  if (platform !== 'win32') return { cmd, args };
  const file = whichWindows(cmd, env, cwd);
  if (!file || !/\.(cmd|bat)$/i.test(file)) return { cmd, args };
  const doubleEscape = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(file);
  const line = [path.normalize(file).replace(META, '^$&'), ...args.map((a) => escapeCmdArg(a, doubleEscape))].join(' ');
  return {
    cmd: envValue(env, 'COMSPEC') ?? 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  };
}
