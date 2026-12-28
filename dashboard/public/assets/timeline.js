// Timeline tab: one row per area, one bar per job from start to end (running jobs run to now). Colour is the job's
// status, always paired with a legend, a tooltip label and the table view; stalled jobs carry a "!" marker.
import { getJson } from './api.js';
import { attachTooltip, chartFigure, dataTable, tooltipContent } from './charts.js';
import { bandBadge, el, emptyState, svg } from './dom.js';
import { fmtAgo, fmtElapsed, fmtTokens, isWebWork, WEB_BADGE } from './format.js';
import { axisTicks, fmtClock, packLane, timeScale } from './timelineLayout.js';

export const TIMELINE_WINDOWS = [{ hours: 6, label: '6 h' }, { hours: 24, label: '24 h' }, { hours: 168, label: '7 days' }];
const SPANS = { 6: 'last 6 hours', 24: 'last 24 hours', 168: 'last 7 days' };

const SUB_ROW = 22;      // one sub-row of a lane
const BAR = 14;          // bar thickness
const LANE_PAD = 6;      // air above and below each lane's sub-rows
const AXIS_BAND = 24;
const MIN_BAR = 3;       // a very short job stays visible
const RADIUS = 4;

/** Job status → band (dashboard status tokens) and label. Never colour alone: labels go in legend/tooltip/table. */
const STATUS = {
  running: { band: 'running', label: 'Running' },
  ok: { band: 'good', label: 'Done' },
  done: { band: 'good', label: 'Done' },
  partial: { band: 'warning', label: 'Partial' },
  failed: { band: 'critical', label: 'Failed' },
  paused: { band: 'none', label: 'Paused' },
};
const statusOf = (s) => STATUS[s] ?? { band: 'none', label: s };
const KIND_LABELS = { review: 'Review', worker: 'Hub worker', task: 'Claude task' };
/** "Hub worker", or "Hub worker · web" for a research card. */
const kindText = (j) => `${KIND_LABELS[j.kind] ?? j.kind}${isWebWork(j) ? ` · ${WEB_BADGE}` : ''}`;

export function fetchTimeline(hours) {
  return getJson(`/api/timeline?hours=${encodeURIComponent(hours)}`);
}

const durationMs = (j, toMs) => Math.max(0, (j.finishedAt ? Date.parse(j.finishedAt) : toMs) - Date.parse(j.startedAt));
const flagText = (j) => (j.stuck ? 'Stuck? No agent activity for a long time' : j.stale ? 'No update in 24 h' : '');

function tooltipFor(j, laneName, toMs) {
  const end = j.finishedAt ? `Ended ${fmtClock(Date.parse(j.finishedAt))}` : `Running for ${fmtElapsed(durationMs(j, toMs))}`;
  return () => tooltipContent(j.title, `${laneName} · ${kindText(j)} · ${statusOf(j.status).label}`, [
    `Started ${fmtClock(Date.parse(j.startedAt))}`, end,
    j.finishedAt ? `Took ${fmtElapsed(durationMs(j, toMs))}` : null,
    j.tokens ? `${fmtTokens(j.tokens)} counted tokens` : null,
    flagText(j) ? `! ${flagText(j)}` : null,
  ]);
}

function laneRows(data) {
  const fromMs = Date.parse(data.from);
  const toMs = Date.parse(data.to);
  return data.lanes.map((lane) => ({
    lane, rows: packLane(data.jobs.filter((j) => j.lane === lane.id), fromMs, toMs),
  }));
}

function jobMarks(j, geo, y, laneName) {
  const x0 = geo.x(j.startMs);
  const w = Math.max(MIN_BAR, geo.x(j.endMs) - x0);
  const barY = y + (SUB_ROW - BAR) / 2;
  const { band, label } = statusOf(j.status);
  const stalled = j.stuck || j.stale;
  const bar = svg('rect', {
    x: x0, y: barY, width: w, height: BAR, rx: Math.min(RADIUS, w / 2),
    class: `tl-bar tl-bar--${band}${stalled ? ' is-stalled' : ''}${j.running ? ' is-running' : ''}`,
  });
  const hit = svg('rect', {
    x: x0 - 2, y, width: w + 4, height: SUB_ROW, class: 'hit', tabindex: '0', role: 'img', 'data-key': `job:${j.id}`,
    'aria-label': `${laneName}: ${j.title}${isWebWork(j) ? ` (${WEB_BADGE})` : ''}, ${label}${stalled ? `, ${flagText(j)}` : ''}`,
  });
  const web = isWebWork(j);
  attachTooltip(hit, tooltipFor(j, laneName, geo.toMs), (on) => bar.classList.toggle('is-hover', on));
  return [
    bar,
    j.clippedStart ? svg('text', { x: x0 + 3, y: y + SUB_ROW / 2, 'dominant-baseline': 'central', class: 'tl-clip' }, '◂') : null,
    stalled ? svg('text', { x: x0 + w + 4, y: y + SUB_ROW / 2, 'dominant-baseline': 'central', class: 'tl-flag' }, '!') : null,
    web ? svg('text', {
      x: x0 + w + (stalled ? 14 : 4), y: y + SUB_ROW / 2, 'dominant-baseline': 'central', class: 'tl-web', 'aria-hidden': 'true',
    }, WEB_BADGE) : null,
    hit,
  ];
}

function drawGantt(host, data, width) {
  const fromMs = Date.parse(data.from);
  const toMs = Date.parse(data.to);
  const labelW = Math.min(180, Math.max(96, width * 0.24));
  const plotW = Math.max(60, width - labelW - 16);
  const geo = { x: timeScale(fromMs, toMs, labelW, labelW + plotW), toMs };
  let y = 0;
  const lanes = laneRows(data).map(({ lane, rows }, i) => {
    const top = y;
    const h = rows.length * SUB_ROW + 2 * LANE_PAD;
    y += h;
    return svg('g', { class: 'tl-lane' },
      i % 2 ? svg('rect', { x: 0, y: top, width: labelW + plotW, height: h, class: 'tl-stripe' }) : null,
      svg('text', { x: labelW - 10, y: top + h / 2, 'text-anchor': 'end', 'dominant-baseline': 'central', class: 'cat' }, lane.name),
      rows.flatMap((row, r) => row.flatMap((j) => jobMarks(j, geo, top + LANE_PAD + r * SUB_ROW, lane.name))));
  });
  const ticks = axisTicks(fromMs, toMs, data.hours).map((t) => svg('g', { class: 'axis' },
    svg('line', { x1: geo.x(t.ms), x2: geo.x(t.ms), y1: 0, y2: y, class: 'grid' }),
    svg('text', { x: geo.x(t.ms), y: y + 16, 'text-anchor': 'middle', class: 'tick' }, t.label)));
  const nowX = geo.x(toMs);
  host.replaceChildren(svg('svg', {
    width, height: y + AXIS_BAND, viewBox: `0 0 ${width} ${y + AXIS_BAND}`, class: 'chart__svg tl', role: 'group',
    'aria-label': `Jobs by area, ${SPANS[data.hours] ?? `last ${data.hours} hours`}`,
  }, ticks, lanes,
  svg('line', { x1: nowX, x2: nowX, y1: 0, y2: y, class: 'tl-now' }),
  svg('text', { x: nowX, y: y + 16, 'text-anchor': 'end', class: 'tick tl-now-label' }, 'now')));
}

/** Width of the last drawn chart: a refresh draws at once at this width, so the shell can put focus back on a bar. */
let knownWidth = 0;

function gantt(data) {
  const host = el('div', { class: 'chart__body tl-body', role: 'group' });
  let last = 0;
  if (knownWidth > 0) {
    last = knownWidth;
    drawGantt(host, data, knownWidth);
  }
  new ResizeObserver((entries) => {
    const w = Math.floor(entries[0]?.contentRect.width ?? 0);
    if (w > 0 && w !== last) {
      last = w;
      knownWidth = w;
      drawGantt(host, data, w);
    }
  }).observe(host);
  return host;
}

function legend() {
  const swatch = (band, label, extra = '') => el('li', {},
    el('span', { class: `tl-swatch tl-bar--${band}${extra}`, 'aria-hidden': 'true' }), label);
  return el('ul', { class: 'legend tl-legend', 'aria-label': 'Legend' },
    swatch('running', 'Running'), swatch('good', 'Done'), swatch('warning', 'Partial'),
    swatch('critical', 'Failed'), swatch('none', 'Paused'),
    el('li', {}, el('span', { class: 'tl-legend-flag', 'aria-hidden': 'true' }, '!'), 'Stalled (stuck or no update in 24 h)'),
    el('li', {}, el('span', { class: 'tl-legend-flag', 'aria-hidden': 'true' }, '◂'), 'Started before this window'));
}

function table(data) {
  const toMs = Date.parse(data.to);
  const names = new Map(data.lanes.map((l) => [l.id, l.name]));
  return dataTable('Jobs in the window', ['Area', 'Job', 'Kind', 'Status', 'Started', 'Ended', 'Duration', 'Tokens', 'Flag'],
    data.jobs.map((j) => [
      names.get(j.lane) ?? j.lane, j.title, kindText(j), statusOf(j.status).label,
      fmtClock(Date.parse(j.startedAt)), j.finishedAt ? fmtClock(Date.parse(j.finishedAt)) : 'running',
      fmtElapsed(durationMs(j, toMs)), j.tokens ? fmtTokens(j.tokens) : '—', flagText(j) || '—',
    ]));
}

function tile(label, value, note, key = null) {
  return el('article', { class: 'card tile', 'data-tile': key }, el('h3', { class: 'tile__label' }, label),
    el('p', { class: 'tile__value' }, value), note ? el('p', { class: 'tile__note' }, note) : null);
}

function windowSwitch(hours, onHours) {
  return el('div', { class: 'tl-switch', role: 'group', 'aria-label': 'Time window' },
    TIMELINE_WINDOWS.map((w) => el('button', {
      type: 'button', class: `btn ${w.hours === hours ? 'btn--primary' : 'btn--plain'}`, 'aria-pressed': String(w.hours === hours),
      'data-key': `tl-window-${w.hours}`, on: { click: () => { if (w.hours !== hours) onHours(w.hours); } },
    }, w.label)));
}

/** Approved jobs not started yet (from the Now feed): count, and how long the oldest has waited. */
function waitingTile(waiting, nowMs, total = waiting?.length ?? 0) {
  if (!waiting) return tile('Waiting to start', '—', 'Loading the queue…', 'waiting');
  const oldest = waiting.reduce((min, c) => (min && Date.parse(min) <= Date.parse(c.decidedAt) ? min : c.decidedAt), null);
  return tile('Waiting to start', String(total),
    oldest ? `Approved, not started; oldest approved ${fmtAgo(oldest, nowMs)}. List: Work tab, Up next.` : 'Nothing approved is waiting',
    'waiting');
}

/** Refresh the Waiting tile in place from a new Now feed (no redraw of the chart). */
export function updateWaitingTile(panel, waiting, nowMs, total) {
  panel.querySelector('[data-tile="waiting"]')?.replaceWith(waitingTile(waiting, nowMs, total));
}

/** Render the timeline payload. `opts.onHours(hours)` switches the window; `opts.waiting` is the Now feed's list. */
export function renderTimeline(panel, data, opts = {}) {
  const span = SPANS[data.hours] ?? `last ${data.hours} hours`;
  const stalled = data.totals.stalled;
  panel.replaceChildren(
    el('h2', { class: 'sr-only' }, 'Timeline'),
    el('div', { class: 'tl-head' },
      el('p', { class: 'card__subtitle' }, `Every review, hub worker and Claude task in the ${span}, by area.`),
      windowSwitch(data.hours, opts.onHours ?? (() => {}))),
    el('div', { class: 'grid grid--tiles' },
      tile('Running now', String(data.totals.running)),
      waitingTile(opts.waiting ?? null, Date.parse(data.to), opts.waitingTotal),
      tile(`Jobs, ${span}`, String(data.totals.jobs)),
      tile('Busy time', fmtElapsed(data.totals.busyMs), 'Sum of job durations in the window'),
      tile('Stalled', String(stalled), stalled ? bandBadge('warning', 'Needs a look') : null)),
    data.jobs.length === 0
      ? el('section', { class: 'card' }, emptyState(`No jobs in the ${span}.`))
      : chartFigure({
        key: 'timeline', title: 'Jobs by area',
        subtitle: 'Each bar is one job, from start to end; running jobs reach the "now" line. Hover or focus a bar for details.',
        chart: el('div', {}, legend(), gantt(data)), table: table(data),
      }));
}
