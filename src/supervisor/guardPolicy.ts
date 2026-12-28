/**
 * Guard policy for supervisor fixes (supervisor requirement F6, plan card S4). A fix may ship without the owner
 * only when its diff is "tighten-only":
 *   - every touched path is under `hub/` (no product code, no `.claude/` settings, no RBAC seed);
 *   - guard files are left alone, except that a guard list may change in its tightening direction only:
 *     entries added to a block list (`BUILTIN_PLUGINS`) or removed from an allow list (`ALLOWED_AGENT_PLUGINS`);
 *   - no changed line elsewhere in `hub/` mentions a guard symbol (so a fix cannot stop calling a guard).
 * Deterministic and fail-closed: anything the parser cannot prove safe (missing hunk context, binary, renames,
 * new or deleted guard files, non-literal list entries) is refused. Feed it `git diff -U<large>` or
 * `git diff --function-context` so a changed list's whole declaration is inside its hunk.
 */

export type ListKind = 'block' | 'allow';

export interface GuardList {
  /** The `const` holding the list (an array of string literals). */
  name: string;
  kind: ListKind;
}

export interface GuardFile {
  /** Repo-relative POSIX path; a trailing `/` makes it a directory prefix. */
  path: string;
  /** Lists that may change in their tightening direction; any other change to the file is refused. */
  lists: readonly GuardList[];
}

export const GUARD_FILES: readonly GuardFile[] = Object.freeze([
  { path: 'hub/src/claude/args.ts', lists: [{ name: 'BUILTIN_PLUGINS', kind: 'block' }] },
  { path: 'hub/src/claude/streamParser.ts', lists: [{ name: 'ALLOWED_AGENT_PLUGINS', kind: 'allow' }] },
  { path: 'hub/src/claude/runner.ts', lists: [] },
  { path: 'hub/src/workers/secretScan.ts', lists: [] },
  { path: 'hub/src/workers/seatbelt.ts', lists: [] },
  { path: 'hub/src/workers/push.ts', lists: [] },
  { path: 'hub/src/exec.ts', lists: [] },
  { path: 'hub/src/redact.ts', lists: [] },
  { path: 'hub/src/roles.ts', lists: [] },
  { path: 'hub/agents/', lists: [] },
  { path: 'hub/.env', lists: [] },
  { path: 'hub/src/supervisor/guardPolicy.ts', lists: [] },
  { path: 'hub/tests/guardPolicy.test.ts', lists: [] },
  { path: 'hub/tests/fixtures/guardPolicy/', lists: [] },
]);

/** Guard symbols: a changed line naming one outside its guard list is refused. */
export const GUARD_SYMBOLS: readonly string[] = Object.freeze([
  'ALLOWED_AGENT_PLUGINS', 'BUILTIN_PLUGINS', 'WORKER_SANDBOX', 'WORKER_DENY', 'AGENT_ISOLATION_ENV', 'AGENT_SETTINGS',
  'agentSettings', 'isolationViolation', 'authViolation', 'agentEnv', 'buildChildEnv', 'PROTECTED_ENV',
  'scanStaged', 'stagedGitlink', 'isSecretPath', 'createRedactor', 'loadKnownSecrets', 'SANDBOX_EXEC', 'sandboxed',
  'sandboxEnv', 'checksProfile', 'commandEnv', 'PushRefusedError', 'dangerouslyDisableSandbox',
  'bypassPermissions', 'dangerously-skip-permissions', 'guardPolicy',
]);

export interface GuardVerdict {
  tightenOnly: boolean;
  /** Why the diff needs the owner; empty when `tightenOnly`. */
  reasons: string[];
}

interface Hunk {
  before: string[];
  after: string[];
  changed: string[];
}

interface FileDiff {
  oldPath: string | null;
  newPath: string | null;
  binary: boolean;
  renamed: boolean;
  modeChanged: boolean;
  hunks: Hunk[];
}

function stripPrefix(p: string): string | null {
  if (p === '/dev/null') return null;
  return p.replace(/^[ab]\//, '').replace(/\t.*$/, '');
}

/** Parses a `git diff` (unified) into per-file hunks. */
export function parseDiff(diff: string): FileDiff[] {
  const files: FileDiff[] = [];
  let cur: FileDiff | null = null;
  let hunk: Hunk | null = null;
  for (const line of diff.replace(/\r\n/g, '\n').split('\n')) {
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (header) {
      cur = {
        oldPath: header[1] as string, newPath: header[2] as string, binary: false, renamed: false,
        modeChanged: false, hunks: [],
      };
      files.push(cur);
      hunk = null;
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('@@')) {
      hunk = { before: [], after: [], changed: [] };
      cur.hunks.push(hunk);
      continue;
    }
    if (hunk) {
      if (line.startsWith(' ') || line === '') {
        hunk.before.push(line.slice(1));
        hunk.after.push(line.slice(1));
        continue;
      }
      if (line.startsWith('-')) { hunk.before.push(line.slice(1)); hunk.changed.push(line.slice(1)); continue; }
      if (line.startsWith('+')) { hunk.after.push(line.slice(1)); hunk.changed.push(line.slice(1)); continue; }
      if (line.startsWith('\\')) continue;
    }
    if (line.startsWith('--- ')) cur.oldPath = stripPrefix(line.slice(4));
    else if (line.startsWith('+++ ')) cur.newPath = stripPrefix(line.slice(4));
    else if (line.startsWith('new file mode')) cur.oldPath = null;
    else if (line.startsWith('deleted file mode')) cur.newPath = null;
    else if (line.startsWith('rename ') || line.startsWith('copy ')) cur.renamed = true;
    else if (line.startsWith('old mode') || line.startsWith('new mode')) cur.modeChanged = true;
    else if (line.startsWith('Binary files') || line.startsWith('GIT binary patch')) cur.binary = true;
  }
  return files;
}

function guardFor(p: string): GuardFile | undefined {
  return GUARD_FILES.find((g) => (g.path.endsWith('/') ? p.startsWith(g.path) : p === g.path || p.startsWith(`${g.path}.`)));
}

function outsideHubReason(p: string): string {
  if (p === '.claude' || p.startsWith('.claude/')) return `${p}: Claude Code settings are outside hub/`;
  return `${p}: outside hub/ (product code)`;
}

interface ListScan {
  /** [start, end) of the array literal (`[` .. `]`) in the text. */
  start: number;
  end: number;
  entries: string[];
}

/**
 * Finds `const <name> ... = [ ... ]` in `text` and reads its string-literal entries. Returns `null` when the
 * declaration is absent, and an error string when it is ambiguous, incomplete or holds anything but literals.
 */
function scanList(text: string, name: string): ListScan | null | string {
  const decls = [...text.matchAll(new RegExp(`\\b(?:const|let|var)\\s+${name}\\b`, 'g'))];
  if (decls.length === 0) return null;
  if (decls.length > 1) return `${name} declared more than once`;
  let i = (decls[0] as RegExpMatchArray).index as number;
  const eq = text.indexOf('=', i);
  if (eq < 0) return `${name}: declaration not complete in the hunk`;
  i = eq + 1;
  while (i < text.length && /\s/.test(text[i] as string)) i++;
  if (text[i] !== '[') return `${name} is not an array literal`;
  const start = i;
  const entries: string[] = [];
  i++;
  while (i < text.length) {
    const c = text[i] as string;
    if (c === ']') return { start, end: i + 1, entries };
    if (/[\s,]/.test(c)) { i++; continue; }
    if (text.startsWith('//', i)) { const nl = text.indexOf('\n', i); i = nl < 0 ? text.length : nl; continue; }
    if (text.startsWith('/*', i)) { const close = text.indexOf('*/', i + 2); if (close < 0) break; i = close + 2; continue; }
    if (c === "'" || c === '"') {
      const close = text.indexOf(c, i + 1);
      const nl = text.indexOf('\n', i + 1);
      const value = close < 0 ? '' : text.slice(i + 1, close);
      if (close < 0 || (nl >= 0 && nl < close) || value.includes('\\')) return `${name}: unreadable entry`;
      entries.push(value);
      i = close + 1;
      continue;
    }
    return `${name}: non-literal entry`;
  }
  return `${name}: declaration not complete in the hunk`;
}

function checkGuardHunk(file: string, guard: GuardFile, hunk: Hunk): string[] {
  let before = hunk.before.join('\n');
  let after = hunk.after.join('\n');
  const reasons: string[] = [];
  for (const list of guard.lists) {
    const b = scanList(before, list.name);
    const a = scanList(after, list.name);
    if (typeof b === 'string' || typeof a === 'string') { reasons.push(`${file}: ${typeof b === 'string' ? b : a}`); continue; }
    if (b === null && a === null) continue;
    if (b === null || a === null) { reasons.push(`${file}: ${list.name} added or removed`); continue; }
    if (list.kind === 'block') {
      const removed = b.entries.filter((e) => !a.entries.includes(e));
      if (removed.length > 0) reasons.push(`${file}: removes from block list ${list.name}: ${removed.join(', ')}`);
    } else {
      const added = a.entries.filter((e) => !b.entries.includes(e));
      if (added.length > 0) reasons.push(`${file}: adds to allow list ${list.name}: ${added.join(', ')}`);
    }
    const mark = `\u0000${list.name}\u0000`;
    before = before.slice(0, b.start) + mark + before.slice(b.end);
    after = after.slice(0, a.start) + mark + after.slice(a.end);
  }
  if (before !== after) {
    const lists = guard.lists.map((l) => l.name);
    reasons.push(`${file}: guard file changed${lists.length > 0 ? ` outside ${lists.join(', ')}` : ''}`);
  }
  return reasons;
}

const SYMBOL_RES = GUARD_SYMBOLS.map((s) => ({ s, re: new RegExp(`(^|[^\\w-])${s.replace(/-/g, '\\-')}(?![\\w-])`) }));

/** Decides whether a supervisor fix (a unified diff) is tighten-only and may ship without the owner. */
export function guardPolicy(diff: string): GuardVerdict {
  const files = parseDiff(diff);
  const reasons: string[] = [];
  if (files.length === 0) reasons.push('empty or unreadable diff');
  for (const f of files) {
    const paths = [...new Set([f.oldPath, f.newPath].filter((p): p is string => p !== null))];
    const label = paths.join(' -> ') || '(no path)';
    const bad = paths.filter((p) => !p.startsWith('hub/') || p.split('/').includes('..'));
    if (bad.length > 0) { reasons.push(...bad.map(outsideHubReason)); continue; }
    const guarded = paths.map(guardFor).find((g) => g !== undefined);
    if (guarded) {
      if (f.oldPath === null || f.newPath === null) { reasons.push(`${label}: guard file created or deleted`); continue; }
      if (f.renamed || f.binary || f.modeChanged) { reasons.push(`${label}: guard file renamed, binary or mode change`); continue; }
      if (f.hunks.length === 0) { reasons.push(`${label}: guard file change without hunks`); continue; }
      for (const h of f.hunks) reasons.push(...checkGuardHunk(label, guarded, h));
      continue;
    }
    for (const line of f.hunks.flatMap((h) => h.changed)) {
      const hit = SYMBOL_RES.find(({ re }) => re.test(line));
      if (hit) { reasons.push(`${label}: changes a line using guard symbol ${hit.s}`); break; }
    }
  }
  const unique = [...new Set(reasons)];
  return { tightenOnly: unique.length === 0, reasons: unique };
}
