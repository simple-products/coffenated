import { describe, it, expect } from 'vitest';
import { createCardStore } from '../src/approvals/cardStore.js';
import { createRedactor } from '../src/redact.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import type { TelegramButtons, TelegramClient, TelegramUpdate } from '../src/telegram/client.js';
import { startTelegramPoller } from '../src/telegram/poller.js';

const OWNER = '1001';

function setup(over: {
  sleep?: (ms: number) => Promise<void>; answerFails?: boolean; sendFails?: boolean; setCommandsFails?: boolean;
  redact?: (s: string) => string;
} = {}) {
  const db = openDatabase(':memory:');
  const r = createRedactor([]);
  const trace = createTraceStore(db, r);
  const cards = createCardStore(db, r);
  const runId = trace.createRun('full', 't');
  const card = cards.createForFinding({
    id: 'f', runId, moduleId: 'billing', severity: 'high', title: 'T', detail: 'full detail',
    agent: 'security', fingerprint: 'fp', status: 'open', firstSeenAt: 'x', lastSeenAt: 'x',
  })!;

  const answers: string[] = [];
  const sent: string[] = [];
  const buttons: (TelegramButtons | undefined)[] = [];
  const commandSets: string[][] = [];
  const offsets: number[] = [];
  const queue: (TelegramUpdate[] | Error)[] = [];
  let wake: (() => void) | null = null;
  let aborted = false;
  const client: TelegramClient = {
    sendMessage: async (t, b) => {
      if (over.sendFails) throw new Error('sendMessage 500');
      sent.push(t); buttons.push(b); return 1;
    },
    setCommands: async (cmds) => {
      commandSets.push(cmds.map((c) => c.command));
      if (over.setCommandsFails) throw new Error('setMyCommands 401');
    },
    answerCallback: async (_id, t) => {
      answers.push(t);
      if (over.answerFails) throw new Error('answerCallbackQuery 400');
    },
    getUpdates: async (offset) => {
      offsets.push(offset);
      while (!aborted) {
        const next = queue.shift();
        if (next instanceof Error) throw next;
        if (next) return next;
        await new Promise<void>((res) => { wake = res; });
      }
      throw new Error('aborted');
    },
    abortPolling: () => { aborted = true; wake?.(); },
  };
  const push = (u: TelegramUpdate[] | Error) => { queue.push(u); wake?.(); };
  const approved: number[] = [];
  const logs: string[] = [];
  const delays: number[] = [];
  const kv = new Map<string, string>();
  const state = { getState: (k: string) => kv.get(k) ?? null, setState: (k: string, v: string) => { kv.set(k, v); } };
  const poller = startTelegramPoller({
    client, chatId: OWNER, cards, state, onApproved: () => approved.push(1),
    log: (s) => logs.push(s), sleep: over.sleep ?? (async (ms) => { delays.push(ms); }),
    ...(over.redact ? { redact: over.redact } : {}),
    integration: async () => ({ commits: 2, oldestAt: new Date(Date.now() - 3 * 3_600_000).toISOString() }),
  });
  const msg = (text: string, uid = 20, from: number | null = 1001, chat = 1001): TelegramUpdate => ({
    update_id: uid, message: { chat: { id: chat }, ...(from === null ? {} : { from: { id: from } }), text },
  });
  const flush = () => new Promise((res) => setTimeout(res, 20));
  const cb = (data: string, from = 1001, chat: number | null = 1001, uid = 1): TelegramUpdate => ({
    update_id: uid,
    callback_query: { id: `cb${uid}`, from: { id: from }, data, ...(chat === null ? {} : { message: { chat: { id: chat } } }) },
  });
  return {
    card, cards, answers, sent, buttons, commandSets, offsets, push, approved, logs, delays, state, poller, flush, cb, msg,
  };
}

describe('telegram poller', () => {
  it('owner approve decides the card, answers and calls onApproved', async () => {
    const s = setup();
    s.push([s.cb(`a:${s.card.id}`, 1001, 1001, 5)]);
    await s.flush();
    expect(s.cards.get(s.card.id)!.status).toBe('approved');
    expect(s.cards.get(s.card.id)!.decidedVia).toBe('telegram');
    expect(s.answers).toEqual(['Approved — worker starting']);
    expect(s.approved).toHaveLength(1);
    expect(s.state.getState('telegram_offset')).toBe('5');
    await s.poller.stop();
    expect(s.offsets[0]).toBe(1);
    expect(s.offsets[1]).toBe(6);
  });

  it('approve still calls onApproved once when answering the callback fails', async () => {
    const s = setup({ answerFails: true });
    s.push([s.cb(`a:${s.card.id}`, 1001, 1001, 7)]);
    await s.flush();
    expect(s.cards.get(s.card.id)!.status).toBe('approved');
    expect(s.approved).toHaveLength(1);
    expect(s.state.getState('telegram_offset')).toBe('7');
    expect(s.logs.some((l) => l.includes('answerCallbackQuery 400'))).toBe(true);
    await s.poller.stop();
  });

  it('reject answers Rejected without onApproved; a second tap says Already decided', async () => {
    const s = setup();
    s.push([s.cb(`r:${s.card.id}`, 1001, 1001, 1), s.cb(`a:${s.card.id}`, 1001, 1001, 2)]);
    await s.flush();
    expect(s.answers).toEqual(['Rejected', 'Already decided']);
    expect(s.approved).toHaveLength(0);
    await s.poller.stop();
  });

  it('ignores callbacks from another sender or chat, logging once per sender', async () => {
    const s = setup();
    s.push([
      s.cb(`a:${s.card.id}`, 999, 1001, 1), s.cb(`a:${s.card.id}`, 999, 1001, 2),
      s.cb(`a:${s.card.id}`, 1001, 777, 3), s.cb(`a:${s.card.id}`, 1001, null, 4),
    ]);
    await s.flush();
    expect(s.cards.get(s.card.id)!.status).toBe('open');
    expect(s.answers).toEqual([]);
    expect(s.approved).toHaveLength(0);
    expect(s.logs.filter((l) => l.includes('non-owner chat/user 999/1001'))).toHaveLength(1);
    expect(s.state.getState('telegram_offset')).toBe('4');
    await s.poller.stop();
  });

  it('answers Card not found for an unknown id', async () => {
    const s = setup();
    s.push([s.cb('a:ffffffff')]);
    await s.flush();
    expect(s.answers).toEqual(['Card not found']);
    expect(s.approved).toHaveLength(0);
    await s.poller.stop();
  });

  it('details sends the full detail as a new message', async () => {
    const s = setup();
    s.push([s.cb(`d:${s.card.id}`)]);
    await s.flush();
    expect(s.sent[0]).toContain('full detail');
    expect(s.cards.get(s.card.id)!.status).toBe('open');
    await s.poller.stop();
  });

  it('plain messages are ignored but advance the offset', async () => {
    const s = setup();
    s.push([{ update_id: 9, message: { chat: { id: 1001 }, text: 'a:' + s.card.id } }]);
    await s.flush();
    expect(s.cards.get(s.card.id)!.status).toBe('open');
    expect(s.state.getState('telegram_offset')).toBe('9');
    await s.poller.stop();
  });

  it('registers the commands at start; a setMyCommands failure is only logged', async () => {
    const s = setup({ setCommandsFails: true });
    s.push([s.cb(`r:${s.card.id}`)]);
    await s.flush();
    expect(s.commandSets).toEqual([['status', 'queue', 'open', 'help']]);
    expect(s.logs.some((l) => l.includes('setMyCommands failed: setMyCommands 401'))).toBe(true);
    expect(s.cards.get(s.card.id)!.status).toBe('rejected');
    await s.poller.stop();
  });

  it('routes owner commands: /status, /queue, /open with buttons, unknown → help', async () => {
    const s = setup();
    s.push([s.msg('/status', 1), s.msg('/queue', 2), s.msg('/open', 3), s.msg('/start', 4)]);
    await s.flush();
    expect(s.sent).toHaveLength(4);
    expect(s.sent[0]).toContain('Worker: running');
    expect(s.sent[0]).toContain('2 commits ahead');
    expect(s.sent[1]).toBe('Queue: empty');
    expect(s.sent[2]).toContain('Approval needed · high');
    expect(s.buttons[2]).toEqual([[
      { text: 'Approve', data: `a:${s.card.id}` }, { text: 'Reject', data: `r:${s.card.id}` },
      { text: 'Details', data: `d:${s.card.id}` },
    ]]);
    expect(s.sent[3]).toContain('/status');
    expect(s.sent[3]).toContain('/help');
    expect(s.cards.get(s.card.id)!.status).toBe('open');
    expect(s.state.getState('telegram_offset')).toBe('4');
    await s.poller.stop();
  });

  it('ignores commands from another sender or chat, never replying, logging once', async () => {
    const s = setup();
    s.push([
      s.msg('/status', 1, 999), s.msg('/open', 2, 999), s.msg('/status', 3, 1001, 777), s.msg('/status', 4, null),
    ]);
    await s.flush();
    expect(s.sent).toEqual([]);
    expect(s.logs.filter((l) => l.includes('message from non-owner chat/user 999/1001'))).toHaveLength(1);
    expect(s.logs.some((l) => l.includes('1001/777'))).toBe(true);
    expect(s.state.getState('telegram_offset')).toBe('4');
    await s.poller.stop();
  });

  it('sends every reply through the redactor', async () => {
    const s = setup({ redact: (t) => t.replaceAll('Worker', '[R]') });
    s.push([s.msg('/status', 1)]);
    await s.flush();
    expect(s.sent[0]).toContain('[R]: running');
    expect(s.sent[0]).not.toContain('Worker');
    await s.poller.stop();
  });

  it('a failed reply is logged and the offset still advances', async () => {
    const s = setup({ sendFails: true });
    s.push([s.msg('/help', 11)]);
    await s.flush();
    expect(s.logs.some((l) => l.includes('handling update 11 failed: sendMessage 500'))).toBe(true);
    expect(s.state.getState('telegram_offset')).toBe('11');
    await s.poller.stop();
    expect(s.offsets.at(-1)).toBe(12);
  });

  it('backs off 5s then 30s after errors and recovers', async () => {
    const s = setup();
    s.push(new Error('net1'));
    s.push(new Error('net2'));
    s.push([s.cb(`r:${s.card.id}`)]);
    await s.flush();
    expect(s.delays).toEqual([5_000, 30_000]);
    expect(s.cards.get(s.card.id)!.status).toBe('rejected');
    await s.poller.stop();
  });

  it('stop during a backoff sleep resolves promptly', async () => {
    const s = setup({ sleep: () => new Promise<void>(() => {}) });
    s.push(new Error('x'));
    await s.flush();
    await Promise.race([
      s.poller.stop(),
      new Promise((_r, rej) => setTimeout(() => rej(new Error('stop hung')), 500)),
    ]);
  });

  it('caps backoff at 60s', async () => {
    const s = setup();
    for (let i = 0; i < 5; i++) s.push(new Error('x'));
    await s.flush();
    expect(s.delays).toEqual([5_000, 30_000, 60_000, 60_000, 60_000]);
    await s.poller.stop();
  });
});
