// Branches tab, git-flow diagram: lanes for main and hub/integration, card branches on shared lanes, drawn as inline
// SVG from branchGraphLayout.js. Hover or focus a node for details; click a branch to jump to its row in the list.
import { attachTooltip, tooltipContent } from './charts.js';
import { el, svg } from './dom.js';
import { FAILURE_LABELS } from './branchesView.js';
import { BRANCH_LIMIT, LABEL_W, layoutGraph } from './branchGraphLayout.js';

const short = (sha) => (sha ? sha.slice(0, 8) : '');
const when = (sec) => (sec ? new Date(sec * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const STAGE_WORDS = { running: 'Running', checks: 'Checks running', integrated: 'On hub/integration', main: 'On main', queued: 'Queued' };

function stageText(row) {
  if (!row) return '';
  if (row.stage === 'failed') return `${FAILURE_LABELS[row.failure?.kind] ?? 'Not merged'}: ${row.failure?.reason ?? ''}`;
  return STAGE_WORDS[row.stage] ?? row.stage;
}

function tipFor(node) {
  const d = node.data;
  if (node.kind === 'main') {
    return () => tooltipContent(short(d.sha), d.head ? 'main (current head)' : 'main moved here',
      [when(d.at), d.tags.length ? `Tags: ${d.tags.join(', ')}` : null]);
  }
  if (node.kind === 'chain') {
    const what = { card: 'Card merged into hub/integration', sync: 'Merge into hub/integration', direct: 'Commit on hub/integration' }[d.kind];
    return () => tooltipContent(short(d.sha), what, [d.subject, when(d.at)]);
  }
  const row = node.row;
  const head = node.kind === 'end' ? (row?.stage === 'failed' ? 'Stopped here' : 'Still running') : short(d?.sha) || 'Commit';
  return () => tooltipContent(head, row ? `${row.id} · ${row.title}` : node.lane.branch, [
    d?.subject ?? null, d?.at ? when(d.at) : null, node.lane.branch, stageText(row),
  ]);
}

/** Jump to a card's row in the list: scroll, highlight briefly, open its raw result when it failed. */
function showRow(panel, rowId, failed) {
  const node = rowId ? panel.querySelector(`[data-row="${CSS.escape(rowId)}"]`) : null;
  if (!node) return;
  node.scrollIntoView({ behavior: 'smooth', block: 'center' });
  node.classList.add('is-highlight');
  setTimeout(() => node.classList.remove('is-highlight'), 2400);
  if (failed) {
    const raw = node.querySelector('details.br-raw');
    if (raw) raw.open = true;
  }
}

/** Pinned labels for the two shared lanes; card branches carry their own inline labels. */
function laneLabels(layout) {
  const label = (y, name, cls) => svg('text', { x: 12, y: y + 4, class: `bg-label__name ${cls}` }, name);
  return [label(layout.laneY.main, 'main', 'is-main'), label(layout.laneY.integration, 'hub/integration', 'is-int')];
}

function nodeMark(n) {
  const mark = svg('g', { class: 'bg-mark' },
    svg('circle', { cx: n.x, cy: n.y, r: n.r, class: n.cls }),
    n.cls.includes('bg-end--failed') ? svg('text', { x: n.x, y: n.y + 3.5, class: 'bg-x', 'text-anchor': 'middle' }, '✕') : null,
    svg('circle', { cx: n.x, cy: n.y, r: Math.max(n.r + 4, 9), class: 'hit' }));
  attachTooltip(mark, tipFor(n), (on) => mark.classList.toggle('is-hover', on));
  return mark;
}

const textNode = (t) => svg('text', { x: t.x, y: t.y, class: t.cls, 'text-anchor': t.anchor }, t.text);

/** One card branch as a group: click (or Enter) anywhere on its path, dots or label jumps to its row. */
function branchGroup(b, panel) {
  const failed = b.tone === 'critical';
  const label = svg('text', { x: b.label.x, y: b.label.y, class: `bg-inline bg-inline--${b.tone}` }, b.label.text);
  attachTooltip(label, () => tooltipContent(b.branch, b.title || 'Card branch', ['Click to show it in the list']));
  const group = svg('g', {
    class: 'bg-branch', tabindex: '0', role: 'button', 'data-key': `bg-branch-${b.branch}`,
    'aria-label': `${b.branch}: ${b.title}. Show in the list`,
  },
  b.paths.map((p) => svg('path', { d: p.d, class: 'bg-hitpath' })),
  b.paths.map((p) => svg('path', { d: p.d, class: p.cls })),
  b.nodes.map(nodeMark), b.texts.map(textNode), label);
  group.addEventListener('click', () => showRow(panel, b.rowId, failed));
  group.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showRow(panel, b.rowId, failed); } });
  return group;
}

const PAD = 14; // plot area starts this far left of the first slot

/** main / hub/integration labels in their own SVG beside the scrolling plot, so they stay in view. */
function labelSvg(layout) {
  return svg('svg', { width: LABEL_W - PAD, height: layout.height, class: 'bg-svg bg-svg--labels', 'aria-hidden': 'true' }, laneLabels(layout));
}

function plotSvg(layout, panel) {
  const x0 = LABEL_W - PAD;
  const w = layout.width - x0;
  return svg('svg', {
    width: w, height: layout.height, viewBox: `${x0} 0 ${w} ${layout.height}`, class: 'bg-svg', role: 'group',
    'aria-label': `Branch diagram: main, hub/integration and ${layout.branches.length} card branches on ${layout.laneCount} lanes`,
  },
  layout.paths.map((p) => svg('path', { d: p.d, class: p.cls })),
  layout.nodes.map(nodeMark),
  layout.texts.map(textNode),
  layout.branches.map((b) => branchGroup(b, panel)),
  layout.ticks.map((t) => svg('text', { x: t.x, y: t.y, class: 'tick', 'text-anchor': 'middle' }, when(t.at))));
}

const state = { limit: BRANCH_LIMIT, scroll: null };

/** The diagram card, or null when there is no topology (no git). `rows`: the list's filtered rows, newest first. */
export function branchGraphCard(data, rows, panel, redraw) {
  const graph = data.graph;
  if (!graph || graph.chain.length === 0) return null;
  const layout = layoutGraph(graph, rows, { limit: state.limit });
  const host = el('div', { class: 'bg-scroll', 'data-scroll-key': 'branch-graph' }, plotSvg(layout, panel));
  host.addEventListener('scroll', () => { state.scroll = host.scrollLeft; });
  // Newest work is on the right: start scrolled there, then keep the reader's position across redraws.
  requestAnimationFrame(() => { host.scrollLeft = state.scroll ?? host.scrollWidth; });
  const more = layout.hidden > 0 ? el('button', {
    type: 'button', class: 'btn btn--plain', 'data-key': 'bg-more',
    on: { click: () => { state.limit += BRANCH_LIMIT; redraw(); } },
  }, `Show ${Math.min(BRANCH_LIMIT, layout.hidden)} more branches (${layout.hidden} hidden)`) : null;
  return el('section', { class: 'card bg-card', 'aria-label': 'Branch diagram' },
    el('div', { class: 'card__head' },
      el('div', {}, el('h3', { class: 'card__title' }, 'Branch diagram'),
        el('p', { class: 'card__subtitle' },
          `hub/integration history in this window${graph.truncated ? ' (newest part)' : ''}; card branches fork from it and merge back, sharing lanes once a lane is free. Click a branch to find it in the list.`)),
      el('ul', { class: 'legend' },
        el('li', {}, el('span', { class: 'bg-key bg-key--good', 'aria-hidden': 'true' }), 'merged'),
        el('li', {}, el('span', { class: 'bg-key bg-key--running', 'aria-hidden': 'true' }), 'running'),
        el('li', {}, el('span', { class: 'bg-key bg-key--critical', 'aria-hidden': 'true' }), 'not merged (✕)'))),
    el('div', { class: 'bg-frame' }, labelSvg(layout), host), more);
}
