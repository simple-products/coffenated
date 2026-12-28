// Branches tab: every hub card branch, how far it got (queued → running → checks → hub/integration → main), and why it
// stopped. The strip on top counts each stage and failure kind and doubles as a filter; filters live here and survive
// the 60 s refresh. All text goes in through el() (textContent), never innerHTML.
import { getJson } from './api.js';
import { branchGraphCard } from './branchGraph.js';
import { bandBadge, el, emptyState } from './dom.js';
import { fmtAgo, fmtElapsed } from './format.js';
import {
  FAILURE_LABELS, filterRows, GROUPS, groupRows, mainGapText, STEP_LABELS, STEPS, stepStates, WINDOWS,
} from './branchesView.js';

/** Filters and open raw-result blocks: kept across refreshes. */
const ui = { module: '', stage: '', search: '', open: new Set() };
let current = null;

export function fetchBranches(hours) {
  return getJson(`/api/branches?hours=${encodeURIComponent(hours)}`);
}

const short = (sha) => (sha ? sha.slice(0, 8) : '—');
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function windowSwitch(hours, onHours) {
  return el('div', { class: 'tl-switch', role: 'group', 'aria-label': 'Time window' },
    WINDOWS.map((w) => el('button', {
      type: 'button', class: `btn ${w.hours === hours ? 'btn--primary' : 'btn--plain'}`, 'aria-pressed': String(w.hours === hours),
      'data-key': `br-window-${w.hours}`, on: { click: () => { if (w.hours !== hours) onHours(w.hours); } },
    }, w.label)));
}

/** A count button that sets (or clears, when pressed again) the stage filter. */
function filterChip(key, label, count, extraClass) {
  const pressed = ui.stage === key;
  return el('button', {
    type: 'button', class: `br-chip ${extraClass}${pressed ? ' is-pressed' : ''}`, 'aria-pressed': String(pressed),
    'data-key': `br-chip-${key}`, on: { click: () => setFilter({ stage: pressed ? '' : key }) },
  }, el('span', { class: 'br-chip__count' }, String(count)), el('span', { class: 'br-chip__label' }, label));
}

function pipelineStrip(data) {
  const byGroup = Object.fromEntries(GROUPS.map((g) => [g.key, g.stages.reduce((n, s) => n + (data.counts.stages[s] ?? 0), 0)]));
  const flow = GROUPS.filter((g) => g.key !== 'failed');
  const failures = Object.entries(data.counts.failures).filter(([, n]) => n > 0);
  return el('div', { class: 'br-pipeline' },
    el('ol', { class: 'br-flow', 'aria-label': 'Branches by stage' },
      flow.map((g) => el('li', { class: 'br-flow__item' }, filterChip(g.key, g.label, byGroup[g.key], `br-chip--${g.key}`)))),
    el('div', { class: 'br-fails', role: 'group', 'aria-label': 'Not merged, by reason' },
      filterChip('failed', 'Not merged', byGroup.failed, 'br-chip--failed'),
      failures.map(([kind, n]) => filterChip(`fail:${kind}`, FAILURE_LABELS[kind] ?? kind, n, 'br-chip--fail'))));
}

function integrationFacts(data) {
  const i = data.integration;
  const now = Date.parse(data.generatedAt);
  return el('div', { class: 'br-int' },
    el('p', { class: 'br-int__gap' }, mainGapText(i, data.git.ok)),
    el('p', { class: 'br-int__meta' },
      `hub/integration ${short(i.head)} · main ${short(i.mainHead)} · ${plural(i.merged, 'card')} merged, ${i.sinceCheck} since the last full check`),
    i.lastCheck ? el('p', { class: 'br-int__meta' }, `Last integration check ${fmtAgo(i.lastCheck.at, now)} on ${short(i.lastCheck.sha)}: ${i.lastCheck.line}`)
      : el('p', { class: 'br-int__meta' }, 'No integration check yet.'),
    i.blocked ? el('p', { class: 'br-warn' }, bandBadge('critical', 'Blocked'), ` ${i.blocked}`) : null,
    i.conflicts.length ? el('p', { class: 'br-int__meta' }, `Conflicted branches: ${i.conflicts.slice(-5).join(', ')}`) : null);
}

function moduleOptions(data) {
  const names = new Map(data.modules.map((m) => [m.id, m.name]));
  for (const r of data.rows) if (!names.has(r.moduleId)) names.set(r.moduleId, r.moduleName);
  return [...names].sort((a, b) => a[1].localeCompare(b[1]));
}

function stageOptions() {
  return [['', 'All stages'], ...GROUPS.map((g) => [g.key, g.label]),
    ...Object.entries(FAILURE_LABELS).map(([k, label]) => [`fail:${k}`, `Not merged: ${label}`])];
}

function select(id, label, value, options, onChange) {
  return el('label', { class: 'br-field', for: id }, el('span', { class: 'br-field__label' }, label),
    el('select', { id, 'data-key': id, on: { change: (e) => onChange(e.target.value) } },
      options.map(([v, text]) => el('option', { value: v, selected: v === value }, text))));
}

function filterBar(data) {
  return el('div', { class: 'br-filters' },
    select('br-module', 'Module', ui.module, [['', 'All modules'], ...moduleOptions(data)], (v) => setFilter({ module: v })),
    select('br-stage', 'Stage', ui.stage, stageOptions(), (v) => setFilter({ stage: v })),
    el('label', { class: 'br-field br-field--grow', for: 'br-search' }, el('span', { class: 'br-field__label' }, 'Search'),
      el('input', {
        id: 'br-search', type: 'search', value: ui.search, placeholder: 'Card id, title, branch, reason…', 'data-key': 'br-search',
        on: { input: (e) => setFilter({ search: e.target.value }, false) },
      })));
}

function steps(row) {
  const states = stepStates(row);
  const words = STEPS.map((s, i) => `${STEP_LABELS[s]} ${states[i]}`).join(', ');
  return el('ol', { class: 'br-steps', 'aria-label': `Progress: ${words}` },
    STEPS.map((s, i) => el('li', { class: `br-step is-${states[i]}`, 'aria-hidden': 'true' },
      el('span', { class: 'br-step__dot' }, states[i] === 'failed' ? '✕' : states[i] === 'done' ? '✓' : ''),
      el('span', { class: 'br-step__label' }, STEP_LABELS[s]))));
}

function timing(row, nowMs) {
  if (row.stage === 'queued') return row.decidedAt ? `waiting since ${fmtAgo(row.decidedAt, nowMs)}` : 'waiting';
  const took = row.durationMs !== null ? fmtElapsed(row.durationMs) : null;
  if (!row.finishedAt) return took ? `running for ${took}` : 'running';
  return `${took ? `took ${took}, ` : ''}finished ${fmtAgo(row.finishedAt, nowMs)}`;
}

function gitLine(row, nowMs) {
  const g = row.git;
  if (!g) return null;
  const parts = [`tip ${short(g.sha)}`];
  if (g.ahead !== null && g.ahead > 0 && row.stage !== 'main') parts.push(`${plural(g.ahead, 'commit')} not on hub/integration`);
  if (g.committedAt) parts.push(`last commit ${fmtAgo(g.committedAt, nowMs)}`);
  return el('span', { class: 'br-row__git' }, parts.join(' · '));
}

function reason(row) {
  if (row.failure) {
    return el('p', { class: 'br-reason' }, bandBadge('critical', FAILURE_LABELS[row.failure.kind] ?? row.failure.kind),
      el('span', { class: 'br-reason__text' }, row.failure.reason));
  }
  return row.note ? el('p', { class: 'br-note' }, row.note) : null;
}

function rawBlock(row) {
  if (!row.result) return null;
  const details = el('details', { class: 'br-raw', open: ui.open.has(row.id) },
    el('summary', { 'data-key': `br-raw-${row.id}` }, 'Raw result'),
    el('pre', { class: 'pre br-raw__text' }, row.result));
  details.addEventListener('toggle', () => { if (details.open) ui.open.add(row.id); else ui.open.delete(row.id); });
  return details;
}

function rowNode(row, nowMs) {
  return el('li', { class: `br-row${row.stage === 'failed' ? ' is-failed' : ''}`, 'data-row': row.id },
    el('div', { class: 'br-row__head' },
      el('code', { class: 'br-row__id' }, row.id),
      el('span', { class: 'br-row__title' }, row.title),
      el('span', { class: 'br-row__module' }, row.moduleName),
      el('span', { class: 'br-row__time' }, timing(row, nowMs))),
    el('div', { class: 'br-row__branch' }, row.branch ? el('code', {}, row.branch) : el('span', { class: 'muted' }, 'no branch yet'),
      gitLine(row, nowMs)),
    steps(row),
    reason(row),
    row.lastMessage ? el('blockquote', { class: 'br-msg' },
      el('span', { class: 'br-msg__who' }, `Last ${row.lastMessage.from} message: `), row.lastMessage.excerpt) : null,
    rawBlock(row));
}

function list(data) {
  const rows = filterRows(data.rows, ui);
  const nowMs = Date.parse(data.generatedAt);
  const count = el('p', { class: 'br-count', 'aria-live': 'polite' }, `${rows.length} of ${data.rows.length} branch${data.rows.length === 1 ? '' : 'es'} shown`);
  if (rows.length === 0) {
    return el('div', {}, count, emptyState(data.rows.length ? 'No branch matches these filters.' : 'No card branches in this window.'));
  }
  return el('div', {}, count, groupRows(rows).map((g) => el('section', { class: 'br-group', 'aria-label': g.label },
    el('h3', { class: 'br-group__title' }, `${g.label} (${g.rows.length})`),
    el('ul', { class: 'br-list' }, g.rows.map((r) => rowNode(r, nowMs))))));
}

/** Apply a filter change: redraw the strip and the list, and keep the filter bar (and the search box's focus). */
function setFilter(change, syncControls = true) {
  Object.assign(ui, change);
  if (!current) return;
  const { panel, data } = current;
  panel.querySelector('.br-pipeline')?.replaceWith(pipelineStrip(data));
  panel.querySelector('.br-results')?.replaceChildren(list(data));
  panel.querySelector('.br-graph')?.replaceChildren(graphCard(panel, data) ?? '');
  if (syncControls) {
    const stage = panel.querySelector('#br-stage');
    if (stage) stage.value = ui.stage;
    const mod = panel.querySelector('#br-module');
    if (mod) mod.value = ui.module;
  }
}

/** `#branches/<cardId>` (a dependency link from the Work tab): clear the filters and search for that card's row. */
export function showBranchRow(cardId) {
  setFilter({ module: '', stage: '', search: cardId });
  const box = current?.panel.querySelector('#br-search');
  if (box) box.value = cardId;
}

/** The diagram for the rows passing the filters (the list's order), or null without git topology. */
function graphCard(panel, data) {
  return branchGraphCard(data, filterRows(data.rows, ui), panel, () => setFilter({}));
}

/** Render the branches payload. `opts.onHours(hours)` switches the time window. */
export function renderBranches(panel, data, opts = {}) {
  current = { panel, data };
  if (ui.stage && !ui.stage.startsWith('fail:') && !GROUPS.some((g) => g.key === ui.stage)) ui.stage = '';
  panel.replaceChildren(
    el('h2', { class: 'sr-only' }, 'Branches'),
    el('div', { class: 'tl-head' },
      el('p', { class: 'card__subtitle' }, 'Every hub card branch: how far it got, and why it stopped if it did. Click a count to filter.'),
      windowSwitch(data.hours, opts.onHours ?? (() => {}))),
    el('section', { class: 'card br-top', 'aria-label': 'Pipeline' }, pipelineStrip(data), integrationFacts(data)),
    el('section', { class: 'card br-filter-card', 'aria-label': 'Filters' }, filterBar(data)),
    el('div', { class: 'br-graph' }, graphCard(panel, data)),
    el('section', { class: 'card', 'aria-label': 'Branches' }, el('div', { class: 'br-results' }, list(data))));
}
