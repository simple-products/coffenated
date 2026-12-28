import { HUB_ENV_FILE } from '../hubDir.js';

export interface AgentCallSpec {
  claudeBin: string;
  cwd: string;
  prompt: string;
  systemPromptFile: string;
  tools: string[];
  allowedTools: string[];
  maxTurns: number;
  model?: string;
  tokenBudget: number;
  timeoutMs: number;
  /** Editing (worker) calls: OS sandbox for Bash, writes limited to `cwd`, no network (WORKER_SANDBOX). */
  sandbox?: boolean;
  /**
   * Editing call without Claude Code's sandbox (config `sandbox: none`, e.g. on Windows where it is unavailable):
   * the WORKER_DENY rules still apply. Ignored when `sandbox` is set.
   */
  editing?: boolean;
}

/**
 * Claude Code's bundled plugins (ids `<name>@builtin`, CLI 2.1.x). `--setting-sources ""` already keeps the
 * owner's installed plugins out, but bundled ones still load; flag settings (`--settings`) still apply under
 * `--setting-sources ""`, so they are switched off there. `hub smoke` fails if any plugin still loads.
 */
export const BUILTIN_PLUGINS = [
  'agents-md', 'claude-test', 'diff', 'easel', 'mermaid', 'plugin-authoring', 'privacy', 'promos', 'responsive-mode',
  'sec-default', 'telemetry', 'tips', 'verbs',
  // CLI 2.1.333 ids some bundled plugins as `cc-plugin-<name>@builtin`; `cc-plugin-verbs` loaded in worker calls
  // and failed every card with an isolation breach (2026-12-01). The two org-policy ones stay allowed (streamParser).
  'cc-plugin-diff', 'cc-plugin-easel', 'cc-plugin-plugin-authoring', 'cc-plugin-promos', 'cc-plugin-verbs',
] as const;

const NO_PLUGINS = Object.fromEntries(BUILTIN_PLUGINS.map((name) => [`${name}@builtin`, false]));

/** Flag settings for every agent call: no plugins. */
export const AGENT_SETTINGS = JSON.stringify({ enabledPlugins: NO_PLUGINS });

/**
 * Claude Code sandbox for editing (worker) calls. Bash and everything it spawns (npm scripts, vitest/jest/eslint
 * configs the agent may have written) runs under the macOS Seatbelt sandbox: writes only in the working
 * directory (the hub worktree; Claude Code's own temp dir aside), no network at all (empty allowlist, strict),
 * and no unsandboxed fallback: a missing sandbox stops the call instead of running commands unsandboxed.
 * Sandboxed commands still need an allowedTools pattern (autoAllowBashIfSandboxed off).
 */
export const WORKER_SANDBOX = Object.freeze({
  enabled: true,
  failIfUnavailable: true,
  allowUnsandboxedCommands: false,
  autoAllowBashIfSandboxed: false,
  network: { allowedDomains: [], strictAllowlist: true, allowLocalBinding: false, allowAllUnixSockets: false },
  // hub/.env holds the Telegram tokens; sandboxed Bash must not read it.
  filesystem: { denyRead: [HUB_ENV_FILE] },
});

/**
 * Deny rules for editing calls: the worktree's `.git` pointer file and any `.git` dir under it, and reading
 * hub/.env with the Read tool (`//` = absolute path in permission rules).
 */
export const WORKER_DENY = Object.freeze([
  'Edit(./.git)', 'Edit(./.git/**)', 'Edit(./**/.git/**)', `Read(${absoluteRulePrefix(HUB_ENV_FILE)})`,
]);

/**
 * `cwd` as the absolute prefix of a permission rule (`//` + POSIX path, no trailing slash). Windows paths take
 * Claude Code's POSIX form (`C:\work` -> `//c/work`).
 */
export function absoluteRulePrefix(cwd: string): string {
  const posix = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const drive = /^([A-Za-z]):(\/.*)?$/.exec(posix);
  const abs = drive ? `/${(drive[1] as string).toLowerCase()}${drive[2] ?? ''}` : posix;
  return `/${abs.startsWith('/') ? abs : `/${abs}`}`;
}

/**
 * Anchor a `Tool(./…)` rule to `cwd`: Claude Code resolves `./` against its current working directory, which
 * follows a `cd` in Bash, so a relative rule would move with it. Other entries are returned unchanged; Bash
 * patterns are command prefixes, not paths, so they are never rewritten. roles.ts already refuses `..` in
 * `./` rules, so the result stays inside `cwd`.
 */
export function anchorRule(entry: string, cwd: string): string {
  const m = /^([A-Za-z]+)\(\.\/(.*)\)$/.exec(entry.trim());
  if (!m || (m[1] as string).toLowerCase() === 'bash') return entry;
  return `${m[1] as string}(${absoluteRulePrefix(cwd)}/${m[2] as string})`;
}

/**
 * The `--settings` JSON for a call: AGENT_SETTINGS, plus the deny rules for editing calls and the sandbox for
 * sandboxed ones (`editing` without `sandbox`: deny rules only).
 */
export function agentSettings(spec: Pick<AgentCallSpec, 'sandbox' | 'editing' | 'cwd'>): string {
  if (!spec.sandbox && !spec.editing) return AGENT_SETTINGS;
  return JSON.stringify({
    enabledPlugins: NO_PLUGINS,
    ...(spec.sandbox ? { sandbox: WORKER_SANDBOX } : {}),
    permissions: { deny: WORKER_DENY.map((r) => anchorRule(r, spec.cwd)) },
  });
}

/**
 * Environment every agent call gets on top of the stripped parent env: no CLAUDE.md files (user, project or
 * ancestor directories of the observed clone) and no auto-memory. Hub roles get the context they need via
 * their system prompt and `contextFiles`, never from the owner's interactive setup (spec call 16).
 * Bash also returns to the call's working directory after every command, so a `cd backend` cannot move the
 * cwd that tools and relative paths resolve against.
 */
export const AGENT_ISOLATION_ENV: Readonly<Record<string, string>> = Object.freeze({
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1',
});

/** argv for a headless, isolated claude call. Never includes the prompt (it goes via stdin). */
export function buildClaudeArgs(spec: AgentCallSpec): string[] {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--setting-sources', '',
    '--settings', agentSettings(spec),
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--permission-mode', 'dontAsk',
    '--max-turns', String(spec.maxTurns),
    '--append-system-prompt-file', spec.systemPromptFile,
    '--tools', spec.tools.join(','),
  ];
  if (spec.allowedTools.length > 0) {
    args.push('--allowedTools', spec.allowedTools.map((r) => anchorRule(r, spec.cwd)).join(','));
  }
  if (spec.model) args.push('--model', spec.model);
  return args;
}
