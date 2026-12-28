/**
 * In-process mutex for git work on the observed clone (worktree add/remove, prune, branch delete, push) while
 * several worker slots run cards. Never nest: a holder that calls withObservedGit again waits forever.
 */
let tail: Promise<void> = Promise.resolve();

/** Wait for the mutex; returns the release function (idempotent). */
export function lockObservedGit(): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const ready = tail.then(() => {
    let done = false;
    return (): void => { if (!done) { done = true; release(); } };
  });
  tail = tail.then(() => held);
  return ready;
}

/** Run `fn` holding the mutex. */
export async function withObservedGit<T>(fn: () => Promise<T>): Promise<T> {
  const release = await lockObservedGit();
  try {
    return await fn();
  } finally {
    release();
  }
}
