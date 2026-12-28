// Delivery tab: commits, merge requests (card branches merged into hub/integration), main moves and card lead times
// for a period (today / 7 days / 30 days / all), from GET /api/delivery. All text goes in through el(), never innerHTML.
import { getJson } from './api.js';
import { chartFigure, columnChart, dataTable, tooltipContent } from './charts.js';
import { bandBadge, el, emptyState } from './dom.js';
import { fmtAgo, fmtDay } from './format.js';
import { aheadText, fmtSpan, funnelSteps, linesText, PERIOD_WORDS, PERIODS, plural } from './deliveryView.js';

export function fetchDelivery(period) {
  return getJson(`/api/delivery?period=${encodeURIComponent(period)}`);
}

const short = (sha) => (sha ? sha.slice(0, 8) : '—');

function periodSwitch(period, onPeriod) {
  return el('div', { class: 'tl-switch', role: 'group', 'aria-label': 'Period' },
    PERIODS.map((p) => el('button', {
      type: 'button', class: `btn ${p.key === period ? 'btn--primary' : 'btn--plain'}`, 'aria-pressed': String(p.key === period),
      'data-key': `dl-period-${p.key}`, on: { click: () => { if (p.key !== period) onPeriod(p.key); } },
    }, p.label)));
}

function tile(label, value, ...notes) {
  return el('article', { class: 'card tile' }, el('h3', { class: 'tile__label' }, label),
    el('p', { class: 'tile__value' }, value), ...notes.filter(Boolean).map((n) => el('p', { class: 'tile__note' }, n)));
}

function tiles(data, nowMs) {
  const c = data.commits;
  const m = data.merges;
  return el('div', { class: 'grid grid--tiles' },
    tile('Commits on hub/integration', String(c.integration.count), linesText(c.integration.added, c.integration.removed)),
    tile('Commits on main', String(c.main.count), linesText(c.main.added, c.main.removed)),
    tile('Merge requests merged', String(m.count), `${m.byWorker} by the worker · ${m.bySession} by the session`),
    tile('Open merge requests', String(data.open.count),
      data.open.oldestAgeMs !== null ? `oldest ${fmtSpan(data.open.oldestAgeMs)}` : 'none waiting'),
    tile('Main moves', String(data.mainMoves.count), `${plural(data.mainMoves.commits, 'commit')} brought to main`),
    tile('hub/integration vs main', data.ahead.commits === null ? '—' : String(data.ahead.commits), aheadText(data.ahead, nowMs)));
}

function dailyChart(data, key, title, field, word) {
  const total = data.daily.reduce((n, d) => n + d[field], 0);
  if (total === 0) {
    return el('section', { class: 'card' }, el('h3', { class: 'card__title' }, title), emptyState(`No ${word}s ${PERIOD_WORDS[data.period]}.`));
  }
  const rows = data.daily.map((d) => ({
    label: fmtDay(d.day), value: d[field], valueLabel: String(d[field]),
    aria: `${fmtDay(d.day)}: ${plural(d[field], word)}`,
    tooltip: () => tooltipContent(plural(d[field], word), fmtDay(d.day), [
      `${plural(d.commits, 'commit')} on hub/integration`, `${plural(d.mainCommits, 'commit')} on main`,
      plural(d.merges, 'merge'), plural(d.mainMoves, 'main move'),
    ]),
  }));
  const table = dataTable(title, ['Day', 'Integration commits', 'Main commits', 'Merges', 'Main moves'],
    data.daily.map((d) => [fmtDay(d.day), d.commits, d.mainCommits, d.merges, d.mainMoves]));
  return chartFigure({ key, title, subtitle: `${plural(total, word)} ${PERIOD_WORDS[data.period]}`, chart: columnChart(rows), table });
}

function countList(label, items, empty) {
  return el('div', { class: 'dl-list' }, el('h4', { class: 'dl-list__title' }, label),
    items.length === 0 ? el('p', { class: 'muted' }, empty)
      : el('ol', { class: 'dl-counts' }, items.map((i) => el('li', {},
        el('span', { class: 'dl-counts__name' }, i.name), el('span', { class: 'dl-counts__n' }, String(i.count))))));
}

function funnelCard(data) {
  const f = data.funnel;
  return el('section', { class: 'card', 'aria-label': 'Card funnel' },
    el('h3', { class: 'card__title' }, 'Cards approved, done, integrated, on main'),
    el('p', { class: 'card__subtitle' }, `Cards approved ${PERIOD_WORDS[data.period]}, and how far each got.`),
    el('ol', { class: 'dl-funnel' }, funnelSteps(f).map((s) => el('li', { class: 'dl-funnel__step' },
      el('span', { class: 'dl-funnel__n' }, String(s.count)), el('span', { class: 'dl-funnel__label' }, s.label),
      s.pct !== null ? el('span', { class: 'dl-funnel__pct' }, `${s.pct}%`) : null))),
    el('p', { class: 'tile__note' }, `Median lead time approved → integrated: ${fmtSpan(f.leadApprovedToIntegratedMs)}`),
    el('p', { class: 'tile__note' }, `Median lead time integrated → main: ${fmtSpan(f.leadIntegratedToMainMs)}`));
}

function mergesCard(data) {
  const m = data.merges;
  return el('section', { class: 'card', 'aria-label': 'Merge requests' },
    el('h3', { class: 'card__title' }, 'Merge requests'),
    el('p', { class: 'dl-badges' },
      bandBadge(m.conflicts > 0 ? 'warning' : 'good', `${plural(m.conflicts, 'merge conflict')}`),
      bandBadge(m.checksFailed > 0 ? 'critical' : 'good', `${m.checksFailed} checks failed`)),
    el('div', { class: 'dl-lists' },
      countList('Merges by module', m.byModule, `No merges ${PERIOD_WORDS[data.period]}.`),
      countList('Top modules by commits', data.topModules.byCommits, `No commits ${PERIOD_WORDS[data.period]}.`)));
}

function openCard(data) {
  const o = data.open;
  return el('section', { class: 'card', 'aria-label': 'Open merge requests' },
    el('h3', { class: 'card__title' }, `Open merge requests (${o.count})`),
    el('p', { class: 'card__subtitle' }, 'Done cards whose branch is not on hub/integration, oldest first.'),
    o.rows.length === 0 ? emptyState('Every done branch is merged.')
      : el('ul', { class: 'dl-open' }, o.rows.map((r) => el('li', { class: 'dl-open__row' },
        el('div', { class: 'dl-open__head' },
          el('a', { href: `#branches/${encodeURIComponent(r.id)}` }, el('code', {}, r.id)),
          el('span', { class: 'dl-open__title' }, r.title),
          el('span', { class: 'muted' }, `${r.moduleName} · ${fmtSpan(r.ageMs)} old`)),
        el('code', { class: 'dl-open__branch' }, r.branch),
        r.reason ? el('p', { class: 'tile__note' }, r.reason) : null))),
    o.count > o.rows.length ? el('p', { class: 'muted' }, `+${o.count - o.rows.length} more on the Branches tab`) : null);
}

function movesCard(data, nowMs) {
  const mm = data.mainMoves;
  return el('section', { class: 'card', 'aria-label': 'Main moves' },
    el('h3', { class: 'card__title' }, 'Main moves (fast-forwards)'),
    mm.moves.length === 0 ? emptyState(`main did not move ${PERIOD_WORDS[data.period]}.`)
      : el('ul', { class: 'dl-moves' }, mm.moves.map((m) => el('li', {},
        el('code', {}, short(m.sha)), ` ${fmtAgo(m.at, nowMs)} · `,
        m.commits === null ? 'commits unknown' : plural(m.commits, 'commit')))));
}

/** Render the delivery payload. `opts.onPeriod(period)` switches the period. */
export function renderDelivery(panel, data, opts = {}) {
  const nowMs = Date.parse(data.generatedAt) || Date.now();
  panel.replaceChildren(
    el('h2', { class: 'sr-only' }, 'Delivery'),
    el('div', { class: 'tl-head' },
      el('p', { class: 'card__subtitle' }, 'Commits, merge requests (card branches merged into hub/integration) and main moves.'),
      periodSwitch(data.period, opts.onPeriod ?? (() => {}))),
    data.git.ok ? null : el('p', { class: 'notice' }, "Git could not be read: commit and merge figures are missing. It retries every minute."),
    tiles(data, nowMs),
    el('div', { class: 'grid grid--two' },
      dailyChart(data, 'dl-commits', 'Commits on hub/integration per day', 'commits', 'commit'),
      dailyChart(data, 'dl-merges', 'Merges per day', 'merges', 'merge')),
    el('div', { class: 'grid grid--two' }, funnelCard(data), mergesCard(data)),
    el('div', { class: 'grid grid--two' }, openCard(data), movesCard(data, nowMs)));
}
