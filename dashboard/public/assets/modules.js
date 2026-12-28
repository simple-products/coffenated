// Modules tab (mockup B): module × dimension matrix and the module detail side panel.
import { getJson } from './api.js';
import {
  DIMENSION_LABELS, EMPTY_REVIEW, bandBadge, contentKey, el, emptyState, renderKeepingUi, severityBadge,
} from './dom.js';
import { fmtAgo, isSupersededRequest } from './format.js';

const COLUMNS = ['domain', 'tests', 'security', 'docs'];
const COLUMN_LABELS = { domain: 'Domain', tests: 'Tests', security: 'Security', docs: 'Docs' };
const LEGEND_RANGES = { good: '80–100', warning: '50–79', critical: '0–49', none: '' };
const isNum = (n) => typeof n === 'number' && Number.isFinite(n);

const BANDS = new Set(['good', 'warning', 'critical', 'none']);

function scoreCell(cell) {
  const band = BANDS.has(cell?.band) ? cell.band : 'none';
  return el('td', { class: `cell cell--${band}` },
    el('span', { class: 'cell__score' }, cell && isNum(cell.score) ? String(Math.round(cell.score)) : ''),
    bandBadge(band));
}

function moduleRow(m, onOpen) {
  const byDim = new Map(m.cells.map((c) => [c.dimension, c]));
  const open = () => onOpen(m.id);
  const row = el('tr', { class: 'matrix__row', 'data-module': m.id, on: { click: open } },
    el('th', { scope: 'row', class: 'matrix__name' },
      el('button', {
        type: 'button', class: 'row-btn', 'data-module': m.id, 'data-key': `module:${m.id}`, 'aria-haspopup': 'dialog',
      }, m.name)),
    COLUMNS.map((d) => scoreCell(byDim.get(d))),
    el('td', { class: 'cell cell--count' }, String(m.openFindings)));
  return row;
}

function legend() {
  return el('ul', { class: 'legend', 'aria-label': 'Score bands' },
    Object.entries(LEGEND_RANGES).map(([b, range]) => el('li', {}, bandBadge(b),
      range ? el('span', { class: 'legend__range' }, range) : null)));
}

function matrix(modules, onOpen) {
  return el('div', {
    class: 'matrix-scroll', role: 'region', 'aria-label': 'Module matrix', tabindex: '0', 'data-scroll-key': 'matrix', 'data-key': 'matrix',
  },
    el('table', { class: 'matrix' },
      el('caption', { class: 'sr-only' }, 'Module scores by dimension, with open findings'),
      el('thead', {}, el('tr', {},
        el('th', { scope: 'col' }, 'Module'),
        COLUMNS.map((d) => el('th', { scope: 'col' }, COLUMN_LABELS[d])),
        el('th', { scope: 'col', class: 'cell--count' }, 'Open findings'))),
      el('tbody', {}, modules.map((m) => moduleRow(m, onOpen)))));
}

/** Render the modules payload into `panel`; `onOpen(id)` opens a module's detail. */
export function renderModules(panel, data, onOpen) {
  const head = el('div', { class: 'card__head' },
    el('div', {},
      el('h2', { class: 'card__title' }, 'Module matrix'),
      el('p', { class: 'card__subtitle' }, 'Select a module to see its reasons and open findings.')),
    legend());
  if (data.modules.length === 0) {
    panel.replaceChildren(el('section', { class: 'card' }, head,
      emptyState('No modules configured yet. Add them to hub/config/modules.json.')));
    return;
  }
  const reviewed = data.modules.some((m) => m.cells.some((c) => isNum(c.score)));
  panel.replaceChildren(el('section', { class: 'card' }, head,
    reviewed ? null : el('p', { class: 'notice' }, EMPTY_REVIEW),
    matrix(data.modules, onOpen)));
}

/* ---------- detail panel ---------- */

function scoresList(detail) {
  return el('ul', { class: 'score-list' }, detail.cells.map((c) => el('li', { class: 'score-item' },
    el('div', { class: 'score-item__head' },
      el('h4', { class: 'score-item__name' }, DIMENSION_LABELS[c.dimension] ?? c.dimension),
      el('span', { class: 'score-item__value' }, isNum(c.score) ? `${Math.round(c.score)} / 100` : '—'),
      bandBadge(c.band)),
    el('p', { class: 'score-item__reasons' }, detail.reasons[c.dimension] || 'No reasons recorded.'))));
}

function findingsList(findings, now) {
  if (findings.length === 0) return emptyState('No open findings.');
  return el('ul', { class: 'finding-list' }, findings.map((f) => el('li', { class: 'finding' },
    el('div', { class: 'finding__head' }, severityBadge(f.severity), el('p', { class: 'finding__title' }, f.title)),
    f.detail ? el('p', { class: 'finding__detail' }, f.detail) : null,
    el('p', { class: 'finding__meta' }, `${f.agent} · first seen ${fmtAgo(f.firstSeenAt, now)} · last seen ${fmtAgo(f.lastSeenAt, now)}`))));
}

function renderDetail(body, detail, now) {
  const reviewed = detail.cells.some((c) => isNum(c.score));
  body.replaceChildren(
    el('section', { class: 'detail__section' },
      el('h3', { class: 'detail__heading' }, 'Scores'),
      reviewed ? null : el('p', { class: 'notice' }, EMPTY_REVIEW),
      scoresList(detail)),
    el('section', { class: 'detail__section' },
      el('h3', { class: 'detail__heading' }, `Open findings (${detail.findings.length})`),
      findingsList(detail.findings, now)));
}

const dialog = () => document.getElementById('detail');
const rowButton = (id) => document.querySelector(`#panel-modules .row-btn[data-module="${CSS.escape(id)}"]`);
let returnFocus = null;
let returnId = null;
let wired = false;
let detailSeq = 0;
let detailKey = null;

function wireDialog(onClosed) {
  if (wired) return;
  wired = true;
  const d = dialog();
  document.getElementById('detail-close')?.addEventListener('click', () => d.close());
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); }); // backdrop
  d.addEventListener('close', () => {
    // The matrix may have been re-rendered while the panel was open: fall back to the same module's row.
    const target = returnFocus?.isConnected ? returnFocus
      : (returnId && rowButton(returnId)) ?? document.querySelector('#panel-modules .row-btn');
    target?.focus();
    onClosed();
  });
}

function showShell(d, id) {
  detailKey = null;
  returnId = id;
  returnFocus = rowButton(id) ?? document.activeElement;
  document.getElementById('detail-title').textContent = 'Loading…';
  document.getElementById('detail-body').replaceChildren(el('p', { class: 'muted' }, 'Loading module…'));
  d.showModal();
  document.getElementById('detail-close')?.focus();
}

/** Open (or refresh) the detail panel for module `id`. Rethrows fetch errors for the caller. */
export async function openDetail(id, onClosed) {
  wireDialog(onClosed);
  const d = dialog();
  const seq = ++detailSeq;
  if (!d.open) showShell(d, id);
  let detail;
  try {
    detail = await getJson(`/api/modules/${encodeURIComponent(id)}`);
  } catch (err) {
    if (isSupersededRequest(seq, detailSeq)) return; // a newer request owns the panel; its outcome decides
    detailKey = null; // so the next refresh retries
    document.getElementById('detail-title').textContent = id;
    throw err; // the caller replaces the body with an error message
  }
  if (isSupersededRequest(seq, detailSeq) || !d.open) return; // superseded by a newer request, or closed meanwhile
  const key = `${id}\n${contentKey(detail)}`;
  if (key === detailKey) return; // unchanged: keep scroll, focus and DOM as they are
  detailKey = key;
  const body = document.getElementById('detail-body');
  const title = document.getElementById('detail-title');
  if (!detail) {
    title.textContent = 'Module not found';
    body.replaceChildren(emptyState(`There is no module with id "${id}".`));
    return;
  }
  title.textContent = detail.module.name;
  renderKeepingUi(body, () => renderDetail(body, detail, Date.parse(detail.generatedAt) || Date.now()));
}

export function closeDetail() {
  const d = dialog();
  if (d?.open) d.close();
}

export const isDetailOpen = () => Boolean(dialog()?.open);
