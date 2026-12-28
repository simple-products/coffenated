// SVG charts of the Productivity tab: trend lines, stacked columns, phase bars, scatter. Each has a table twin
// (see productivity.js); colour is always paired with a legend or tooltip text.
import { attachTooltip, tooltipContent } from './charts.js';
import { el, svg } from './dom.js';
import { fmtAxisMinutes, fmtBucket, fmtMinutes, linePath, niceAxis, niceMinutesAxis, scaleLinear } from './productivityLayout.js';

const HEIGHT = 220;
const PAD = { l: 46, r: 14, t: 12, b: 30 };

/** Redraw `draw(width)` into `host` whenever its width changes. */
function withWidth(host, draw) {
  let last = 0;
  const ro = new ResizeObserver((entries) => {
    const w = Math.floor(entries[0]?.contentRect.width ?? 0);
    if (w > 0 && w !== last) { last = w; host.replaceChildren(draw(w)); }
  });
  ro.observe(host);
  return host;
}

function canvas(width, children) {
  return svg('svg', { width, height: HEIGHT, viewBox: `0 0 ${width} ${HEIGHT}`, class: 'chart__svg', role: 'group' }, children);
}

function yGrid(ticks, y, width, fmt) {
  return ticks.map((t) => svg('g', { class: 'axis' },
    svg('line', { x1: PAD.l, x2: width - PAD.r, y1: y(t), y2: y(t), class: 'grid' }),
    svg('text', { x: PAD.l - 8, y: y(t), 'text-anchor': 'end', 'dominant-baseline': 'central', class: 'tick' }, fmt(t))));
}

function xLabels(rows, x, width, bucket) {
  const every = Math.max(1, Math.ceil(rows.length / Math.max(2, Math.floor((width - PAD.l) / 70))));
  return rows.map((r, i) => (i % every === 0 || i === rows.length - 1
    ? svg('text', { x: x(i), y: HEIGHT - 8, 'text-anchor': 'middle', class: 'tick' }, fmtBucket(r.t, bucket)) : null));
}

/** Legend with a swatch per series; `cls` is the series colour class. */
export function legend(items) {
  return el('ul', { class: 'legend' }, items.map((i) => el('li', {},
    el('span', { class: `swatch ${i.cls}`, 'aria-hidden': 'true' }), i.label)));
}

/**
 * Lines over time. rows: { t, tip: [string] }[]; series: { cls, values: (number|null)[], label }[].
 * `fmt` formats axis ticks.
 */
export function trendChart({ rows, series, bucket, fmt }) {
  const host = el('div', { class: 'chart__body', role: 'group' });
  return withWidth(host, (width) => {
    const max = Math.max(0, ...series.flatMap((s) => s.values.filter((v) => v !== null)));
    const axis = fmt === fmtMinutes ? niceMinutesAxis(max) : niceAxis(max);
    const x = (i) => scaleLinear(0, Math.max(1, rows.length - 1), PAD.l + 8, width - PAD.r - 8)(rows.length === 1 ? 0.5 : i);
    const y = scaleLinear(0, axis.max, HEIGHT - PAD.b, PAD.t);
    const step = rows.length > 1 ? (width - PAD.l - PAD.r) / (rows.length - 1) : width - PAD.l - PAD.r;
    const marks = series.map((s) => [
      svg('path', { d: linePath(s.values.map((v, i) => ({ x: i, y: v })), x, y), class: `pline ${s.cls}` }),
      s.values.map((v, i) => (v === null ? null : svg('circle', { cx: x(i), cy: y(v), r: 3.5, class: `pdot ${s.cls}` }))),
    ]);
    const hits = rows.map((r, i) => {
      const hit = svg('rect', {
        x: x(i) - step / 2, y: PAD.t, width: Math.max(8, step), height: HEIGHT - PAD.t - PAD.b, class: 'hit', tabindex: '0',
        role: 'img', 'aria-label': `${fmtBucket(r.t, bucket)}: ${r.tip.join('; ')}`,
      });
      attachTooltip(hit, () => tooltipContent(fmtBucket(r.t, bucket), '', r.tip));
      return hit;
    });
    return canvas(width, [yGrid(axis.ticks, y, width, fmt === fmtMinutes ? fmtAxisMinutes : fmt), xLabels(rows, x, width, bucket), marks, hits]);
  });
}

/** Stacked columns: each row { t, a, b, tip }, a (agent) at the bottom, b (everything else) on top. Minutes. */
export function stackedColumns({ rows, bucket }) {
  const host = el('div', { class: 'chart__body', role: 'group' });
  return withWidth(host, (width) => {
    const axis = niceMinutesAxis(Math.max(0, ...rows.map((r) => r.a + r.b)));
    const y = scaleLinear(0, axis.max, HEIGHT - PAD.b, PAD.t);
    const slot = (width - PAD.l - PAD.r) / Math.max(1, rows.length);
    const bw = Math.min(40, Math.max(4, slot * 0.6));
    const x = (i) => PAD.l + slot * i + slot / 2;
    const cols = rows.map((r, i) => {
      const hit = svg('rect', {
        x: x(i) - slot / 2, y: PAD.t, width: slot, height: HEIGHT - PAD.t - PAD.b, class: 'hit', tabindex: '0', role: 'img',
        'aria-label': `${fmtBucket(r.t, bucket)}: ${r.tip.join('; ')}`,
      });
      attachTooltip(hit, () => tooltipContent(fmtBucket(r.t, bucket), '', r.tip));
      return svg('g', {},
        svg('rect', { x: x(i) - bw / 2, y: y(r.a), width: bw, height: Math.max(0, y(0) - y(r.a)), class: 'pcol pcol--a' }),
        svg('rect', { x: x(i) - bw / 2, y: y(r.a + r.b), width: bw, height: Math.max(0, y(r.a) - y(r.a + r.b)), class: 'pcol pcol--b' }),
        hit);
    });
    return canvas(width, [yGrid(axis.ticks, y, width, fmtAxisMinutes), xLabels(rows, x, width, bucket), cols]);
  });
}

/** Horizontal bars of minutes: rows { label, value, tip }. */
export function phaseBars(rows) {
  const host = el('div', { class: 'chart__body', role: 'group' });
  const ROW = 30;
  return withWidth(host, (width) => {
    const labelW = Math.min(200, Math.max(110, width * 0.34));
    const max = Math.max(0.1, ...rows.map((r) => r.value));
    const x = scaleLinear(0, max, labelW, width - 70);
    const marks = rows.map((r, i) => {
      const y = i * ROW;
      const hit = svg('rect', {
        x: 0, y, width, height: ROW, class: 'hit', tabindex: '0', role: 'img', 'aria-label': `${r.label}: ${fmtMinutes(r.value)} per card`,
      });
      attachTooltip(hit, () => tooltipContent(fmtMinutes(r.value), r.label, r.tip));
      return svg('g', {},
        svg('text', { x: labelW - 10, y: y + ROW / 2, 'text-anchor': 'end', 'dominant-baseline': 'central', class: 'cat' }, r.label),
        svg('rect', { x: labelW, y: y + 6, width: Math.max(2, x(r.value) - labelW), height: ROW - 12, rx: 3, class: 'bar' }),
        svg('text', { x: x(r.value) + 6, y: y + ROW / 2, 'dominant-baseline': 'central', class: 'val' }, fmtMinutes(r.value)),
        hit);
    });
    return svg('svg', { width, height: rows.length * ROW + 4, viewBox: `0 0 ${width} ${rows.length * ROW + 4}`, class: 'chart__svg', role: 'group' }, marks);
  });
}

/** Scatter of card time against changed lines: points { id, title, lines, minutes, failed, tip }. */
export function scatterChart(points) {
  const host = el('div', { class: 'chart__body', role: 'group' });
  return withWidth(host, (width) => {
    const ax = niceAxis(Math.max(0, ...points.map((p) => p.lines)), 5);
    const ay = niceMinutesAxis(Math.max(0, ...points.map((p) => p.minutes)));
    const x = scaleLinear(0, ax.max, PAD.l, width - PAD.r);
    const y = scaleLinear(0, ay.max, HEIGHT - PAD.b, PAD.t);
    const xt = ax.ticks.map((t) => svg('text', { x: x(t), y: HEIGHT - 8, 'text-anchor': 'middle', class: 'tick' }, String(t)));
    const dots = points.map((p) => {
      const c = svg('circle', { cx: x(p.lines), cy: y(p.minutes), r: 4, class: `pdot ${p.failed ? 'pdot--fail' : 'pdot--ok'}` });
      attachTooltip(c, () => tooltipContent(p.title, `${fmtMinutes(p.minutes)} · ${p.lines} lines`, p.tip));
      return c;
    });
    return canvas(width, [yGrid(ay.ticks, y, width, fmtAxisMinutes), xt, dots]);
  });
}
