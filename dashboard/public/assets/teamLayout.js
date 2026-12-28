// Team tab geometry (pure, no DOM): three fixed columns of boxes and the curves between them.

export const BOX_H = 44;
const PAD = 8;
const GAP = 10;          // between boxes in a column
const HEAD = 28;         // heading band above a group
const GROUP_GAP = 24;    // air between the reviewer and worker groups
const PORT = 8;          // messages enter a column-3 box above its middle, cards and tasks below

/**
 * Boxes for `nodes` ({ id, column, group }) in a `width`-wide graph. Column 3 holds reviewers, then workers; the
 * Reporter sits level with the reviewers and the Cards board level with the workers, so links run mostly flat.
 */
export function layoutTeam(nodes, width) {
  const w = Math.max(132, Math.min(200, Math.round(width * 0.2)));
  const colX = [PAD, Math.round((width - w) / 2), width - PAD - w];
  const pos = {};
  const headings = [];
  const place = (n, cy) => {
    pos[n.id] = { x: colX[n.column], y: Math.round(cy - BOX_H / 2), w, h: BOX_H, cx: colX[n.column] + w / 2, cy: Math.round(cy - BOX_H / 2) + BOX_H / 2, column: n.column };
  };
  /** Stack `group` in column 3 from `top`; returns its centre span, or null when empty. */
  const stack = (group, text, top) => {
    const list = nodes.filter((n) => n.column === 2 && n.group === group);
    if (list.length === 0) return null;
    headings.push({ text, x: colX[2], y: top + 14 });
    list.forEach((n, i) => place(n, top + HEAD + i * (BOX_H + GAP) + BOX_H / 2));
    const first = top + HEAD + BOX_H / 2;
    return { first, last: first + (list.length - 1) * (BOX_H + GAP), bottom: top + HEAD + list.length * (BOX_H + GAP) - GAP };
  };
  const reviewers = stack('reviewers', 'Reviewer agents', 0);
  const workers = stack('workers', 'Workers', reviewers ? reviewers.bottom + GROUP_GAP : 0);
  const reporterCy = reviewers ? (reviewers.first + reviewers.last) / 2 : HEAD + BOX_H / 2;
  const boardCy = Math.max(workers ? (workers.first + workers.last) / 2 : 0, reporterCy + BOX_H + 40);
  const scheduleCy = Math.max(HEAD + BOX_H / 2, reporterCy - BOX_H / 2 - 6);
  const ownerCy = Math.max((reporterCy + boardCy) / 2, scheduleCy + BOX_H + GAP);
  const fixed = { reporter: reporterCy, board: boardCy, schedule: scheduleCy, owner: ownerCy };
  for (const n of nodes) if (n.column !== 2) place(n, fixed[n.id] ?? (n.column === 0 ? ownerCy : boardCy));
  headings.unshift({ text: 'Trigger', x: colX[0], y: 14 }, { text: 'Orchestrator · board', x: colX[1], y: 14 });
  const height = Math.max(...Object.values(pos).map((p) => p.y + p.h)) + PAD;
  return { width, height, pos, headings };
}

const bez = (t, a, b, c, d) => (1 - t) ** 3 * a + 3 * (1 - t) ** 2 * t * b + 3 * (1 - t) * t ** 2 * c + t ** 3 * d;

/**
 * Curve between two boxes, always drawn left to right. A link into column 3 is labelled at that end (most links
 * fan out there); a link between the first two columns at its middle. `leftToRight` says whether `a` is the left box.
 */
export function linkGeometry(a, b, kind) {
  const [l, r] = a.x <= b.x ? [a, b] : [b, a];
  const port = (box) => (box.column === 2 ? box.cy + (kind === 'messages' ? -PORT : PORT) : box.cy);
  const x1 = l.x + l.w;
  const x2 = r.x;
  const y1 = port(l);
  const y2 = port(r);
  const mx = (x1 + x2) / 2;
  const d = `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
  // Into column 3: the label ends just before the box, above a message line and below a card or task line.
  if (r.column === 2) return { d, labelX: x2 - 6, labelY: y2 + (kind === 'messages' ? -5 : 13), anchor: 'end', leftToRight: l === a };
  return { d, labelX: bez(0.5, x1, mx, mx, x2), labelY: bez(0.5, y1, y1, y2, y2) - 6, anchor: 'middle', leftToRight: l === a };
}

/** 1.5 px for nothing, 6 px for the busiest link; square-root so small links stay visible. */
export function strokeWidth(count, max) {
  if (!(max > 0) || !(count > 0)) return 1.5;
  return Math.round((1.5 + 4.5 * Math.sqrt(Math.min(count, max) / max)) * 10) / 10;
}
