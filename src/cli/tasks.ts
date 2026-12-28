import { waitingText } from '../approvals/cardDeps.js';
import { isTaskRole, TASK_ROLES, TaskInputError, type Card, type CardRunner } from '../approvals/cardStore.js';
import type { Bootstrapped } from '../bootstrap.js';
import { taskModuleId } from '../modules.js';
import { PROJECT_MODULE_ID } from '../store/reviewStore.js';
import type { CardsIo } from './cards.js';

/** Flags `hub task` reads (all optional strings from parseArgs). */
export interface TaskFlags {
  title?: string;
  detail?: string;
  runner?: string;
  /** Worker role: fixer (default) or researcher (web research, writes docs/research/ only). */
  role?: string;
  /** Module id from config/modules.json (default: the whole project). */
  module?: string;
  branch?: string;
  result?: string;
  /** Comma-separated card ids or id prefixes this task waits for (`hub task deps`: empty clears them). */
  'depends-on'?: string;
}

/** `hub task next` exit code when nothing approved is waiting for the session. */
export const NOTHING_TO_DO = 3;

const LIVE_TASK = ['open', 'approved', 'running'] as const;
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** `a1b2c3d4, e5f6` → ['a1b2c3d4', 'e5f6']; empty parts dropped. */
const depRefs = (raw: string | undefined): string[] => (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** Proposed tasks go to the hub worker unless `--runner claude` says only an interactive session can do them. */
function parseRunner(raw: string | undefined): CardRunner | null {
  if (raw === undefined || raw === 'hub') return 'hub';
  return raw === 'claude' ? 'claude' : null;
}

/** `propose` (open, waits for the owner) or `start` (running: self-directed work under the autonomy mandate). */
function create(boot: Bootstrapped, kind: 'propose' | 'start', f: TaskFlags, io: CardsIo): number {
  const runner = kind === 'start' ? 'claude' : parseRunner(f.runner);
  if (!runner) {
    io.err('--runner must be claude or hub');
    return 1;
  }
  const role = f.role ?? 'fixer';
  if (!isTaskRole(role)) {
    io.err(`--role must be one of: ${TASK_ROLES.join(', ')}`);
    return 1;
  }
  const moduleId = taskModuleId(boot.modules, f.module);
  if (!moduleId) {
    io.err(`--module must be ${PROJECT_MODULE_ID} or one of: ${boot.modules.map((m) => m.id).join(', ')}`);
    return 1;
  }
  try {
    const card = boot.cards.createTask({
      title: f.title ?? '', detail: f.detail ?? '', runner, source: 'claude', moduleId, role,
      status: kind === 'start' ? 'running' : 'open', dependsOn: depRefs(f['depends-on']),
    });
    io.out(card.id);
    return 0;
  } catch (err) {
    if (err instanceof TaskInputError) {
      io.err(err.message);
      return 1;
    }
    throw err;
  }
}

/** Oldest approved Claude-session task: `<id>\t<title>`, or exit NOTHING_TO_DO. */
function next(boot: Bootstrapped, io: CardsIo): number {
  const waiting = boot.cards.list({ statuses: ['approved'], kinds: ['task'] })
    .filter((c) => c.runner === 'claude' && boot.cards.dependencies(c).ready)
    .sort((a, b) => (a.decidedAt ?? '').localeCompare(b.decidedAt ?? ''));
  const first = waiting[0];
  if (!first) return NOTHING_TO_DO;
  io.out(`${first.id}\t${boot.redactor.text(oneLine(first.title))}`);
  return 0;
}

/** Runs `fn`; an Error (unknown id, wrong state) is printed and exits 1. */
function guarded(io: CardsIo, fn: () => void): number {
  try {
    fn();
    return 0;
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

function finish(boot: Bootstrapped, status: 'done' | 'failed', id: string | undefined, f: TaskFlags, io: CardsIo): number {
  if (!id || f.result === undefined) {
    io.err('usage: hub task done|fail <id> [--branch <branch>] --result <text>');
    return 1;
  }
  return guarded(io, () => boot.cards.finishTask(id, status, f.result as string, f.branch));
}

const taskLine = (c: Card): string =>
  `${c.id} ${c.status} ${c.runner}${c.workerRole === 'researcher' ? ' researcher' : ''} ${oneLine(c.title)}`
  + (c.dependsOn.length ? ` (depends on ${c.dependsOn.join(',')})` : '');

/**
 * `hub task deps <id> [--depends-on <ids>]`: set (or, with an empty/missing list, clear) a card's dependencies and
 * print what it now waits for. Works on any queued/open/approved card, not only tasks.
 */
function deps(boot: Bootstrapped, ref: string, f: TaskFlags, io: CardsIo): number {
  try {
    const card = boot.cards.setDependsOn(boot.cards.resolveId(ref), depRefs(f['depends-on']));
    const state = boot.cards.dependencies(card);
    if (card.dependsOn.length === 0) io.out(`${card.id} has no dependencies`);
    else if (state.ready) io.out(`${card.id} depends on ${card.dependsOn.join(',')}; all done and integrated`);
    else io.out(boot.redactor.text(`${card.id} waits for: ${waitingText(state.waitingOn)}`));
    return 0;
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

/** `hub task <sub> …`: the Claude session's side of task cards. */
export function taskCommand(boot: Bootstrapped, args: string[], f: TaskFlags, io: CardsIo): number {
  const [sub, id, ...rest] = args;
  if (sub === 'propose' || sub === 'start') return create(boot, sub, f, io);
  if (sub === 'next') return next(boot, io);
  if (sub === 'deps' && id) return deps(boot, id, f, io);
  if (sub === 'claim' && id) {
    const res = boot.cards.claim(id);
    if (!res.ok) {
      io.err(res.reason === 'not_found' ? 'card not found'
        : res.reason === 'waiting_on' ? boot.redactor.text(`waits for: ${waitingText(res.waitingOn)}`)
          : 'not an approved Claude-session task');
    }
    else io.out('running');
    return res.ok ? 0 : 1;
  }
  if (sub === 'note' && id && rest.length > 0) return guarded(io, () => boot.cards.addNote(id, rest.join(' ')));
  if (sub === 'done' || sub === 'fail') return finish(boot, sub === 'done' ? 'done' : 'failed', id, f, io);
  if (sub === 'list') {
    for (const c of boot.cards.list({ statuses: [...LIVE_TASK], kinds: ['task'] })) io.out(boot.redactor.text(taskLine(c)));
    return 0;
  }
  io.err('usage: hub task propose|start --title <t> [--detail <d>] [--runner claude|hub] [--role fixer|researcher] [--module <id>]'
    + ' [--depends-on <id>[,<id>…]] | deps <id> [--depends-on <id>[,<id>…]] | next | claim <id>'
    + ' | note <id> <text> | done|fail <id> [--branch <b>] --result <r> | list');
  return 1;
}
