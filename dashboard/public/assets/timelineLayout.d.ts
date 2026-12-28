export interface PackedJob { id: string; startedAt: string; finishedAt: string | null; startMs: number; endMs: number; running: boolean; clippedStart: boolean }
export function timeScale(fromMs: number, toMs: number, x0: number, x1: number): (t: number) => number;
export function packLane<T extends { id: string; startedAt: string; finishedAt: string | null }>(jobs: T[], fromMs: number, toMs: number): Array<Array<T & PackedJob>>;
export function axisTicks(fromMs: number, toMs: number, hours: number): Array<{ ms: number; label: string }>;
export function fmtClock(ms: number): string;
export function timelineRefresh(wasLive: boolean, now: { running: unknown[]; tasks: unknown[] } | null): { live: boolean; refresh: boolean };
