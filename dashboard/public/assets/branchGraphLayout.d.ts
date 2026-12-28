// Types for the browser-side branchGraphLayout.js so the Node test suite typechecks under strict mode.
export interface GLane {
  branch: string; tip: string; forkIndex: number | null; mergeIndex: number | null; mergedVia: 'worker' | 'other' | null;
  commits: Array<{ sha: string; at: number; subject: string }>; total: number;
}
export interface GChain { sha: string; at: number; subject: string; kind: 'card' | 'sync' | 'direct'; branch: string | null; tags: string[] }
export interface GMain { sha: string; at: number; tags: string[]; head: boolean; chainIndex: number | null; beforeIndex: number | null; mergedAt: number | null }
export interface GGraph { chain: GChain[]; main: GMain[]; lanes: GLane[]; truncated: boolean }
export interface GRow { id: string; title: string; branch: string | null; stage: string; failure: { kind: string; check?: string | null; reason?: string } | null }
export interface GNode { x: number; y: number; r: number; cls: string; kind: 'main' | 'chain' | 'commit' | 'end'; data: unknown; lane?: GLane; row?: GRow }
export interface GBranch {
  branch: string; rowId: string | null; title: string; tone: string; laneIndex: number; y: number; from: number; to: number;
  paths: Array<{ d: string; cls: string }>; nodes: GNode[];
  texts: Array<{ x: number; y: number; text: string; cls: string; anchor: string }>;
  label: { x: number; y: number; text: string; full: string };
}
export interface GLayout {
  width: number; height: number; hidden: number;
  paths: Array<{ d: string; cls: string }>;
  nodes: GNode[];
  texts: Array<{ x: number; y: number; text: string; cls: string; anchor: string }>;
  branches: GBranch[];
  laneCount: number;
  ticks: Array<{ x: number; y: number; at: number }>;
  laneY: { main: number; integration: number };
}
export const STEP: number;
export const ROW: number;
export const LABEL_W: number;
export const TOP: number;
export const MAX_DOTS: number;
export const LANE_LIMIT: number;
export const BRANCH_LIMIT: number;
export const LABEL_CHARS: number;
export const CHAR_W: number;
export function branchLabel(lane: Pick<GLane, 'branch'>, row: GRow | null | undefined): string;
export function assignLanes(geoms: Array<{ from: number; to: number; laneIndex: number }>): number;
export const TICK_EVERY: number;
export function failLabel(row: GRow | null | undefined): string;
export function laneDots(lane: Pick<GLane, 'total' | 'commits' | 'mergeIndex'>): { n: number; dots: number; more: number; slots: number };
export function laneEnd(lane: Pick<GLane, 'mergeIndex'>, row: GRow | null | undefined): 'merged' | 'running' | 'failed' | 'open';
export function pickLanes(graph: GGraph, rows: GRow[], limit?: number): { lanes: Array<{ lane: GLane; row: GRow }>; hidden: number };
export function layoutGraph(graph: GGraph, rows: GRow[], opts?: { limit?: number }): GLayout;
