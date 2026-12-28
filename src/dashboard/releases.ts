import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { commandEnv, hubGitArgs } from '../exec.js';
import { compareVersions, parseTag, type Version } from '../release/semver.js';

export interface Release {
  tag: string;
  date: string;
  subject: string;
}

export type ExecFileFn = (cmd: string, args: string[], opts: { cwd: string }) => Promise<{ stdout: string }>;

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 5000;

export const defaultExec: ExecFileFn = async (cmd, args, opts) => {
  const { stdout } = await execFileAsync(cmd, args, {
    cwd: opts.cwd,
    env: commandEnv(cmd),
    shell: false,
    timeout: GIT_TIMEOUT_MS,
    encoding: 'utf8',
  });
  return { stdout };
};

const GIT_ARGS = [
  'for-each-ref',
  '--sort=-creatordate',
  '--format=%(refname:short)%09%(creatordate:iso-strict)%09%(subject)',
  'refs/tags',
];

/** Tags of the observed repo, newest first. Any failure (no git, not a repo, timeout) yields []. */
export async function readReleases(repo: string, exec: ExecFileFn = defaultExec): Promise<Release[]> {
  try {
    return await listTags(repo, exec);
  } catch {
    return [];
  }
}

/** Like readReleases but a failing git call rejects. */
async function listTags(repo: string, exec: ExecFileFn): Promise<Release[]> {
  const { stdout } = await exec('git', hubGitArgs(GIT_ARGS), { cwd: repo });
  const out: Release[] = [];
  for (const line of stdout.split('\n')) {
    const parts = line.replace(/\r$/, '').split('\t');
    if (parts.length !== 3) continue;
    const [tag, date, subject] = parts as [string, string, string];
    if (tag === '') continue;
    out.push({ tag, date, subject });
  }
  return out;
}

/** Newest strict `vX.Y.Z` tag by version (other tags are ignored), or null. */
function latestVersionTag(releases: Release[]): string | null {
  let best: { tag: string; version: Version } | null = null;
  for (const r of releases) {
    const version = parseTag(r.tag);
    if (version && (best === null || compareVersions(version, best.version) > 0)) best = { tag: r.tag, version };
  }
  return best?.tag ?? null;
}

/**
 * Commits on HEAD since the latest `vX.Y.Z` tag (all of HEAD with no tag); null on any failure.
 * Pass `known` (the tags already read) to skip a second `git for-each-ref`.
 */
export async function readUnreleasedCount(
  repo: string, exec: ExecFileFn = defaultExec, known?: Release[],
): Promise<number | null> {
  try {
    const tag = latestVersionTag(known ?? await listTags(repo, exec));
    const { stdout } = await exec('git', hubGitArgs(['rev-list', '--count', tag ? `${tag}..HEAD` : 'HEAD']), { cwd: repo });
    const text = stdout.trim();
    return /^\d+$/.test(text) ? Number(text) : null;
  } catch {
    return null;
  }
}
