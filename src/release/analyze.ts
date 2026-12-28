import { commandEnv, hubGitArgs, type Exec } from '../exec.js';
import { bumpFor, parseCommit, type ParsedCommit } from './conventional.js';
import { applyBump, compareVersions, formatVersion, parseTag, type Bump, type Version } from './semver.js';

export interface ReleaseAnalysis {
  lastTag: string | null;
  lastTagDate: string | null;
  /** Full sha the ref resolves to. */
  target: string;
  commits: ParsedCommit[];
  bump: Bump | null;
  /** Next version without the `v`; null when nothing is releasable. */
  next: string | null;
}

const GIT_TIMEOUT_MS = 60_000;

async function git(exec: Exec, repo: string, args: string[]): Promise<string> {
  const r = await exec('git', hubGitArgs(args), { cwd: repo, timeoutMs: GIT_TIMEOUT_MS, env: commandEnv('git') });
  if (r.code !== 0) {
    throw new Error(`git ${args[0] ?? ''} failed (${r.timedOut ? 'timed out' : `exit ${String(r.code)}`}): ${r.stderr.slice(-500)}`.trim());
  }
  return r.stdout;
}

interface TagInfo { tag: string; date: string | null; version: Version }

async function newestTag(exec: Exec, repo: string, ref: string): Promise<TagInfo | null> {
  const out = await git(exec, repo, [
    'for-each-ref', '--merged', ref, '--sort=-v:refname',
    '--format=%(refname:short)%1f%(creatordate:iso-strict)', 'refs/tags',
  ]);
  let best: TagInfo | null = null;
  for (const line of out.split('\n')) {
    const [tag = '', date = ''] = line.split('\x1f');
    const version = parseTag(tag.trim());
    if (version && (best === null || compareVersions(version, best.version) > 0)) {
      best = { tag: tag.trim(), date: date.trim() || null, version };
    }
  }
  return best;
}

async function commitsSince(exec: Exec, repo: string, tag: string | null, ref: string): Promise<ParsedCommit[]> {
  const out = await git(exec, repo, [
    'log', '--no-merges', '--format=%H%x1f%s%x1f%b%x1e', tag ? `${tag}..${ref}` : ref,
  ]);
  const commits: ParsedCommit[] = [];
  for (const rec of out.split('\x1e')) {
    const [sha = '', subject = '', body = ''] = rec.replace(/^\n+/, '').split('\x1f');
    if (sha.trim()) commits.push(parseCommit(sha.trim(), subject, body));
  }
  return commits;
}

/** Reads tags and commits of `ref` (default origin/main) and works out the next release. Never writes. */
export async function analyzeRelease(repo: string, exec: Exec, ref = 'origin/main'): Promise<ReleaseAnalysis> {
  const last = await newestTag(exec, repo, ref);
  const commits = await commitsSince(exec, repo, last?.tag ?? null, ref);
  const target = (await git(exec, repo, ['rev-parse', `${ref}^{commit}`])).trim();
  const bump = bumpFor(commits, last?.version ?? null);
  let next: string | null = null;
  if (bump !== null) next = last ? formatVersion(applyBump(last.version, bump)) : '0.1.0';
  return { lastTag: last?.tag ?? null, lastTagDate: last?.date ?? null, target, commits, bump, next };
}
