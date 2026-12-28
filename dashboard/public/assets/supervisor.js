// Supervisor banner: the open alerts `hub supervise` recorded (GET /api/supervisor), above the Now strip, and the
// supervisor's own heartbeat (when it last ran), so a supervisor that stopped running is seen too.
import { el } from './dom.js';
import { fmtAgo } from './format.js';

const TITLE = {
  halted: 'Worker halted', serveDown: 'Hub down', stalled: 'Queue stalled', stuckCard: 'Card stuck',
  repeatedFailure: 'Repeated failure', integrationBacklog: 'Integration backlog', servicesDown: 'Database down',
};

/** The banner's "What the supervisor does" note, for the owner (docs/specs/product-hub/supervisor-spec.md). */
export const SUPERVISOR_HELP = [
  'Every 5 minutes the supervisor checks that hub serve, the dashboard, Postgres and Redis answer, and looks for a '
    + 'halted worker, a stalled queue, a stuck card, the same failure on several cards and integration waiting for main.',
  'Each problem shows here and goes to Telegram once, with one "resolved" message when it clears.',
  'Known transient problems are fixed without you: infrastructure failures are retried (at most twice), serve and the '
    + 'database are restarted, and a halt caused only by infrastructure is resumed. Each fix is a card on the board.',
  'With the AI supervisor on, an alert open 20 minutes gets a Claude fix on its own branch. It ships only if it '
    + 'changes hub/ alone, passes every check and never loosens a safety guard; anything else waits as a card for you.',
  'The 08:00 Telegram summary lists the last 24 hours of incidents, with how long each took to detect and to fix.',
];

/** The heartbeat line: `ok` reads quiet, `stale` and `never` say how to start the supervisor. */
export function heartbeatText(data, now) {
  if (!data) return null;
  if (data.heartbeat === 'never' || !data.checkedAt) {
    return 'Supervisor not installed (optional; it watches the hub and restarts it). Install it with: hub setup supervisor';
  }
  const ago = fmtAgo(data.checkedAt, now);
  return data.heartbeat === 'stale'
    ? `Supervisor not running: last check ${ago}. Reinstall it with: hub setup supervisor`
    : `Supervisor checked ${ago}`;
}

/** Draw the banner into `node` (the #supervisor section); hidden only when there is no data. */
export function renderSupervisor(node, data) {
  if (!data) {
    node.hidden = true;
    node.replaceChildren();
    return;
  }
  const alerts = data.alerts ?? [];
  const now = Date.parse(data.generatedAt) || Date.now();
  // Never installed is a choice, not an alarm: only a supervisor that stopped (stale) or open alerts stand out.
  const quiet = alerts.length === 0 && (data.heartbeat === 'ok' || data.heartbeat === 'never' || !data.checkedAt);
  node.hidden = false;
  node.classList.toggle('sup--quiet', quiet);
  node.replaceChildren(...[
    alerts.length > 0 ? el('h2', { class: 'sup__title', id: 'sup-title' },
      `Supervisor: ${alerts.length} open alert${alerts.length === 1 ? '' : 's'}`) : null,
    alerts.length > 0 ? el('ul', { class: 'sup__list' }, ...alerts.map((a) => el('li', { class: 'sup__item' },
      el('span', { class: 'sup__kind' }, TITLE[a.kind] ?? a.kind),
      el('span', { class: 'sup__since' }, ` · since ${fmtAgo(a.since, now)}`),
      el('p', { class: 'sup__text' }, a.text)))) : null,
    el('p', { class: 'sup__checked', id: alerts.length > 0 ? undefined : 'sup-title' }, heartbeatText(data, now)),
    el('details', { class: 'sup__help' },
      el('summary', {}, 'What the supervisor does'),
      ...SUPERVISOR_HELP.map((t) => el('p', {}, t))),
  ].filter(Boolean));
}
