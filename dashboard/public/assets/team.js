// Team tab: who worked with whom in the window, as a three-column graph (You and Schedule → Reporter and Cards →
// agents and workers). Line style says what flows (messages, cards and tasks, runs started), the label says how
// many; select a box or a line to list its latest messages and tasks below. A table view lists every link.
// Marks are built once per draw and painted separately, so playback (teamPlayer.js) can repaint them in place.
import { getJson } from './api.js';
import { attachTooltip, chartFigure, dataTable, tooltipContent } from './charts.js';
import { el, emptyState, svg } from './dom.js';
import { fmtAgo, fmtTokens } from './format.js';
import { layoutTeam, linkGeometry, strokeWidth } from './teamLayout.js';
import { playerBar, playerView } from './teamPlayer.js';

export const TEAM_WINDOWS = [{ hours: 6, label: '6 h' }, { hours: 24, label: '24 h' }, { hours: 168, label: '7 days' }];
const SPANS = { 6: 'last 6 hours', 24: 'last 24 hours', 168: 'last 7 days' };
const MIN_WIDTH = 640;
const KIND_LABELS = { runs: 'Reviews started', messages: 'Messages', cards: 'Cards raised', decisions: 'Your decisions', tasks: 'Tasks handed out' };
const ROLES = {
  owner: 'Decides cards and adds tasks', schedule: 'Starts the nightly reviews', reporter: 'Orchestrator: briefs every agent and collects replies',
  board: 'Cards waiting, approved and done', checks: 'Lint, type-check and tests', 'claude-session': 'Claude Code: works its tasks while a session is open',
};

/** The selected box or line ({ type: 'node' | 'link', id }); kept across refreshes and window switches. */
let selected = null;
/** Width of the last drawn graph: a refresh draws at once at this width, so focus can return to the same mark. */
let knownWidth = 0;
/** The drawn <svg> and the payload it was drawn from, for in-place repaints. */
let graphRoot = null;
let graphData = null;

export function fetchTeam(hours) {
  return getJson(`/api/team?hours=${encodeURIComponent(hours)}`);
}

const nodeSub = (n) => {
  if (n.id === 'claude-session') return n.calls ? `${n.calls} task${n.calls === 1 ? '' : 's'} worked` : 'No tasks in this window';
  return n.calls
    ? `${n.calls} call${n.calls === 1 ? '' : 's'} · ${fmtTokens(n.tokens)} tokens${n.failures ? ` · ${n.failures} failed` : ''}`
    : ROLES[n.id] ?? 'No calls in this window';
};
/** The box's second line: what it is doing now, else what waits for it, else its counts. */
const nodeLine = (n) => (n.active ? `Running now · ${nodeSub(n)}` : n.waiting ?? nodeSub(n));

/** Short count drawn on the line itself; the full wording is in the tooltip and the details. */
function shortLabel(l) {
  if (l.kind === 'messages') return [l.forward ? `${l.forward} sent` : null, l.back ? `${l.back} back` : null].filter(Boolean).join(' · ');
  if (l.kind === 'runs') return `${l.forward} review${l.forward === 1 ? '' : 's'}`;
  if (l.kind === 'cards') return `${l.forward} card${l.forward === 1 ? '' : 's'}`;
  if (l.kind === 'decisions') return `${l.forward} decided`;
  return l.back ? `${l.forward} tasks · ${l.back} proposals` : `${l.forward} task${l.forward === 1 ? '' : 's'}`;
}

const related = (data, sel) => {
  if (!sel) return null;
  if (sel.type === 'link') {
    const l = data.links.find((x) => x.id === sel.id);
    return l ? { nodes: new Set([l.source, l.target]), links: new Set([l.id]) } : null;
  }
  const links = data.links.filter((l) => l.source === sel.id || l.target === sel.id);
  return { nodes: new Set([sel.id, ...links.flatMap((l) => [l.source, l.target])]), links: new Set(links.map((l) => l.id)) };
};

function fit(text, maxChars) {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function nodeMark(n, box, rel, ctx) {
  const dim = rel && !rel.nodes.has(n.id);
  const chars = Math.floor((box.w - 20) / 7);
  const g = svg('g', { class: `tm-node tm-node--${n.group}${dim ? ' is-dim' : ''}${selected?.id === n.id ? ' is-selected' : ''}`, 'data-node': n.id },
    svg('rect', { x: box.x, y: box.y, width: box.w, height: box.h, rx: 8, class: 'tm-box' }),
    svg('text', { x: box.x + 10, y: box.y + 18, class: 'tm-name' }, fit(n.label, chars - 2)),
    svg('circle', { cx: box.x + box.w - 12, cy: box.y + 13, r: 4, class: 'tm-dot' }),
    svg('text', { x: box.x + 10, y: box.y + 34, class: 'tm-sub' }),
    svg('rect', {
      x: box.x, y: box.y, width: box.w, height: box.h, rx: 8, class: 'hit', tabindex: '0', role: 'button',
      'data-key': `team-node:${n.id}`, 'aria-pressed': String(selected?.id === n.id),
      on: { click: () => ctx.select({ type: 'node', id: n.id }), keydown: (e) => activate(e, () => ctx.select({ type: 'node', id: n.id })) },
    }));
  g.__chars = Math.floor((box.w - 20) / 6);
  attachTooltip(g.lastChild, () => {
    const cur = g.__node ?? n;
    return tooltipContent(cur.label, cur.active ? 'Running now' : (ROLES[cur.id] ?? 'Agent'),
      [nodeSub(cur), cur.waiting ? `Waiting: ${cur.waiting}` : null]);
  });
  return g;
}

function paintNode(g, n) {
  g.__node = n;
  g.classList.toggle('is-active', n.active);
  const sub = g.querySelector('.tm-sub');
  sub.textContent = fit(nodeLine(n), g.__chars);
  sub.classList.toggle('tm-sub--live', n.active);
  sub.classList.toggle('tm-sub--wait', !n.active && Boolean(n.waiting));
  g.lastChild.setAttribute('aria-label', `${n.label}${n.active ? ', running now' : ''}: ${nodeSub(n)}`
    + `${n.waiting ? `; waiting: ${n.waiting}` : ''}. Show its messages and tasks.`);
}

function activate(e, fn) {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    fn();
  }
}

function linkMark(l, layout, rel, ctx) {
  const a = layout.pos[l.source];
  const b = layout.pos[l.target];
  if (!a || !b) return null;
  const geo = linkGeometry(a, b, l.kind);
  const dim = rel && !rel.links.has(l.id);
  const g = svg('g', { class: `tm-link tm-link--${l.kind}${dim ? ' is-dim' : ''}${selected?.id === l.id ? ' is-selected' : ''}`, 'data-link': l.id },
    svg('path', { d: geo.d, class: 'tm-line' }),
    svg('text', { x: geo.labelX, y: geo.labelY, 'text-anchor': geo.anchor, class: 'tm-count' }),
    svg('path', {
      d: geo.d, class: 'tm-hit', tabindex: '0', role: 'button', 'data-key': `team-link:${l.id}`, 'aria-pressed': String(selected?.id === l.id),
      on: { click: () => ctx.select({ type: 'link', id: l.id }), keydown: (e) => activate(e, () => ctx.select({ type: 'link', id: l.id })) },
    }));
  g.__leftToRight = geo.leftToRight;
  attachTooltip(g.lastChild, () => {
    const cur = g.__link ?? l;
    return tooltipContent(cur.summary, `${KIND_LABELS[cur.kind]} · ${g.__name}`, [`Last ${fmtAgo(cur.lastAt, Date.parse(graphData?.to ?? cur.lastAt))}`]);
  });
  return g;
}

/** Counts, width, arrows and highlight of one line. `pulse`: it just carried something (playback). */
function paintLink(g, l, view, max, pulse) {
  const label = (id) => view.nodes.find((n) => n.id === id)?.label ?? id;
  const total = l.forward + l.back;
  g.__link = { ...l, summary: playSummary(l) };
  g.__name = `${label(l.source)} and ${label(l.target)}`;
  const live = view.nodes.some((n) => n.active && (n.id === l.source || n.id === l.target) && n.id !== 'reporter');
  g.classList.toggle('is-live', live);
  g.classList.toggle('is-empty', total === 0);
  g.classList.toggle('is-pulse', pulse);
  // Arrow heads follow the flow: at the target end, plus the source end for replies and proposals.
  const head = 'url(#tm-arrow)';
  const line = g.firstChild;
  line.setAttribute('stroke-width', String(strokeWidth(total, max)));
  const back = l.back > 0;
  if (g.__leftToRight ? back : true) line.setAttribute('marker-start', head); else line.removeAttribute('marker-start');
  if (g.__leftToRight ? true : back) line.setAttribute('marker-end', head); else line.removeAttribute('marker-end');
  g.children[1].textContent = total ? shortLabel(l) : '';
  g.lastChild.setAttribute('aria-label', `${KIND_LABELS[l.kind]} between ${g.__name}: ${g.__link.summary}. Show the latest.`);
}

/** In playback the server's wording no longer matches the counts; the short label stands in for it. */
function playSummary(l) {
  const live = graphData?.links.find((x) => x.id === l.id);
  if (live && live.forward === l.forward && live.back === l.back) return l.summary;
  return shortLabel(l) || 'nothing yet';
}

/** Paint every mark from the live payload, or from the playhead while playback is on. */
function paintGraph() {
  if (!graphRoot || !graphData) return;
  const played = playerView(graphData);
  const view = played?.view ?? graphData;
  const max = Math.max(1, ...graphData.links.map((x) => x.forward + x.back));
  for (const g of graphRoot.querySelectorAll('[data-node]')) {
    const n = view.nodes.find((x) => x.id === g.dataset.node);
    if (n) paintNode(g, n);
  }
  for (const g of graphRoot.querySelectorAll('[data-link]')) {
    const l = view.links.find((x) => x.id === g.dataset.link);
    if (l) paintLink(g, l, view, max, played?.pulse.has(l.id) ?? false);
  }
  graphRoot.classList.toggle('is-playback', Boolean(played));
}

function drawGraph(host, data, width, ctx) {
  const w = Math.max(MIN_WIDTH, width);
  const layout = layoutTeam(data.nodes, w);
  const rel = related(data, selected);
  host.replaceChildren(svg('svg', {
    width: w, height: layout.height, viewBox: `0 0 ${w} ${layout.height}`, class: 'chart__svg tm', role: 'group',
    'aria-label': `Who worked with whom, ${SPANS[data.hours] ?? `last ${data.hours} hours`}`,
  },
  svg('defs', {}, svg('marker', {
    id: 'tm-arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 8, markerHeight: 8, markerUnits: 'userSpaceOnUse',
    orient: 'auto-start-reverse',
  }, svg('path', { d: 'M0,0 L10,5 L0,10 z', class: 'tm-arrow' }))),
  layout.headings.map((h) => svg('text', { x: h.x, y: h.y, class: 'tm-heading' }, h.text)),
  data.links.map((l) => linkMark(l, layout, rel, ctx)),
  data.nodes.map((n) => nodeMark(n, layout.pos[n.id], rel, ctx))));
  graphRoot = host.firstChild;
  graphData = data;
  paintGraph();
}

function graph(data, ctx) {
  const host = el('div', { class: 'chart__body tm-body' });
  let last = 0;
  if (knownWidth > 0) {
    last = knownWidth;
    drawGraph(host, data, knownWidth, ctx);
  }
  new ResizeObserver((entries) => {
    const w = Math.floor(entries[0]?.contentRect.width ?? 0);
    if (w > 0 && w !== last) {
      last = w;
      knownWidth = w;
      drawGraph(host, data, w, ctx);
    }
  }).observe(host);
  return el('div', { class: 'tm-scroll' }, host);
}

function itemRow(i, nowMs) {
  return el('li', { class: 'tm-item' },
    el('p', { class: 'tm-item__head' },
      el('span', { class: 'tm-item__title' }, i.title),
      el('span', { class: 'tm-item__at' }, fmtAgo(i.at, nowMs)),
      i.runId ? el('a', { href: `#ops/${encodeURIComponent(i.runId)}`, class: 'tm-item__run' }, 'Open run') : null),
    i.detail ? el('p', { class: 'tm-item__detail' }, i.detail) : null);
}

/** What the selection shows: a line's latest items, or a box's lines and their latest items together. */
function details(data, ctx) {
  const nowMs = Date.parse(data.to);
  const label = (id) => data.nodes.find((n) => n.id === id)?.label ?? id;
  const wrap = (title, sub, ...body) => el('section', { class: 'tm-details', 'aria-live': 'polite', 'aria-label': 'Selection details' },
    el('div', { class: 'tm-details__head' },
      el('div', {}, el('h4', { class: 'tm-details__title' }, title), sub ? el('p', { class: 'card__subtitle' }, sub) : null),
      el('button', { type: 'button', class: 'btn btn--plain', 'data-key': 'team-clear', on: { click: () => ctx.select(null) } }, 'Clear')),
    ...body);
  if (selected?.type === 'link') {
    const l = data.links.find((x) => x.id === selected.id);
    if (l) {
      return wrap(`${label(l.source)} ${l.back ? '⇄' : '→'} ${label(l.target)}`, `${KIND_LABELS[l.kind]}: ${l.summary}. Latest ${l.items.length}:`,
        el('ol', { class: 'tm-items' }, l.items.map((i) => itemRow(i, nowMs))));
    }
  }
  if (selected?.type === 'node') {
    const n = data.nodes.find((x) => x.id === selected.id);
    if (n) {
      const links = data.links.filter((l) => l.source === n.id || l.target === n.id);
      const items = links.flatMap((l) => l.items).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 8);
      return wrap(n.label, n.waiting ? `${nodeSub(n)} · waiting: ${n.waiting}` : nodeSub(n),
        links.length ? el('ul', { class: 'tm-chips' }, links.map((l) => el('li', {}, el('button', {
          type: 'button', class: 'btn btn--plain', 'data-key': `team-chip:${l.id}`, on: { click: () => ctx.select({ type: 'link', id: l.id }) },
        }, `${label(l.source === n.id ? l.target : l.source)}: ${l.summary}`)))) : emptyState('No connections in this window.'),
        items.length ? el('ol', { class: 'tm-items' }, items.map((i) => itemRow(i, nowMs))) : null);
    }
  }
  return el('p', { class: 'tm-hint' }, 'Select a box or a line (click, or Tab then Enter) to see its latest messages and tasks.');
}

function legend() {
  const line = (kind, text) => el('li', {}, svg('svg', { width: 28, height: 10, 'aria-hidden': 'true', class: 'tm-key' },
    svg('line', { x1: 1, y1: 5, x2: 27, y2: 5, class: `tm-line tm-key--${kind}` })), text);
  return el('ul', { class: 'legend tm-legend', 'aria-label': 'Legend' },
    line('messages', 'Messages (sent · replies back)'), line('tasks', 'Cards and tasks'), line('runs', 'Reviews started'),
    el('li', {}, el('span', { class: 'tm-legend-live', 'aria-hidden': 'true' }, '●'), 'Running now (blue line: its traffic)'),
    el('li', { class: 'legend__range' }, 'Thicker line = more traffic; arrows point the way it flows'));
}

function table(data) {
  const label = (id) => data.nodes.find((n) => n.id === id)?.label ?? id;
  const nowMs = Date.parse(data.to);
  return dataTable('Connections in the window', ['From', 'To', 'What', 'How many', 'Last'],
    data.links.map((l) => [label(l.source), label(l.target), KIND_LABELS[l.kind], l.summary, fmtAgo(l.lastAt, nowMs)]));
}

function tile(label, value, note) {
  return el('article', { class: 'card tile' }, el('h3', { class: 'tile__label' }, label),
    el('p', { class: 'tile__value' }, value), note ? el('p', { class: 'tile__note' }, note) : null);
}

function windowSwitch(hours, onHours) {
  return el('div', { class: 'tl-switch', role: 'group', 'aria-label': 'Time window' },
    TEAM_WINDOWS.map((w) => el('button', {
      type: 'button', class: `btn ${w.hours === hours ? 'btn--primary' : 'btn--plain'}`, 'aria-pressed': String(w.hours === hours),
      'data-key': `team-window-${w.hours}`, on: { click: () => { if (w.hours !== hours) onHours(w.hours); } },
    }, w.label)));
}

/** Render the team payload. `opts.onHours(hours)` switches the window. */
export function renderTeam(panel, data, opts = {}) {
  const span = SPANS[data.hours] ?? `last ${data.hours} hours`;
  const working = data.nodes.filter((n) => n.active).map((n) => n.label);
  if (selected && !(selected.type === 'node' ? data.nodes : data.links).some((x) => x.id === selected.id)) selected = null;
  const ctx = {
    // Selecting the same mark again clears it; focus stays on (or returns to) the mark that was chosen.
    select: (sel) => {
      const prev = selected;
      selected = sel && !(prev?.type === sel.type && prev.id === sel.id) ? sel : null;
      const mark = sel ?? prev;
      renderTeam(panel, data, opts);
      const back = mark ? panel.querySelector(`[data-key="${CSS.escape(`team-${mark.type}:${mark.id}`)}"]`) : null;
      (back ?? panel).focus();
    },
  };
  const hooks = {
    repaint: paintGraph,
    rerender: (focusKey) => {
      renderTeam(panel, data, opts);
      panel.querySelector(`[data-key="${CSS.escape(focusKey)}"]`)?.focus();
    },
    setBusy: (on, error = '') => {
      const btn = panel.querySelector('[data-key="team-play-start"]');
      if (btn) btn.textContent = on ? 'Loading…' : 'Play back';
      const err = panel.querySelector('[data-play-error]');
      if (err) err.textContent = error;
    },
  };
  panel.replaceChildren(
    el('h2', { class: 'sr-only' }, 'Team'),
    el('div', { class: 'tl-head' },
      el('p', { class: 'card__subtitle' }, `How the Reporter, the agents, the hub worker and you worked together in the ${span}.`),
      windowSwitch(data.hours, opts.onHours ?? (() => {}))),
    el('div', { class: 'grid grid--tiles' },
      tile('Working now', String(working.length), working.length ? working.join(', ') : 'Nobody is running'),
      tile('Messages', String(data.totals.messages), 'Between the Reporter and the agents'),
      tile('Agent calls', String(data.totals.calls), `${fmtTokens(data.totals.tokens)} counted tokens`),
      tile('Tasks handed out', String(data.totals.tasks), 'Cards started by a worker role or the Claude session')),
    data.links.length === 0 && working.length === 0
      ? el('section', { class: 'card' }, emptyState(`Nobody worked in the ${span}.`))
      : chartFigure({
        key: 'team', title: 'Who worked with whom',
        subtitle: 'Boxes are people, the orchestrator, agents and workers; lines are what passed between them. Hover a line for its counts.',
        chart: el('div', {}, playerBar(data, hooks), legend(), graph(data, ctx), details(data, ctx)), table: table(data),
      }));
}
