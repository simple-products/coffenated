import { describe, it, expect } from 'vitest';
import { createCardStore, createNotificationStore, type Card } from '../src/approvals/cardStore.js';
import { createRedactor } from '../src/redact.js';
import { openDatabase } from '../src/store/traceStore.js';
import type { TelegramClient } from '../src/telegram/client.js';
import { createNotifier } from '../src/telegram/notifier.js';

const card: Card = {
  id: 'abcd1234', kind: 'fix', moduleId: 'billing', fingerprint: 'fp', title: 'Title here',
  detail: 'D'.repeat(2000), severity: 'high', workerRole: 'fixer', status: 'open',
  createdAt: 'x', decidedAt: null, decidedVia: null, runId: null, branch: null, result: null, release: null,
  source: 'finding', runner: 'hub', lastNoteAt: null, startedAt: null, finishedAt: null, dependsOn: [], projectId: 'example', nodeId: null,
};

function setup(sendImpl?: () => Promise<number | null>) {
  const db = openDatabase(':memory:');
  const notes = createNotificationStore(db);
  void createCardStore(db, createRedactor([]));
  const sent: { text: string; buttons?: unknown }[] = [];
  const client = {
    sendMessage: async (text: string, buttons?: unknown) => {
      sent.push({ text, buttons });
      return sendImpl ? sendImpl() : 99;
    },
  } as unknown as TelegramClient;
  const logs: string[] = [];
  const row = (kind: string, ref: string) =>
    db.prepare('SELECT * FROM notifications WHERE kind = ? AND ref = ?').get(kind, ref) as Record<string, unknown>;
  return { notes, client, sent, logs, row, log: (s: string) => logs.push(s) };
}

describe('notifier', () => {
  it('sends cardOpened once with the brief format and buttons', async () => {
    const s = setup();
    const n = createNotifier(s.client, s.notes, s.log, { moduleName: () => 'Billing' });
    await n.cardOpened(card);
    await n.cardOpened(card);
    expect(s.sent).toHaveLength(1);
    const text = s.sent[0]!.text;
    expect(text.startsWith('Approval needed · high · Billing\nTitle here\n\n')).toBe(true);
    expect(text.endsWith('\n\nWorker: fixer · card abcd1234')).toBe(true);
    expect(text).toContain('D'.repeat(1500));
    expect(text).not.toContain('D'.repeat(1501));
    expect(s.sent[0]!.buttons).toEqual([[
      { text: 'Approve', data: 'a:abcd1234' }, { text: 'Reject', data: 'r:abcd1234' },
      { text: 'Details', data: 'd:abcd1234' },
    ]]);
    expect(s.row('card', 'card:billing:fp').telegram_message_id).toBe(99);
  });

  it('sends each tier 2 outcome once per card, redacted; the owner card carries its detail', async () => {
    const s = setup();
    const n = createNotifier(s.client, s.notes, s.log, { redact: (t) => t.replace('sk-x', '[REDACTED]') });
    const sup = { ...card, kind: 'task' as const, title: 'Supervisor AI: halted (worker)', result: 'shipped 12345678 sk-x', runner: 'claude' as const };
    await n.supervisorAi(sup, 'shipped');
    await n.supervisorAi(sup, 'shipped');
    await n.supervisorAi(sup, 'failed');
    await n.supervisorAi({ ...sup, title: 'Review supervisor fix: halted (worker)', detail: 'adds to allow list' }, 'owner');
    expect(s.sent.map((m) => m.text.split('\n')[0])).toEqual([
      'Hub fix shipped · Supervisor AI: halted (worker)',
      'Hub AI fix failed · Supervisor AI: halted (worker)',
      'Hub fix needs the owner · Review supervisor fix: halted (worker)',
    ]);
    expect(s.sent[0]!.text).toContain('shipped 12345678 [REDACTED]');
    expect(s.sent[2]!.text).toContain('adds to allow list');
    expect(s.sent[2]!.text).toContain('approve it on the dashboard');
    expect(s.row('supervisor-ai', 'abcd1234:shipped')).toBeTruthy();
  });

  it('formats worker results, run failures, pause and daily summary', async () => {
    const s = setup();
    const n = createNotifier(s.client, s.notes, s.log);
    await n.workerResult({ ...card, status: 'done', result: 'ok' });
    await n.workerResult({ ...card, status: 'failed', result: 'bad' });
    await n.runFailed('r1', 'boom');
    await n.paused(Date.now() + 3600_000);
    await n.dailySummary('2026-10-29', 'summary text');
    expect(s.sent.map((m) => m.text.split('\n')[0])).toEqual([
      'Worker done · card abcd1234', 'Worker failed · card abcd1234', 'Review failed · run r1',
      expect.stringMatching(/^Hub paused for usage limit until \d\d:\d\d, \d{4}-\d\d-\d\d$/),
      'summary text',
    ]);
    expect(s.sent[0]!.text).toBe('Worker done · card abcd1234\nTitle here\nok');
  });

  it('records telegram off without a client', async () => {
    const s = setup();
    const n = createNotifier(null, s.notes, s.log);
    await n.cardOpened(card);
    expect(s.row('card', 'card:billing:fp').error).toBe('telegram off');
  });

  it('sends a release card with the proposal text and the usual buttons', async () => {
    const s = setup();
    const n = createNotifier(s.client, s.notes, s.log);
    const sha = 'abc1234' + 'f'.repeat(33);
    await n.cardOpened({ ...card, kind: 'release', moduleId: 'project', fingerprint: 'release:v0.2.0:abc', title: 'Release v0.2.0',
      detail: 'R'.repeat(2000), release: { version: '0.2.0', target: sha } });
    const text = s.sent[0]!.text;
    expect(text.startsWith('Release proposal · v0.2.0\n' + 'R'.repeat(1500) + '\n\nApproving tags abc1234 as v0.2.0')).toBe(true);
    expect(text).not.toContain('R'.repeat(1501));
    expect(text.endsWith('as v0.2.0 on origin and pushes a hub/* branch with CHANGELOG.md and release notes.')).toBe(true);
    expect(s.sent[0]!.buttons).toEqual([[
      { text: 'Approve', data: 'a:abcd1234' }, { text: 'Reject', data: 'r:abcd1234' },
      { text: 'Details', data: 'd:abcd1234' },
    ]]);
  });

  it('sends supervisor alerts once per incident (kind = alert kind) and one resolved message', async () => {
    const s = setup();
    const n = createNotifier(s.client, s.notes, s.log, { redact: (t) => t.replace('tok', '[REDACTED]') });
    const since = '2026-12-01T01:58:00.000Z';
    const a = { kind: 'halted' as const, subject: 'worker', text: 'Worker halted: tok\nsecond line', since };
    await n.supervisorAlert(a);
    await n.supervisorAlert({ ...a, text: 'changed text' });
    await n.supervisorResolved(a, Date.parse(since) + 25 * 60_000);
    await n.supervisorResolved(a, Date.parse(since) + 30 * 60_000);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[0]!.text).toMatch(/^Hub alert · Worker halted\nWorker halted: \[REDACTED\]\nsecond line\n\nSince \d\d:\d\d, 2026-12-01$/);
    expect(s.sent[1]!.text).toBe('Resolved · Worker halted\nWorker halted: [REDACTED]\n\nOpen for 25 min');
    expect(s.row('halted', `worker@${since}`).telegram_message_id).toBe(99);
    expect(s.row('resolved', `halted:worker@${since}`).telegram_message_id).toBe(99);
    await n.supervisorAlert({ ...a, since: '2026-12-01T09:00:00.000Z' });
    expect(s.sent).toHaveLength(3);
  });

  it('records a send error and logs it, without throwing', async () => {
    const s = setup(async () => { throw new Error('telegram sendMessage failed: nope'); });
    const n = createNotifier(s.client, s.notes, s.log);
    await n.cardOpened(card);
    expect(s.row('card', 'card:billing:fp').error).toBe('telegram sendMessage failed: nope');
    expect(s.logs[0]).toContain('nope');
  });
});
