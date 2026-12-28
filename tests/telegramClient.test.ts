import { describe, it, expect } from 'vitest';
import { createTelegramClient } from '../src/telegram/client.js';

const TOKEN = '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function fakeFetch(responses: unknown[]) {
  const calls: { url: string; body: Record<string, unknown>; signal?: AbortSignal | null }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(init.body as string), signal: init.signal });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const mk = (f: typeof fetch) => createTelegramClient({ token: TOKEN, chatId: '42', fetch: f, redact: (s) => s });

describe('telegram client', () => {
  it('posts sendMessage with chat_id, text and inline keyboard', async () => {
    const { f, calls } = fakeFetch([{ ok: true, result: { message_id: 7 } }]);
    const id = await mk(f).sendMessage('hi', [[{ text: 'Approve', data: 'a:1' }]]);
    expect(id).toBe(7);
    expect(calls[0]!.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(calls[0]!.body).toEqual({
      chat_id: '42', text: 'hi',
      reply_markup: { inline_keyboard: [[{ text: 'Approve', callback_data: 'a:1' }]] },
    });
  });

  it('redacts secrets and the token from outgoing text and buttons before sending', async () => {
    const { f, calls } = fakeFetch([{ ok: true, result: { message_id: 1 } }]);
    const c = createTelegramClient({
      token: TOKEN, chatId: '42', fetch: f, redact: (s) => s.split('s3cretvalue1').join('[REDACTED]'),
    });
    await c.sendMessage(`leak s3cretvalue1 and ${TOKEN}`, [[{ text: 'go s3cretvalue1', data: 'a:1' }]]);
    const body = JSON.stringify(calls[0]!.body);
    expect(body).not.toContain('s3cretvalue1');
    expect(body).not.toContain(TOKEN);
    expect(body).toContain('leak [REDACTED] and [REDACTED]');
  });

  it('truncates text over 4000 chars with an ellipsis', async () => {
    const { f, calls } = fakeFetch([{ ok: true, result: { message_id: 1 } }]);
    await mk(f).sendMessage('x'.repeat(5000));
    const t = calls[0]!.body.text as string;
    expect(t.length).toBe(4000);
    expect(t.endsWith('…')).toBe(true);
  });

  it('throws on ok:false with the description and never the token', async () => {
    const { f } = fakeFetch([{ ok: false, description: `Bad Request: chat not found ${TOKEN}` }]);
    const err = await mk(f).sendMessage('hi').catch((e: Error) => e);
    expect((err as Error).message).toContain('chat not found');
    expect((err as Error).message).not.toContain(TOKEN);
  });

  it('scrubs the token from network errors', async () => {
    const { f } = fakeFetch([new Error(`connect failed https://api.telegram.org/bot${TOKEN}/x`)]);
    const err = await mk(f).getUpdates(1, 30).catch((e: Error) => e);
    expect((err as Error).message).not.toContain(TOKEN);
  });

  it('getUpdates sends offset, timeout and allowed_updates', async () => {
    const { f, calls } = fakeFetch([{ ok: true, result: [{ update_id: 3 }] }]);
    const ups = await mk(f).getUpdates(3, 30);
    expect(ups).toEqual([{ update_id: 3 }]);
    expect(calls[0]!.body).toEqual({ offset: 3, timeout: 30, allowed_updates: ['callback_query', 'message'] });
  });

  it('abortPolling aborts the in-flight long poll', async () => {
    let signal: AbortSignal | null | undefined;
    const f = ((_u: string, init: RequestInit) => {
      signal = init.signal;
      return new Promise((_res, rej) => {
        init.signal?.addEventListener('abort', () => rej(new Error('aborted')));
      });
    }) as unknown as typeof fetch;
    const c = mk(f);
    const p = c.getUpdates(1, 30).catch((e: Error) => e);
    c.abortPolling();
    expect(((await p) as Error).message).toContain('aborted');
    expect(signal?.aborted).toBe(true);
  });

  it('answerCallback posts answerCallbackQuery', async () => {
    const { f, calls } = fakeFetch([{ ok: true, result: true }]);
    await mk(f).answerCallback('cb1', 'Rejected');
    expect(calls[0]!.url).toContain('/answerCallbackQuery');
    expect(calls[0]!.body).toEqual({ callback_query_id: 'cb1', text: 'Rejected' });
  });

  it('setCommands posts setMyCommands', async () => {
    const { f, calls } = fakeFetch([{ ok: true, result: true }]);
    await mk(f).setCommands([{ command: 'status', description: 'Status' }]);
    expect(calls[0]!.url).toContain('/setMyCommands');
    expect(calls[0]!.body).toEqual({ commands: [{ command: 'status', description: 'Status' }] });
  });
});
