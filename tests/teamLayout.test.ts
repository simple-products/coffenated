import { describe, expect, it } from 'vitest';
import { layoutTeam, linkGeometry, strokeWidth, BOX_H } from '../dashboard/public/assets/teamLayout.js';

const n = (id: string, column: number, group: string) => ({ id, column, group });
const NODES = [
  n('owner', 0, 'people'), n('schedule', 0, 'people'), n('reporter', 1, 'orchestrator'), n('board', 1, 'board'),
  n('architect', 2, 'reviewers'), n('qa', 2, 'reviewers'), n('security', 2, 'reviewers'),
  n('fixer', 2, 'workers'), n('documenter', 2, 'workers'),
];

describe('layoutTeam', () => {
  const L = layoutTeam(NODES, 900);
  const box = (id: string) => L.pos[id]!;

  it('puts the three columns at the left edge, the middle and the right edge', () => {
    expect(box('owner').x).toBe(8);
    expect(box('fixer').x + box('fixer').w).toBe(900 - 8);
    expect(box('reporter').x + box('reporter').w / 2).toBeCloseTo(450, 0);
  });

  it('stacks column 3 as reviewers, then workers, without overlap, under two headings', () => {
    const ys = ['architect', 'qa', 'security', 'fixer', 'documenter'].map((id) => box(id).y);
    for (let i = 1; i < ys.length; i += 1) expect(ys[i]! - ys[i - 1]!).toBeGreaterThanOrEqual(BOX_H + 8);
    expect(box('fixer').y - box('security').y).toBeGreaterThan(box('qa').y - box('architect').y);
    expect(L.headings.map((h) => h.text)).toEqual(['Trigger', 'Orchestrator · board', 'Reviewer agents', 'Workers']);
    expect(L.height).toBeGreaterThanOrEqual(box('documenter').y + BOX_H);
  });

  it('centres the Reporter on the reviewers and the Cards board on the workers, Cards below the Reporter', () => {
    const mid = (a: string, b: string) => (box(a).cy + box(b).cy) / 2;
    expect(box('reporter').cy).toBeCloseTo(mid('architect', 'security'), 0);
    expect(box('board').cy).toBeGreaterThanOrEqual(box('reporter').cy + BOX_H + 20);
    expect(box('schedule').cy).toBeLessThan(box('owner').cy);
  });

  it('copes with no agents at all', () => {
    const empty = layoutTeam(NODES.slice(0, 4), 640);
    expect(empty.headings.map((h) => h.text)).toEqual(['Trigger', 'Orchestrator · board']);
    expect(empty.pos.board!.cy).toBeGreaterThan(empty.pos.reporter!.cy);
  });
});

describe('linkGeometry', () => {
  const L = layoutTeam(NODES, 900);
  it('runs from the right edge of the left box to the left edge of the right box', () => {
    const g = linkGeometry(L.pos.reporter!, L.pos.qa!, 'messages');
    expect(g.d.startsWith(`M${L.pos.reporter!.x + L.pos.reporter!.w},`)).toBe(true);
    expect(g.d.endsWith(`${L.pos.qa!.x},${L.pos.qa!.cy - 8}`)).toBe(true);
  });
  it('enters a box at different heights for messages and cards, and puts the label near the agent', () => {
    const msg = linkGeometry(L.pos.reporter!, L.pos.qa!, 'messages');
    const cards = linkGeometry(L.pos.qa!, L.pos.board!, 'cards');
    expect(cards.d.startsWith(`M${L.pos.board!.x + L.pos.board!.w},`)).toBe(true);
    expect(cards.d.endsWith(`${L.pos.qa!.x},${L.pos.qa!.cy + 8}`)).toBe(true);
    expect(msg.labelX).toBeGreaterThan(450);
    expect(cards.labelX).toBeGreaterThan(450);
  });
  it('labels a link between the first two columns at its middle', () => {
    const g = linkGeometry(L.pos.schedule!, L.pos.reporter!, 'runs');
    const mid = (L.pos.schedule!.x + L.pos.schedule!.w + L.pos.reporter!.x) / 2;
    expect(g.labelX).toBeCloseTo(mid, 0);
  });
});

describe('strokeWidth', () => {
  it('grows with the count from 1.5 to 6 px', () => {
    expect(strokeWidth(0, 10)).toBe(1.5);
    expect(strokeWidth(10, 10)).toBe(6);
    expect(strokeWidth(1, 100)).toBeGreaterThan(1.5);
    expect(strokeWidth(1, 0)).toBe(1.5);
  });
});
