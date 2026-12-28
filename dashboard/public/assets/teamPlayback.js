// Team playback (pure): the graph's counts, tokens and who is working at any moment of the window.

const ms = (iso) => Date.parse(iso);

/**
 * State at `t`: per link, flows so far each way; per node, calls started, tokens of calls ended (an open call's
 * tokens land at the window end) and whether a call is in progress. The Reporter is active while any call is.
 */
export function stateAt(pb, t) {
  const links = {};
  for (const f of pb.flows) {
    if (ms(f.at) > t) break;
    const l = (links[f.link] ??= { forward: 0, back: 0 });
    if (f.dir === 'f') l.forward += 1;
    else l.back += 1;
  }
  const nodes = {};
  const toMs = ms(pb.to);
  let tokens = 0;
  let anyActive = false;
  for (const c of pb.calls) {
    const start = ms(c.start);
    if (start > t) continue;
    const end = c.end === null ? toMs : ms(c.end);
    const n = (nodes[c.node] ??= { calls: 0, tokens: 0, active: false });
    n.calls += 1;
    if (t >= end) {
      n.tokens += c.tokens;
      tokens += c.tokens;
    } else {
      n.active = true;
      anyActive = true;
    }
  }
  const reporter = (nodes.reporter ??= { calls: 0, tokens: 0, active: false });
  reporter.active = reporter.active || anyActive;
  return { links, nodes, tokens };
}

/** Flows in (t - span, t], newest first. */
export function recentFlows(pb, t, span) {
  return pb.flows.filter((f) => ms(f.at) > t - span && ms(f.at) <= t).reverse();
}

/** Cumulative tokens at `steps` + 1 evenly spaced points across the window (for the usage line). */
export function usageSeries(pb, steps) {
  const from = ms(pb.from);
  const span = ms(pb.to) - from;
  return Array.from({ length: steps + 1 }, (_, k) => {
    const t = from + (span * k) / steps;
    return { ms: t, tokens: stateAt({ ...pb, flows: [] }, t).tokens };
  });
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const pad = (n) => String(n).padStart(2, '0');

/** Local "14:05"; "Mon 14:05" when the window is longer than a day. */
export function fmtPlayTime(t, hours) {
  const d = new Date(t);
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return hours > 24 ? `${DAYS[d.getDay()]} ${clock}` : clock;
}
