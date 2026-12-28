// Now strip, above every tab: what is running, Claude's tasks in progress, and what waits to be picked up.
import { bandBadge, el, emptyState, webBadge } from './dom.js';
import { fmtAgo, fmtElapsed, fmtTokens, haltHelp, haltText } from './format.js';

export const NOW_EMPTY = 'Nothing running. Start a review or add a task on the Work tab.';
export const NO_QUEUE_NOTE = 'Approved hub-worker cards wait for hub serve, which is not running.';

/** Waiting rows shown in the strip; the rest are counted and listed in full on the Work tab. */
export const WAITING_SHOWN = 5;

const RUN_LABELS = { light: 'Light review', full: 'Full review', smoke: 'Smoke test', worker: 'Hub worker' };

/** True while anything runs or waits (or the worker is halted): the shell then polls every 10 s, not every 60 s. */
export function nowIsActive(data) {
  return Boolean(data) && (data.running.length + data.tasks.length + data.waitingTotal > 0 || Boolean(data.workerHalt));
}

/** "2 running · 1 waiting": the only text announced to screen readers, and only when it changes. */
export function nowSummary(data) {
  const running = data.running.length + data.tasks.length;
  const parts = [];
  if (data.workerHalt) parts.push('Worker stopped after failures');
  if (running) parts.push(`${running} running`);
  if (data.waitingTotal) parts.push(`${data.waitingTotal} waiting`);
  if (data.autoApproved) parts.push(`${data.autoApproved} queued automatically`);
  return parts.length ? parts.join(' · ') : 'Nothing running';
}

function runRow(r, now) {
  const label = r.type === 'worker' && r.cardTitle ? `Hub worker: ${r.cardTitle}` : (RUN_LABELS[r.type] ?? r.type);
  const tokens = r.tokenCap ? `${fmtTokens(r.tokens)} of ${fmtTokens(r.tokenCap)} tokens` : `${fmtTokens(r.tokens)} tokens`;
  return el('li', { class: 'now__row' },
    el('span', { class: 'now__dot is-live', 'aria-hidden': 'true' }),
    el('span', { class: 'now__text' },
      el('strong', {}, label),
      ` · started ${fmtAgo(r.startedAt, now)} · ${fmtElapsed(r.elapsedMs)} · ${tokens}`),
    webBadge(r),
    r.stuck ? bandBadge('warning', 'Stuck?') : null);
}

function taskRow(t, now) {
  const last = t.lastNoteAt ?? t.decidedAt ?? t.createdAt;
  const note = t.notes.length ? t.notes[t.notes.length - 1].text : null;
  return el('li', { class: 'now__row' },
    el('span', { class: 'now__dot is-live', 'aria-hidden': 'true' }),
    el('span', { class: 'now__text' },
      el('strong', {}, `Claude: ${t.title}`), ` · last update ${fmtAgo(last, now)}`,
      note ? el('span', { class: 'now__note' }, note) : null),
    t.stale ? bandBadge('warning', 'No update in 24 h') : null);
}

function waitingRow(c) {
  return el('li', { class: 'now__row' },
    el('span', { class: 'now__dot', 'aria-hidden': 'true' }),
    el('span', { class: 'now__text' }, el('strong', {}, c.title), ` · waiting for ${c.pickedUpBy}`),
    webBadge(c));
}

let liveNode = null;

/** The halt banner: what stopped the worker, and Resume (cards stay approved meanwhile). */
function haltBanner(halt, now, onResume) {
  return el('div', { class: 'now__halt' },
    el('p', {}, el('span', { class: 'now__halt-icon', 'aria-hidden': 'true' }, '!'), haltText(halt, now)),
    el('p', { class: 'now__halt-help' }, `${haltHelp(halt.reason)} Approved cards wait meanwhile.`),
    el('button', { type: 'button', class: 'btn btn--primary', 'data-key': 'now-resume', on: { click: () => onResume?.() } }, 'Resume worker'));
}

/** Auto-approved cards: how many wait behind the ones the owner approved. */
function autoRow(data) {
  const n = data.autoApproved;
  if (!n) return null;
  return el('p', { class: 'now__auto' }, `${n} card${n === 1 ? '' : 's'} approved automatically, queued after the ones you approved.`);
}

/** Render the payload into `node` (the #now section); `null` data shows the empty line. `onResume` clears a halt. */
export function renderNow(node, data, onResume) {
  const now = Date.parse(data?.generatedAt ?? '') || Date.now();
  if (!liveNode) liveNode = el('p', { class: 'sr-only', role: 'status' });
  const summary = data ? nowSummary(data) : '';
  if (liveNode.textContent !== summary) liveNode.textContent = summary;
  const heading = el('h2', { class: 'now__title', id: 'now-title' }, 'Now');
  if (!data || !nowIsActive(data)) {
    node.replaceChildren(...[heading, liveNode, emptyState(NOW_EMPTY), data ? autoRow(data) : null].filter(Boolean));
    return;
  }
  const noQueue = !data.workerQueue && data.waitingHubWorker > 0;
  // replaceChildren would print a null as the text "null": drop the parts that are not shown.
  node.replaceChildren(...[heading, liveNode,
    data.workerHalt ? haltBanner(data.workerHalt, now, onResume) : null,
    el('ul', { class: 'now__list' },
      data.running.map((r) => runRow(r, now)), data.tasks.map((t) => taskRow(t, now)),
      data.waiting.slice(0, WAITING_SHOWN).map(waitingRow)),
    data.waitingTotal > WAITING_SHOWN
      ? el('p', { class: 'now__more' }, `And ${data.waitingTotal - WAITING_SHOWN} more waiting. `,
        el('a', { href: '#approvals' }, 'See them on the Work tab'), '.')
      : null,
    autoRow(data),
    noQueue ? el('p', { class: 'now__warn' }, NO_QUEUE_NOTE) : null].filter(Boolean));
}
