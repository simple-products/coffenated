import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { TelegramClient, TelegramUpdate } from './client.js';

/**
 * `hub telegram chat-id`: the owner sends /start to the bot; this reads the chat id from getUpdates (offset 0, no
 * long poll, so nothing is confirmed) and writes HUB_TELEGRAM_CHAT_ID to hub/.env. The token is never printed.
 */
export const CHAT_ID_KEY = 'HUB_TELEGRAM_CHAT_ID';

/** The chat of the newest `/start` message, else of the newest message; null when there is none. */
export function chatIdFromUpdates(updates: TelegramUpdate[]): string | null {
  const msgs = [...updates].sort((a, b) => a.update_id - b.update_id)
    .map((u) => u.message).filter((m): m is NonNullable<TelegramUpdate['message']> => m !== undefined);
  const start = msgs.filter((m) => /^\/start\b/.test(m.text ?? ''));
  const pick = (start.length > 0 ? start : msgs).at(-1);
  return pick && Number.isSafeInteger(pick.chat.id) ? String(pick.chat.id) : null;
}

/** Set `key=value` in a .env file: replace the existing line (keeping the rest byte for byte) or append; new files are 0600. */
export function setEnvValue(file: string, key: string, value: string): void {
  const line = `${key}=${value}`;
  if (!existsSync(file)) {
    writeFileSync(file, `${line}\n`, { mode: 0o600 });
    return;
  }
  const text = readFileSync(file, 'utf8');
  const re = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${key}[ \\t]*=.*$`, 'm');
  const next = re.test(text) ? text.replace(re, line) : `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${line}\n`;
  writeFileSync(file, next);
}

/** Look up the chat id and save it. Returns a one-line outcome; never includes the token. */
export async function saveChatId(
  client: Pick<TelegramClient, 'getUpdates'>, envFile: string,
): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
  const id = chatIdFromUpdates(await client.getUpdates(0, 0));
  if (id === null) {
    return { ok: false, message: 'No message to the bot found: send /start to the bot in Telegram, then run this again' };
  }
  setEnvValue(envFile, CHAT_ID_KEY, id);
  return { ok: true, message: `${CHAT_ID_KEY} saved to ${envFile}; restart hub serve to turn Telegram on` };
}
