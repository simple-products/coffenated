import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { realish } from './paths.js';

/** A hub worktree as created by createWorktree, with the `.git` pointer bytes git wrote. */
export interface Worktree {
  dir: string;
  branch: string;
  /** Exact bytes of `<dir>/.git` right after `git worktree add`. */
  gitFile: Buffer;
  /** The absolute admin dir it names: `<observed>/.git/worktrees/<id>`. */
  gitDir: string;
}

export class WorktreeTamperedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorktreeTamperedError';
  }
}

/**
 * Null when `<dir>/.git` is still a regular file (not a symlink) with exactly the bytes recorded at creation;
 * otherwise why not. Pure byte comparison: no path resolution an agent could steer.
 */
export function gitFileProblem(wt: Worktree): string | null {
  const file = path.join(wt.dir, '.git');
  try {
    if (!lstatSync(file).isFile()) return 'worktree .git is not a regular file';
    return readFileSync(file).equals(wt.gitFile) ? null : 'worktree .git was changed';
  } catch {
    return 'worktree .git is missing';
  }
}

/** Throws WorktreeTamperedError when gitFileProblem reports one. Call before every hub git command after agent code ran. */
export function assertGitFileIntact(wt: Worktree): void {
  const problem = gitFileProblem(wt);
  if (problem) throw new WorktreeTamperedError(problem);
}

const inside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel === '' || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..');
};

/**
 * True when the symlink stays inside `root` (a realpath): an existing target is judged by the OS's own
 * resolution (realpath of the link); a dangling one only when its text has no `..` and, resolved against
 * the link's real parent, lands inside `root`.
 */
function linkStaysInside(root: string, link: string): boolean {
  try {
    return inside(root, realpathSync.native(link));
  } catch {
    /* dangling (or a loop): judge by its text */
  }
  const text = readlinkSync(link);
  if (text.split(/[\\/]/).includes('..')) return false;
  try {
    return inside(root, realish(path.resolve(realpathSync.native(path.dirname(link)), text)));
  } catch {
    return false;
  }
}

/**
 * Walk the worktree (node_modules excluded, links not followed) and report the first entry that could take
 * hub git or file edits outside it: a nested `.git` (dir, file or link: a nested repository whose config git
 * would honour, e.g. filter drivers) other than the worktree's own top-level `.git`, or a symlink whose target
 * is outside the worktree. Null when there is none.
 */
export function unsafeEntry(dir: string): string | null {
  // .native, like realish: on Windows it also expands 8.3 short names (C:\Users\LONGNA~1), so both sides compare.
  const root = realpathSync.native(dir);
  const stack = [''];
  while (stack.length > 0) {
    const rel = stack.pop() as string;
    for (const e of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      // Reported with '/' on every platform (git's form).
      const r = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.name === '.git' && rel !== '') return `worktree contains a nested .git: ${r}`;
      if (e.isSymbolicLink()) {
        if (!linkStaysInside(root, path.join(dir, r))) return `worktree symlink points outside the worktree: ${r}`;
      } else if (e.isDirectory() && e.name !== 'node_modules' && !(rel === '' && e.name === '.git')) {
        stack.push(r);
      }
    }
  }
  return null;
}

/** The first symlink leaving the worktree, relative to `dir` (see unsafeEntry); null when none. */
export function escapingSymlink(dir: string): string | null {
  const found = unsafeEntry(dir);
  const prefix = 'worktree symlink points outside the worktree: ';
  return found?.startsWith(prefix) ? found.slice(prefix.length) : null;
}

/** gitFileProblem, then unsafeEntry, as one failure reason (or null). */
export function worktreeProblem(wt: Worktree): string | null {
  return gitFileProblem(wt) ?? unsafeEntry(wt.dir);
}
