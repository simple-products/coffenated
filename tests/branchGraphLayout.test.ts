import { describe, expect, it } from 'vitest';
import {
  assignLanes, branchLabel, failLabel, LABEL_CHARS, laneDots, laneEnd, layoutGraph, pickLanes, ROW, STEP, TOP,
  type GGraph, type GLane, type GLayout, type GRow,
} from '../dashboard/public/assets/branchGraphLayout.js';

const chainNode = (i: number, kind: 'card' | 'sync' | 'direct' = 'card') =>
  ({ sha: `c${i}`.padEnd(40, '0'), at: 1000 + i * 60, subject: `Merge hub/b${i}`, kind, branch: null, tags: [] });
const commits = (n: number) => Array.from({ length: Math.min(n, 20) }, (_, k) => ({ sha: `k${k}`, at: 1, subject: `c ${k}` }));
const lane = (branch: string, forkIndex: number | null, mergeIndex: number | null, total = 1, mergedVia: GLane['mergedVia'] = mergeIndex === null ? null : 'worker'): GLane =>
  ({ branch, tip: 't', forkIndex, mergeIndex, mergedVia, commits: commits(total), total });
const row = (branch: string, stage: string, failure: GRow['failure'] = null): GRow => ({ id: branch.slice(4), title: `Card ${branch}`, branch, stage, failure });

function graph(lanes: GLane[], chainLen = 6): GGraph {
  return {
    chain: Array.from({ length: chainLen }, (_, i) => chainNode(i)),
    main: [{ sha: 'm1', at: 1100, tags: ['v1.0.0'], head: true, chainIndex: 2, beforeIndex: null, mergedAt: null }],
    lanes, truncated: false,
  };
}

/** Top-level shapes plus every branch's own (branches are drawn as groups). */
const flat = (l: GLayout) => ({
  nodes: [...l.nodes, ...l.branches.flatMap((b) => b.nodes)],
  paths: [...l.paths, ...l.branches.flatMap((b) => b.paths)],
  texts: [...l.texts, ...l.branches.flatMap((b) => b.texts)],
});
const laneY = (k: number) => TOP + ROW / 2 + ROW * (2 + k);
const intY = TOP + ROW / 2 + ROW;

describe('lane helpers', () => {
  it('compresses more than three commits into three dots and "+N"', () => {
    expect(laneDots({ total: 2, commits: commits(2), mergeIndex: 1 })).toEqual({ n: 2, dots: 2, more: 0, slots: 2 });
    expect(laneDots({ total: 7, commits: commits(7), mergeIndex: 1 })).toEqual({ n: 7, dots: 3, more: 4, slots: 4 });
    expect(laneDots({ total: 0, commits: [], mergeIndex: null }).dots).toBe(0);
    expect(laneDots({ total: 0, commits: [], mergeIndex: 3 }).dots).toBe(1);
  });

  it('ends: merged wins, then running/checks, then failed', () => {
    expect(laneEnd({ mergeIndex: 2 }, row('hub/a', 'failed'))).toBe('merged');
    expect(laneEnd({ mergeIndex: null }, row('hub/a', 'checks'))).toBe('running');
    expect(laneEnd({ mergeIndex: null }, row('hub/a', 'failed'))).toBe('failed');
    expect(laneEnd({ mergeIndex: null }, row('hub/a', 'integrated'))).toBe('open');
  });

  it('short failure labels name the failing check', () => {
    expect(failLabel(row('hub/a', 'failed', { kind: 'checks', check: 'backend-tests' }))).toBe('checks failed: backend-tests');
    expect(failLabel(row('hub/a', 'failed', { kind: 'push' }))).toBe('push rejected');
    expect(failLabel(row('hub/a', 'failed', { kind: 'no-changes' }))).toBe('no changes');
  });

  it('picks lanes in row order, skips rows without a lane, and caps them', () => {
    const g = graph([lane('hub/a', 0, 1), lane('hub/b', 1, 2), lane('hub/c', 2, 3)]);
    const rows = [row('hub/c', 'main'), row('hub/x', 'queued'), row('hub/a', 'main'), row('hub/b', 'main')];
    const picked = pickLanes(g, rows, 2);
    expect(picked.lanes.map((p) => p.lane.branch)).toEqual(['hub/c', 'hub/a']);
    expect(picked.hidden).toBe(1);
  });
});

describe('compact lanes (git-graph style)', () => {
  it('assignLanes: lowest free lane in fork order; a lane frees one column after its span ends', () => {
    const g = [
      { from: 300, to: 400, laneIndex: -1 }, { from: 100, to: 200, laneIndex: -1 }, { from: 150, to: 260, laneIndex: -1 },
      { from: 210, to: 290, laneIndex: -1 }, { from: 226, to: 240, laneIndex: -1 },
    ];
    // 100-200 → 0; 150-260 → 1; 210-290 → 2 (lane 0 frees at 226); 226-240 → 0; 300-400 → 0 (free at 266).
    expect(assignLanes(g)).toBe(3);
    expect(g.map((x) => x.laneIndex)).toEqual([0, 0, 1, 2, 0]);
  });

  it('reuses lanes: sequential branches share one lane, overlapping ones stack, and nothing overlaps on a lane', () => {
    const lanes = [lane('hub/a', 0, 1), lane('hub/b', 0, 2), lane('hub/c', 6, 8), lane('hub/d', 9, 11), lane('hub/e', 9, 10)];
    const l = layoutGraph(graph(lanes, 12), lanes.map((x) => row(x.branch, 'main')).reverse());
    expect(l.laneCount).toBeLessThan(lanes.length);
    const byLane = new Map<number, Array<{ from: number; to: number }>>();
    for (const b of l.branches) byLane.set(b.laneIndex, [...(byLane.get(b.laneIndex) ?? []), { from: b.from, to: b.to }]);
    for (const spans of byLane.values()) {
      spans.sort((x, y) => x.from - y.from);
      for (let i = 1; i < spans.length; i += 1) expect(spans[i]!.from).toBeGreaterThanOrEqual(spans[i - 1]!.to + STEP);
    }
    expect(l.branches.find((b) => b.branch === 'hub/c')?.laneIndex).toBe(0); // a and b are long done by then
    expect(l.height).toBe(TOP + ROW * (2 + l.laneCount) + 26);
  });

  it('a running branch keeps its lane to the right edge: later branches take another lane', () => {
    const lanes = [lane('hub/run', 0, null, 0), lane('hub/late', 8, 10)];
    const l = layoutGraph(graph(lanes, 12), [row('hub/late', 'main'), row('hub/run', 'running')]);
    const run = l.branches.find((b) => b.branch === 'hub/run');
    expect(run?.to).toBe(Infinity);
    expect(l.branches.find((b) => b.branch === 'hub/late')?.laneIndex).not.toBe(run?.laneIndex);
  });

  it('labels inline: card id and short title just after the fork curve, above the branch line; full name for the tooltip', () => {
    const r = { ...row('hub/a', 'main'), id: '1a2b3c4d', title: 'A very long card title that will not fit at all' };
    const l = layoutGraph(graph([lane('hub/a', 1, 4, 2)]), [r]);
    const b = l.branches[0]!;
    const chainX = l.nodes.filter((n) => n.kind === 'chain').map((n) => n.x);
    expect(b.label.text).toBe(branchLabel({ branch: 'hub/a' }, r));
    expect(b.label.text).toHaveLength(LABEL_CHARS);
    expect(b.label.text.startsWith('1a2b3c4d A very')).toBe(true);
    expect(b.label.x).toBe(chainX[1]! + STEP + 4); // the fork curve is one column long; the label follows it
    expect(b.paths[0]!.d.endsWith(`${chainX[1]! + STEP},${b.y}`)).toBe(true);
    expect(b.label.y).toBe(b.y - 9);
    expect(b.label.full).toBe('hub/a · A very long card title that will not fit at all');
    expect(b.to).toBeGreaterThanOrEqual(b.label.x + b.label.text.length * 6); // the label counts toward the lane's span
  });
});

describe('layoutGraph', () => {
  it('places a merged lane\'s commits just before its merge node, with fork and merge curves to integration', () => {
    const g = graph([lane('hub/a', 1, 4, 2)]);
    const l = layoutGraph(g, [row('hub/a', 'integrated')]);
    const chainX = flat(l).nodes.filter((n) => n.kind === 'chain').map((n) => n.x);
    const dots = flat(l).nodes.filter((n) => n.kind === 'commit').map((n) => n.x);
    expect(dots).toEqual([chainX[4]! - 2 * STEP, chainX[4]! - STEP]);
    expect(dots[0]).toBeGreaterThan(chainX[1]!);
    const curves = flat(l).paths.filter((p) => p.cls.startsWith('bg-link bg-link--good'));
    expect(curves).toHaveLength(2);
    expect(curves[0]!.d.startsWith(`M${chainX[1]},${intY}`)).toBe(true); // fork leaves integration node 1
    expect(curves[1]!.d.endsWith(`${chainX[4]},${intY}`)).toBe(true); // merge lands on integration node 4
  });

  it('makes room: the gap before a merge node grows with the lane\'s slots', () => {
    const plain = flat(layoutGraph(graph([]), [])).nodes.filter((n) => n.kind === 'chain').map((n) => n.x);
    const wide = flat(layoutGraph(graph([lane('hub/a', 0, 3, 9)]), [row('hub/a', 'main')])).nodes.filter((n) => n.kind === 'chain').map((n) => n.x);
    expect(plain[3]! - plain[2]!).toBe(STEP);
    expect(wide[3]! - wide[2]!).toBe(5 * STEP); // 3 dots + "+6" + the merge curve
  });

  it('compresses a long branch to three dots and a "+N" label', () => {
    const l = layoutGraph(graph([lane('hub/a', 0, 3, 9)]), [row('hub/a', 'main')]);
    expect(flat(l).nodes.filter((n) => n.kind === 'commit')).toHaveLength(3);
    expect(flat(l).texts.find((t) => t.cls === 'bg-more')?.text).toBe('+6');
  });

  it('a failed lane ends in a red ✕ node with a short reason after its commits; no merge curve', () => {
    const r = row('hub/a', 'failed', { kind: 'checks', check: 'frontend-lint' });
    const l = layoutGraph(graph([lane('hub/a', 2, null, 1)]), [r]);
    const chainX = flat(l).nodes.filter((n) => n.kind === 'chain').map((n) => n.x);
    const end = flat(l).nodes.find((n) => n.kind === 'end');
    expect(end).toMatchObject({ cls: 'bg-end bg-end--failed', x: chainX[2]! + 2 * STEP, y: laneY(0) });
    expect(flat(l).texts.find((t) => t.cls === 'bg-reason')?.text).toBe('checks failed: frontend-lint');
    expect(flat(l).paths.some((p) => p.cls.includes('bg-link--good'))).toBe(false);
    expect(chainX[3]! - chainX[2]!).toBeGreaterThanOrEqual(3 * STEP); // room for the dot and the end node
  });

  it('a running lane without commits ends in a dashed running node right after its fork', () => {
    const l = layoutGraph(graph([lane('hub/a', 5, null, 0)]), [row('hub/a', 'running')]);
    const chainX = flat(l).nodes.filter((n) => n.kind === 'chain').map((n) => n.x);
    expect(flat(l).nodes.find((n) => n.kind === 'end')).toMatchObject({ cls: 'bg-end bg-end--running', x: chainX[5]! + STEP });
    expect(l.width).toBeGreaterThan(chainX[5]! + STEP);
  });

  it('a hand-merged lane still curves green into the merge that brought it in, dashed', () => {
    const l = layoutGraph(graph([lane('hub/a', 0, 4, 1, 'other')]), [row('hub/a', 'integrated')]);
    const merge = flat(l).paths.find((p) => p.cls.includes('is-hand'));
    const chainX = flat(l).nodes.filter((n) => n.kind === 'chain').map((n) => n.x);
    expect(merge?.cls).toBe('bg-link bg-link--good is-hand');
    expect(merge?.d.endsWith(`${chainX[4]},${intY}`)).toBe(true);
  });

  it('a lane forked before the window starts at the left edge without a fork curve', () => {
    const l = layoutGraph(graph([lane('hub/a', null, 2, 1)]), [row('hub/a', 'main')]);
    expect(flat(l).paths.filter((p) => p.cls.startsWith('bg-link bg-link--good'))).toHaveLength(1);
  });

  it('main: nodes beside the integration node main moved to, tag and head labels above', () => {
    const l = layoutGraph(graph([]), []);
    const chainX = flat(l).nodes.filter((n) => n.kind === 'chain').map((n) => n.x);
    const main = flat(l).nodes.find((n) => n.kind === 'main');
    expect(main?.x).toBe(chainX[2]! + STEP / 2);
    expect(flat(l).texts.filter((t) => t.cls.startsWith('bg-tag')).map((t) => t.text)).toEqual(['Tag: v1.0.0', 'main']);
    expect(flat(l).paths.some((p) => p.cls === 'bg-link bg-link--main')).toBe(true);
  });

  it('time labels every few integration nodes', () => {
    const l = layoutGraph(graph([], 13), []);
    expect(l.ticks.map((t) => t.at)).toEqual([1000, 1360, 1720]);
  });
});
