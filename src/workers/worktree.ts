import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Card } from '../approvals/cardStore.js';
import { commandEnv, hubGitArgs, type Exec } from '../exec.js';
import { assertObservedClone } from '../reporter/observed.js';
import { assertNotInTempDir } from '../config.js';
import type { HubConfig } from '../types.js';
import { installDeps } from './depCache.js';
import { assertGitFileIntact, type Worktree } from './integrity.js';
import { isHubBranch, isUnderWorktrees, samePath, worktreesRoot } from './paths.js';

const GIT_TIMEOUT_MS = 120_000;
const CARD_ID_RE = /^[a-z0-9]{1,32}$/;
const SLUG_MAX = 40;
/** Non-cone sparse-checkout pattern of a researcher worktree: the top-level docs/ folder only. */
const DOCS_ONLY_PATTERN = '/docs/';

/**
 * `--force` or any prefix of it (git expands unambiguous long-option prefixes: `--forc`), or a short-flag
 * cluster holding `f` (`-f`, `-af`); `-F <file>` is not a force.
 */
const isForceFlag = (a: string): boolean =>
  (a.length >= 3 && '--force'.startsWith(a)) || /^-[A-Za-z]*f[A-Za-z]*$/.test(a);

/**
 * Run a command and return stdout; throws with the stderr tail on a non-zero exit. git commands get
 * HUB_GIT_CONFIG (no hooks, no fsmonitor); `git push` is refused (only push.ts pushes), and so is
 * `git tag` with a force flag (a tag is never moved).
 */
export async function runCmd(exec: Exec, cmd: string, args: string[], cwd: string,
  opts: { timeoutMs?: number; env?: Record<string, string> } = {}): Promise<string> {
  if (cmd === 'git' && args.includes('push')) throw new Error('git push only runs through pushHubBranch');
  if (cmd === 'git' && args.includes('tag') && args.some(isForceFlag)) throw new Error('git tag --force never runs');
  const argv = cmd === 'git' ? hubGitArgs(args) : args;
  const r = await exec(cmd, argv, { cwd, timeoutMs: opts.timeoutMs ?? GIT_TIMEOUT_MS, env: commandEnv(cmd, opts.env) });
  if (r.code !== 0 || r.timedOut) {
    const why = r.timedOut ? 'timed out' : `exit ${String(r.code)}`;
    throw new Error(`${cmd} ${args[0] ?? ''} failed (${why}): ${r.stderr.slice(-500)}`.trim());
  }
  return r.stdout;
}

function slug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, SLUG_MAX).replace(/-+$/, '');
}

function assertCardId(id: string): void {
  if (!CARD_ID_RE.test(id)) throw new Error(`invalid card id "${id}"`);
}

/** `hub/<id>-<slug(title)>`; the slug is lowercase [a-z0-9-], at most 40 chars, no leading/trailing '-'. */
export function branchName(card: Card): string {
  assertCardId(card.id);
  const s = slug(card.title);
  const branch = s ? `hub/${card.id}-${s}` : `hub/${card.id}`;
  if (!isHubBranch(branch)) throw new Error(`invalid hub branch name "${branch}"`);
  return branch;
}

export function worktreeDir(cfg: HubConfig, cardId: string): string {
  assertCardId(cardId);
  return path.join(worktreesRoot(cfg), cardId);
}

async function branchExists(cfg: HubConfig, exec: Exec, branch: string): Promise<boolean> {
  const r = await exec('git', hubGitArgs(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]), {
    cwd: cfg.observedRepoPath, timeoutMs: GIT_TIMEOUT_MS, env: commandEnv('git'),
  });
  return r.code === 0;
}

/** Drop a leftover worktree dir and local branch of the same card (an earlier crash), then prune. */
async function clearStale(cfg: HubConfig, exec: Exec, dir: string, branch: string): Promise<void> {
  const repo = cfg.observedRepoPath;
  if (existsSync(dir)) {
    await removeWorktree(cfg, exec, dir).catch(() => undefined);
    if (existsSync(dir) && isUnderWorktrees(cfg, dir)) rmSync(dir, { recursive: true, force: true });
  }
  await runCmd(exec, 'git', ['worktree', 'prune'], repo);
  if (await branchExists(cfg, exec, branch)) await deleteLocalBranch(cfg, exec, branch);
}

/**
 * `git worktree add -b <branch> <dataDir>/worktrees/<id> <base>` (default origin/<observedBranch>) in the marker-checked
 * observed clone (after clearing a stale dir/branch of the same card), then node_modules in frontend/ and
 * backend/ where a lockfile exists (see installDeps: a cached clone, else npm ci), unless `installDeps` is false.
 *
 * `docsOnly` (researcher cards): `--no-checkout`, then a non-cone sparse checkout of `/docs/` (cone mode would also
 * check out root files), then checkout, so nothing outside docs/ exists on disk; never installs dependencies.
 */
export async function createWorktree(
  cfg: HubConfig,
  exec: Exec,
  card: Card,
  opts: { installDeps?: boolean; base?: string; branchSuffix?: string; docsOnly?: boolean } = {},
): Promise<Worktree> {
  assertNotInTempDir(cfg.observedRepoPath, 'observedRepoPath');
  assertNotInTempDir(cfg.dataDir, 'dataDir');
  assertObservedClone(cfg);
  const branch = `${branchName(card)}${opts.branchSuffix ?? ''}`;
  if (!isHubBranch(branch)) throw new Error(`invalid hub branch name "${branch}"`);
  const dir = worktreeDir(cfg, card.id);
  mkdirSync(worktreesRoot(cfg), { recursive: true });
  await clearStale(cfg, exec, dir, branch);
  const base = opts.base ?? `origin/${cfg.observedBranch}`;
  const noCheckout = opts.docsOnly ? ['--no-checkout'] : [];
  await runCmd(exec, 'git', ['worktree', 'add', ...noCheckout, '-b', branch, dir, base], cfg.observedRepoPath);
  const recorded = recordGitFile(cfg, dir);
  if (opts.docsOnly) {
    await runCmd(exec, 'git', ['sparse-checkout', 'set', '--no-cone', DOCS_ONLY_PATTERN], dir);
    await runCmd(exec, 'git', ['checkout'], dir);
    return { dir, branch, ...recorded };
  }
  if (opts.installDeps !== false) await installDeps(cfg, exec, dir);
  return { dir, branch, ...recorded };
}

/** `gitdir: <abs path>`: POSIX (`/...`) or, on Windows, a drive path git writes with forward slashes (`C:/...`). */
const GITDIR_LINE = /^gitdir: ((?:\/|[A-Za-z]:\/)[^\n]+)\n?$/;

/**
 * Read the `.git` pointer git just wrote: a regular file `gitdir: <abs path>` with no `.`/`..` components,
 * naming `<observed>/.git/worktrees/<id>`. Called before any agent code ran in the worktree.
 */
function recordGitFile(cfg: HubConfig, dir: string): { gitFile: Buffer; gitDir: string } {
  const file = path.join(dir, '.git');
  if (!lstatSync(file).isFile()) throw new Error('new worktree .git is not a regular file');
  const gitFile = readFileSync(file);
  const gitDir = GITDIR_LINE.exec(gitFile.toString('utf8'))?.[1];
  if (!gitDir || gitDir.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new Error('new worktree .git does not hold an absolute, normalised gitdir');
  }
  const want = path.join(cfg.observedRepoPath, '.git', 'worktrees', path.basename(dir));
  if (!samePath(gitDir, want)) throw new Error('new worktree .git does not point at the observed clone');
  return { gitFile, gitDir };
}

/**
 * A hub git command in an (agent-edited) worktree: first the `.git` pointer must still hold the recorded bytes,
 * then git runs with explicit `--git-dir`/`--work-tree` so it never re-reads that pointer.
 */
export function worktreeGit(exec: Exec, wt: Worktree, args: string[], env?: Record<string, string>): Promise<string> {
  assertGitFileIntact(wt);
  const [sub, ...rest] = args;
  // status/diff never descend into nested repositories (their config could run filter drivers).
  const sub2 = sub === 'status' || sub === 'diff' ? [sub, '--ignore-submodules=all', ...rest] : args;
  return runCmd(exec, 'git', ['--git-dir', wt.gitDir, '--work-tree', wt.dir, ...sub2], wt.dir, env ? { env } : {});
}

/** `git worktree remove --force <dir>`, only for dirs strictly under `<dataDir>/worktrees/`. */
export async function removeWorktree(cfg: HubConfig, exec: Exec, dir: string): Promise<void> {
  if (!isUnderWorktrees(cfg, dir)) throw new Error(`refusing to remove ${dir}: not under ${worktreesRoot(cfg)}/`);
  assertObservedClone(cfg);
  await runCmd(exec, 'git', ['worktree', 'remove', '--force', path.resolve(dir)], cfg.observedRepoPath);
}

/** `git branch -D <branch>` in the observed clone, only for hub/* names. */
export async function deleteLocalBranch(cfg: HubConfig, exec: Exec, branch: string): Promise<void> {
  if (!isHubBranch(branch)) throw new Error(`refusing to delete branch "${branch}": only hub/* branches`);
  assertObservedClone(cfg);
  await runCmd(exec, 'git', ['branch', '-D', branch], cfg.observedRepoPath);
}
