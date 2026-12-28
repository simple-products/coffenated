// Productivity tab: how long finished hub cards take, how big they were, and where the time went.
import { getJson } from './api.js';
import { chartFigure, dataTable } from './charts.js';
import { el, emptyState } from './dom.js';
import { fmtMinutes, pctText, PHASE_LABELS } from './productivityLayout.js';
import { legend, phaseBars, scatterChart, stackedColumns, trendChart } from './productivityCharts.js';

export const PERIOD_CHOICES = [
  { id: '24h', label: '24 h' }, { id: '7d', label: '7 days' }, { id: '30d', label: '30 days' }, { id: 'all', label: 'All time' },
];
const SPAN = { '24h': 'last 24 hours', '7d': 'last 7 days', '30d': 'last 30 days', all: 'all time' };
const known = { projects: new Set(), nodes: new Set() };

export function fetchProductivity({ period, project, node }) {
  const q = new URLSearchParams({ period });
  if (project) q.set('project', project);
  if (node) q.set('node', node);
  return getJson(`/api/productivity?${q}`);
}

const tile = (label, value, note) => el('article', { class: 'card tile' },
  el('h3', { class: 'tile__label' }, label), el('p', { class: 'tile__value' }, value), el('p', { class: 'tile__note' }, note));

function periodSwitch(period, onChange) {
  return el('div', { class: 'tl-switch', role: 'group', 'aria-label': 'Period' }, PERIOD_CHOICES.map((p) => el('button', {
    type: 'button', class: `btn ${p.id === period ? 'btn--primary' : 'btn--plain'}`, 'aria-pressed': String(p.id === period),
    'data-key': `prod-period-${p.id}`, on: { click: () => { if (p.id !== period) onChange({ period: p.id }); } },
  }, p.label)));
}

function select(label, key, values, current, onChange) {
  if (values.length < 2) return null;
  return el('label', { class: 'prod__select' }, label, ' ',
    el('select', { 'data-key': `prod-${key}`, on: { change: (e) => onChange({ [key]: e.target.value || undefined }) } },
      el('option', { value: '' }, 'All'),
      values.map((v) => el('option', { value: v, selected: v === current ? true : null }, v))));
}

function toolbar(data, onChange) {
  for (const g of data.groups.project) known.projects.add(g.key);
  for (const g of data.groups.node) known.nodes.add(g.key);
  return el('div', { class: 'prod__bar' },
    el('div', {}, el('h2', { class: 'section-title' }, 'Productivity'),
      el('p', { class: 'card__subtitle' }, `Finished hub cards, ${SPAN[data.period]}. Time is start to finish of each card.`)),
    el('div', { class: 'prod__controls' }, periodSwitch(data.period, onChange),
      select('Project', 'project', [...known.projects].sort(), data.project, onChange),
      select('Node', 'node', [...known.nodes].sort(), data.node, onChange)));
}

function tiles(t) {
  return el('div', { class: 'grid grid--tiles' },
    tile('Average card time', fmtMinutes(t.avgMin), `median ${fmtMinutes(t.medianMin)}`),
    tile('Agent share', pctText(t.avgAgentMin, t.avgMin), `${fmtMinutes(t.avgAgentMin)} agent, ${fmtMinutes(t.avgOtherMin)} everything else`),
    tile('Per 100 changed lines', fmtMinutes(t.minPer100), `cards with at least 10 changed lines (${t.withSize} have a size)`),
    tile('Waiting after approval', fmtMinutes(t.avgQueueMin), 'average; includes deliberate overnight waits'),
    tile('Cards', String(t.cards), `${t.done} done · ${t.failed} failed`));
}

function trendFigures(data) {
  const rows = data.series.map((s) => ({
    t: s.t, tip: [`${s.cards} cards (${s.failed} failed)`, `average ${fmtMinutes(s.avgMin)}, median ${fmtMinutes(s.medianMin)}`,
      s.minPer100 === null ? 'no sized cards' : `${fmtMinutes(s.minPer100)} per 100 lines`],
  }));
  const time = trendChart({
    rows, bucket: data.bucket, fmt: fmtMinutes,
    series: [{ cls: 's1', values: data.series.map((s) => s.avgMin), label: 'Average' }, { cls: 's2', values: data.series.map((s) => s.medianMin), label: 'Median' }],
  });
  const rate = trendChart({ rows, bucket: data.bucket, fmt: fmtMinutes, series: [{ cls: 's1', values: data.series.map((s) => s.minPer100), label: 'Per 100 lines' }] });
  const cols = stackedColumns({
    bucket: data.bucket, rows: data.series.map((s) => ({ t: s.t, a: s.agentMin, b: s.otherMin,
      tip: [`agent ${fmtMinutes(s.agentMin)}`, `everything else ${fmtMinutes(s.otherMin)}`, `${s.cards} cards`] })),
  });
  const table = (cap, pick) => dataTable(cap, ['Period', 'Cards', 'Value'], data.series.map((s) => [s.t, s.cards, pick(s)]));
  return [
    chartFigure({ key: 'prod-time', title: 'Card time', subtitle: 'Average (solid) and median (dashed) minutes per card', chart: el('div', {}, legend([{ cls: 's1', label: 'Average' }, { cls: 's2', label: 'Median' }]), time),
      table: table('Card time per period', (s) => `${fmtMinutes(s.avgMin)} avg, ${fmtMinutes(s.medianMin)} median`) }),
    chartFigure({ key: 'prod-rate', title: 'Time per 100 changed lines', subtitle: 'Falling is better; small changes (under 10 lines) excluded', chart: rate,
      table: table('Minutes per 100 lines per period', (s) => fmtMinutes(s.minPer100)) }),
    chartFigure({ key: 'prod-split', title: 'Agent versus everything else', subtitle: 'Average minutes per card: setup, checks, reruns, push, integration are in "everything else"',
      chart: el('div', {}, legend([{ cls: 'sa', label: 'Agent' }, { cls: 'sb', label: 'Everything else' }]), cols),
      table: table('Agent and other time per period', (s) => `${fmtMinutes(s.agentMin)} agent, ${fmtMinutes(s.otherMin)} other`) }),
  ];
}

function phaseFigure(data) {
  if (data.phases.length === 0) {
    return el('article', { class: 'card' }, el('h3', { class: 'card__title' }, 'Where the time goes, by phase'),
      emptyState('No phase timings yet. They are recorded for every card that starts after this release.'));
  }
  const rows = data.phases.filter((p) => p.phase !== 'queued').map((p) => ({
    label: PHASE_LABELS[p.phase] ?? p.phase, value: p.avgMin, tip: [`${p.cards} cards recorded this phase`],
  })).sort((a, b) => b.value - a.value);
  return chartFigure({
    key: 'prod-phases', title: 'Where the time goes, by phase',
    subtitle: `Average minutes per card, not counting the wait after approval; ${data.recordedCards} of ${data.totals.cards} cards have phase timings`, chart: phaseBars(rows),
    table: dataTable('Average minutes per phase', ['Phase', 'Average', 'Cards'], rows.map((r) => [r.label, fmtMinutes(r.value), r.tip[0]])),
  });
}

function scatterFigure(data) {
  const pts = data.scatter.map((s) => ({
    id: s.id, title: s.title, lines: s.lines, minutes: s.minutes, failed: s.status === 'failed',
    tip: [`module ${s.module} · ${s.role} · node ${s.node}`, s.complexity === null ? null : `complexity ${s.complexity}`, s.status === 'failed' ? 'failed' : null],
  }));
  if (pts.length === 0) return null;
  return chartFigure({
    key: 'prod-scatter', title: 'Time against change size', subtitle: 'One dot per card: changed lines (added + removed) on the horizontal axis',
    chart: el('div', {}, legend([{ cls: 'sok', label: 'Done' }, { cls: 'sfail', label: 'Failed' }]), scatterChart(pts)),
    table: dataTable('Cards by size and time', ['Card', 'Lines', 'Time'], pts.slice(0, 50).map((p) => [p.title, p.lines, fmtMinutes(p.minutes)])),
  });
}

const OUTLIER_HEAD = ['Card', 'Time', 'Lines', 'Per 100 lines', 'Times the median', 'Longest phase', 'Node'];

function outlierCard(data) {
  if (data.outliers.length === 0) return null;
  return el('article', { class: 'card' },
    el('h3', { class: 'card__title' }, 'Slowest for their size'),
    el('p', { class: 'card__subtitle' }, 'Compared with the median card time per 100 changed lines'),
    el('div', { class: 'table-scroll' }, dataTable('Slowest cards for their size', OUTLIER_HEAD, data.outliers.map((o) => [
      o.title, fmtMinutes(o.minutes), o.lines, fmtMinutes(o.minPer100), `${o.ratio}×`,
      `${PHASE_LABELS[o.dominant.phase] ?? o.dominant.phase}: ${fmtMinutes(o.dominant.minutes)}`, o.nodeId]))));
}

function groupCard(title, groups) {
  if (groups.length === 0) return null;
  return el('article', { class: 'card' }, el('h3', { class: 'card__title' }, title),
    el('div', { class: 'table-scroll' }, dataTable(title, [title.replace('By ', '').replace(/^./, (c) => c.toUpperCase()), 'Cards', 'Failed', 'Average', 'Median', 'Per 100 lines'],
      groups.map((g) => [g.key, g.cards, g.failed, fmtMinutes(g.avgMin), fmtMinutes(g.medianMin), fmtMinutes(g.minPer100)]))));
}

function hostFigure(data) {
  if (data.host.length < 2) return null;
  const rows = data.host.map((h) => ({ t: h.at.slice(0, 13), tip: [`load ${h.load1}`, `${h.memFreeMb} MB free`, `${h.swapUsedMb} MB swap in use`] }));
  return chartFigure({
    key: 'prod-host', title: 'Machine load', subtitle: 'Hourly average of the one-minute load on the hub host; a high line explains slow cards',
    chart: trendChart({ rows, bucket: 'hour', fmt: (v) => String(Math.round(v * 10) / 10), series: [{ cls: 's1', values: data.host.map((h) => h.load1), label: 'Load' }] }),
    table: dataTable('Machine load per hour', ['Hour', 'Load', 'Free MB', 'Swap MB'], data.host.map((h) => [h.at.slice(0, 13), h.load1, h.memFreeMb, h.swapUsedMb])),
  });
}

/** opts.onChange({ period?, project?, node? }) reloads the tab with the new filter. */
export const isAlerting = (alert) => !!alert && ['slow', 'reruns', 'both'].includes(alert.level);

function alertBanner(alert) {
  if (!isAlerting(alert)) return null;
  const detail = alert.ratio === null ? '' : ` Now ${fmtMinutes(alert.current)} per 100 changed lines, usually ${fmtMinutes(alert.baseline)}.`;
  return el('p', { class: 'prod__alert', role: 'status', 'data-key': 'prod-alert' }, alert.text, detail);
}

export function renderProductivity(panel, data, opts) {
  const head = toolbar(data, opts.onChange);
  const banner = alertBanner(data.alert);
  if (data.totals.cards === 0) {
    panel.replaceChildren(...[head, banner, emptyState('No finished hub cards in this period.')].filter(Boolean));
    return;
  }
  const [time, rate, split] = trendFigures(data);
  panel.replaceChildren(...[head, banner, tiles(data.totals),
    el('div', { class: 'grid grid--two' }, time, rate), el('div', { class: 'grid grid--two' }, split, phaseFigure(data)),
    scatterFigure(data), outlierCard(data), hostFigure(data),
    el('div', { class: 'grid grid--two' }, groupCard('By module', data.groups.module), groupCard('By role', data.groups.role)),
    el('div', { class: 'grid grid--two' }, groupCard('By node', data.groups.node), groupCard('By project', data.groups.project))]
    .filter(Boolean));
}
