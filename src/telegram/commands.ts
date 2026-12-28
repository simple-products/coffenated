import type { Card, CardStore } from '../approvals/cardStore.js';
import { headlineText, type DeliveryHeadline } from '../dashboard/delivery.js';
import { workerHalt } from '../workers/halt.js';
import type { TelegramButtons } from './client.js';
import { cardMessage } from './notifier.js';

/**
 * Read-only owner commands (/status, /queue, /open, /help). Pure text builders over the stores; the poller routes
 * messages here and sends the replies through the redactor. No command changes state: actions stay on the buttons.
 */

export type CommandName = 'status' | 'queue' | 'open' | 'help';

export const COMMANDS: { command: CommandName; description: string }[] = [
  { command: 'status', description: 'Worker state, running cards, queue, today, integration vs main' },
  { command: 'queue', description: 'Next 10 approved cards' },
  { command: 'open', description: 'Open cards awaiting you, with buttons' },
  { command: 'help', description: 'This list' },
];

/** Under Telegram's 4096-char message limit, with room for the client's own trimming. */
export const MAX_REPLY = 3900;
export const QUEUE_SHOWN = 10;
export const OPEN_SHOWN = 10;
/** Finished cards read for today's counts (newest activity first). */
const RECENT_FINISHED = 500;
const TITLE_MAX = 100;

export interface Reply {
  text: string;
  buttons?: TelegramButtons;
}

export interface IntegrationAhead {
  commits: number;
  oldestAt: string;
}

export interface StatusDeps {
  cards: CardStore;
  state: { getState(key: string): string | null };
  /** hub/integration vs main; null when git could not say. */
  integration: IntegrationAhead | null;
  /** Today's delivery figures (dashboard/delivery.ts); null: git could not say; omitted: no line. */
  delivery?: DeliveryHeadline | null;
}

/** `/status`, `/status@bot args` → the command; other slash text → 'unknown'; plain text → null. */
export function parseCommand(text: string | undefined): CommandName | 'unknown' | null {
  const m = /^\/([A-Za-z0-9_]+)(?:@\w+)?(?:\s|$)/.exec((text ?? '').trim());
  if (!m) return null;
  const name = (m[1] as string).toLowerCase();
  return COMMANDS.some((c) => c.command === name) ? (name as CommandName) : 'unknown';
}

const pad = (n: number): string => String(n).padStart(2, '0');
const ms = (iso: string | null): number => (iso ? Date.parse(iso) || 0 : 0);
const shortId = (id: string): string => id.slice(0, 8);
const short = (s: string): string => (s.length > TITLE_MAX ? `${s.slice(0, TITLE_MAX - 1)}…` : s);

function localStamp(msTime: number): string {
  const d = new Date(msTime);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function duration(msSpan: number): string {
  const min = Math.max(0, Math.floor(msSpan / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ${min % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

/**
 * `head` then as many `lines` as fit in `max`; the rest (plus `hidden` items never listed) become "+N more".
 */
export function fitLines(head: string, lines: string[], hidden = 0, max = MAX_REPLY): string {
  let out = head;
  for (let i = 0; i < lines.length; i++) {
    const rest = lines.length - i - 1 + hidden;
    const next = `${out}\n${lines[i]}`;
    const tail = rest > 0 ? `\n+${rest} more`.length : 0;
    if (next.length + tail > max) return `${out}\n+${lines.length - i + hidden} more`;
    out = next;
  }
  return hidden > 0 ? `${out}\n+${hidden} more` : out;
}

function workerLine(state: StatusDeps['state']): string {
  const halt = workerHalt(state);
  if (!halt) return 'Worker: running';
  const since = Number.isFinite(Date.parse(halt.at)) ? ` since ${localStamp(Date.parse(halt.at))}` : '';
  return `Worker: halted${since} after ${halt.failures} failures in a row: ${short(halt.reason)}`;
}

function integrationLine(a: IntegrationAhead | null, now: Date): string {
  if (!a) return 'hub/integration vs main: unknown (git unavailable)';
  if (a.commits === 0) return 'hub/integration vs main: nothing waiting';
  const age = Number.isFinite(Date.parse(a.oldestAt)) ? `, oldest ${duration(now.getTime() - Date.parse(a.oldestAt))} old` : '';
  return `hub/integration vs main: ${a.commits} commit${a.commits === 1 ? '' : 's'} ahead${age}`;
}

function todayLine(cards: CardStore, now: Date): string {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const today = cards.list({ statuses: ['done', 'failed'], order: 'activity', limit: RECENT_FINISHED })
    .filter((c) => ms(c.finishedAt) >= midnight);
  const done = today.filter((c) => c.status === 'done').length;
  return `Today: ${done} done · ${today.length - done} failed`;
}

export function statusText(d: StatusDeps, now: Date): string {
  const approved = d.cards.list({ statuses: ['approved'] });
  const auto = approved.filter((c) => c.decidedVia === 'auto').length;
  const running = d.cards.list({ statuses: ['running'] })
    .sort((a, b) => ms(a.startedAt ?? a.decidedAt) - ms(b.startedAt ?? b.decidedAt));
  const head = [
    `Hub status · ${localStamp(now.getTime())}`,
    workerLine(d.state),
    `Approved queue: ${approved.length}${auto ? ` (${auto} auto-approved)` : ''}`,
    todayLine(d.cards, now),
    integrationLine(d.integration, now),
    ...(d.delivery === undefined ? [] : [headlineText('today', d.delivery)]),
    running.length ? `Running (${running.length}):` : 'Running: none',
  ].join('\n');
  const lines = running.map((c) => {
    const started = ms(c.startedAt ?? c.decidedAt);
    const elapsed = started ? duration(now.getTime() - started) : '?';
    const who = c.runner === 'claude' ? ' · Claude session' : '';
    return `• ${shortId(c.id)} · ${elapsed}${who} · ${short(c.title)}`;
  });
  return fitLines(head, lines);
}

/** The next approved hub cards in the worker's order (nextApproved, auto-approved included). */
export function queueText(cards: CardStore): string {
  const next: Card[] = [];
  while (next.length < QUEUE_SHOWN) {
    const c = cards.nextApproved({ includeAuto: true, excludeIds: next.map((n) => n.id) });
    if (!c) break;
    next.push(c);
  }
  const total = cards.list({ statuses: ['approved'] }).filter((c) => c.runner === 'hub').length;
  if (next.length === 0) {
    return total === 0 ? 'Queue: empty' : `Queue: ${total} approved, all waiting on other cards`;
  }
  const lines = next.map((c, i) => `${i + 1}. ${shortId(c.id)} · ${c.severity} · ${short(c.title)}`);
  return fitLines(`Queue · next ${next.length} of ${total} approved`, lines, Math.max(0, total - next.length));
}

/** One reply per open card with the Approve/Reject/Details keyboard, then "+N more" past OPEN_SHOWN. */
export function openReplies(cards: CardStore, moduleName: (id: string) => string = (id) => id): Reply[] {
  const open = cards.list({ statuses: ['open'] }).reverse();
  if (open.length === 0) return [{ text: 'No open cards awaiting you.' }];
  const replies: Reply[] = open.slice(0, OPEN_SHOWN).map((c) => cardMessage(c, moduleName));
  if (open.length > OPEN_SHOWN) replies.push({ text: `+${open.length - OPEN_SHOWN} more open cards on the dashboard` });
  return replies;
}

export function helpText(): string {
  return ['Hub commands (read-only):', ...COMMANDS.map((c) => `/${c.command} — ${c.description}`)].join('\n');
}
