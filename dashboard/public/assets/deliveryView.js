// Pure helpers for the Delivery tab (no DOM), tested from the Node suite.

/** Period switch, in display order; the server's default is 7d. */
export const PERIODS = [
  { key: 'today', label: 'Today' },
  { key: '7d', label: '7 days' },
  { key: '30d', label: '30 days' },
  { key: 'all', label: 'All' },
];

export const PERIOD_WORDS = { today: 'today', '7d': 'in the last 7 days', '30d': 'in the last 30 days', all: 'so far' };

/** Ages and lead times: "45 min", "5 h 10 min", "3 d 4 h"; null or negative → "—". */
export function fmtSpan(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ${min % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

/** "+1,204 / −310 lines". */
export function linesText(added, removed) {
  const f = (n) => n.toLocaleString('en-US');
  return `+${f(added)} / −${f(removed)} lines`;
}

export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "3 commits ahead, oldest 2 d 4 h" / "main is up to date" / "unknown". */
export function aheadText(ahead, nowMs) {
  if (ahead.commits === null) return 'unknown (git unavailable)';
  if (ahead.commits === 0) return 'main is up to date';
  const at = ahead.oldestAt ? Date.parse(ahead.oldestAt) : NaN;
  return `${plural(ahead.commits, 'commit')} ahead${Number.isFinite(at) ? `, oldest ${fmtSpan(nowMs - at)}` : ''}`;
}

/** Funnel steps with each step's share of the first. */
export function funnelSteps(f) {
  const steps = [
    { key: 'approved', label: 'Approved', count: f.approved },
    { key: 'done', label: 'Done', count: f.done },
    { key: 'integrated', label: 'Integrated', count: f.integrated },
    { key: 'onMain', label: 'On main', count: f.onMain },
  ];
  return steps.map((s) => ({ ...s, pct: f.approved > 0 ? Math.round((s.count / f.approved) * 100) : null }));
}
