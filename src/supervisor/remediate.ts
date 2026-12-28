import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { packageDirs } from '../projects/profile.js';
import path from 'node:path';
import { dependencySatisfied } from '../approvals/cardDeps.js';
import { TASK_DETAIL_MAX, TASK_TITLE_MAX, type Card, type CardStore } from '../approvals/cardStore.js';
import { parseResult } from '../dashboard/branchStage.js';
import type { Exec } from '../exec.js';
import { HUB_DIR } from '../hubDir.js';
import { describeCommand, serveRestart } from '../serviceRestart.js';
import type { Notifier } from '../telegram/notifier.js';
import type { HubConfig } from '../types.js';
import { depCacheMissing, installDeps } from '../workers/depCache.js';
import { clearHalt } from '../workers/halt.js';
import { runCmd } from '../workers/worktree.js';
import type { Alert } from './alerts.js';
import type { Snapshot } from './checks.js';
import { classifyFailure } from './classify.js';
import { mayTry, readFixLedger, recordTry, writeFixLedger, type FixKind, type FixLedger } from './fixLedger.js';
import { PODMAN_MACHINE, SERVICE_CONTAINERS, type PortProbe } from './services.js';

/**
 * Supervisor tier 1 (F4): deterministic fixes with retry limits, no model calls. Each action is a task card (F7):
 * a requeue or rerun is the new hub card itself (its detail links the failed one); the others are supervisor cards
 * (runner `claude`, started running, one note per step, then done or failed). A failed fix also goes to Telegram.
 */

interface StateRW {
  getState(key: string): string | null;
  setState(key: string, value: string): void;
}

export interface FixDeps {
  config: HubConfig;
  store: StateRW;
  cards: CardStore;
  exec: Exec;
  notifier: Notifier;
  redact: (s: string) => string;
  probePort: PortProbe;
  /** launchctl's gui domain. */
  uid: number;
  /** Which service manager restarts serve (see serveRestart); default this process's platform. */
  platform?: NodeJS.Platform;
  /** Waits for ports to come up (tests: no wait). */
  sleep: (ms: number) => Promise<void>;
}

export interface FixAction {
  /** 'error': a step threw before it could open its card. */
  kind: FixKind | 'error';
  cardId: string;
  ok: boolean;
  text: string;
}

const MIN = 60_000;
/** Requeue an infra failure at most twice: the first after 10 min, the second 30 min after the retry failed. */
export const REQUEUE_BACKOFF_MIN = [10, 30] as const;
/** A check that failed under load is rerun once, after 10 min. */
export const RERUN_BACKOFF_MIN = 10;
/** Failures older than this are left alone (so a first install does not retry history). */
export const REQUEUE_WINDOW_MIN = 6 * 60;
/** Restarts (serve, podman), halt resumes and prewarms: at most 2 per hour, 10 min apart where it needs time to settle. */
export const KICKSTART_LIMIT = { max: 2, windowMin: 60, gapMin: 10 };
export const PODMAN_LIMIT = { max: 2, windowMin: 60 };
export const RESUME_LIMIT = { max: 2, windowMin: 60 };
export const PREWARM_LIMIT = { max: 2, windowMin: 60 };

const PODMAN_MACHINE_TIMEOUT_MS = 180_000;
const PODMAN_START_TIMEOUT_MS = 60_000;
const LAUNCHCTL_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_MS = 15_000;
const PORT_WAIT_TRIES = 6;
const PORT_WAIT_MS = 5_000;

const short = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A card whose checks failed on a timeout: the machine was busy, not the change wrong. */
export function checksUnderLoad(result: string | null): boolean {
  const p = parseResult(result);
  return p.checks === 'failed' && /timed out|timeout/i.test(p.checksText ?? '');
}

/**
 * Run one fix as a supervisor card: open it running, note each step, finish done or failed. A thrown error fails the
 * card. A failed fix is sent to Telegram.
 */
async function asCard(
  d: FixDeps, kind: FixKind, title: string, detail: string,
  work: (note: (text: string) => void) => Promise<{ ok: boolean; result: string }>,
): Promise<FixAction> {
  const card = d.cards.createTask({
    title: short(`Supervisor: ${title}`, TASK_TITLE_MAX), detail: short(d.redact(detail), TASK_DETAIL_MAX),
    runner: 'claude', source: 'claude', status: 'running',
  });
  const note = (text: string): void => { d.cards.addNote(card.id, d.redact(text)); };
  let out: { ok: boolean; result: string };
  try {
    out = await work(note);
  } catch (err) {
    out = { ok: false, result: errText(err) };
  }
  const result = short(d.redact(out.result), TASK_DETAIL_MAX);
  d.cards.finishTask(card.id, out.ok ? 'done' : 'failed', result);
  if (!out.ok) {
    const failed = d.cards.get(card.id);
    if (failed) await d.notifier.supervisorFixFailed(failed).catch(() => undefined);
  }
  return { kind, cardId: card.id, ok: out.ok, text: result };
}

/** Exit code and output of a command (never throws). */
async function run(d: FixDeps, cmd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; out: string }> {
  try {
    const r = await d.exec(cmd, args, { cwd: HUB_DIR, timeoutMs });
    const out = `${r.stdout}\n${r.stderr}`.trim();
    if (r.timedOut) return { ok: false, out: `timed out${out ? `: ${short(out, 400)}` : ''}` };
    return { ok: r.code === 0, out: r.code === 0 ? out : `exit ${String(r.code)}${out ? `: ${short(out, 400)}` : ''}` };
  } catch (err) {
    return { ok: false, out: errText(err) };
  }
}

/** Podman VM down or a container stopped (servicesDown): start the VM if needed, then the containers. */
async function fixServices(d: FixDeps, s: Snapshot, l: FixLedger): Promise<FixAction | null> {
  const sv = s.services;
  const down = sv?.ports.filter((p) => !p.up) ?? [];
  if (!sv || down.length === 0 || !mayTry(l, 'podman', s.nowMs, PODMAN_LIMIT)) return null;
  recordTry(l, 'podman', s.nowMs);
  writeFixLedger(d.store, l, s.nowMs);
  const names = down.map((p) => `${p.name} (${p.port})`).join(', ');
  return asCard(d, 'podman', 'restart podman services', `Not answering: ${names}; podman VM ${sv.machine}. `
    + `Starting ${PODMAN_MACHINE} if needed, then ${SERVICE_CONTAINERS.map((c) => c.container).join(' ')}.`, async (note) => {
    if (sv.machine !== 'running') {
      const m = await run(d, 'podman', ['machine', 'start', PODMAN_MACHINE], PODMAN_MACHINE_TIMEOUT_MS);
      // "already running" is fine: the state read may have failed.
      const ok = m.ok || /already running/i.test(m.out);
      note(`podman machine start ${PODMAN_MACHINE}: ${ok ? 'ok' : m.out}`);
      if (!ok) return { ok: false, result: `podman machine start failed: ${m.out}` };
    }
    const c = await run(d, 'podman', ['start', ...SERVICE_CONTAINERS.map((x) => x.container)], PODMAN_START_TIMEOUT_MS);
    note(`podman start: ${c.ok ? 'ok' : c.out}`);
    if (!c.ok) return { ok: false, result: `podman start failed: ${c.out}` };
    let still = down;
    for (let i = 0; i < PORT_WAIT_TRIES && still.length > 0; i++) {
      if (i > 0) await d.sleep(PORT_WAIT_MS);
      const ups = await Promise.all(still.map((p) => d.probePort(p.port).catch(() => false)));
      still = still.filter((_, j) => !ups[j]);
    }
    if (still.length > 0) return { ok: false, result: `started, but still not answering: ${still.map((p) => `${p.name} (${p.port})`).join(', ')}` };
    return { ok: true, result: `back: ${names}` };
  });
}

/** serve's heartbeat is stale or gone (serveDown subject `serve`): restart its service (see serveRestart). */
async function fixServe(d: FixDeps, s: Snapshot, seen: Alert[], l: FixLedger): Promise<FixAction | null> {
  const alert = seen.find((a) => a.kind === 'serveDown' && a.subject === 'serve');
  if (!alert || !mayTry(l, 'kickstart', s.nowMs, KICKSTART_LIMIT)) return null;
  recordTry(l, 'kickstart', s.nowMs);
  writeFixLedger(d.store, l, s.nowMs);
  const restart = serveRestart(d.uid, d.platform);
  const how = restart ? restart.commands.map(describeCommand).join(', then ') : 'no service manager on this platform';
  return asCard(d, 'kickstart', 'restart hub serve', `${alert.text}\nRestarting with ${how}.`, async (note) => {
    if (!restart) return { ok: false, result: `cannot restart hub serve on ${d.platform ?? process.platform}: start it by hand (hub serve)` };
    for (const c of restart.commands) {
      const r = await run(d, c.cmd, c.args, LAUNCHCTL_TIMEOUT_MS);
      note(`${describeCommand(c)}: ${r.ok ? 'ok' : r.out}`);
      const what = c.cmd === 'powershell.exe' ? 'killing the serve process tree' : `${c.cmd} ${c.args[0] ?? ''}`;
      if (!r.ok) return { ok: false, result: `${what} failed: ${r.out} (${restart.hint})` };
    }
    return { ok: true, result: `kickstarted ${restart.label}; the next run checks its heartbeat` };
  });
}

/** The failed hub cards that made up `halt` (newest first), or null when not all of them can be found. */
function haltCards(s: Snapshot): Card[] | null {
  const h = s.halt;
  if (!h) return null;
  const at = Date.parse(h.at);
  if (!Number.isFinite(at)) return null;
  const failed = s.cards
    .filter((c) => c.status === 'failed' && c.finishedAt !== null && Date.parse(c.finishedAt) <= at)
    .sort((a, b) => Date.parse(b.finishedAt ?? '') - Date.parse(a.finishedAt ?? ''))
    .slice(0, h.failures);
  return failed.length === h.failures && failed.length > 0 ? failed : null;
}

/** A halt whose failed cards are all `infra`: clear it (once per halt). */
async function fixHalt(d: FixDeps, s: Snapshot, l: FixLedger): Promise<FixAction | null> {
  const h = s.halt;
  if (!h || l.resumed.includes(h.at)) return null;
  const cards = haltCards(s);
  if (!cards || !cards.every((c) => classifyFailure(c.result) === 'infra')) return null;
  if (!mayTry(l, 'resume', s.nowMs, RESUME_LIMIT)) return null;
  recordTry(l, 'resume', s.nowMs);
  l.resumed.push(h.at);
  writeFixLedger(d.store, l, s.nowMs);
  return asCard(d, 'resume', 'resume the halted worker', `Worker halted at ${h.at} after ${h.failures} failed cards, all infrastructure: `
    + cards.map((c) => `${c.id} (${short(c.result ?? '', 120)})`).join('; '), async (note) => {
    clearHalt(d.store);
    note('halt cleared; the queue takes the next approved card on its next check');
    return { ok: true, result: `resumed (halt of ${h.at}; ${cards.map((c) => c.id).join(', ')} all infra)` };
  });
}

/** Failed infra cards (and checks that failed under load) → a new approved hub card, within the limits and backoff. */
function retryCards(d: FixDeps, s: Snapshot, l: FixLedger): FixAction[] {
  const out: FixAction[] = [];
  const candidates = s.cards
    .filter((c) => c.runner === 'hub' && c.kind !== 'release' && c.finishedAt !== null && !(c.id in l.requeued))
    .filter((c) => s.nowMs - Date.parse(c.finishedAt ?? '') < REQUEUE_WINDOW_MIN * MIN)
    .sort((a, b) => Date.parse(a.finishedAt ?? '') - Date.parse(b.finishedAt ?? ''));
  for (const c of candidates) {
    const load = checksUnderLoad(c.result) && !dependencySatisfied(c);
    const infra = c.status === 'failed' && classifyFailure(c.result) === 'infra';
    if (!load && !infra) continue;
    const link = l.chain[c.id];
    const root = link?.root ?? c.id;
    const attempt = (link?.attempt ?? 0) + 1;
    const kind: FixKind = load ? 'rerun' : 'requeue';
    const max = load ? 1 : REQUEUE_BACKOFF_MIN.length;
    // A rerun under load counts against its own one try; a requeue chain against its two.
    if (attempt > max) continue;
    const wait = load ? RERUN_BACKOFF_MIN : (REQUEUE_BACKOFF_MIN[attempt - 1] ?? 30);
    if (s.nowMs - Date.parse(c.finishedAt ?? '') < wait * MIN) continue;
    l.requeued[c.id] = '';
    recordTry(l, kind, s.nowMs);
    writeFixLedger(d.store, l, s.nowMs);
    const label = load ? 'Rerun' : `Retry ${attempt}/${max}`;
    const why = load ? 'its checks failed on a timeout under load' : `it failed on infrastructure (${classifyFailure(c.result)})`;
    const next = d.cards.createTask({
      title: short(`${label}: ${c.title.replace(/^(Retry \d+\/\d+|Rerun): /, '')}`, TASK_TITLE_MAX),
      detail: short(`${label} of card ${c.id}${root !== c.id ? ` (first failed card ${root})` : ''} by the supervisor: ${why}.\n`
        + `Failed with: ${short(d.redact(c.result ?? ''), 600)}\n\n${c.detail}`, TASK_DETAIL_MAX),
      runner: 'hub', source: 'claude', status: 'approved', moduleId: c.moduleId,
      role: c.workerRole === 'researcher' ? 'researcher' : 'fixer',
    });
    l.requeued[c.id] = next.id;
    l.chain[next.id] = { root, attempt };
    writeFixLedger(d.store, l, s.nowMs);
    out.push({ kind, cardId: next.id, ok: true, text: `${label} of ${c.id} as ${next.id}` });
  }
  return out;
}

/** origin/<main>'s lockfiles into data/depcache-prewarm; npm ci there (outside the worker sandbox) fills the cache. */
async function fixDepCache(d: FixDeps, s: Snapshot, l: FixLedger): Promise<FixAction | null> {
  const dir = path.join(d.config.dataDir, 'depcache-prewarm');
  rmSync(dir, { recursive: true, force: true });
  for (const sub of packageDirs(d.config.profile)) {
    for (const file of ['package.json', 'package-lock.json']) {
      try {
        const repoPath = sub === '.' ? file : `${sub}/${file}`;
        const body = await runCmd(d.exec, 'git', ['show', `origin/${d.config.observedBranch}:${repoPath}`],
          d.config.observedRepoPath, { timeoutMs: GIT_TIMEOUT_MS });
        if (body.trim() === '') continue;
        mkdirSync(path.join(dir, sub), { recursive: true });
        writeFileSync(path.join(dir, sub, file), body);
      } catch {
        // No such file on main: nothing to cache for this package.
      }
    }
  }
  const missing = depCacheMissing(d.config, dir);
  if (missing.length === 0 || !mayTry(l, 'prewarm', s.nowMs, PREWARM_LIMIT)) {
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
  recordTry(l, 'prewarm', s.nowMs);
  writeFixLedger(d.store, l, s.nowMs);
  return asCard(d, 'prewarm', 'prewarm the dependency cache', `The lockfile changed on origin/${d.config.observedBranch} for `
    + `${missing.join(', ')}: no cached node_modules, so the next card would run npm ci inside its run. `
    + 'Building the cache now, outside the worker sandbox.', async (note) => {
    let still: string[];
    try {
      await installDeps(d.config, d.exec, dir);
      still = depCacheMissing(d.config, dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    note(`npm ci done for ${missing.join(', ')}`);
    return still.length === 0 ? { ok: true, result: `cached: ${missing.join(', ')}` }
      : { ok: false, result: `npm ci finished but there is no cache entry for ${still.join(', ')}` };
  });
}

/**
 * One tier 1 pass after the tier 0 checks: services first (everything needs them), then serve, the halt, retries,
 * and the slow dependency prewarm last. One action failing never stops the others.
 */
export async function remediateOnce(d: FixDeps, s: Snapshot, seen: Alert[]): Promise<FixAction[]> {
  const out: FixAction[] = [];
  const l = readFixLedger(d.store);
  const steps: (() => Promise<FixAction | FixAction[] | null>)[] = [
    () => fixServices(d, s, l),
    () => fixServe(d, s, seen, l),
    () => fixHalt(d, s, l),
    async () => retryCards(d, s, l),
    () => fixDepCache(d, s, l),
  ];
  for (const step of steps) {
    try {
      const r = await step();
      if (r) out.push(...(Array.isArray(r) ? r : [r]));
    } catch (err) {
      out.push({ kind: 'error', cardId: '', ok: false, text: d.redact(`tier 1 step failed: ${errText(err)}`) });
    }
  }
  return out;
}
