// Overview tab (mockup A): hero score, health by dimension, status tiles, top risks, releases.
import { chartFigure, dataTable, hBarChart, meter, tooltipContent } from './charts.js';
import {
  DIMENSION_LABELS, EMPTY_REVIEW, bandBadge, el, emptyState, severityBadge,
} from './dom.js';
import { bandOf, fmtAgo, fmtDate, fmtDelta } from './format.js';

const isNum = (n) => typeof n === 'number' && Number.isFinite(n);

function tile(label, ...body) {
  return el('article', { class: 'card tile' }, el('h3', { class: 'tile__label' }, label), ...body);
}

function deltaLine(score, previous) {
  const text = fmtDelta(score, previous);
  if (!text) return null;
  const d = isNum(score) && isNum(previous) ? Math.round(score - previous) : 0;
  const dir = d > 0 ? 'up' : d < 0 ? 'down' : 'flat';
  const icon = { up: '▲', down: '▼', flat: '■' }[dir];
  return el('p', { class: `delta delta--${dir}` },
    el('span', { class: 'delta__icon', 'aria-hidden': 'true' }, icon), text);
}

function heroTile(overall) {
  const score = overall?.score ?? null;
  if (!isNum(score)) {
    return el('article', { class: 'card tile tile--hero' },
      el('h3', { class: 'tile__label' }, 'Overall health'),
      el('p', { class: 'tile__value' }, '—'),
      el('p', { class: 'tile__note' }, EMPTY_REVIEW));
  }
  return el('article', { class: 'card tile tile--hero' },
    el('h3', { class: 'tile__label' }, 'Overall health'),
    el('p', { class: 'hero' }, String(Math.round(score)), el('span', { class: 'hero__unit' }, ' / 100')),
    bandBadge(bandOf(score)),
    deltaLine(score, overall.previous));
}

function routesTile({ routesBuilt: built, routesTotal: total }) {
  if (!isNum(built) || !isNum(total)) {
    return tile('Routes built', el('p', { class: 'tile__value' }, '—'), el('p', { class: 'tile__note' }, 'Not measured yet'));
  }
  const left = Math.max(0, total - built);
  return tile('Routes built',
    el('p', { class: 'tile__value' }, `${built} / ${total}`),
    meter(built, total, 'Routes built'),
    el('p', { class: 'tile__note' }, left === 0 ? 'Every route is built' : `${left} still placeholders`));
}

function testsTile({ testsPassed: passed, testsFailed: failed }) {
  if (!isNum(passed) && !isNum(failed)) {
    return tile('Tests', el('p', { class: 'tile__value' }, '—'), el('p', { class: 'tile__note' }, 'Not measured yet'));
  }
  const bad = isNum(failed) ? failed : 0;
  return tile('Tests',
    el('p', { class: 'tile__value' }, `${isNum(passed) ? passed : 0} passed`),
    el('p', { class: 'tile__note' }, bandBadge(bad > 0 ? 'critical' : 'good', `${bad} failed`)));
}

function unreleasedNote(n) {
  if (!isNum(n)) return null;
  return el('p', { class: 'tile__note' }, `${n} unreleased ${n === 1 ? 'commit' : 'commits'}`);
}

function releaseTile({ latestRelease: latest, unreleasedCommits }) {
  if (!latest) {
    return tile('Latest release', el('p', { class: 'tile__value' }, '—'),
      el('p', { class: 'tile__note' }, 'No releases yet'), unreleasedNote(unreleasedCommits));
  }
  return tile('Latest release',
    el('p', { class: 'tile__value tile__value--text' }, latest.tag),
    el('p', { class: 'tile__note' }, fmtDate(latest.date)),
    unreleasedNote(unreleasedCommits));
}

function healthChart(health) {
  const dims = health.filter((h) => h.dimension !== 'overall');
  const head = el('div', { class: 'card__head' }, el('h3', { class: 'card__title' }, 'Health by dimension'));
  if (!dims.some((d) => isNum(d.score))) return el('section', { class: 'card' }, head, emptyState(EMPTY_REVIEW));
  const rows = dims.map((d) => ({
    label: DIMENSION_LABELS[d.dimension] ?? d.dimension,
    value: isNum(d.score) ? d.score : null,
    tooltip: () => tooltipContent(
      isNum(d.score) ? `${Math.round(d.score)} / 100` : 'Not reviewed',
      DIMENSION_LABELS[d.dimension] ?? d.dimension,
      [fmtDelta(d.score, d.previous), d.reasons]),
  }));
  const table = dataTable('Health by dimension',
    ['Dimension', 'Score', 'Previous', 'Reasons'],
    dims.map((d) => [DIMENSION_LABELS[d.dimension] ?? d.dimension,
      isNum(d.score) ? Math.round(d.score) : 'not reviewed',
      isNum(d.previous) ? Math.round(d.previous) : '—', d.reasons || '—']));
  return chartFigure({ key: 'health', title: 'Health by dimension', subtitle: 'Score out of 100 from the latest review', chart: hBarChart(rows), table });
}

function risksCard(risks, hasReview, now) {
  const head = el('div', { class: 'card__head' }, el('h3', { class: 'card__title' }, 'Top risks'));
  if (risks.length === 0) {
    return el('section', { class: 'card' }, head,
      emptyState(hasReview ? 'No open critical or high findings.' : EMPTY_REVIEW));
  }
  return el('section', { class: 'card' }, head,
    el('ul', { class: 'risk-list' }, risks.map((f) => el('li', { class: 'risk' },
      severityBadge(f.severity),
      el('div', { class: 'risk__body' },
        el('p', { class: 'risk__title' }, f.title),
        el('p', { class: 'risk__meta' }, `${f.moduleId} · ${f.agent} · first seen ${fmtAgo(f.firstSeenAt, now)}`))))));
}

function releasesCard(releases) {
  const head = el('div', { class: 'card__head' }, el('h3', { class: 'card__title' }, 'Release timeline'));
  if (releases.length === 0) return el('section', { class: 'card' }, head, emptyState('No releases yet'));
  const ordered = [...releases].reverse(); // oldest → newest
  return el('section', { class: 'card' }, head,
    el('ol', { class: 'timeline' }, ordered.map((r, i) => el('li', {
      class: i === ordered.length - 1 ? 'timeline__item is-latest' : 'timeline__item',
    },
    el('span', { class: 'timeline__dot', 'aria-hidden': 'true' }),
    el('span', { class: 'timeline__tag' }, r.tag),
    el('span', { class: 'timeline__date' }, fmtDate(r.date)),
    r.subject ? el('span', { class: 'timeline__subject' }, r.subject) : null))));
}

/** Render the overview payload into `panel`, replacing previous content. */
export function renderOverview(panel, data, now = Date.now()) {
  const overall = data.health.find((h) => h.dimension === 'overall');
  const hasReview = (data.lastCheckAt ?? data.lastReviewAt) !== null;
  panel.replaceChildren(
    el('h2', { class: 'sr-only' }, 'Overview'),
    el('div', { class: 'grid grid--tiles' },
      heroTile(overall), routesTile(data.tiles), testsTile(data.tiles), releaseTile(data.tiles)),
    el('div', { class: 'grid grid--two' }, healthChart(data.health), risksCard(data.topRisks, hasReview, now)),
    releasesCard(data.releases));
}
