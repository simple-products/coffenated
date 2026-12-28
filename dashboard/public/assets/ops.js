// Agent operations tab: plan-usage meters, 14-day token chart, per-agent table and the runs list.
import { getJson } from './api.js';
import { chartFigure, columnChart, dataTable, meter, tooltipContent } from './charts.js';
import { bandBadge, el, emptyState, webBadge } from './dom.js';
import {
  fmtAgo, fmtCost, fmtDateTime, fmtDay, fmtInt, fmtPct, fmtResetAt, isResetPassed, fmtTokens, planBand, statusBand, statusLabel,
} from './format.js';

export const OPS_DAYS = 14;
export const RUNS_PAGE = 50;
const ACCOUNT_NOTE = 'Account-wide — includes your own Claude sessions';
const WINDOWS = [
  { key: 'five_hour', label: '5-hour window' },
  { key: 'seven_day', label: '7-day window' },
];
const PLAN_STATUS = {
  allowed: 'Within limit',
  allowed_warning: 'Approaching limit',
  rejected: 'Limit reached',
};
const isNum = (n) => typeof n === 'number' && Number.isFinite(n);

/** Fetch the ops payload and one page of runs together. */
export async function fetchOps(offset) {
  const [ops, runs] = await Promise.all([
    getJson(`/api/ops?days=${OPS_DAYS}`),
    getJson(`/api/runs?limit=${RUNS_PAGE}&offset=${offset}`),
  ]);
  return { ops, runs, offset };
}

function cardHead(title, subtitle, extra) {
  return el('div', { class: 'card__head' },
    el('div', {},
      el('h3', { class: 'card__title' }, title),
      subtitle ? el('p', { class: 'card__subtitle' }, subtitle) : null),
    extra ?? null);
}

/* ---------- plan usage ---------- */

function resetBadge() {
  return el('span', { class: 'status status--none' },
    el('span', { class: 'status__icon', 'aria-hidden': 'true' }, '↻'),
    el('span', { class: 'status__label' }, 'Reset'));
}

function usageMeter(win, sample, now) {
  const head = el('h4', { class: 'usage__label' }, win.label);
  if (!sample || !isNum(sample.utilization)) {
    return el('div', { class: 'usage' }, head, el('p', { class: 'tile__value' }, '—'),
      el('p', { class: 'tile__note' }, 'No sample yet. The next agent call records one.'));
  }
  const expired = isResetPassed(sample.resetsAt, now);
  const band = expired ? 'none' : planBand(sample.status);
  const pct = fmtPct(sample.utilization);
  const ago = `as of ${fmtAgo(sample.recordedAt, now)}`;
  const status = expired ? 'Reset' : (PLAN_STATUS[sample.status] ?? 'Status unknown');
  const reset = expired ? `Window has reset since this sample (${pct} ${ago})` : fmtResetAt(sample.resetsAt, now);
  return el('div', { class: expired ? 'usage usage--expired' : 'usage' }, head,
    el('div', { class: 'usage__row' }, el('p', { class: 'tile__value' }, pct),
      expired ? resetBadge() : bandBadge(band, status)),
    meter(sample.utilization * 100, 100, win.label, {
      band: band === 'none' ? undefined : band,
      aria: `${win.label}: ${pct} used, ${status.toLowerCase()}. ${reset} ${expired ? '' : ago}`.trim(),
      tooltip: () => tooltipContent(`${pct} used`, win.label, [status, reset, ago]),
    }),
    el('p', { class: 'tile__note' }, reset),
    expired ? null : el('p', { class: 'tile__note' }, ago));
}

function planCard(planUsage, now) {
  const byWindow = new Map(planUsage.map((p) => [p.window, p]));
  return el('section', { class: 'card' },
    cardHead('Plan usage', ACCOUNT_NOTE),
    el('div', { class: 'usage-grid' }, WINDOWS.map((w) => usageMeter(w, byWindow.get(w.key), now))));
}

/* ---------- tokens per day ---------- */

function tokensChart(ops) {
  const title = 'Counted tokens per day';
  const total = `${OPS_DAYS}-day total ${fmtTokens(ops.totals.counted)} tokens · ${fmtCost(ops.totals.costUsd)}`;
  const subtitle = `Input + output + cache writes (cache reads excluded). ${total}`;
  if (ops.totals.invocations === 0) {
    return el('section', { class: 'card' }, cardHead(title, subtitle),
      emptyState(`No agent calls in the last ${OPS_DAYS} days.`));
  }
  const rows = ops.days.map((d) => ({
    label: fmtDay(d.day),
    value: d.counted,
    valueLabel: fmtTokens(d.counted),
    aria: `${fmtDay(d.day)}: ${fmtInt(d.counted)} tokens, ${d.invocations} invocations`,
    tooltip: () => tooltipContent(`${fmtInt(d.counted)} tokens`, fmtDay(d.day),
      [`${d.invocations} invocation${d.invocations === 1 ? '' : 's'}`, fmtCost(d.costUsd)]),
  }));
  const table = dataTable(title, ['Day', 'Counted tokens', 'Invocations', 'API-equivalent'],
    ops.days.map((d) => [fmtDay(d.day), fmtInt(d.counted), d.invocations, fmtCost(d.costUsd)]));
  return chartFigure({ key: 'tokens', title, subtitle, chart: columnChart(rows), table });
}

/* ---------- agents ---------- */

function scrollTable(key, label, table) {
  return el('div', {
    class: 'table-scroll', role: 'region', 'aria-label': label, tabindex: '0', 'data-scroll-key': key,
  }, table);
}

function failuresCell(n) {
  return n > 0 ? bandBadge('critical', `${n} failed`) : bandBadge('good', 'none');
}

function agentsCard(agents) {
  const head = cardHead('Agents', `Last ${OPS_DAYS} days`);
  if (agents.length === 0) return el('section', { class: 'card' }, head, emptyState(`No agent calls in the last ${OPS_DAYS} days.`));
  const table = el('table', { class: 'data-table' },
    el('caption', { class: 'sr-only' }, `Agent usage over the last ${OPS_DAYS} days`),
    el('thead', {}, el('tr', {}, ['Role', 'Invocations', 'Failures', 'Counted tokens', 'API-equivalent']
      .map((h) => el('th', { scope: 'col' }, h)))),
    el('tbody', {}, agents.map((a) => el('tr', {},
      el('th', { scope: 'row' }, a.role),
      el('td', {}, fmtInt(a.invocations)),
      el('td', {}, failuresCell(a.failures)),
      el('td', {}, fmtInt(a.counted)),
      el('td', {}, fmtCost(a.costUsd))))));
  return el('section', { class: 'card' }, head, scrollTable('agents', 'Agents table', table));
}

/* ---------- runs ---------- */

export const runHref = (id) => `#ops/${encodeURIComponent(id)}`;

/** "worker · researcher" plus the web badge for a researcher run; the bare type for reviews. */
function runTypeCell(r) {
  const badge = webBadge(r);
  return el('td', {}, r.workerRole ? `${r.type} · ${r.workerRole}` : r.type, badge ? ' ' : null, badge);
}

function runRow(r) {
  const href = runHref(r.id);
  return el('tr', { class: 'runs__row', on: { click: (e) => { if (!e.target.closest('a')) location.hash = href; } } },
    el('th', { scope: 'row' }, el('a', { href, class: 'run-link', 'data-key': `run:${r.id}` }, fmtDateTime(r.startedAt))),
    runTypeCell(r),
    el('td', {}, r.trigger),
    el('td', {}, bandBadge(statusBand(r.status), statusLabel(r.status))),
    el('td', {}, fmtTokens(r.counted)),
    el('td', {}, fmtCost(r.costUsd)));
}

function pager(runs, offset, onPage) {
  if (runs.total <= RUNS_PAGE) return null;
  const last = Math.min(offset + runs.runs.length, runs.total);
  const btn = (label, to, disabled) => el('button', {
    type: 'button', class: 'link-btn', disabled, 'data-key': `page:${label}`, on: { click: () => onPage(to) },
  }, label);
  return el('div', { class: 'pager' },
    el('p', { class: 'muted' }, `${fmtInt(offset + 1)}–${fmtInt(last)} of ${fmtInt(runs.total)}`),
    btn('Previous', Math.max(0, offset - RUNS_PAGE), offset === 0),
    btn('Next', offset + RUNS_PAGE, last >= runs.total));
}

function runsCard(runs, offset, onPage) {
  const head = cardHead('Runs', 'Newest first. Select a run to read its conversation.');
  if (runs.total === 0) {
    return el('section', { class: 'card' }, head,
      emptyState('No runs yet. Record one with', el('code', {}, 'npm run hub -- smoke')));
  }
  const table = el('table', { class: 'data-table runs' },
    el('caption', { class: 'sr-only' }, 'Agent runs'),
    el('thead', {}, el('tr', {}, ['Started', 'Type', 'Trigger', 'Status', 'Tokens', 'API-equivalent']
      .map((h) => el('th', { scope: 'col' }, h)))),
    el('tbody', {}, runs.runs.map(runRow)));
  return el('section', { class: 'card' }, head, scrollTable('runs', 'Runs table', table), pager(runs, offset, onPage));
}

/** Render `{ ops, runs, offset }` into `panel`; `onPage(offset)` loads another page of runs. */
export function renderOps(panel, data, onPage, now = Date.now()) {
  const { ops, runs, offset } = data;
  panel.replaceChildren(
    el('h2', { class: 'sr-only' }, 'Agent operations'),
    planCard(ops.planUsage, now),
    tokensChart(ops),
    agentsCard(ops.agents),
    runsCard(runs, offset, onPage));
}
