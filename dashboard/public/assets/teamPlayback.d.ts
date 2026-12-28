export interface Playback {
  from: string; to: string; hours: number; truncated: boolean;
  flows: Array<{ link: string; at: string; dir: 'f' | 'b' }>;
  calls: Array<{ node: string; start: string; end: string | null; tokens: number }>;
}
export interface PlayState {
  links: Record<string, { forward: number; back: number }>;
  nodes: Record<string, { calls: number; tokens: number; active: boolean }>;
  tokens: number;
}
export function stateAt(pb: Playback, t: number): PlayState;
export function recentFlows(pb: Playback, t: number, span: number): Playback['flows'];
export function usageSeries(pb: Playback, steps: number): Array<{ ms: number; tokens: number }>;
export function fmtPlayTime(t: number, hours: number): string;
