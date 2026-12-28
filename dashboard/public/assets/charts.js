// SVG chart builders: horizontal bar chart, column chart, meter, shared tooltip and table-view twin.
// Geometry goes in SVG attributes; the only inline style touched is the tooltip position via CSSOM.
import { el, svg } from './dom.js';

const BAR = 16;          // bar thickness (<= 24)
const ROW = 32;          // row pitch; leftover is air
const RADIUS = 4;        // rounded data end
const AXIS_BAND = 24;    // x-axis tick labels
const VALUE_PAD = 44;    // room for the value label after the bar tip
const TICKS = [0, 25, 50, 75, 100];
let uid = 0;

/* ---------- tooltip ---------- */

function tooltipNode() {
  return document.getElementById('tooltip');
}

function placeTooltip(tip, x, y) {
  const pad = 12;
  const { width, height } = tip.getBoundingClientRect();
  const left = Math.min(Math.max(8, x + pad), window.innerWidth - width - 8);
  const top = y - height - pad < 8 ? y + pad : y - height - pad;
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

/** Show `content()` (an array of nodes) on hover and on keyboard focus of `target`. */
export function attachTooltip(target, content, onToggle) {
  const show = (x, y) => {
    const tip = tooltipNode();
    if (!tip) return;
    tip.replaceChildren(...content());
    tip.hidden = false;
    placeTooltip(tip, x, y);
    onToggle?.(true);
  };
  const hide = () => {
    const tip = tooltipNode();
    if (tip) tip.hidden = true;
    onToggle?.(false);
  };
  target.addEventListener('pointermove', (e) => show(e.clientX, e.clientY));
  target.addEventListener('pointerleave', hide);
  target.addEventListener('focus', () => {
    const r = target.getBoundingClientRect();
    show(r.left + r.width / 2, r.top);
  });
  target.addEventListener('blur', hide);
}

/** Tooltip body: value leads (strong), label follows, optional detail lines. */
export function tooltipContent(value, label, details = []) {
  return [
    el('p', { class: 'tooltip__value' }, value),
    el('p', { class: 'tooltip__label' }, label),
    ...details.filter(Boolean).map((d) => el('p', { class: 'tooltip__detail' }, d)),
  ];
}

/* ---------- table view twin ---------- */

/** Accessible data table: headers: string[], rows: (string|number)[][]. */
export function dataTable(caption, headers, rows) {
  return el('table', { class: 'data-table' },
    el('caption', { class: 'sr-only' }, caption),
    el('thead', {}, el('tr', {}, headers.map((h) => el('th', { scope: 'col' }, h)))),
    el('tbody', {}, rows.map((r) => el('tr', {},
      r.map((c, i) => (i === 0 ? el('th', { scope: 'row' }, String(c)) : el('td', {}, String(c))))))));
}

/** <figure> with title, optional subtitle, chart body and a "Show table" toggle. */
export function chartFigure({ key, title, subtitle, chart, table }) {
  const id = `chart-${++uid}`;
  const tableWrap = el('div', { class: 'chart__table', id: `${id}-table`, hidden: true }, table);
  const btn = el('button', {
    type: 'button', class: 'link-btn chart__toggle', 'data-key': `${key}:toggle`, 'aria-controls': `${id}-table`, 'aria-expanded': 'false',
  }, 'Show table');
  btn.addEventListener('click', () => {
    const open = tableWrap.hidden;
    tableWrap.hidden = !open;
    chart.hidden = open;
    btn.textContent = open ? 'Show chart' : 'Show table';
    btn.setAttribute('aria-expanded', String(open));
  });
  return el('figure', { class: 'card chart', 'data-key': key, 'aria-labelledby': `${id}-title` },
    el('div', { class: 'card__head' },
      el('div', {},
        el('h3', { class: 'card__title', id: `${id}-title` }, title),
        subtitle ? el('p', { class: 'card__subtitle' }, subtitle) : null),
      btn),
    chart, tableWrap);
}

/* ---------- horizontal bar chart (0-100) ---------- */

/** Bar with a square baseline end and a 4px rounded data end. */
function barPath(x0, y, w, h) {
  if (w <= 0) return '';
  const r = Math.min(RADIUS, w, h / 2);
  const x1 = x0 + w;
  return `M${x0},${y}H${x1 - r}A${r},${r} 0 0 1 ${x1},${y + r}V${y + h - r}`
    + `A${r},${r} 0 0 1 ${x1 - r},${y + h}H${x0}Z`;
}

function axis(plotX, plotW, height) {
  return TICKS.map((t) => {
    const x = plotX + (plotW * t) / 100;
    return svg('g', { class: 'axis' },
      svg('line', { x1: x, x2: x, y1: 0, y2: height, class: 'grid' }),
      svg('text', { x, y: height + 16, 'text-anchor': 'middle', class: 'tick' }, String(t)));
  });
}

function barRow(row, i, geo) {
  const y = i * ROW;
  const barY = y + (ROW - BAR) / 2;
  const has = typeof row.value === 'number';
  const w = has ? (geo.plotW * Math.max(0, Math.min(100, row.value))) / 100 : 0;
  const bar = svg('path', { d: barPath(geo.plotX, barY, w, BAR), class: 'bar' });
  const hit = svg('rect', {
    x: 0, y, width: geo.width, height: ROW, class: 'hit', tabindex: '0', role: 'img', 'data-key': `bar:${row.label}`,
    'aria-label': `${row.label}: ${has ? `${Math.round(row.value)} out of 100` : 'not reviewed'}`,
  });
  attachTooltip(hit, row.tooltip, (on) => bar.classList.toggle('is-hover', on));
  return svg('g', {},
    svg('text', { x: geo.plotX - 10, y: y + ROW / 2, 'text-anchor': 'end', 'dominant-baseline': 'central', class: 'cat' }, row.label),
    bar,
    svg('text', {
      x: geo.plotX + w + 6, y: y + ROW / 2, 'dominant-baseline': 'central', class: has ? 'val' : 'val val--none',
    }, has ? String(Math.round(row.value)) : 'not reviewed'),
    hit);
}

function drawBars(host, rows, width) {
  const labelW = Math.min(124, Math.max(84, width * 0.3));
  const geo = { width, plotX: labelW, plotW: Math.max(40, width - labelW - VALUE_PAD) };
  const plotH = rows.length * ROW;
  const root = svg('svg', {
    width, height: plotH + AXIS_BAND, viewBox: `0 0 ${width} ${plotH + AXIS_BAND}`, class: 'chart__svg', role: 'group',
  }, axis(geo.plotX, geo.plotW, plotH), rows.map((r, i) => barRow(r, i, geo)));
  host.replaceChildren(root);
}

/**
 * Single-series horizontal bar chart on a fixed 0-100 axis. No legend: the title names the series.
 * rows: { label, value: number|null, tooltip: () => Node[] }[]
 */
export function hBarChart(rows) {
  const host = el('div', { class: 'chart__body', role: 'group' });
  let last = 0;
  const ro = new ResizeObserver((entries) => {
    const w = Math.floor(entries[0]?.contentRect.width ?? 0);
    if (w > 0 && w !== last) {
      last = w;
      drawBars(host, rows, w);
    }
  });
  ro.observe(host);
  return host;
}

/* ---------- vertical column chart (time series) ---------- */

const COL_MAX = 24;      // column thickness cap
const COL_GAP = 2;       // surface gap between touching columns
const COL_PLOT_H = 160;
const Y_AXIS_W = 44;
const X_LABEL_W = 46;    // room one x label needs

/** Clean upper bound and ~4 ticks: steps of 1, 2, 2.5 or 5 × 10^k. */
function niceTicks(max) {
  if (!(max > 0)) return [0, 1];
  const raw = max / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((st) => st >= raw) ?? raw;
  const top = Math.ceil(max / step) * step;
  return Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
}

function compact(n) {
  if (n >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${+(n / 1e3).toFixed(1)}k`;
  return String(n);
}

/** Column with a square baseline and a 4px rounded top. */
function colPath(x, base, w, h) {
  if (h <= 0) return '';
  const r = Math.min(RADIUS, w / 2, h);
  return `M${x},${base}V${base - h + r}A${r},${r} 0 0 1 ${x + r},${base - h}H${x + w - r}`
    + `A${r},${r} 0 0 1 ${x + w},${base - h + r}V${base}Z`;
}

function yAxis(ticks, geo) {
  const top = ticks[ticks.length - 1];
  return ticks.map((t) => {
    const y = geo.base - (COL_PLOT_H * t) / top;
    return svg('g', { class: 'axis' },
      svg('line', { x1: Y_AXIS_W, x2: geo.width, y1: y, y2: y, class: 'grid' }),
      svg('text', { x: Y_AXIS_W - 8, y, 'text-anchor': 'end', 'dominant-baseline': 'central', class: 'tick' }, compact(t)));
  });
}

function column(row, i, geo, labelEvery) {
  const x = Y_AXIS_W + i * geo.slot;
  const w = Math.max(2, Math.min(COL_MAX, geo.slot - COL_GAP));
  const h = (COL_PLOT_H * Math.max(0, row.value)) / geo.top;
  const bar = svg('path', { d: colPath(x + (geo.slot - w) / 2, geo.base, w, h), class: 'bar' });
  const hit = svg('rect', {
    x, y: geo.base - COL_PLOT_H, width: geo.slot, height: COL_PLOT_H, class: 'hit', tabindex: '0', role: 'img',
    'data-key': `col:${row.label}`, 'aria-label': row.aria,
  });
  attachTooltip(hit, row.tooltip, (on) => bar.classList.toggle('is-hover', on));
  const showLabel = (geo.count - 1 - i) % labelEvery === 0; // the newest column is always labelled
  return svg('g', {}, bar,
    row.isMax && h > 0 ? svg('text', { x: x + geo.slot / 2, y: geo.base - h - 6, 'text-anchor': 'middle', class: 'val' }, row.valueLabel) : null,
    showLabel ? svg('text', { x: x + geo.slot / 2, y: geo.base + 16, 'text-anchor': 'middle', class: 'tick' }, row.label) : null,
    hit);
}

function drawColumns(host, rows, width) {
  const max = Math.max(0, ...rows.map((r) => r.value));
  const ticks = niceTicks(max);
  const slot = (width - Y_AXIS_W) / Math.max(1, rows.length);
  const geo = { width, slot, count: rows.length, base: COL_PLOT_H + 20, top: ticks[ticks.length - 1] };
  const labelEvery = Math.max(1, Math.ceil(X_LABEL_W / slot));
  const marked = rows.map((r) => ({ ...r, isMax: max > 0 && r.value === max }));
  const height = geo.base + AXIS_BAND;
  host.replaceChildren(svg('svg', {
    width, height, viewBox: `0 0 ${width} ${height}`, class: 'chart__svg', role: 'group',
  }, yAxis(ticks, geo), marked.map((r, i) => column(r, i, geo, labelEvery))));
}

/**
 * Single-series column chart over time. No legend: the title names the series.
 * rows: { label, value: number, valueLabel, aria, tooltip: () => Node[] }[] (oldest → newest)
 */
export function columnChart(rows) {
  const host = el('div', { class: 'chart__body chart__body--cols', role: 'group' });
  let last = 0;
  const ro = new ResizeObserver((entries) => {
    const w = Math.floor(entries[0]?.contentRect.width ?? 0);
    if (w > 0 && w !== last) {
      last = w;
      drawColumns(host, rows, w);
    }
  });
  ro.observe(host);
  return host;
}

/* ---------- meter ---------- */

/**
 * Progress meter: same-ramp lighter track, primary fill, tooltip on the whole track.
 * opts.band (good|warning|critical) colors the fill by severity; opts.aria / opts.tooltip
 * replace the default "value of total" wording.
 */
export function meter(value, total, label, opts = {}) {
  const pct = total > 0 ? Math.max(0, Math.min(1, value / total)) : 0;
  const root = svg('svg', {
    class: opts.band ? `meter meter--${opts.band}` : 'meter', viewBox: '0 0 100 8', preserveAspectRatio: 'none', width: '100%', height: '8',
    role: 'img', 'aria-label': opts.aria ?? `${label}: ${value} of ${total}`, tabindex: '0', 'data-key': `meter:${label}`,
  },
  svg('rect', { x: 0, y: 0, width: 100, height: 8, class: 'meter__track' }),
  svg('rect', { x: 0, y: 0, width: (pct * 100).toFixed(2), height: 8, class: 'meter__fill' }));
  attachTooltip(root, opts.tooltip ?? (() => tooltipContent(`${value} / ${total}`, label, [`${Math.round(pct * 100)}%`])));
  return root;
}
