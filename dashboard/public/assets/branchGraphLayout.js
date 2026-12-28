// Branches tab, git-flow diagram, pure layout: lanes (main, hub/integration, then card branches sharing lanes like
// git-graph: in fork order, each takes the lowest lane free at its fork), x positions on an ordinal axis (integration
// first-parent order, a card's commits placed just before its merge or just after its fork), and the shapes to draw.
// No DOM here (tested in Node); branchGraph.js turns the result into SVG.

export const STEP = 26;        // one slot on the x axis
export const ROW = 46;         // one lane
export const LABEL_W = 140;    // main / hub/integration labels on the left
export const TOP = 30;         // room for tag labels above main
export const AXIS = 26;        // time labels below the last lane
export const MAX_DOTS = 3;     // more own commits than this collapse to "• • • +N"
export const BRANCH_LIMIT = 80; // branches drawn before "show more" (lanes are reused, so this is rarely reached)
export const LANE_LIMIT = BRANCH_LIMIT;
export const LABEL_CHARS = 28; // inline branch label: card id + title, truncated
export const CHAR_W = 6.2;     // estimated width of one label character (11 px text)
export const TICK_EVERY = 6;   // a time label every this many integration nodes

const FAIL_SHORT = {
  checks: 'checks failed', push: 'push rejected', conflict: 'conflict', timeout: 'timeout',
  'no-changes': 'no changes', interrupted: 'interrupted', other: 'not merged',
};

/** "checks failed: backend-tests", "push rejected", … for a failed row's end node. */
export function failLabel(row) {
  const f = row?.failure;
  if (!f) return 'not merged';
  const base = FAIL_SHORT[f.kind] ?? 'not merged';
  return f.kind === 'checks' && f.check ? `${base}: ${f.check}` : base;
}

/** Dots a lane shows and the slots they take ("+N" takes one more). */
export function laneDots(lane) {
  const n = Math.max(lane.total ?? 0, lane.commits?.length ?? 0, lane.mergeIndex !== null && lane.mergeIndex !== undefined ? 1 : 0);
  const dots = Math.min(n, MAX_DOTS);
  return { n, dots, more: n > MAX_DOTS ? n - MAX_DOTS : 0, slots: dots + (n > MAX_DOTS ? 1 : 0) };
}

/** What happens at a lane's right end: merged (green curve), running (dashed end), failed (red ✕), or open. */
export function laneEnd(lane, row) {
  if (lane.mergeIndex !== null && lane.mergeIndex !== undefined) return 'merged';
  if (row && (row.stage === 'running' || row.stage === 'checks')) return 'running';
  if (row && row.stage === 'failed') return 'failed';
  return 'open';
}

const clip = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/** Inline branch label: "a1b2c3d4 Fix the invoice list", truncated to LABEL_CHARS. */
export function branchLabel(lane, row) {
  return clip(row ? `${row.id} ${row.title}` : lane.branch.replace(/^hub\//, ''), LABEL_CHARS);
}

/**
 * Card branches to draw: lanes of the given rows (already filtered, newest first), at most `limit` (the newest).
 * Returns { lanes: [{ lane, row }], hidden } where hidden counts the branches past the limit.
 */
export function pickLanes(graph, rows, limit = BRANCH_LIMIT) {
  const byBranch = new Map(graph.lanes.map((l) => [l.branch, l]));
  const all = [];
  const seen = new Set();
  for (const row of rows) {
    const lane = row.branch ? byBranch.get(row.branch) : null;
    if (!lane || seen.has(lane.branch)) continue;
    seen.add(lane.branch);
    all.push({ lane, row });
  }
  return { lanes: all.slice(0, limit), hidden: Math.max(0, all.length - limit) };
}

/** Slot counts: gap[i] = slots before chain node i (gap[n] = after the last); room for the dots that sit there. */
function gaps(chain, picked) {
  const gap = new Array(chain.length + 1).fill(1);
  for (const { lane, row } of picked) {
    const { slots } = laneDots(lane);
    const end = laneEnd(lane, row);
    if (end === 'merged') gap[lane.mergeIndex] = Math.max(gap[lane.mergeIndex], slots + 1);
    else {
      const after = lane.forkIndex === null ? 0 : lane.forkIndex + 1;
      gap[after] = Math.max(gap[after], slots + 2);
    }
  }
  return gap;
}

const curve = (x1, y1, x2, y2) => {
  const mid = (x1 + x2) / 2;
  return `M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`;
};

/** x of each chain node; `edge` is the x of slot 0 (before the first node). */
function columns(chain, gap) {
  const xs = [];
  let x = LABEL_W + STEP / 2;
  const edge = x;
  for (let i = 0; i < chain.length; i += 1) {
    x += gap[i] * STEP;
    xs.push(x);
  }
  return { xs, edge, end: x + gap[chain.length] * STEP };
}

function mainShapes(graph, xs, out) {
  const y = TOP + ROW / 2;
  const placed = graph.main.map((m) => {
    if (m.chainIndex !== null) return { m, x: xs[m.chainIndex] + STEP / 2 };
    if (m.beforeIndex !== null) return { m, x: xs[m.beforeIndex] - STEP / 2 };
    return { m, x: (xs.at(-1) ?? LABEL_W) + STEP };
  }).sort((a, b) => a.x - b.x);
  if (placed.length) out.paths.push({ d: `M${placed[0].x},${y} H${placed.at(-1).x}`, cls: 'bg-line bg-line--main' });
  const yInt = y + ROW;
  for (const { m, x } of placed) {
    if (m.chainIndex !== null) out.paths.push({ d: curve(xs[m.chainIndex], yInt, x, y), cls: 'bg-link bg-link--main' });
    if (m.mergedAt !== null && m.mergedAt !== undefined) out.paths.push({ d: curve(x, y, xs[m.mergedAt], yInt), cls: 'bg-link bg-link--sync' });
    out.nodes.push({ x, y, r: 6, cls: `bg-node bg-node--main${m.head ? ' is-head' : ''}`, kind: 'main', data: m });
    const labels = [...m.tags.map((t) => `Tag: ${t}`), ...(m.head ? ['main'] : [])];
    labels.forEach((text, k) => out.texts.push({ x, y: y - 12 - k * 13, text, cls: m.head && text === 'main' ? 'bg-tag bg-tag--head' : 'bg-tag', anchor: 'middle' }));
  }
}

function chainShapes(graph, xs, out) {
  const y = TOP + ROW / 2 + ROW;
  if (xs.length) out.paths.push({ d: `M${xs[0]},${y} H${xs.at(-1)}`, cls: 'bg-line bg-line--int' });
  graph.chain.forEach((c, i) => {
    out.nodes.push({ x: xs[i], y, r: c.kind === 'direct' ? 4 : 5.5, cls: `bg-node bg-node--${c.kind}`, kind: 'chain', data: c });
  });
}

const toneOf = (end) => (end === 'merged' ? 'good' : end === 'failed' ? 'critical' : end === 'running' ? 'running' : 'none');

/**
 * Where one branch sits on the x axis, before it gets a lane: fork, dots, end, its inline label, and the span it
 * occupies (`from`..`to`, label and failure text included; a running branch holds its lane to the right edge).
 */
function branchGeometry(entry, xs, edge) {
  const { lane, row } = entry;
  const end = laneEnd(lane, row);
  const { dots, more, slots } = laneDots(lane);
  const forkX = lane.forkIndex === null ? edge : xs[lane.forkIndex];
  const mergeX = end === 'merged' ? xs[lane.mergeIndex] : null;
  const first = end === 'merged' ? mergeX - slots * STEP : forkX + STEP;
  const dotXs = Array.from({ length: dots }, (_, d) => first + d * STEP);
  const lastX = more ? first + dots * STEP : dotXs.at(-1) ?? forkX;
  const firstX = dotXs[0] ?? (end === 'merged' ? mergeX : first);
  // The fork curve stays one column long; the branch line runs on from there to its dots (like git-flow pictures).
  const startX = lane.forkIndex === null ? Math.min(edge, firstX) : Math.min(forkX + STEP, firstX);
  const endX = end === 'merged' ? lastX : lastX + STEP;
  const label = branchLabel(lane, row);
  const labelX = startX + 4;
  const reason = end === 'failed' ? failLabel(row) : null;
  const right = Math.max(mergeX ?? endX + 8, labelX + label.length * CHAR_W, reason ? endX + 11 + reason.length * CHAR_W : 0);
  return {
    ...entry, end, tone: toneOf(end), dots, more, forkX, mergeX, dotXs, lastX, startX, endX, label, labelX, reason,
    from: Math.min(forkX, startX), to: end === 'running' ? Infinity : right, laneIndex: 0,
  };
}

/** Lowest free lane for each branch, in fork order; a lane frees up one column after its branch's span ends. */
export function assignLanes(geoms) {
  const order = geoms.map((g, i) => ({ g, i })).sort((a, b) => a.g.from - b.g.from || a.i - b.i);
  const freeAt = [];
  for (const { g } of order) {
    let k = freeAt.findIndex((x) => x + STEP <= g.from);
    if (k < 0) k = freeAt.length;
    freeAt[k] = g.to;
    g.laneIndex = k;
  }
  return freeAt.length;
}

/** One branch's shapes on its lane: fork curve, dots ("+N"), merge curve or end node, and its inline label. */
function branchShapes(g, out) {
  const y = TOP + ROW / 2 + ROW * (2 + g.laneIndex);
  const yInt = TOP + ROW / 2 + ROW;
  const { lane, row } = g;
  const shape = {
    branch: lane.branch, rowId: row?.id ?? null, title: row?.title ?? '', tone: g.tone, laneIndex: g.laneIndex, y,
    from: g.from, to: g.to, paths: [], nodes: [], texts: [],
  };
  if (lane.forkIndex !== null) shape.paths.push({ d: curve(g.forkX, yInt, g.startX, y), cls: `bg-link bg-link--${g.tone}` });
  if (g.endX > g.startX) shape.paths.push({ d: `M${g.startX},${y} H${g.endX}`, cls: `bg-line bg-line--${g.tone}` });
  const shown = (lane.commits ?? []).slice(-g.dots);
  g.dotXs.forEach((x, d) => shape.nodes.push({
    x, y, r: 4.5, cls: `bg-node bg-node--commit bg-node--${g.tone}`, kind: 'commit', data: shown[d] ?? null, lane, row,
  }));
  if (g.more) shape.texts.push({ x: g.lastX, y: y + 4, text: `+${g.more}`, cls: 'bg-more', anchor: 'middle' });
  if (g.end === 'merged') {
    shape.paths.push({ d: curve(g.lastX, y, g.mergeX, yInt), cls: `bg-link bg-link--good${lane.mergedVia === 'other' ? ' is-hand' : ''}` });
  } else {
    shape.nodes.push({ x: g.endX, y, r: 7, cls: `bg-end bg-end--${g.end}`, kind: 'end', data: null, lane, row });
    if (g.reason) shape.texts.push({ x: g.endX + 11, y: y + 4, text: g.reason, cls: 'bg-reason', anchor: 'start' });
  }
  shape.label = { x: g.labelX, y: y - 9, text: g.label, full: `${lane.branch}${row ? ` · ${row.title}` : ''}` };
  out.branches.push(shape);
}

/** Time labels under the lanes, every few integration nodes. */
function timeTicks(chain, xs, y, every) {
  const ticks = [];
  for (let i = 0; i < chain.length; i += every) ticks.push({ x: xs[i], y, at: chain[i].at });
  return ticks;
}

/**
 * Lay out the diagram. `rows`: the list's rows after the filters, newest first. Returns
 * { width, height, paths, nodes, texts, branches, laneCount, ticks, hidden, laneY } in SVG user units; each branch
 * carries its own paths, nodes, texts and inline label (drawn as one clickable group).
 */
export function layoutGraph(graph, rows, opts = {}) {
  const { lanes: picked, hidden } = pickLanes(graph, rows, opts.limit ?? BRANCH_LIMIT);
  const gap = gaps(graph.chain, picked);
  const { xs, edge, end } = columns(graph.chain, gap);
  const out = { paths: [], nodes: [], texts: [], branches: [] };
  mainShapes(graph, xs, out);
  chainShapes(graph, xs, out);
  const geoms = picked.map((entry) => branchGeometry(entry, xs, edge));
  const laneCount = assignLanes(geoms);
  geoms.forEach((g) => branchShapes(g, out));
  const bottom = TOP + ROW * (2 + laneCount);
  const rights = geoms.map((g) => (g.to === Infinity ? Math.max(g.endX + 12, g.labelX + g.label.length * CHAR_W) : g.to));
  const width = Math.max(end, ...out.nodes.map((n) => n.x + 12), ...rights) + STEP;
  return {
    width: Math.ceil(width), height: bottom + AXIS, ...out, hidden, laneCount,
    ticks: timeTicks(graph.chain, xs, bottom + 16, TICK_EVERY),
    laneY: { main: TOP + ROW / 2, integration: TOP + ROW / 2 + ROW },
  };
}
