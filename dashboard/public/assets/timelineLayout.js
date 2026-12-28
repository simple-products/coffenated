// Pure geometry for the Timeline tab: time → x, packing overlapping jobs into sub-rows, axis ticks. No DOM.

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const HOUR = 3_600_000;
const pad = (n) => String(n).padStart(2, '0');

/** ms → x on [x0, x1] for the window [fromMs, toMs]; times outside the window clamp to its edges. */
export function timeScale(fromMs, toMs, x0, x1) {
  const span = Math.max(1, toMs - fromMs);
  return (t) => x0 + ((Math.min(Math.max(t, fromMs), toMs) - fromMs) / span) * (x1 - x0);
}

/**
 * Jobs of one lane → sub-rows, greedily: each job goes in the first row whose last job has ended.
 * Adds startMs, endMs (window end while running; never before startMs), running and clippedStart.
 */
export function packLane(jobs, fromMs, toMs) {
  const items = jobs.map((j) => {
    const startMs = Date.parse(j.startedAt);
    const running = j.finishedAt === null;
    const endMs = Math.max(startMs, running ? toMs : Date.parse(j.finishedAt));
    return { ...j, startMs, endMs, running, clippedStart: startMs < fromMs };
  }).sort((a, b) => a.startMs - b.startMs);
  const rows = [];
  for (const item of items) {
    const row = rows.find((r) => r[r.length - 1].endMs <= item.startMs);
    if (row) row.push(item);
    else rows.push([item]);
  }
  return rows;
}

/** Local-time ticks: hourly up to 6 h, every 3 h ("15:00") up to a day, every midnight ("Mon 2") beyond. */
export function axisTicks(fromMs, toMs, hours) {
  const ticks = [];
  const t = new Date(fromMs);
  t.setMinutes(0, 0, 0);
  if (hours <= 24) {
    const step = hours <= 6 ? 1 : 3;
    while (t.getHours() % step !== 0 || t.getTime() < fromMs) t.setTime(t.getTime() + HOUR);
    for (; t.getTime() <= toMs; t.setTime(t.getTime() + step * HOUR)) {
      ticks.push({ ms: t.getTime(), label: `${pad(t.getHours())}:00` });
    }
    return ticks;
  }
  t.setHours(0);
  if (t.getTime() < fromMs) t.setDate(t.getDate() + 1);
  for (; t.getTime() <= toMs; t.setDate(t.getDate() + 1)) {
    ticks.push({ ms: t.getTime(), label: `${DAYS[t.getDay()]} ${t.getDate()}` });
  }
  return ticks;
}

/** "2 Nov 14:05" in local time, for tooltips and the table view. */
export function fmtClock(ms) {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Whether a Now poll should also redraw the Timeline: while a run or a Claude task is running (bars grow), and once
 * more when the last one ends. Cards that only wait change nothing on the timeline.
 */
export function timelineRefresh(wasLive, now) {
  const live = Boolean(now) && now.running.length + now.tasks.length > 0;
  return { live, refresh: live || wasLive };
}
