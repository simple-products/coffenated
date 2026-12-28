export function niceAxis(max: number, count?: number): { max: number; ticks: number[] };
export function niceMinutesAxis(max: number, count?: number): { max: number; ticks: number[] };
export function scaleLinear(d0: number, d1: number, r0: number, r1: number): (v: number) => number;
export function linePath(points: { x: number; y: number | null }[], x: (v: number) => number, y: (v: number) => number): string;
export function fmtMinutes(min: number | null | undefined): string;
export function fmtBucket(t: string, bucket: string): string;
export function pctText(part: number, whole: number): string;
export const PHASE_LABELS: Record<string, string>;
export function fmtAxisMinutes(min: number): string;
