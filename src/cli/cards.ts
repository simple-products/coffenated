import { isWorkerCard, waitingText } from '../approvals/cardDeps.js';
import type { Card } from '../approvals/cardStore.js';
import type { Bootstrapped } from '../bootstrap.js';
import { readGitSnapshot, type GitSnapshot } from '../dashboard/branchGit.js';
import { defaultExec } from '../dashboard/releases.js';
import { installKillOnSignal } from '../exec.js';
import { serveAlive } from '../serveLink.js';
import { runCard, type WorkerDeps } from '../workers/runCard.js';
import { createTelegram } from './services.js';

export interface CardsIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface CardCommandOptions {
  env: NodeJS.ProcessEnv;
  now: () => number;
  runCard?: (d: WorkerDeps, card: Card) => Promise<Card>;
  telegramFetch?: typeof fetch;
}

const LIVE = ['open', 'queued', 'approved', 'running'] as const;

const REASON: Record<'not_found' | 'already_decided' | 'not_open', string> = {
  not_found: 'card not found',
  already_decided: 'card already decided',
  not_open: 'card is not open (queued or obsolete)',
};

/** Card status after a foreground run → exit code (approved = lock busy or paused). */
const RUN_EXIT: Partial<Record<Card['status'], number>> = { done: 0, failed: 1, approved: 2 };

export const cardLine = (c: Card): string =>
  `${c.id} ${c.status} ${c.severity} ${c.moduleId} ${c.workerRole} ${c.title.replace(/\s+/g, ' ')}`;

/** `hub cards`: one line per open, queued, approved or running card. */
export function listCards(boot: Bootstrapped, io: CardsIo): number {
  const cards = boot.cards.list({ statuses: [...LIVE] });
  if (cards.length === 0) io.out('no open, queued, approved or running cards');
  for (const c of cards) io.out(boot.redactor.text(cardLine(c)));
  return 0;
}

/** Reads git facts for the audit (injectable for tests). */
export type GitSnapshotReader = (observed: string, mainBranch: string, now: Date) => Promise<GitSnapshot>;

/** Why a done worker card's work is not on hub/integration per git, or null when it is (or git cannot say). */
function auditProblem(c: Card, snap: GitSnapshot): string | null {
  if (!c.branch) return 'no branch';
  const g = snap.shared.get(c.branch) ?? snap.local.get(c.branch);
  if (!g) return `branch ${c.branch} missing`;
  if (g.inIntegration === false && g.onMain !== true) return `branch ${c.branch} not merged into hub/integration`;
  return null;
}

/**
 * `hub cards audit`: one line per done worker card (runner hub, not a release) whose branch is missing or not merged
 * into hub/integration. Read-only. Exit 0 when none, 1 when some are listed, 2 when git cannot be read.
 */
export async function auditCards(
  boot: Bootstrapped, io: CardsIo, now: Date, read: GitSnapshotReader = (o, m, n) => readGitSnapshot(defaultExec, o, m, n),
): Promise<number> {
  let snap: GitSnapshot;
  try {
    snap = await read(boot.config.observedRepoPath, boot.config.observedBranch, now);
  } catch (err) {
    io.err(`cannot read git refs: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  if (snap.integration.head === null) {
    io.err('hub/integration not found; nothing to audit against');
    return 2;
  }
  const done = boot.cards.list({ statuses: ['done'] }).filter(isWorkerCard);
  const bad = done.map((c) => ({ c, why: auditProblem(c, snap) })).filter((x): x is { c: Card; why: string } => x.why !== null);
  for (const { c, why } of bad) io.out(boot.redactor.text(`${c.id} ${c.finishedAt ?? c.createdAt} ${c.moduleId} ${why} · ${c.title.replace(/\s+/g, ' ')}`));
  io.out(`${bad.length} of ${done.length} done worker cards are not on hub/integration`
    + ` (${bad.filter((x) => x.why === 'no branch').length} with no branch)`);
  return bad.length === 0 ? 0 : 1;
}

async function runApproved(boot: Bootstrapped, card: Card, io: CardsIo, o: CardCommandOptions): Promise<number> {
  const tg = createTelegram(boot, o.env, io.err, o.telegramFetch);
  const deps: WorkerDeps = { ...boot, now: o.now, notifier: tg.notifier };
  const removeKill = installKillOnSignal((sig) => {
    removeKill();
    process.kill(process.pid, sig);
  });
  try {
    const after = await (o.runCard ?? runCard)(deps, card);
    io.out(`status ${after.status}`);
    if (after.branch) io.out(`branch ${after.branch}`);
    if (after.status === 'approved') io.out('card stays approved; it will run when hub serve next checks (after the next review or its retry timer)');
    if (after.result) io.out(boot.redactor.text(after.result));
    return RUN_EXIT[after.status] ?? 1;
  } finally {
    removeKill();
  }
}

/** `hub card approve|reject <id>`: a local owner decision (decided via 'cli'). */
export async function decideCard(
  boot: Bootstrapped, decision: 'approve' | 'reject', id: string, io: CardsIo, o: CardCommandOptions,
): Promise<number> {
  const res = boot.cards.decide(id, decision, 'cli');
  if (!res.ok) {
    io.err(res.reason === 'waiting_on'
      ? boot.redactor.text(`card ${id} waits for: ${waitingText(res.waitingOn)}. Approve it once those are done and integrated.`)
      : REASON[res.reason]);
    return 1;
  }
  if (decision === 'reject') {
    io.out(`card ${id} rejected`);
    return 0;
  }
  if (res.card.runner === 'claude') {
    io.out(`card ${id} approved; waiting for the Claude session (hub task next)`);
    return 0;
  }
  // hub serve picks approved cards up on its next tick (it polls the store every few seconds); running the card here
  // as well would race it for the worktree and leave a ghost `running` run when this process is stopped.
  if (serveAlive(boot.store, Date.now())) { // the heartbeat is wall-clock time
    io.out(`card ${id} approved; hub serve will run it (${res.card.workerRole}) within a few seconds`);
    return 0;
  }
  io.out(`card ${id} approved; running ${res.card.workerRole}`);
  return runApproved(boot, res.card, io, o);
}
