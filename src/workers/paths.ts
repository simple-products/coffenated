import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { HubConfig } from '../types.js';

/** The only branch names the hub creates, deletes or pushes. */
export const HUB_BRANCH_RE = /^hub\/[a-z0-9][a-z0-9-]{0,60}$/;

/** True only for `hub/<name>` names with no `..`, `:`, `+` or whitespace, and never `main`. */
export function isHubBranch(branch: string): boolean {
  return HUB_BRANCH_RE.test(branch) && branch !== 'main' && !branch.includes('..') && !/[:+\s]/.test(branch);
}

/** `<dataDir>/worktrees`, absolute. */
export function worktreesRoot(cfg: HubConfig): string {
  return path.resolve(cfg.dataDir, 'worktrees');
}

/**
 * Absolute path with symlinks resolved in its longest existing ancestor (the rest is appended as is). Uses
 * realpath(3) (`realpathSync.native`), which also returns the on-disk letter case on case-insensitive APFS, so
 * `/PRIVATE/TMP/x` and `/private/tmp/x` compare equal.
 */
export function realish(p: string): string {
  let head = path.resolve(p);
  const tail: string[] = [];
  while (!existsSync(head)) {
    const parent = path.dirname(head);
    if (parent === head) break;
    tail.unshift(path.basename(head));
    head = parent;
  }
  let real = head;
  try {
    real = realpathSync.native(head);
  } catch {
    /* keep the resolved path */
  }
  return path.join(real, ...tail);
}

/** True when `a` and `b` are the same location after resolving symlinks. */
export function samePath(a: string, b: string): boolean {
  return realish(a) === realish(b);
}

/** True when `dir` is strictly inside `<dataDir>/worktrees/` (the root itself does not count), symlinks resolved. */
export function isUnderWorktrees(cfg: HubConfig, dir: string): boolean {
  const rel = path.relative(realish(worktreesRoot(cfg)), realish(dir));
  return rel !== '' && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..';
}
