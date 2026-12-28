// Home: every project at a glance (what waits for the owner first), then this device's notifications and the paired
// devices. The app opens here.
import { getJson, postJson } from './api.js';
import { el, emptyState } from './dom.js';
import { fmtAgo, fmtTokens } from './format.js';
import { pushState, sendTest, turnOff, turnOn } from './push.js';

/** Kept across re-renders: a pairing code just made, the last message per card, busy flags. */
const ui = { pairing: null, message: { push: null, devices: null }, busy: false };
let last = null;
const redraw = () => { if (last) renderHome(last.panel, last.data, last.opts); };

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pct = (u) => `${Math.round(u * 100)}%`;

function attentionLine(a) {
  const parts = [];
  if (a.waiting) parts.push(plural(a.waiting, 'card waiting for you', 'cards waiting for you'));
  if (a.failed) parts.push(plural(a.failed, 'card failed', 'cards failed') + ' in 24 h');
  if (a.proposals) parts.push(plural(a.proposals, 'conventions proposal'));
  return parts.length
    ? el('p', { class: 'home__attention home__attention--needs', role: 'status' }, parts.join(' · '))
    : el('p', { class: 'home__attention', role: 'status' }, 'Nothing waits for you.');
}

function stat(value, label, tone) {
  return el('div', { class: `home__stat${tone ? ` home__stat--${tone}` : ''}` },
    el('span', { class: 'home__stat-value' }, String(value)), el('span', { class: 'home__stat-label' }, label));
}

function projectCard(p, now, open) {
  const go = (tab, label, primary = false) => el('button', { type: 'button', class: `btn${primary ? ' btn--primary' : ''}`, on: { click: () => open(p.id, tab) } }, label);
  const actions = [];
  if (p.waitingForOwner) actions.push(go('approvals', `Decide (${p.waitingForOwner})`, true));
  if (p.proposals) actions.push(go('projects', 'Review conventions'));
  actions.push(go('overview', 'Open project', !p.waitingForOwner));
  const share = Math.min(1, p.share7d);
  const fair = Math.min(1, p.fairShare);
  return el('article', { class: `card home__project${p.waitingForOwner + p.failed24h + p.proposals ? ' home__project--needs' : ''}`, 'aria-labelledby': `home-${p.id}` },
    el('header', { class: 'home__project-head' },
      el('h3', { class: 'home__project-name', id: `home-${p.id}` },
        el('a', { href: '#overview', on: { click: (e) => { e.preventDefault(); open(p.id, 'overview'); } } }, p.name === p.id ? p.id : p.name)),
      el('span', { class: `home__prio home__prio--${p.priority}`, title: `Priority ${p.priority}` }, p.priority),
      p.capped ? el('span', { class: 'badge badge--stale', title: 'Reached its daily token cap' }, 'Capped') : null),
    el('div', { class: 'home__stats' },
      stat(p.waitingForOwner, 'waiting for you', p.waitingForOwner ? 'warn' : null),
      stat(p.running, 'running'),
      stat(p.approved, 'queued'),
      stat(p.failed24h, 'failed 24 h', p.failed24h ? 'bad' : null),
      stat(p.done24h, 'done 24 h')),
    el('p', { class: 'home__meta' },
      p.waitingSince ? `Oldest waiting ${fmtAgo(p.waitingSince, now)} · ` : '',
      p.lastReviewAt ? `Reviewed ${fmtAgo(p.lastReviewAt, now)}` : 'Not reviewed yet'),
    el('div', { class: 'home__share', title: `7-day token share ${pct(p.share7d)}; its priority's fair share ${pct(p.fairShare)}` },
      el('span', { class: 'home__share-label' }, `${fmtTokens(p.spent24h)} tokens today · ${pct(p.share7d)} of 7 days (fair ${pct(p.fairShare)})`),
      el('span', { class: 'home__bar', role: 'img', 'aria-label': `Share ${pct(p.share7d)} against fair ${pct(p.fairShare)}` },
        el('span', { class: 'home__bar-fill', style: `width:${(share * 100).toFixed(1)}%` }),
        el('span', { class: 'home__bar-fair', style: `left:${(fair * 100).toFixed(1)}%` }))),
    el('div', { class: 'home__actions' }, ...actions));
}

/** The hub as a whole: is work running at all, how many cards run side by side, shared by which projects. */
function hubCard(hub, active, open) {
  if (!hub) return null;
  const lines = [];
  if (!hub.scheduler) {
    lines.push(el('p', { class: 'notice', role: 'status' }, 'The scheduler is not running, so no work starts. Approved cards wait. Start ',
      el('code', {}, 'hub serve'), ' on the PC.'));
  }
  if (hub.pausedUntil) {
    lines.push(el('p', { class: 'notice' }, `Paused for the subscription limit until ${new Date(hub.pausedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`));
  }
  const slots = hub.workerSlots + hub.nodeSlots;
  const where = hub.nodesOnline ? ` (${hub.workerSlots} on this PC, ${hub.nodeSlots} on ${plural(hub.nodesOnline, 'node')})` : ' on this PC';
  lines.push(el('p', {}, `${plural(active.length, 'project')} ${active.length === 1 ? 'uses' : 'share'} ${plural(slots, 'worker slot')}${where}: up to ${plural(slots, 'card')} at the same time, given out by priority.`));
  lines.push(el('p', { class: 'home__hub-now' }, hub.running + hub.queued
    ? `Now: ${hub.running} running · ${hub.queued} queued · across ${plural(hub.busyProjects, 'project')}`
    : 'Now: nothing running or queued.'));
  if (active.length > 1 && slots === 1) {
    lines.push(el('p', { class: 'muted' }, 'With one slot, projects take turns. To run cards side by side, raise ', el('code', {}, 'workerSlots'),
      ' (up to 4) in the hub config or add a worker node.'));
  }
  if (active.length <= 1) {
    lines.push(el('p', { class: 'muted' }, 'Only one project so far. Add more from their git URLs on the Projects tab.'));
  }
  return el('section', { class: 'card home__hub', 'aria-labelledby': 'home-hub' },
    el('h2', { class: 'card__title', id: 'home-hub' }, 'Hub',
      el('span', { class: `badge ${hub.scheduler && !hub.pausedUntil ? 'badge--ok' : 'badge--stale'}` }, hub.scheduler ? (hub.pausedUntil ? 'Paused' : 'Running') : 'Stopped')),
    ...lines,
    active.length <= 1 && active[0]
      ? el('div', { class: 'home__actions' }, el('button', { type: 'button', class: 'btn', on: { click: () => open(active[0].id, 'projects') } }, 'Add a project'))
      : null);
}

/** Off macOS, until the config says "sandbox": "none", every worker card fails at its checks. */
function sandboxNotice(hub) {
  if (!hub?.sandboxNeeded) return null;
  return el('p', { class: 'notice', role: 'status' }, 'Before work can run on this PC: set ', el('code', {}, '"sandbox": "none"'),
    ' in ', el('code', {}, 'config/hub.config.json'), ' and restart ', el('code', {}, 'hub serve'),
    '. The macOS sandbox does not exist here, so tests and commands the agents run will run as you, without one. Only add repositories you trust.');
}

/** A fresh install: no project with a repository yet. Say what the hub is for and how to start. */
function welcomeCard(hub) {
  const step = (title, text) => el('li', {}, el('strong', {}, title), ' ', text);
  return el('section', { class: 'card home__welcome', 'aria-labelledby': 'home-welcome' },
    el('h2', { class: 'card__title', id: 'home-welcome' }, 'Welcome to Development Hub'),
    el('p', {}, 'Agents review your repositories and do the tasks you approve, each on its own branch. Nothing reaches your main branch unless you merge it.'),
    sandboxNotice(hub),
    el('ol', { class: 'home__steps' },
      step('Add a project.', 'Paste a git URL you can push to. The hub studies the repository and proposes its modules, checks and conventions; approve them.'),
      step('Add a task.', 'Open the project, go to Work, and describe what should be done.'),
      step('See the result.', 'The card shows what you need to do next. When it is done, open See the result for the summary, the diff and the full log.')),
    el('div', { class: 'home__actions' },
      el('button', { type: 'button', class: 'btn btn--primary', on: { click: () => { location.hash = '#projects'; } } }, 'Add a project')));
}

function message(m) {
  return m ? el('p', { class: m.ok ? 'work__ok' : 'notice', role: 'status' }, m.text) : null;
}

async function act(key, fn) {
  if (ui.busy) return;
  ui.busy = true;
  redraw();
  try {
    ui.message[key] = await fn();
  } catch (err) {
    ui.message[key] = { ok: false, text: err.message };
  } finally {
    ui.busy = false;
    last?.opts.onChanged();
  }
}

function pushCard(state) {
  const body = [];
  if (state.status === 'unsupported') {
    body.push(el('p', { class: 'muted' }, state.reason));
  } else if (state.status === 'denied') {
    body.push(el('p', { class: 'muted' }, 'Notifications are blocked for this site. Allow them in the browser settings, then reload.'));
  } else if (state.status === 'off') {
    body.push(el('p', { class: 'muted' }, 'Get a notification when a card waits for your decision, a card fails, conventions wait for review, or the hub pauses.'),
      el('div', { class: 'home__actions' }, el('button', { type: 'button', class: 'btn btn--primary', ...(ui.busy ? { 'aria-disabled': 'true' } : {}), on: { click: () => act('push', turnOn) } }, 'Turn on notifications')));
  } else {
    body.push(el('p', {}, 'On for this device.'),
      el('div', { class: 'home__actions' },
        el('button', { type: 'button', class: 'btn', on: { click: () => act('push', sendTest) } }, 'Send a test'),
        el('button', { type: 'button', class: 'btn', on: { click: () => act('push', turnOff) } }, 'Turn off')));
  }
  return el('section', { class: 'card home__panel', 'aria-labelledby': 'home-push' },
    el('h2', { class: 'card__title', id: 'home-push' }, 'Notifications'), ...body, message(ui.message.push));
}

async function makePairing() {
  const r = await postJson('/api/devices/pair');
  if (!r.ok) return { ok: false, text: r.body?.message ?? `Could not make a code (${r.status}).` };
  ui.pairing = r.body;
  return null;
}

async function revoke(d) {
  const r = await postJson(`/api/devices/${encodeURIComponent(d.id)}/revoke`);
  return r.ok ? { ok: true, text: `${d.name} is signed out.` } : { ok: false, text: `Could not revoke (${r.status}).` };
}

function devicesCard(dev, now) {
  if (!dev) return null;
  const notified = new Set((dev.push ?? []).map((s) => s.deviceId));
  const rows = dev.devices.map((d) => el('li', { class: 'home__device' },
    el('span', { class: 'home__device-name' }, d.name, d.id === dev.current ? ' (this device)' : ''),
    el('span', { class: 'muted' }, `seen ${d.lastSeenAt ? fmtAgo(d.lastSeenAt, now) : 'never'} · notifications ${notified.has(d.id) ? 'on' : 'off'}`),
    el('button', { type: 'button', class: 'btn', on: { click: () => act('devices', () => revoke(d)) } }, 'Revoke')));
  const pairing = ui.pairing && Date.parse(ui.pairing.expiresAt) > now
    ? el('div', { class: 'home__pairing', role: 'status' },
      el('p', {}, 'On the phone, open this address (or open it and type the code):'),
      el('p', {}, el('a', { href: ui.pairing.url, class: 'home__pair-url', rel: 'noreferrer' }, ui.pairing.url)),
      el('p', { class: 'home__pair-code' }, ui.pairing.code),
      el('p', { class: 'muted' }, `Works once, until ${new Date(ui.pairing.expiresAt).toLocaleTimeString()}. Then add it to the home screen to install the app.`))
    : null;
  let pairArea = null;
  if (dev.local && dev.remoteOrigin) {
    pairArea = el('div', { class: 'home__actions' },
      el('button', { type: 'button', class: 'btn btn--primary', on: { click: () => act('devices', makePairing) } }, 'Pair a device'));
  } else if (dev.local) {
    pairArea = el('p', { class: 'muted' }, 'To use the app on your phone, serve this dashboard over a private HTTPS address (for example ',
      el('code', {}, 'tailscale serve'), ') and set ', el('code', {}, 'dashboard.remoteOrigin'), ' in the hub config. See docs/app.md.');
  }
  return el('section', { class: 'card home__panel', 'aria-labelledby': 'home-devices' },
    el('h2', { class: 'card__title', id: 'home-devices' }, 'Devices'),
    dev.remoteOrigin ? el('p', { class: 'muted' }, 'App address for paired devices: ', el('code', {}, dev.remoteOrigin)) : null,
    rows.length ? el('ul', { class: 'home__devices' }, ...rows) : el('p', { class: 'muted' }, 'No paired devices.'),
    pairArea, pairing, message(ui.message.devices));
}

export async function fetchHome() {
  const [home, devices, push] = await Promise.all([getJson('/api/home'), getJson('/api/devices'), pushState()]);
  return { home, devices, push };
}

/** opts.open(projectId, tab) switches project and tab; opts.onChanged refetches. */
export function renderHome(panel, data, opts) {
  last = { panel, data, opts };
  const now = Date.parse(data.home?.generatedAt) || Date.now();
  if (!data.home) {
    panel.replaceChildren(el('section', { class: 'card' }, emptyState('The all-projects view is not available from this dashboard.')));
    return;
  }
  // Active: switched on and with a repository. A fresh install's placeholder project has none and is not listed.
  const active = data.home.projects.filter((p) => p.enabled && p.hasRepository !== false);
  const paused = data.home.projects.filter((p) => !p.enabled && p.hasRepository !== false);
  const plan = data.home.plan.length
    ? `Subscription ${data.home.plan.map((w) => `${w.window.replace('_', ' ')} ${pct(w.utilization)}`).join(' · ')}${data.home.pressure ? ' · under pressure: only P0 and P1 start new work' : ''}`
    : '';
  panel.replaceChildren(...[
    el('section', { class: 'home__top' }, attentionLine(data.home.attention), plan ? el('p', { class: 'muted home__plan' }, plan) : null),
    ...(active.length || paused.length
      ? [sandboxNotice(data.home.hub), hubCard(data.home.hub, active, opts.open),
        active.length
          ? el('div', { class: 'home__grid' }, ...active.map((p) => projectCard(p, now, opts.open)))
          : el('section', { class: 'card' }, emptyState('No active projects. Add one on the Projects tab.'))]
      : [welcomeCard(data.home.hub)]),
    paused.length ? el('p', { class: 'muted home__paused' }, `Not running: ${paused.map((p) => p.id).join(', ')}`) : null,
    el('div', { class: 'home__grid home__grid--settings' }, pushCard(data.push), devicesCard(data.devices, now)),
  ].filter(Boolean));
}
