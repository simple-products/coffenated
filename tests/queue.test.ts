import { describe, expect, it } from 'vitest';
import { createCardStore, type Card, type CardStatus } from '../src/approvals/cardStore.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import { createRedactor } from '../src/redact.js';
import { HALT_AFTER, HALT_KEY, HALT_RETRY_MS, TRANSIENT_TRIES, MIN_FREE_BYTES, isTransient, startWorkerQueue, type WorkerDeps } from '../src/workers/queue.js';

const card = (id: string, status: CardStatus = 'approved'): Card => ({
  id, kind: 'fix', moduleId: 'm', fingerprint: id, title: id, detail: 'd', severity: 'high',
  workerRole: 'fixer', status, createdAt: 'x', decidedAt: 'x', decidedVia: 'dashboard',
  runId: null, branch: null, result: null, release: null, source: 'finding', runner: 'hub', lastNoteAt: null, startedAt: null, finishedAt: null, dependsOn: [], projectId: 'example', nodeId: null,
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const quiet = (): void => undefined;

function fakeDeps(ids: string[], state: Record<string, string> = {}, modules: Record<string, string> = {}) {
  const status = new Map<string, CardStatus>(ids.map((id) => [id, 'approved']));
  const asked: Array<boolean | undefined> = [];
  const withModule = (id: string, st?: CardStatus): Card => ({ ...card(id, st), moduleId: modules[id] ?? `m-${id}` });
  const cards = {
    asked,
    nextApproved: (opts?: { includeAuto?: boolean; excludeIds?: string[]; excludeModules?: string[] }) => {
      asked.push(opts?.includeAuto);
      const id = [...status].find(([cid, s]) => s === 'approved' && !opts?.excludeIds?.includes(cid)
        && !opts?.excludeModules?.includes(modules[cid] ?? `m-${cid}`))?.[0];
      return id ? withModule(id) : null;
    },
    get: (id: string) => (status.has(id) ? withModule(id, status.get(id)) : null),
    retryFailed: (id: string) => { if (status.get(id) === 'failed') status.set(id, 'approved'); },
  };
  const store = { getState: (k: string) => state[k] ?? null, setState: (k: string, v: string) => { state[k] = v; } };
  const alerts: Array<{ kind: string; subject: string; since: string; text: string }> = [];
  const notifier = { supervisorAlert: async (a: { kind: string; subject: string; since: string; text: string }) => { alerts.push(a); } };
  const d = { cards, store, notifier, now: () => 1_000 } as unknown as WorkerDeps;
  return { d, status, alerts };
}

describe('startWorkerQueue', () => {
  it('always asks for auto-approved cards too, even while a scheduled review is due (cards no longer need its lock)', async () => {
    const reviewDue = fakeDeps([], { last_full_slot: 'full-2026-11-03' });
    (reviewDue.d as { now: () => number }).now = () => new Date(2026, 10, 3, 14, 0).getTime();
    const q = startWorkerQueue(reviewDue.d, { runCard: async (_d, c) => c, log: quiet });
    q.kick();
    await q.stop();
    expect((reviewDue.d.cards as unknown as { asked: unknown[] }).asked).toEqual([true]);
  });

  it('runs two approved cards sequentially, never at the same time', async () => {
    const { d, status } = fakeDeps(['a', 'b']);
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(c.id);
      await sleep(15);
      status.set(c.id, 'done');
      active--;
      return card(c.id, 'done');
    };
    const q = startWorkerQueue(d, { runCard, log: quiet });
    q.kick();
    await sleep(5);
    q.kick();
    q.kick();
    await sleep(60);
    await q.stop();
    expect(order).toEqual(['a', 'b']);
    expect(maxActive).toBe(1);
  });

  it('kick during a run only re-checks afterwards (picks a card approved meanwhile)', async () => {
    const { d, status } = fakeDeps(['a']);
    const order: string[] = [];
    let release: () => void = quiet;
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => {
      order.push(c.id);
      if (c.id === 'a') await new Promise<void>((r) => { release = r; });
      status.set(c.id, 'done');
      return card(c.id, 'done');
    };
    const q = startWorkerQueue(d, { runCard, log: quiet });
    q.kick();
    await sleep(5);
    status.set('b', 'approved');
    q.kick();
    await sleep(5);
    expect(order).toEqual(['a']);
    release();
    await sleep(10);
    await q.stop();
    expect(order).toEqual(['a', 'b']);
  });

  it('retries after retryMs while the card stays approved (lock busy)', async () => {
    const { d, status } = fakeDeps(['a']);
    let calls = 0;
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => {
      calls++;
      if (calls < 3) return card(c.id, 'approved');
      status.set(c.id, 'done');
      return card(c.id, 'done');
    };
    const q = startWorkerQueue(d, { runCard, log: quiet, retryMs: 10 });
    q.kick();
    await sleep(5);
    expect(calls).toBe(1);
    await sleep(60);
    await q.stop();
    expect(calls).toBe(3);
  });

  it('does not run while the hub is paused', async () => {
    const { d } = fakeDeps(['a'], { paused_until: '5000' });
    let calls = 0;
    const q = startWorkerQueue(d, { runCard: async (_d, c) => { calls++; return c; }, log: quiet, retryMs: 5 });
    q.kick();
    await sleep(20);
    await q.stop();
    expect(calls).toBe(0);
  });

  it('logs redacted errors, keeps going, and stop waits for the in-flight card', async () => {
    const { d, status } = fakeDeps(['a']);
    const logs: string[] = [];
    let calls = 0;
    let finished = false;
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => {
      calls++;
      if (calls === 1) throw new Error('boom secret-value-123456');
      await sleep(20);
      status.set(c.id, 'done');
      finished = true;
      return card(c.id, 'done');
    };
    const q = startWorkerQueue(d, {
      runCard, log: (l) => logs.push(l), retryMs: 5, redactor: createRedactor(['secret-value-123456']),
    });
    q.kick();
    await sleep(12);
    await q.stop();
    expect(finished).toBe(true);
    expect(logs.join('\n')).toContain('boom');
    expect(logs.join('\n')).not.toContain('secret-value-123456');
  });

  it('close() stops new cards immediately; the in-flight card finishes', async () => {
    const { d, status } = fakeDeps(['a']);
    const order: string[] = [];
    let release: () => void = quiet;
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => {
      order.push(c.id);
      if (c.id === 'a') await new Promise<void>((r) => { release = r; });
      status.set(c.id, 'done');
      return card(c.id, 'done');
    };
    const q = startWorkerQueue(d, { runCard, log: quiet });
    q.kick();
    await sleep(5);
    q.close();
    status.set('b', 'approved');
    q.kick();
    release();
    await q.stop();
    q.kick();
    await sleep(10);
    expect(order).toEqual(['a']);
  });
});

describe('halt after failures in a row', () => {
  it('stops taking cards after HALT_AFTER failures in a row, records why, and goes on once the halt is cleared', async () => {
    const state: Record<string, string> = {};
    const { d, status, alerts } = fakeDeps(['a', 'b', 'c', 'd', 'e'], state);
    const ran: string[] = [];
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => {
      ran.push(c.id);
      status.set(c.id, 'failed');
      return { ...card(c.id, 'failed'), result: `Failed to authenticate (${c.id})` };
    };
    const q = startWorkerQueue(d, { runCard, log: quiet });
    q.kick();
    await sleep(30);
    expect(HALT_AFTER).toBe(3);
    expect(ran).toEqual(['a', 'b', 'c']);
    expect(JSON.parse(state[HALT_KEY]!)).toMatchObject({ failures: 3, reason: 'Failed to authenticate (c)' });
    // The owner is told at once (Telegram), once per halt.
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'halted', subject: 'worker', since: new Date(1_000).toISOString() });
    expect(alerts[0]!.text).toMatch(/3 failed cards in a row[\s\S]*Failed to authenticate \(c\)/);
    q.kick(); // still halted
    await sleep(20);
    expect(ran).toHaveLength(3);
    state[HALT_KEY] = ''; // resumed from the dashboard
    q.kick();
    await sleep(30);
    expect(ran).toEqual(['a', 'b', 'c', 'd', 'e']);
    await q.stop();
  });

  it('cards failed as `not integrated (…)` need the owner: no halt, no transient retry', async () => {
    const state: Record<string, string> = {};
    const { d, status, alerts } = fakeDeps(['a', 'b', 'c', 'd'], state);
    const ran: string[] = [];
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => {
      ran.push(c.id);
      status.set(c.id, 'failed');
      return { ...card(c.id, 'failed'), result: `branch hub/${c.id} · checks passed · not integrated (push of hub/integration failed: timed out)` };
    };
    const q = startWorkerQueue(d, { runCard, log: quiet, retryMs: 5 });
    q.kick();
    await sleep(40);
    await q.stop();
    expect(ran).toEqual(['a', 'b', 'c', 'd']);
    expect(state[HALT_KEY] ?? '').toBe('');
    expect(alerts).toHaveLength(0);
  });

  it('a card that succeeds resets the count', async () => {
    const state: Record<string, string> = {};
    const { d, status } = fakeDeps(['a', 'b', 'c', 'd', 'e'], state);
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => {
      const s: CardStatus = c.id === 'c' ? 'done' : 'failed';
      status.set(c.id, s);
      return card(c.id, s);
    };
    const q = startWorkerQueue(d, { runCard, log: quiet });
    q.kick();
    await sleep(40);
    expect([...status.values()]).toEqual(['failed', 'failed', 'done', 'failed', 'failed']);
    expect(state[HALT_KEY] ?? '').toBe('');
    await q.stop();
  });
});

describe('failures from a sleeping Mac or a dropped network', () => {
  it('knows a timeout or network error from a real failure', () => {
    for (const r of ['Worker run failed: npm ci failed (timed out):', 'push failed: timed out: error: rev-list died of signal 15',
      'npm ERR! network request to https://registry.npmjs.org failed, reason: getaddrinfo ENOTFOUND', 'read ECONNRESET',
      "Worker run failed: git fetch failed (exit 1): error: cannot lock ref 'refs/remotes/origin/main'",
      "Worker run failed: git worktree failed (exit 128): fatal: Unable to create '/x/.git/index.lock': File exists."]) {
      expect(isTransient(r), r).toBe(true);
    }
    for (const r of ['worker ended with status error: Failed to authenticate', 'no changes', 'checks failed: backend-tests', null]) {
      expect(isTransient(r), String(r)).toBe(false);
    }
  });

  it('puts a card that timed out back in the queue, retries it later, and does not count it toward a halt', async () => {
    const state: Record<string, string> = {};
    const { d, status } = fakeDeps(['a', 'b', 'c'], state);
    const tries: Record<string, number> = {};
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => {
      tries[c.id] = (tries[c.id] ?? 0) + 1;
      const ok = tries[c.id]! > 1;
      status.set(c.id, ok ? 'done' : 'failed');
      return { ...card(c.id, ok ? 'done' : 'failed'), result: ok ? 'ok' : 'Worker run failed: npm ci failed (timed out):' };
    };
    const q = startWorkerQueue(d, { runCard, log: quiet, retryMs: 10 });
    q.kick();
    await sleep(80);
    await q.stop();
    expect(state[HALT_KEY] ?? '').toBe('');
    expect([...status.values()]).toEqual(['done', 'done', 'done']);
    expect(tries).toEqual({ a: 2, b: 2, c: 2 });
  });

  it('gives up after TRANSIENT_TRIES timeouts of the same card and counts that as a failure', async () => {
    const { d, status } = fakeDeps(['a']);
    let calls = 0;
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => {
      calls++;
      status.set(c.id, 'failed');
      return { ...card(c.id, 'failed'), result: 'npm ci failed (timed out)' };
    };
    const q = startWorkerQueue(d, { runCard, log: quiet, retryMs: 5 });
    q.kick();
    await sleep(80);
    await q.stop();
    expect(calls).toBe(TRANSIENT_TRIES);
    expect(status.get('a')).toBe('failed');
  });

  it('clears its own halt after HALT_RETRY_MS and takes cards again', async () => {
    const state: Record<string, string> = { [HALT_KEY]: JSON.stringify({ at: new Date(0).toISOString(), failures: 3, reason: 'x' }) };
    const { d, status } = fakeDeps(['a'], state);
    let now = HALT_RETRY_MS - 1;
    (d as { now: () => number }).now = () => now;
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => { status.set(c.id, 'done'); return card(c.id, 'done'); };
    const q = startWorkerQueue(d, { runCard, log: quiet, retryMs: 5 });
    q.kick();
    await sleep(15);
    expect(status.get('a')).toBe('approved');
    now = HALT_RETRY_MS + 1;
    q.kick();
    await sleep(15);
    await q.stop();
    expect(status.get('a')).toBe('done');
    expect(state[HALT_KEY]).toBe('');
  });

  it('keeps the Mac awake while it works through cards, and lets it sleep when idle', async () => {
    const { d, status } = fakeDeps(['a', 'b']);
    const events: string[] = [];
    const keepAwake = () => { events.push('hold'); return () => { events.push('release'); }; };
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => { events.push(c.id); status.set(c.id, 'done'); return card(c.id, 'done'); };
    const q = startWorkerQueue(d, { runCard, log: quiet, keepAwake });
    q.kick();
    await sleep(15);
    await q.stop();
    expect(events).toEqual(['hold', 'a', 'b', 'release']);
  });

  it('waits instead of failing cards while the disk is nearly full, and logs it once', async () => {
    const { d, status } = fakeDeps(['a']);
    let free = MIN_FREE_BYTES - 1;
    const lines: string[] = [];
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => { status.set(c.id, 'done'); return card(c.id, 'done'); };
    const q = startWorkerQueue(d, { runCard, log: (l) => lines.push(l), retryMs: 5, freeBytes: () => free });
    q.kick();
    await sleep(30);
    expect(status.get('a')).toBe('approved');
    expect(lines.filter((l) => l.includes('disk')).length).toBe(1);
    free = MIN_FREE_BYTES + 1;
    await sleep(30);
    await q.stop();
    expect(status.get('a')).toBe('done');
  });
});

describe('parallel worker slots', () => {
  const track = () => {
    let active = 0;
    const peak = { value: 0 };
    const enter = () => { active++; peak.value = Math.max(peak.value, active); };
    const leave = () => { active--; };
    return { peak, enter, leave };
  };

  it('runs up to `slots` cards at the same time', async () => {
    const { d, status } = fakeDeps(['a', 'b', 'c']);
    const t = track();
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => {
      t.enter(); await sleep(20); status.set(c.id, 'done'); t.leave();
      return card(c.id, 'done');
    };
    const q = startWorkerQueue(d, { runCard, log: quiet, slots: 2 });
    q.kick();
    await sleep(80);
    await q.stop();
    expect(t.peak.value).toBe(2);
    expect([...status.values()]).toEqual(['done', 'done', 'done']);
  });

  it('never runs two cards of the same module at once, and never the same card twice', async () => {
    const { d, status } = fakeDeps(['a', 'b'], {}, { a: 'invoices', b: 'invoices' });
    const t = track();
    const seen: string[] = [];
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => {
      seen.push(c.id); t.enter(); await sleep(15); status.set(c.id, 'done'); t.leave();
      return card(c.id, 'done');
    };
    const q = startWorkerQueue(d, { runCard, log: quiet, slots: 2 });
    q.kick();
    await sleep(80);
    await q.stop();
    expect(t.peak.value).toBe(1);
    expect(seen.sort()).toEqual(['a', 'b']);
  });

  it('holds the keep-awake once and releases it only when every slot is idle', async () => {
    const { d, status } = fakeDeps(['a', 'b']);
    const events: string[] = [];
    const keepAwake = () => { events.push('hold'); return () => { events.push('release'); }; };
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => {
      await sleep(c.id === 'a' ? 10 : 30); status.set(c.id, 'done'); events.push(c.id);
      return card(c.id, 'done');
    };
    const q = startWorkerQueue(d, { runCard, log: quiet, keepAwake, slots: 2 });
    q.kick();
    await sleep(80);
    await q.stop();
    expect(events).toEqual(['hold', 'a', 'b', 'release']);
  });
});

describe('startWorkerQueue with card dependencies (real card store)', () => {
  it('leaves an approved card whose dependency is not integrated, runs the next card of the same module, then the held one', async () => {
    const db = openDatabase(':memory:');
    const redactor = createRedactor([]);
    const trace = createTraceStore(db, redactor);
    const cards = createCardStore(db, redactor);
    const mk = (title: string, dependsOn: string[] = []) =>
      cards.createTask({ title, detail: '', runner: 'hub', source: 'claude', status: 'open', moduleId: 'invoices', dependsOn });
    const base = mk('Plan 1');
    const held = mk('Plan 2', [base.id]);
    const free = mk('Unrelated');
    // Approved by hand before the gate existed: approved, oldest decision first.
    db.prepare("UPDATE approvals SET status = 'approved', decided_at = '2026-01-01T00:00:00Z', decided_via = 'dashboard' WHERE id = ?").run(held.id);
    db.prepare("UPDATE approvals SET status = 'approved', decided_at = '2026-01-02T00:00:00Z', decided_via = 'dashboard' WHERE id = ?").run(free.id);
    const ran: string[] = [];
    const runCard = async (_d: WorkerDeps, c: Card): Promise<Card> => {
      ran.push(c.title);
      cards.finish(c.id, 'done', 'branch hub/x · checks passed · integrated');
      return cards.get(c.id)!;
    };
    const d = { cards, store: trace, now: () => Date.now() } as unknown as WorkerDeps;
    const q = startWorkerQueue(d, { runCard, log: quiet, retryMs: 10_000 });
    q.kick();
    await q.stop();
    expect(ran).toEqual(['Unrelated']);
    expect(cards.get(held.id)?.status).toBe('approved');
    cards.finish(base.id, 'done', 'branch hub/b · no code checks (docs only) · integrated');
    const q2 = startWorkerQueue(d, { runCard, log: quiet, retryMs: 10_000 });
    q2.kick();
    await q2.stop();
    expect(ran).toEqual(['Unrelated', 'Plan 2']);
    expect(cards.get(held.id)?.status).toBe('done');
  });
});
