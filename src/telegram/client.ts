export interface TelegramUpdate {
  update_id: number;
  callback_query?: {
    id: string;
    from: { id: number };
    data?: string;
    message?: { chat: { id: number } };
  };
  message?: { chat: { id: number }; from?: { id: number }; text?: string };
}

export type TelegramButtons = { text: string; data: string }[][];

export interface TelegramClient {
  sendMessage(text: string, buttons?: TelegramButtons): Promise<number | null>;
  answerCallback(callbackId: string, text: string): Promise<void>;
  getUpdates(offset: number, timeoutS: number): Promise<TelegramUpdate[]>;
  /** Registers the bot's command menu (setMyCommands). */
  setCommands(commands: { command: string; description: string }[]): Promise<void>;
  /** Aborts an in-flight getUpdates long poll (used by the poller's stop()). */
  abortPolling(): void;
}

const MAX_TEXT = 4000;

interface ApiResponse<T> {
  ok?: boolean;
  description?: string;
  result?: T;
}

export function createTelegramClient(o: {
  token: string;
  chatId: string;
  fetch?: typeof fetch;
  redact: (s: string) => string;
}): TelegramClient {
  const doFetch = o.fetch ?? fetch;
  const scrub = (s: string): string => o.redact(s).split(o.token).join('[REDACTED]');
  let pollAbort: AbortController | null = null;

  async function call<T>(method: string, body: object, signal?: AbortSignal): Promise<T> {
    let res: Response;
    try {
      res = await doFetch(`https://api.telegram.org/bot${o.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (e) {
      throw new Error(`telegram ${method} failed: ${scrub(e instanceof Error ? e.message : String(e))}`);
    }
    let json: ApiResponse<T>;
    try {
      json = (await res.json()) as ApiResponse<T>;
    } catch {
      throw new Error(`telegram ${method} failed: invalid response (HTTP ${res.status})`);
    }
    if (json.ok !== true) {
      throw new Error(`telegram ${method} failed: ${scrub(json.description ?? `HTTP ${res.status}`)}`);
    }
    return json.result as T;
  }

  return {
    async sendMessage(text, buttons) {
      const clean = scrub(text);
      const t = clean.length > MAX_TEXT ? `${clean.slice(0, MAX_TEXT - 1)}…` : clean;
      const body: Record<string, unknown> = { chat_id: o.chatId, text: t };
      if (buttons) {
        body.reply_markup = {
          inline_keyboard: buttons.map((row) =>
            row.map((b) => ({ text: scrub(b.text), callback_data: b.data }))),
        };
      }
      const r = await call<{ message_id?: number } | null>('sendMessage', body);
      return typeof r?.message_id === 'number' ? r.message_id : null;
    },
    async answerCallback(callbackId, text) {
      await call('answerCallbackQuery', { callback_query_id: callbackId, text });
    },
    async getUpdates(offset, timeoutS) {
      const ac = new AbortController();
      pollAbort = ac;
      try {
        const r = await call<TelegramUpdate[]>('getUpdates', {
          offset, timeout: timeoutS, allowed_updates: ['callback_query', 'message'],
        }, ac.signal);
        return Array.isArray(r) ? r : [];
      } finally {
        if (pollAbort === ac) pollAbort = null;
      }
    },
    async setCommands(commands) {
      await call('setMyCommands', { commands });
    },
    abortPolling() {
      pollAbort?.abort();
    },
  };
}
