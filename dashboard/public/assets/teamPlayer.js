// Team tab playback: replays the window on the graph. A play/pause button, a time slider and a speed choice drive
// a playhead; the graph is repainted in place (counts, line widths, who is working) and a token-usage line and the
// latest five events follow the playhead. Off by default; "Live view" returns to the live graph.
import { getJson } from './api.js';
import { el, svg } from './dom.js';
import { fmtTokens } from './format.js';
import { fmtPlayTime, recentFlows, stateAt, usageSeries } from './teamPlayback.js';

export const SPEEDS = [{ s: 30, label: '30 s' }, { s: 60, label: '1 min' }, { s: 180, label: '3 min' }];
const PAINT_MS = 100;    // repaint at most 10 times a second
const SLIDER_MAX = 1000;
const USAGE_STEPS = 120;
const FLOW_WORDS = { runs: ['review started', ''], messages: ['message', 'reply'], cards: ['card raised', ''], decisions: ['decision', ''], tasks: ['task handed out', 'proposal filed'] };

/** Playback state, kept across the tab's refreshes. */
const play = { on: false, hours: null, pb: null, t: 0, playing: false, speed: 60, raf: 0, lastFrame: 0, lastPaint: 0, data: null, hooks: null };
/** Elements of the current bar (recreated on each render). */
let refs = null;

const ms = (iso) => Date.parse(iso);
const span = () => ms(play.pb.to) - ms(play.pb.from);

/** The graph as it stood at the playhead, or null when playback is off for this window. */
export function playerView(data) {
  if (!play.on || !play.pb || play.hours !== data.hours) return null;
  const s = stateAt(play.pb, play.t);
  const pulse = new Set(recentFlows(play.pb, play.t, span() / 40).map((f) => f.link));
  return {
    pulse,
    view: {
      ...data,
      nodes: data.nodes.map((n) => {
        const p = s.nodes[n.id];
        // What waits is a fact about now, not about the playhead.
        return { ...n, calls: p?.calls ?? 0, tokens: p?.tokens ?? 0, failures: 0, active: p?.active ?? false, waiting: null };
      }),
      links: data.links.map((l) => ({ ...l, forward: s.links[l.id]?.forward ?? 0, back: s.links[l.id]?.back ?? 0 })),
    },
  };
}

export function stopPlayer() {
  cancelAnimationFrame(play.raf);
  Object.assign(play, { on: false, playing: false, pb: null, raf: 0 });
}

function frame(now) {
  play.raf = 0;
  if (!play.on || !play.playing) return;
  const dt = play.lastFrame ? now - play.lastFrame : 0;
  play.lastFrame = now;
  play.t = Math.min(ms(play.pb.to), play.t + (span() * dt) / (play.speed * 1000));
  if (play.t >= ms(play.pb.to)) play.playing = false;
  if (now - play.lastPaint >= PAINT_MS || !play.playing) {
    play.lastPaint = now;
    update();
  }
  if (play.playing) play.raf = requestAnimationFrame(frame);
}

function setPlaying(on) {
  play.playing = on;
  play.lastFrame = 0;
  if (on && play.t >= ms(play.pb.to)) play.t = ms(play.pb.from); // play again from the start
  cancelAnimationFrame(play.raf);
  play.raf = on ? requestAnimationFrame(frame) : 0;
  update();
}

function flowText(f, data) {
  const link = data.links.find((l) => l.id === f.link);
  const label = (id) => data.nodes.find((n) => n.id === id)?.label ?? id;
  if (!link) return null;
  const [from, to] = f.dir === 'f' ? [link.source, link.target] : [link.target, link.source];
  const word = FLOW_WORDS[link.kind]?.[f.dir === 'f' ? 0 : 1] || link.kind;
  return `${label(from)} → ${label(to)}: ${word}`;
}

/** Repaint the graph and the bar for the playhead. */
function update() {
  if (!play.on || !refs || !play.pb) return;
  play.hooks?.repaint();
  const { from, to } = play.pb;
  const label = fmtPlayTime(play.t, play.hours);
  const s = stateAt(play.pb, play.t);
  const total = stateAt(play.pb, ms(to)).tokens;
  refs.slider.value = String(Math.round(((play.t - ms(from)) / span()) * SLIDER_MAX));
  refs.slider.setAttribute('aria-valuetext', label);
  refs.time.textContent = label;
  refs.toggle.textContent = play.playing ? 'Pause' : (play.t >= ms(to) ? 'Play again' : 'Play');
  refs.toggle.setAttribute('aria-pressed', String(play.playing));
  refs.usage.textContent = `Tokens used by ${label}: ${fmtTokens(s.tokens)} of ${fmtTokens(total)}`;
  refs.head.setAttribute('x1', String(((play.t - ms(from)) / span()) * 1000));
  refs.head.setAttribute('x2', refs.head.getAttribute('x1'));
  const recent = play.pb.flows.filter((f) => ms(f.at) <= play.t).slice(-5).reverse();
  const key = recent.map((f) => `${f.link}${f.at}${f.dir}`).join('|');
  if (refs.tickerKey !== key) {
    refs.tickerKey = key;
    refs.ticker.replaceChildren(...(recent.length
      ? recent.map((f) => el('li', {}, el('span', { class: 'tm-tick__at' }, fmtPlayTime(ms(f.at), play.hours)), ' ', flowText(f, play.data) ?? ''))
      : [el('li', { class: 'tm-tick__none' }, 'Nothing has happened yet at this point.')]));
  }
}

function usageLine(pb) {
  const pts = usageSeries(pb, USAGE_STEPS);
  const max = Math.max(1, pts[pts.length - 1]?.tokens ?? 0);
  const x = (p) => ((p.ms - ms(pb.from)) / (ms(pb.to) - ms(pb.from))) * 1000;
  const y = (p) => 46 - (p.tokens / max) * 42;
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p).toFixed(1)},${y(p).toFixed(1)}`).join(' ');
  const head = svg('line', { x1: 0, x2: 0, y1: 0, y2: 48, class: 'tm-usage__head' });
  const chart = svg('svg', { viewBox: '0 0 1000 48', preserveAspectRatio: 'none', class: 'tm-usage__svg', 'aria-hidden': 'true' },
    svg('path', { d: `${line} L1000,48 L0,48 Z`, class: 'tm-usage__area' }),
    svg('path', { d: line, class: 'tm-usage__line' }), head);
  return { chart, head };
}

async function start(data) {
  const hours = data.hours;
  play.hooks?.setBusy(true);
  try {
    const pb = await getJson(`/api/team/playback?hours=${encodeURIComponent(hours)}`);
    Object.assign(play, { on: true, hours, pb, t: ms(pb.from), playing: true, lastFrame: 0, lastPaint: 0 });
    play.hooks?.rerender('team-play-toggle');
    setPlaying(true);
  } catch {
    play.hooks?.setBusy(false, "Couldn't load the playback. Try again.");
  }
}

/**
 * The playback bar for `data`. hooks: repaint() redraws the graph in place from playerView; rerender(focusKey)
 * re-renders the tab; setBusy(on, error?) shows loading or an error on the start button.
 */
export function playerBar(data, hooks) {
  if (play.on && play.hours !== data.hours) stopPlayer();
  play.data = data;
  play.hooks = hooks;
  if (!play.on) {
    refs = null;
    return el('div', { class: 'tm-play' },
      el('button', { type: 'button', class: 'btn btn--primary', 'data-key': 'team-play-start', on: { click: () => start(data) } }, 'Play back'),
      el('p', { class: 'tm-play__note' }, 'Replay this window on the graph: messages, tasks and token use build up as they happened.'),
      el('p', { class: 'tm-play__error', role: 'alert', 'data-play-error': '' }));
  }
  const usage = usageLine(play.pb);
  refs = {
    toggle: el('button', { type: 'button', class: 'btn btn--primary tm-play__toggle', 'data-key': 'team-play-toggle', on: { click: () => setPlaying(!play.playing) } }, 'Pause'),
    slider: el('input', {
      type: 'range', min: 0, max: SLIDER_MAX, step: 1, value: 0, class: 'tm-play__slider', 'data-key': 'team-play-slider', 'aria-label': 'Playback time',
      on: { input: (e) => { play.t = ms(play.pb.from) + (Number(e.target.value) / SLIDER_MAX) * span(); update(); } },
    }),
    time: el('span', { class: 'tm-play__time', 'aria-hidden': 'true' }),
    usage: el('p', { class: 'tm-usage__text' }),
    head: usage.head,
    ticker: el('ol', { class: 'tm-ticker', 'aria-label': 'Latest events at the playhead' }),
    tickerKey: null,
  };
  const speed = el('select', {
    class: 'tm-play__speed', 'data-key': 'team-play-speed', 'aria-label': 'Playback length',
    on: { change: (e) => { play.speed = Number(e.target.value); } },
  }, SPEEDS.map((o) => el('option', { value: o.s, selected: o.s === play.speed }, `Whole window in ${o.label}`)));
  const bar = el('div', { class: 'tm-play is-on', role: 'group', 'aria-label': 'Playback' },
    el('div', { class: 'tm-play__row' }, refs.toggle, refs.slider, refs.time, speed,
      el('button', { type: 'button', class: 'btn btn--plain', 'data-key': 'team-play-stop', on: { click: () => { stopPlayer(); hooks.rerender('team-play-start'); } } }, 'Live view')),
    el('div', { class: 'tm-usage' }, usage.chart,
      el('p', { class: 'tm-usage__axis', 'aria-hidden': 'true' },
        el('span', {}, fmtPlayTime(ms(play.pb.from), play.hours)), el('span', {}, 'now')),
      refs.usage),
    play.pb.truncated ? el('p', { class: 'tm-play__note' }, 'Only the first 5,000 messages of this window are replayed.') : null,
    refs.ticker);
  queueMicrotask(update);
  return bar;
}
