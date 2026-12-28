// Conversation view of one run (#ops/<runId>): messages in order, paged 200 at a time.
// Tool calls and system prompts are collapsed and only built when first opened.
import { getJson } from './api.js';
import { bandBadge, el, emptyState, webBadge } from './dom.js';
import {
  fmtCost, fmtDateTime, fmtDuration, fmtInt, fmtTokens, statusBand, statusLabel,
} from './format.js';

import { phaseBars } from './productivityCharts.js';
import { fmtMinutes, PHASE_LABELS } from './productivityLayout.js';

export const THREAD_PAGE = 200;
let threadSeq = 0;

/** Invalidate any in-flight conversation request (called when leaving the view). */
export function cancelThread() {
  threadSeq += 1;
}

/** <details> whose body is built on first open, so huge runs stay cheap to render. */
function lazyDetails(summary, build) {
  const details = el('details', { class: 'fold' }, el('summary', {}, summary));
  let built = false;
  details.addEventListener('toggle', () => {
    if (!details.open || built) return;
    built = true;
    details.append(build());
  });
  return details;
}

function toolCall(t) {
  let input;
  try {
    input = JSON.stringify(t.input, null, 2) ?? '';
  } catch {
    input = String(t.input);
  }
  return el('li', { class: 'tool' },
    el('div', { class: 'tool__head' }, el('code', {}, t.name), t.isError ? bandBadge('critical', 'error') : null),
    el('p', { class: 'tool__label' }, 'Input'),
    el('pre', { class: 'pre' }, input),
    el('p', { class: 'tool__label' }, 'Output'),
    el('pre', { class: 'pre' }, t.output === '' ? '(no output)' : t.output),
    t.truncated ? el('p', { class: 'tool__trunc' }, bandBadge('warning', 'Output truncated to the first 4,000 characters')) : null);
}

function initLine(init) {
  if (!init) return null;
  const tools = init.tools.length > 0 ? `Tools: ${init.tools.join(', ')}` : 'Tools: none';
  return el('p', { class: 'inv__init' },
    `${tools} · Permission mode: ${init.permissionMode ?? 'unknown'} · API source: ${init.apiSource ?? 'unknown'}`);
}

function invocationBlock(inv) {
  const t = inv.tokens;
  const counted = t.input + t.output + t.cacheCreation;
  return el('div', { class: 'inv' },
    el('ul', { class: 'inv__stats' },
      el('li', {}, bandBadge(statusBand(inv.status), statusLabel(inv.status))),
      el('li', {}, `${fmtInt(counted)} tokens (in ${fmtInt(t.input)} · out ${fmtInt(t.output)} · cache write ${fmtInt(t.cacheCreation)})`),
      el('li', {}, `cache read ${fmtInt(t.cacheRead)}`),
      el('li', {}, fmtCost(inv.costUsd)),
      el('li', {}, fmtDuration(inv.durationMs))),
    initLine(inv.init),
    inv.toolCalls.length > 0
      ? lazyDetails(`Tool calls (${inv.toolCalls.length})`, () => el('ol', { class: 'tool-list' }, inv.toolCalls.map(toolCall)))
      : null,
    inv.systemPrompt ? lazyDetails('System prompt', () => el('pre', { class: 'pre' }, inv.systemPrompt)) : null);
}

function entryItem(e) {
  return el('li', { class: 'msg' },
    el('div', { class: 'msg__head' },
      el('span', { class: 'msg__route' }, `${e.fromAgent} → ${e.toAgent}`),
      el('time', { class: 'msg__time', datetime: e.createdAt }, fmtDateTime(e.createdAt))),
    el('pre', { class: 'msg__body' }, e.body),
    e.invocation ? invocationBlock(e.invocation) : null);
}

function header(runId, summary) {
  return el('section', { class: 'card' },
    el('a', { href: '#ops', class: 'back-link', 'data-key': 'back' }, '← All runs'),
    el('h2', { class: 'thread__title', tabindex: '-1' }, 'Run conversation'),
    el('p', { class: 'thread__id' }, 'Run ', el('code', {}, runId)),
    summary ? el('p', { class: 'thread__meta' },
      bandBadge(statusBand(summary.status), statusLabel(summary.status)),
      el('span', {}, `${summary.type}${summary.workerRole ? ` (${summary.workerRole})` : ''} · ${summary.trigger} · started ${fmtDateTime(summary.startedAt)}`),
      webBadge(summary),
      el('span', {}, `${fmtTokens(summary.counted)} tokens · ${fmtCost(summary.costUsd)}`)) : null,
    whyLine(summary));
}

/** A finished run's stored reason: why it failed (or its result), so a red "failed" never stands alone. */
function whyLine(summary) {
  if (!summary?.summary || summary.status === 'running') return null;
  const bad = summary.status === 'failed' || summary.status === 'partial';
  return el('p', { class: `thread__why${bad ? ' is-bad' : ''}` },
    el('strong', {}, bad ? 'Why it failed: ' : 'Result: '), summary.summary);
}

function setFooter(view, ...children) {
  view.footer.replaceChildren(...children);
}

async function loadPage(view, offset) {
  const seq = view.seq;
  setFooter(view, el('p', { class: 'muted' }, offset === 0 ? 'Loading conversation…' : 'Loading more…'));
  let page;
  try {
    page = await getJson(`/api/runs/${encodeURIComponent(view.runId)}?offset=${offset}&limit=${THREAD_PAGE}`);
  } catch (err) {
    if (seq !== threadSeq) return; // superseded: a newer view owns the panel
    const retry = el('button', { type: 'button', class: 'link-btn', on: { click: () => loadPage(view, offset) } }, 'Try again');
    return setFooter(view, emptyState("Couldn't load this conversation.", retry));
  }
  if (seq !== threadSeq || !view.list.isConnected) return;
  if (!page) return setFooter(view, emptyState(`There is no run with id "${view.runId}".`));
  view.list.append(...page.entries.map(entryItem));
  view.loaded = offset + page.entries.length;
  renderFooter(view, page.total);
}

function renderFooter(view, total) {
  if (total === 0) return setFooter(view, emptyState('This run has no messages yet.'));
  const shown = el('p', { class: 'muted' }, `${fmtInt(view.loaded)} of ${fmtInt(total)} messages`);
  if (view.loaded >= total) return setFooter(view, shown);
  const more = el('button', {
    type: 'button', class: 'link-btn', 'data-key': 'load-more', on: { click: () => loadPage(view, view.loaded) },
  }, `Load ${fmtInt(Math.min(THREAD_PAGE, total - view.loaded))} more`);
  setFooter(view, shown, more);
}

/** Where one card's time went: phase bars, a table twin, size, and the comparison with similar-sized cards. */
export function timelineCard(d) {
  const sums = new Map();
  for (const p of d.phases.filter((x) => x.phase !== 'queued')) sums.set(p.phase, (sums.get(p.phase) ?? 0) + p.seconds);
  const rows = [...sums].map(([phase, sec]) => ({ label: PHASE_LABELS[phase] ?? phase, value: sec / 60, tip: [] }));
  const facts = [];
  if (d.minutes !== null) facts.push(`Total ${fmtMinutes(d.minutes)}`);
  const waited = d.phases.filter((x) => x.phase === 'queued').reduce((n, x) => n + x.seconds, 0);
  if (waited > 0) facts.push(`Waited ${fmtMinutes(waited / 60)} after approval (not part of the total)`);
  if (d.size) {
    const cx = d.size.complexity === null ? '' : `, complexity +${fmtInt(d.size.complexity)}`;
    facts.push(`${fmtInt(d.size.files)} files, +${fmtInt(d.size.added)} / -${fmtInt(d.size.removed)} lines${cx}`);
  }
  if (d.band?.ratio) facts.push(`${d.band.ratio}x the median (${fmtMinutes(d.band.medianMinutes)}) for ${d.band.label}, ${fmtInt(d.band.cards)} cards`);
  if (d.unaccountedSeconds) facts.push(`Unaccounted ${fmtMinutes(d.unaccountedSeconds / 60)}`);
  facts.push(`Node ${d.nodeId}, project ${d.projectId}`);
  const body = rows.length > 0 ? [
    phaseBars(rows),
    el('table', { class: 'table' },
      el('caption', { class: 'sr-only' }, 'Time per phase'),
      el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Phase'), el('th', { scope: 'col' }, 'Attempt'), el('th', { scope: 'col' }, 'Time'), el('th', { scope: 'col' }, 'Result'))),
      el('tbody', {}, ...d.phases.filter((x) => x.phase !== 'queued').map((p) => el('tr', {},
        el('td', {}, PHASE_LABELS[p.phase] ?? p.phase), el('td', {}, String(p.attempt)),
        el('td', {}, fmtMinutes(p.seconds / 60)), el('td', {}, p.status))))),
  ] : [el('p', { class: 'muted' }, 'Phases not recorded for this card (it ran before phase recording started).')];
  return el('section', { class: 'card' }, el('h3', { class: 'card__title' }, 'Where the time went'),
    el('p', { class: 'muted' }, facts.join(' · ')), ...body);
}

async function loadTimeline(view) {
  const seq = view.seq;
  let d = null;
  try {
    d = await getJson(`/api/cards/${encodeURIComponent(view.runId)}/productivity`);
  } catch {
    return; // the timeline is optional; the conversation still shows
  }
  if (!d || seq !== threadSeq || !view.slot.isConnected) return;
  view.slot.replaceChildren(timelineCard(d));
}

/**
 * Replace `panel` with the conversation of `runId`. `summary` (a RunSummary or null) fills the header.
 */
export function showThread(panel, runId, summary) {
  threadSeq += 1;
  const view = {
    runId, seq: threadSeq, loaded: 0,
    slot: el('div', { class: 'thread__timeline' }),
    list: el('ol', { class: 'thread' }),
    footer: el('div', { class: 'thread__footer', 'aria-live': 'polite' }),
  };
  panel.replaceChildren(header(runId, summary), view.slot, el('section', { class: 'card' }, view.list, view.footer));
  panel.querySelector('.thread__title')?.focus({ preventScroll: true });
  loadTimeline(view);
  return loadPage(view, 0);
}
