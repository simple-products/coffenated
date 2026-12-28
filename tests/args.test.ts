import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  AGENT_ISOLATION_ENV, AGENT_SETTINGS, BUILTIN_PLUGINS, absoluteRulePrefix, agentSettings, anchorRule, buildClaudeArgs,
  type AgentCallSpec,
} from '../src/claude/args.js';
import { loadRole } from '../src/roles.js';
import { agentEnv } from '../src/claude/runner.js';
import { HUB_ENV_FILE, HUB_HOME } from '../src/hubDir.js';

const base: AgentCallSpec = {
  claudeBin: 'claude',
  cwd: 'C:\\work',
  prompt: 'SECRET PROMPT',
  systemPromptFile: 'C:\\Users\\Ann Le\\hub data\\p.md',
  tools: ['Read', 'Grep'],
  allowedTools: ['Read', 'Bash(npm test:*)'],
  maxTurns: 5,
  tokenBudget: 1000,
  timeoutMs: 1000,
};

describe('buildClaudeArgs', () => {
  it('contains isolation flags and no prompt', () => {
    const a = buildClaudeArgs(base);
    expect(a.join('\u0000')).not.toContain('SECRET');
    expect(a.slice(0, 5)).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--setting-sources']);
    expect(a[a.indexOf('--setting-sources') + 1]).toBe('');
    expect(a[a.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(a).toContain('--no-session-persistence');
    expect(a).toContain('--strict-mcp-config');
    expect(a).toContain('--disable-slash-commands');
    expect(a[a.indexOf('--append-system-prompt-file') + 1]).toBe(base.systemPromptFile);
    expect(a[a.indexOf('--max-turns') + 1]).toBe('5');
  });

  it('switches off every bundled plugin through flag settings', () => {
    const a = buildClaudeArgs(base);
    const settings = JSON.parse(a[a.indexOf('--settings') + 1] ?? '{}') as { enabledPlugins: Record<string, boolean> };
    expect(Object.keys(settings.enabledPlugins)).toEqual(BUILTIN_PLUGINS.map((p) => `${p}@builtin`));
    expect(Object.values(settings.enabledPlugins).every((v) => v === false)).toBe(true);
    expect(a.indexOf('--settings')).toBeGreaterThan(a.indexOf('--setting-sources'));
  });

  it('agent env disables CLAUDE.md files and auto-memory, and still strips billing keys', () => {
    const isolation = {
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1',
    };
    expect(AGENT_ISOLATION_ENV).toEqual(isolation);
    const env = agentEnv({
      PATH: '/bin', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '0', CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '0',
    });
    expect(env).toEqual({ PATH: '/bin', ...isolation });
  });

  it('keeps paths with spaces as single elements', () => {
    const a = buildClaudeArgs(base);
    expect(a.filter((x) => x === 'C:\\Users\\Ann Le\\hub data\\p.md')).toHaveLength(1);
  });

  it('joins tool lists into one element each', () => {
    const a = buildClaudeArgs(base);
    expect(a[a.indexOf('--tools') + 1]).toBe('Read,Grep');
    expect(a[a.indexOf('--allowedTools') + 1]).toBe('Read,Bash(npm test:*)');
  });

  it('omits allowedTools when empty and adds model only when set', () => {
    const a = buildClaudeArgs({ ...base, allowedTools: [], model: 'opus' });
    expect(a).not.toContain('--allowedTools');
    expect(a[a.indexOf('--model') + 1]).toBe('opus');
    expect(buildClaudeArgs(base)).not.toContain('--model');
  });
});

describe('worker sandbox settings', () => {
  const settingsOf = (spec: AgentCallSpec): Record<string, unknown> => {
    const a = buildClaudeArgs(spec);
    return JSON.parse(a[a.indexOf('--settings') + 1] ?? '{}') as Record<string, unknown>;
  };

  it('read-only calls keep the plain plugin-off settings', () => {
    const a = buildClaudeArgs(base);
    expect(a[a.indexOf('--settings') + 1]).toBe(AGENT_SETTINGS);
    expect(settingsOf({ ...base, sandbox: false })).not.toHaveProperty('sandbox');
  });

  it('editing calls get the sandbox: on, no unsandboxed fallback, no network, patterns still required', () => {
    const s = settingsOf({ ...base, sandbox: true });
    expect(s.sandbox).toEqual({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: false,
      network: { allowedDomains: [], strictAllowlist: true, allowLocalBinding: false, allowAllUnixSockets: false },
      filesystem: { denyRead: [HUB_ENV_FILE] },
    });
    expect(s.permissions).toEqual({
      deny: ['Edit(//c/work/.git)', 'Edit(//c/work/.git/**)', 'Edit(//c/work/**/.git/**)', `Read(${absoluteRulePrefix(HUB_ENV_FILE)})`],
    });
    expect(HUB_ENV_FILE === path.join(HUB_HOME, '.env') && path.isAbsolute(HUB_ENV_FILE)).toBe(true);
    const plugins = s.enabledPlugins as Record<string, boolean>;
    expect(Object.keys(plugins)).toEqual(BUILTIN_PLUGINS.map((p) => `${p}@builtin`));
    expect(Object.values(plugins).every((v) => v === false)).toBe(true);
    const a = buildClaudeArgs({ ...base, sandbox: true });
    expect(a[a.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(a[a.indexOf('--setting-sources') + 1]).toBe('');
  });
});

describe('rules anchored to the working directory (a cd in Bash must not move them)', () => {
  const wt = '/Users/me/hub/data/worktrees/abc';
  const role = {
    ...base,
    cwd: wt,
    sandbox: true,
    allowedTools: ['Read', 'Edit(./**)', 'Write(./docs/research/**)', 'Read(./docs/**)', 'Bash(npx jest:*)', 'WebSearch'],
  };

  it('expands ./ allow rules to the absolute worktree path, leaving Bash and bare tools alone', () => {
    const a = buildClaudeArgs(role);
    expect(a[a.indexOf('--allowedTools') + 1]?.split(',')).toEqual([
      'Read', `Edit(/${wt}/**)`, `Write(/${wt}/docs/research/**)`, `Read(/${wt}/docs/**)`, 'Bash(npx jest:*)', 'WebSearch',
    ]);
    expect(a.join('\u0000')).not.toContain('(./');
  });

  it('expands ./ deny rules too', () => {
    const s = JSON.parse(agentSettings(role)) as { permissions: { deny: string[] } };
    expect(s.permissions.deny).toEqual([
      `Edit(/${wt}/.git)`, `Edit(/${wt}/.git/**)`, `Edit(/${wt}/**/.git/**)`, `Read(${absoluteRulePrefix(HUB_ENV_FILE)})`,
    ]);
  });

  it('builds the // prefix for POSIX and Windows working directories', () => {
    expect(absoluteRulePrefix('/srv/wt/')).toBe('//srv/wt');
    expect(absoluteRulePrefix('C:\\Users\\Ann Le\\wt')).toBe('//c/Users/Ann Le/wt');
    expect(anchorRule('Edit(./**)', 'D:\\wt')).toBe('Edit(//d/wt/**)');
  });

  it('a role rule outside the worktree is still refused before it could be anchored', () => {
    for (const rule of ['Edit(./../**)', 'Edit(//**)', 'Edit(~/**)', 'Edit(**)']) {
      const file = path.join(mkdtempSync(path.join(tmpdir(), 'role-')), 'r.md');
      writeFileSync(file, `---\nname: r\ndescription: d\ntools: [Read, Edit]\nallowedTools: ['${rule}']\nmaxTurns: 2\ncanEdit: true\n---\nbody\n`);
      expect(() => loadRole(file), rule).toThrow(/scoped to the working directory/);
    }
  });
});
