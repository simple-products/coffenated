// Pure helpers for the Productivity tab: axis ticks, scales, line paths, number text. No DOM.

/** A "nice" axis maximum and evenly spaced ticks from 0 for a data maximum (at least `count` steps). */
export function niceAxis(max, count = 4) {
  if (!Number.isFinite(max) || max <= 0) return { max: 1, ticks: [0, 1] };
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const top = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return { max: top, ticks };
}

/** Like niceAxis, but with steps that read well as minutes and hours (15 min, 30 min, 1 h, 2 h ...). */
export function niceMinutesAxis(max, count = 4) {
  if (!Number.isFinite(max) || max <= 0) return { max: 1, ticks: [0, 1] };
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 180, 240, 360, 720, 1440, 2880];
  const step = steps.find((s) => s * count >= max) ?? steps[steps.length - 1];
  const top = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(v);
  return { max: top, ticks };
}

/** Linear scale from a numeric domain to a pixel range. */
export function scaleLinear(d0, d1, r0, r1) {
  const span = d1 - d0 || 1;
  return (v) => r0 + ((v - d0) / span) * (r1 - r0);
}

/** SVG path through points; gaps (null y) break the line. */
export function linePath(points, x, y) {
  let d = '';
  let pen = false;
  for (const p of points) {
    if (p.y === null || p.y === undefined) { pen = false; continue; }
    d += `${pen ? 'L' : 'M'}${x(p.x).toFixed(1)},${y(p.y).toFixed(1)}`;
    pen = true;
  }
  return d;
}

/** Minutes as text: "45 s", "12 min", "1.4 h". */
export function fmtMinutes(min) {
  if (min === null || min === undefined || !Number.isFinite(min)) return '—';
  if (min < 1) return `${Math.round(min * 60)} s`;
  if (min < 90) return `${min < 10 ? Math.round(min * 10) / 10 : Math.round(min)} min`;
  return `${Math.round((min / 60) * 10) / 10} h`;
}

/** Axis tick text for minutes: whole minutes below an hour, hours from 60 ("30 min", "1 h", "1.5 h"). */
export function fmtAxisMinutes(min) {
  if (min === 0) return '0';
  if (min < 60) return `${Math.round(min * 10) / 10} min`;
  return `${Math.round((min / 60) * 10) / 10} h`;
}

/** Bucket label for display: "14:00", "Dec 3", "week of Nov 30". */
export function fmtBucket(t, bucket) {
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  if (bucket === 'hour') return `${t.slice(11, 13)}:00`;
  const m = month[Number(t.slice(5, 7)) - 1] ?? t.slice(5, 7);
  const day = `${m} ${Number(t.slice(8, 10))}`;
  return bucket === 'week' ? `week of ${day}` : day;
}

/** Share of `part` in `whole` as "37%", or "—". */
export function pctText(part, whole) {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : '—';
}

export const PHASE_LABELS = {
  queued: 'Waiting after approval', setup: 'Setup (worktree, dependencies)', agent: 'Agent', checks: 'Checks',
  rerun: 'Test rerun', migration: 'Migration', push: 'Push', integration: 'Integration',
};
