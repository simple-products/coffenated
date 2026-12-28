import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandEnv } from '../exec.js';
import { realish } from './paths.js';

/** macOS Seatbelt launcher used to run agent-written code (the hub checks in a worker worktree). */
export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** Variables that would let sandboxed code reach the owner's credentials (ssh agent, askpass helpers). */
const CREDENTIAL_ENV = ['SSH_AUTH_SOCK', 'GIT_ASKPASS', 'SSH_ASKPASS'];

/** What agent-written code run by the hub (worker checks) may touch. */
export interface SandboxPolicy {
  /** The card's worktree: the only readable place under `dataDir` and (with the temp dirs) the only writable one. */
  writableRoot: string;
  /** The hub package dir; its `.env` (Telegram token and other hub secrets) is unreadable. */
  hubDir: string;
  /** The hub data dir (hub.db, other cards' worktrees, the observed clone): unreadable except `writableRoot`. */
  dataDir: string;
  /** The dashboard port: no outbound connection to it on localhost (0 = unknown, no rule). */
  dashboardPort: number;
}

/** A Seatbelt string literal: backslash and double quote escaped; control characters refused. */
function sbString(s: string): string {
  if (/[\u0000-\u001f]/.test(s)) throw new Error('sandbox path contains a control character');
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function real(p: string): string {
  return realpathSync.native(p);
}

/** `p` as given and with symlinks resolved (both when they differ): Seatbelt matches the resolved path. */
function bothForms(p: string): string[] {
  return [...new Set([path.resolve(p), realish(p)])];
}

/** Where the cached `node_modules` live (see workers/depCache.ts): a card's node_modules is a symlink into it. */
export const DEP_CACHE_DIR = 'depcache';

/**
 * No reading hub/.env or anything under the data dir, except the worktree itself and the dependency cache (later
 * rules win). The cache is npm packages only and, like everything outside the worktree, never writable.
 */
function readRules(p: SandboxPolicy): string[] {
  const denied = [
    ...bothForms(path.join(p.hubDir, '.env')).map((f) => `(literal ${sbString(f)})`),
    ...bothForms(p.dataDir).map((d) => `(subpath ${sbString(d)})`),
  ];
  const own = [...bothForms(p.writableRoot), ...bothForms(path.join(p.dataDir, DEP_CACHE_DIR))]
    .map((d) => `(subpath ${sbString(d)})`);
  return [`(deny file-read-data ${denied.join(' ')})`, `(allow file-read-data ${own.join(' ')})`];
}

function networkRules(port: number): string[] {
  const rules = [
    '(deny network*)',
    '(allow network* (remote ip "localhost:*"))',
    '(allow network* (local ip "localhost:*"))',
  ];
  // After the localhost allow so it wins: worker code must never reach the dashboard's approve endpoint.
  // "*:port" (not "localhost:port") also covers ::ffff:127.0.0.1, which the localhost rule misses.
  if (port > 0) rules.push(`(deny network-outbound (remote ip "*:${port}"))`);
  return rules;
}

/**
 * Binding (listening on) a Unix socket of its own under the temp dir: headless Chrome (frontend-smoke) aborts
 * without its profile-singleton socket. Bind/listen only; connecting to someone else's socket (ssh-agent, docker)
 * stays denied.
 */
function unixSocketRule(tmp: string): string {
  return `(allow network-bind network-inbound (local unix-socket (subpath ${sbString(tmp)})))`;
}

/**
 * Seatbelt profile: everything allowed except network (localhost only, never the dashboard port; Unix sockets
 * only bound by the code itself under the temp dir),
 * LaunchServices/AppleEvents IPC and `open`/`osascript` (which would make another app run code outside the
 * sandbox), reading hub/.env or the data dir other than the worktree (file contents; stat/realpath still work),
 * and file writes (only the worktree, the temp dirs and /dev/null, /dev/tty).
 */
export function checksProfile(p: SandboxPolicy): string {
  const roots = [real(p.writableRoot), real(os.tmpdir()), '/private/tmp', '/private/var/folders'];
  return [
    '(version 1)',
    '(allow default)',
    ...networkRules(p.dashboardPort),
    unixSocketRule(real(os.tmpdir())),
    '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.coreservices.appleevents"))',
    '(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/osascript"))',
    ...readRules(p),
    '(deny file-write*)',
    `(allow file-write* ${roots.map((r) => `(subpath ${sbString(r)})`).join(' ')} (literal "/dev/null") (literal "/dev/tty"))`,
  ].join(' ');
}

/** commandEnv for `cmd` (plus `extra`) without the credential-forwarding variables. */
export function sandboxEnv(cmd: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = commandEnv(cmd, extra);
  for (const k of CREDENTIAL_ENV) delete env[k];
  return env;
}

/**
 * How agent-written code run by the hub is contained (config `sandbox`): `seatbelt` (macOS sandbox-exec, the
 * default) or `none` (no OS sandbox: the only choice off macOS, and one the owner has to make explicitly).
 */
export type SandboxMode = 'seatbelt' | 'none';

let sandboxMode: SandboxMode = 'seatbelt';

/** Set from the config at bootstrap. */
export function setSandboxMode(mode: SandboxMode): void {
  sandboxMode = mode;
}

export function getSandboxMode(): SandboxMode {
  return sandboxMode;
}

export class SandboxUnavailableError extends Error {
  constructor(platform: string) {
    super(`the checks sandbox (sandbox-exec) is macOS-only and this is ${platform}: set "sandbox": "none" in hub.config.json `
      + 'to run agent-written code (worker checks) without an OS sandbox');
    this.name = 'SandboxUnavailableError';
  }
}

/**
 * `cmd args` wrapped in `sandbox-exec -p <profile>` (see checksProfile). With sandbox mode `none` the command is
 * returned as is; with `seatbelt` off macOS it throws SandboxUnavailableError instead of running unsandboxed.
 */
export function sandboxed(
  cmd: string, args: string[], policy: SandboxPolicy, platform: NodeJS.Platform = process.platform,
): { cmd: string; args: string[] } {
  if (sandboxMode === 'none') return { cmd, args };
  if (platform !== 'darwin') throw new SandboxUnavailableError(platform);
  return { cmd: SANDBOX_EXEC, args: ['-p', checksProfile(policy), cmd, ...args] };
}
