import type { CardStore } from '../approvals/cardStore.js';
import type { DeliveryHeadline } from '../dashboard/delivery.js';
import type { StateRW } from '../reporter/observed.js';
import type { TelegramClient, TelegramUpdate } from './client.js';
import {
  COMMANDS, helpText, openReplies, parseCommand, queueText, statusText, type IntegrationAhead, type Reply,
} from './commands.js';

export interface PollerDeps {
  client: TelegramClient;
  chatId: string;
  cards: CardStore;
  state: StateRW;
  onApproved: () => void;
  log: (s: string) => void;
  /** Applied to every command reply before it is sent. */
  redact?: (s: string) => string;
  /** Module id → name for /open card messages. */
  moduleName?: (id: string) => string;
  /** hub/integration vs main for /status; null when git cannot say. */
  integration?: () => Promise<IntegrationAhead | null>;
  /** Today's delivery figures for /status; null when git cannot say. */
  delivery?: () => Promise<DeliveryHeadline | null>;
  /** Injectable clock (tests). */
  now?: () => number;
  /** Injectable delay for backoff (tests). */
  sleep?: (ms: number) => Promise<void>;
}

type CallbackQuery = NonNullable<TelegramUpdate['callback_query']>;
type Message = NonNullable<TelegramUpdate['message']>;

export const OFFSET_KEY = 'telegram_offset';
const BACKOFF_MS = [5_000, 30_000, 60_000];
const POLL_TIMEOUT_S = 30;

const TEXT = {
  approve: 'Approved — worker starting',
  reject: 'Rejected',
  already_decided: 'Already decided',
  not_found: 'Card not found',
  not_open: 'Card is not open',
  waiting_on: 'Waits for another card to be done and integrated first',
} as const;

export function startTelegramPoller(d: PollerDeps): { stop(): Promise<void> } {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const warned = new Set<string>();
  let stopped = false;
  let wakeStop: () => void = () => {};
  const stopSignal = new Promise<void>((r) => { wakeStop = r; });

  const redact = d.redact ?? ((s: string) => s);
  const now = d.now ?? Date.now;

  const ownerIds = (from: number | undefined, chat: number | undefined): boolean =>
    from !== undefined && chat !== undefined && String(from) === d.chatId && String(chat) === d.chatId;
  const isOwner = (q: CallbackQuery): boolean => ownerIds(q.from.id, q.message?.chat.id);

  function warnOnce(what: string, who: string): void {
    if (warned.has(`${what}:${who}`)) return;
    warned.add(`${what}:${who}`);
    d.log(`telegram: ${what} from non-owner chat/user ${who} ignored`);
  }

  async function reply(r: Reply): Promise<void> {
    await d.client.sendMessage(redact(r.text), r.buttons);
  }

  async function handleMessage(m: Message): Promise<void> {
    const cmd = parseCommand(m.text);
    if (cmd === null) return;
    if (!ownerIds(m.from?.id, m.chat.id)) {
      warnOnce('message', `${m.from?.id ?? 'none'}/${m.chat.id}`);
      return;
    }
    if (cmd === 'status') {
      const [integration, delivery] = await Promise.all([
        d.integration ? d.integration().catch(() => null) : null,
        d.delivery ? d.delivery().catch(() => null) : undefined,
      ]);
      await reply({ text: statusText({ cards: d.cards, state: d.state, integration, delivery }, new Date(now())) });
    } else if (cmd === 'queue') {
      await reply({ text: queueText(d.cards) });
    } else if (cmd === 'open') {
      for (const r of openReplies(d.cards, d.moduleName)) await reply(r);
    } else {
      await reply({ text: helpText() });
    }
  }

  async function showDetails(q: CallbackQuery, id: string): Promise<void> {
    const card = d.cards.get(id);
    if (!card) { await d.client.answerCallback(q.id, TEXT.not_found); return; }
    await d.client.answerCallback(q.id, 'Details');
    await d.client.sendMessage(`${card.title}\n\n${card.detail}\n\ncard ${card.id} · ${card.status}`);
  }

  async function handleCallback(q: CallbackQuery): Promise<void> {
    if (!isOwner(q)) {
      warnOnce('callback', `${q.from.id}/${q.message?.chat.id ?? 'none'}`);
      return;
    }
    const m = /^([ard]):([0-9a-f]+)$/.exec(q.data ?? '');
    if (!m) return;
    const op = m[1] as 'a' | 'r' | 'd';
    const id = m[2] as string;
    if (op === 'd') { await showDetails(q, id); return; }
    const decision = op === 'a' ? 'approve' : 'reject';
    const res = d.cards.decide(id, decision, 'telegram');
    // Kick the queue before answering: a failed answerCallback must not leave an approved card waiting.
    if (res.ok && decision === 'approve') d.onApproved();
    await d.client.answerCallback(q.id, res.ok ? TEXT[decision] : TEXT[res.reason]);
  }

  async function handle(u: TelegramUpdate): Promise<void> {
    try {
      if (u.callback_query) await handleCallback(u.callback_query);
      else if (u.message) await handleMessage(u.message);
    } catch (e) {
      d.log(`telegram: handling update ${u.update_id} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    d.state.setState(OFFSET_KEY, String(u.update_id));
  }

  async function loop(): Promise<void> {
    // Best effort: the command menu is a convenience, the commands work without it.
    await d.client.setCommands(COMMANDS.map(({ command, description }) => ({ command, description })))
      .catch((e: unknown) => d.log(`telegram: setMyCommands failed: ${e instanceof Error ? e.message : String(e)}`));
    let errors = 0;
    while (!stopped) {
      try {
        const offset = Number(d.state.getState(OFFSET_KEY) ?? '0') + 1;
        const updates = await d.client.getUpdates(offset, POLL_TIMEOUT_S);
        errors = 0;
        for (const u of [...updates].sort((a, b) => a.update_id - b.update_id)) await handle(u);
      } catch (e) {
        if (stopped) return;
        d.log(`telegram poll error: ${e instanceof Error ? e.message : String(e)}`);
        const delay = BACKOFF_MS[Math.min(errors, BACKOFF_MS.length - 1)] as number;
        errors++;
        await Promise.race([sleep(delay), stopSignal]);
      }
    }
  }

  const done = loop();
  return {
    async stop() {
      stopped = true;
      wakeStop();
      d.client.abortPolling();
      await done;
    },
  };
}
