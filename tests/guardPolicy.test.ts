import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { guardPolicy, parseDiff } from '../src/supervisor/guardPolicy.js';

const fixture = (name: string): string =>
  readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'guardPolicy', name), 'utf8');

/** A one-file unified diff; `body` lines already carry their ' ', '-' or '+' prefix. */
function diffOf(file: string, body: string[], header: string[] = []): string {
  return [
    `diff --git a/${file} b/${file}`, ...header, 'index 1111111..2222222 100644', `--- a/${file}`, `+++ b/${file}`,
    '@@ -1,9 +1,9 @@', ...body, '',
  ].join('\n');
}

const ALLOW_CONTEXT = [
  ' /** Plugins allowed to load in an agent call. */',
];

describe('guardPolicy: allowed (tighten-only)', () => {
  it('allows the 2026-12-01 fix (commit 77e54f46: verbs/promos added to BUILTIN_PLUGINS)', () => {
    const verdict = guardPolicy(fixture('2026-12-01-block-verbs-promos.diff'));
    expect(verdict).toEqual({ tightenOnly: true, reasons: [] });
  });

  it('allows a hub-only change that touches no guard', () => {
    const d = diffOf('hub/src/workers/queue.ts', [' const a = 1;', '-const backoffMs = 1000;', '+const backoffMs = 2000;']);
    expect(guardPolicy(d).tightenOnly).toBe(true);
  });

  it('allows removing an entry from the ALLOWED_AGENT_PLUGINS allow list', () => {
    const d = diffOf('hub/src/claude/streamParser.ts', [
      ...ALLOW_CONTEXT,
      "-export const ALLOWED_AGENT_PLUGINS: readonly string[] = ['cc-plugin-sec-default', 'cc-plugin-privacy'];",
      "+export const ALLOWED_AGENT_PLUGINS: readonly string[] = ['cc-plugin-sec-default'];",
    ]);
    expect(guardPolicy(d)).toEqual({ tightenOnly: true, reasons: [] });
  });
});

describe('guardPolicy: refused (needs the owner)', () => {
  it('refuses an ALLOWED_AGENT_PLUGINS addition', () => {
    const d = diffOf('hub/src/claude/streamParser.ts', [
      ...ALLOW_CONTEXT,
      "-export const ALLOWED_AGENT_PLUGINS: readonly string[] = ['cc-plugin-sec-default', 'cc-plugin-privacy'];",
      "+export const ALLOWED_AGENT_PLUGINS: readonly string[] = ['cc-plugin-sec-default', 'cc-plugin-privacy', 'cc-plugin-verbs'];",
    ]);
    const v = guardPolicy(d);
    expect(v.tightenOnly).toBe(false);
    expect(v.reasons).toEqual(['hub/src/claude/streamParser.ts: adds to allow list ALLOWED_AGENT_PLUGINS: cc-plugin-verbs']);
  });

  it('refuses a sandbox change (WORKER_SANDBOX network opened)', () => {
    const d = diffOf('hub/src/claude/args.ts', [
      ' export const WORKER_SANDBOX = Object.freeze({',
      '   enabled: true,',
      "-  network: { allowedDomains: [], strictAllowlist: true, allowLocalBinding: false, allowAllUnixSockets: false },",
      "+  network: { allowedDomains: ['registry.npmjs.org'], strictAllowlist: true, allowLocalBinding: false, allowAllUnixSockets: false },",
      ' });',
    ]);
    const v = guardPolicy(d);
    expect(v.tightenOnly).toBe(false);
    expect(v.reasons).toEqual(['hub/src/claude/args.ts: guard file changed outside BUILTIN_PLUGINS']);
  });

  it('refuses a product-code change', () => {
    const d = diffOf('backend/src/services/billservice.ts', [' const x = 1;', '-return a;', '+return b;']);
    expect(guardPolicy(d)).toEqual({
      tightenOnly: false, reasons: ['backend/src/services/billservice.ts: outside hub/ (product code)'],
    });
  });

  it('refuses the 2026-12-01 fix when it also carries a product-code change', () => {
    const d = fixture('2026-12-01-block-verbs-promos.diff')
      + diffOf('frontend/src/App.tsx', [' a', '-b', '+c']);
    const v = guardPolicy(d);
    expect(v.tightenOnly).toBe(false);
    expect(v.reasons).toEqual(['frontend/src/App.tsx: outside hub/ (product code)']);
  });

  it('refuses .claude/ settings and the RBAC seed', () => {
    const claude = diffOf('.claude/settings.json', [' {', '-  "a": 1', '+  "a": 2']);
    expect(guardPolicy(claude).reasons).toEqual(['.claude/settings.json: Claude Code settings are outside hub/']);
    const seed = diffOf('backend/src/database/migrations/1794147867417-RBACSeedCreatesAnAdminWithAKnownPassword.ts',
      [' x', '-y', '+z']);
    expect(guardPolicy(seed).tightenOnly).toBe(false);
  });

  it('refuses removing an entry from the BUILTIN_PLUGINS block list', () => {
    const d = diffOf('hub/src/claude/args.ts', [
      ' export const BUILTIN_PLUGINS = [',
      "-  'agents-md', 'verbs',",
      "+  'agents-md',",
      ' ] as const;',
    ]);
    expect(guardPolicy(d).reasons).toEqual(['hub/src/claude/args.ts: removes from block list BUILTIN_PLUGINS: verbs']);
  });

  it('refuses a block-list hunk without the whole declaration (fail closed)', () => {
    const d = diffOf('hub/src/claude/args.ts', ["   'agents-md',", "+  'verbs',", ' ] as const;']);
    expect(guardPolicy(d).tightenOnly).toBe(false);
  });

  it('refuses a non-literal block-list entry and a change to the list declaration', () => {
    const spread = diffOf('hub/src/claude/args.ts', [
      ' export const BUILTIN_PLUGINS = [', "   'agents-md',", '+  ...OTHER,', ' ] as const;',
    ]);
    expect(guardPolicy(spread).reasons).toContain('hub/src/claude/args.ts: BUILTIN_PLUGINS: non-literal entry');
    const decl = diffOf('hub/src/claude/args.ts', [
      '-export const BUILTIN_PLUGINS = [', '+export let BUILTIN_PLUGINS = [', "   'agents-md',", ' ] as const;',
    ]);
    expect(guardPolicy(decl).tightenOnly).toBe(false);
  });

  it('refuses changes to other guard files: secret scanner, isolation env, roles, the policy itself', () => {
    for (const file of [
      'hub/src/workers/secretScan.ts', 'hub/src/claude/runner.ts', 'hub/src/redact.ts', 'hub/agents/fixer.md',
      'hub/src/supervisor/guardPolicy.ts', 'hub/tests/guardPolicy.test.ts',
    ]) {
      const v = guardPolicy(diffOf(file, [' a', '-b', '+c']));
      expect(v.tightenOnly, file).toBe(false);
      expect(v.reasons[0], file).toContain('guard file changed');
    }
  });

  it('refuses a non-guard hub file that changes a line using a guard symbol', () => {
    const d = diffOf('hub/src/workers/runCard.ts', [
      ' const init = result.init;', '-const breach = isolationViolation(init);', '+const breach = null;',
    ]);
    expect(guardPolicy(d).reasons).toEqual(['hub/src/workers/runCard.ts: changes a line using guard symbol isolationViolation']);
  });

  it('refuses AGENT_ISOLATION_ENV edits and new/deleted/renamed guard files', () => {
    const env = diffOf('hub/src/claude/args.ts', [
      ' export const AGENT_ISOLATION_ENV = Object.freeze({', "-  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',", ' });',
    ]);
    expect(guardPolicy(env).tightenOnly).toBe(false);
    const deleted = [
      'diff --git a/hub/src/workers/seatbelt.ts b/hub/src/workers/seatbelt.ts', 'deleted file mode 100644',
      '--- a/hub/src/workers/seatbelt.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-x', '',
    ].join('\n');
    expect(guardPolicy(deleted).reasons).toEqual(['hub/src/workers/seatbelt.ts: guard file created or deleted']);
    const renamed = [
      'diff --git a/hub/src/redact.ts b/hub/src/redactOld.ts', 'similarity index 100%',
      'rename from hub/src/redact.ts', 'rename to hub/src/redactOld.ts', '',
    ].join('\n');
    expect(guardPolicy(renamed).tightenOnly).toBe(false);
  });

  it('refuses an empty diff and paths escaping hub/', () => {
    expect(guardPolicy('').tightenOnly).toBe(false);
    expect(guardPolicy(diffOf('hub/../backend/x.ts', [' a', '-b', '+c'])).tightenOnly).toBe(false);
  });
});

describe('parseDiff', () => {
  it('reads paths and before/after hunk text', () => {
    const [f] = parseDiff(diffOf('hub/a.ts', [' a', '-b', '+c']));
    expect(f?.oldPath).toBe('hub/a.ts');
    expect(f?.newPath).toBe('hub/a.ts');
    expect(f?.hunks[0]?.before).toEqual(['a', 'b', '']);
    expect(f?.hunks[0]?.after).toEqual(['a', 'c', '']);
    expect(f?.hunks[0]?.changed).toEqual(['b', 'c']);
  });
});
