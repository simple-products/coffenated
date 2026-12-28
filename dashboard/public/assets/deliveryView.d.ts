// Types for the browser-side deliveryView.js so the Node test suite typechecks under strict mode.
export const PERIODS: Array<{ key: string; label: string }>;
export const PERIOD_WORDS: Record<string, string>;
export function fmtSpan(ms: number | null): string;
export function linesText(added: number, removed: number): string;
export function plural(n: number, word: string): string;
export function aheadText(ahead: { commits: number | null; oldestAt: string | null }, nowMs: number): string;
export function funnelSteps(f: { approved: number; done: number; integrated: number; onMain: number }):
  Array<{ key: string; label: string; count: number; pct: number | null }>;
