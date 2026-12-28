// Work tab (id "approvals"): start a review or add a task, then open cards with Approve (two-step) / Reject
// and a checkbox each for "Approve selected" / "Reject selected", then queued, in-progress and history lists. Writes carry X-Hub-Action; the server checks Host and Origin.
import { postJson } from './api.js';
import { workControls } from './work.js';
import { resultPanel } from './cardResult.js';
import { bandBadge, el, emptyState, severityBadge, webBadge } from './dom.js';
import {
  approvedWaitingLabel, bulkApproveSummary, bulkResultMessage, decisionMessage, fmtAgo, autoQueue, integrationText, upNext,
  waitingHref, waitingReason, waitsForText,
} from './format.js';

export const APPROVE_WARNING = 'A worker will start now and push a hub/* branch to origin.';
export const CLAUDE_TASK_WARNING = 'Claude picks this up in its session and works on a local branch; you see its progress under Now.';
export const RELEASE_WARNING = 'A release run will start now: it pushes a hub/<card-id>-release-v<x>-<y>-<z> branch and the vX.Y.Z tag to origin. main is never pushed.';

const ROLE_LABELS = { fixer: 'Fixer', tester: 'Tester', documenter: 'Documenter', 'release-manager': 'Release manager', researcher: 'Researcher (web)' };
const STATUS_META = {
  queued: { band: 'muted', icon: '…', label: 'Waiting for a free slot' },
  approved: { band: 'muted', icon: '…', label: 'Approved · waiting for the worker' },
  running: { band: 'muted', icon: '▶', label: 'Worker running' },
  done: { band: 'good', icon: '✓', label: 'Done' },
  failed: { band: 'critical', icon: '✕', label: 'Failed' },
  rejected: { band: 'none', icon: '–', label: 'Rejected' },
  obsolete: { band: 'none', icon: '–', label: 'Resolved before a decision' },
};

/**
 * UI state that survives the 60 s refresh: which card asks to confirm, which are in flight, inline errors,
 * the ticked cards, and the bulk bar (confirming, or the decision being worked through).
 */
const ui = { confirming: null, busy: new Set(), errors: new Map(), selected: new Set(), bulk: null };
/** Open cards of the last render, in display order: the bulk bar reads titles and runners from here. */
let openCards = [];
let hooks = { onChanged: () => {} };
/** One persistent live region: a region re-created with its text already set is often not announced. */
let noticeNode = null;
let panelNode = null;

function setNotice(text) {
  if (noticeNode && noticeNode.textContent !== text) noticeNode.textContent = text;
}

const cardNode = (id) => panelNode?.querySelector(`[data-card="${CSS.escape(id)}"]`) ?? null;

const AUTO_APPROVED = { band: 'muted', icon: '↻', label: 'Approved automatically' };
const CLAUDE_STATUS = {
  approved: { band: 'muted', icon: '…', label: 'Approved · waiting for the Claude session' },
  running: { band: 'muted', icon: '▶', label: 'Claude working' },
};

/** Open card that waits on dependencies: it can be approved now; the worker starts it once they are done and integrated. */
const isBlocked = (card) => (card.waitingOn?.length ?? 0) > 0;

/** One dependency: plain text, or (done but not integrated) a warning-coloured link to its Branches-tab row. */
function depNode(w) {
  const text = `${w.id} ${w.title} (${waitingReason(w)})`;
  const href = waitingHref(w);
  return href
    ? el('a', { class: 'appr__dep appr__dep--warn', href, title: 'Done, but its work did not reach hub/integration. Open its branch.' }, text)
    : text;
}

/** The lock line on a waiting card: each dependency with why it holds the card back; the tooltip says it all in one line. */
function waitsLine(card) {
  return el('p', { class: 'appr__waits', title: waitsForText(card.waitingOn) },
    'Waits for: ', card.waitingOn.map((w, i) => [i ? ', ' : null, depNode(w)]));
}

function statusChip(card) {
  const status = card.status;
  const waitingLabel = status === 'approved' ? approvedWaitingLabel(card.waitingOn) : null;
  const meta = (waitingLabel ? { band: 'muted', icon: '⏸', label: waitingLabel } : null)
    ?? (card.runner === 'claude' ? CLAUDE_STATUS[status] : null)
    ?? (status === 'approved' && isAuto(card) ? AUTO_APPROVED : null)
    ?? STATUS_META[status] ?? { band: 'none', icon: '–', label: status };
  if (meta.band === 'good' || meta.band === 'critical') return bandBadge(meta.band, meta.label);
  return el('span', { class: `status status--${meta.band}`, title: waitingLabel ? waitsForText(card.waitingOn) : null },
    el('span', { class: 'status__icon', 'aria-hidden': 'true' }, meta.icon),
    el('span', { class: 'status__label' }, meta.label));
}

const SOURCE_LABELS = { owner: 'from you', claude: 'from Claude' };
/** The automatic list shows this many cards; the rest are counted. */
const AUTO_SHOWN = 25;
const isAuto = (c) => c.decidedVia === 'auto';

function metaLine(card, now) {
  const role = ROLE_LABELS[card.workerRole] ?? card.workerRole;
  const parts = card.kind === 'task'
    ? [`Task ${card.id}`, SOURCE_LABELS[card.source] ?? card.source,
      card.runner === 'claude' ? 'Claude session' : 'hub worker', `added ${fmtAgo(card.createdAt, now)}`]
    : [`Card ${card.id}`, `${role} agent`, `raised ${fmtAgo(card.createdAt, now)}`];
  if (card.decidedAt && isAuto(card)) parts.push(`approved automatically ${fmtAgo(card.decidedAt, now)}`);
  else if (card.decidedAt) parts.push(`decided ${fmtAgo(card.decidedAt, now)}${card.decidedVia ? ` via ${card.decidedVia}` : ''}`);
  return el('p', { class: 'appr__meta' }, parts.join(' · '));
}

/**
 * While a card is in flight its buttons stay in place with aria-disabled (not `disabled`, which would drop
 * keyboard focus); the busy guard ignores clicks.
 */
function button(id, label, cls, key, onClick, blockedWhy = null) {
  const busy = ui.busy.has(id);
  return el('button', {
    type: 'button', class: `btn ${cls}${blockedWhy ? ' btn--blocked' : ''}`, 'data-key': key,
    'aria-disabled': busy || blockedWhy ? 'true' : null, title: blockedWhy,
    on: { click: () => { if (!ui.busy.has(id) && !blockedWhy) onClick(); } },
  }, label);
}

/** Mark a card busy in place: aria-disabled on its buttons, the in-flight label on the pressed one. */
function markBusy(id, key, label) {
  const node = cardNode(id);
  if (!node) return;
  node.querySelector('.appr__actions')?.setAttribute('aria-busy', 'true');
  for (const btn of node.querySelectorAll('.appr__actions button')) btn.setAttribute('aria-disabled', 'true');
  const pressed = node.querySelector(`[data-key="${CSS.escape(key)}"]`);
  if (pressed) pressed.textContent = label;
}

async function post(id, decision) {
  try {
    const { ok, status, body } = await postJson(`/api/approvals/${encodeURIComponent(id)}/${decision}`);
    return ok ? { queued: body?.queued === true }
      : { error: decisionMessage(status, body?.error), waiting: body?.error === 'waiting_on' };
  } catch {
    return { error: decisionMessage(0) };
  }
}

function successText(card, decision, queued) {
  if (decision === 'reject') return isAuto(card) ? `Skipped: ${card.title}. It will not run.` : `Rejected: ${card.title}.`;
  if (card.runner === 'claude') return `Approved: ${card.title}. The Claude session picks it up next.`;
  return queued
    ? `Approved: ${card.title}. The worker starts now.`
    : `Approved: ${card.title}. The worker starts when hub serve is running.`;
}

/** The open card after `id` (else the one before), to take focus when `id` leaves the list. */
function neighbourId(id) {
  const ids = [...(panelNode?.querySelectorAll('[data-actions]') ?? [])].map((n) => n.dataset.actions);
  const i = ids.indexOf(id);
  return i < 0 ? null : (ids[i + 1] ?? ids[i - 1] ?? null);
}

/**
 * After a decision: a card that is still open gets its buttons back with focus on `key`; otherwise focus goes
 * to the next open card's Approve, else the panel. Only when focus is ours to move (in the panel, or lost).
 */
function restoreFocus(id, key, nextId) {
  const active = document.activeElement;
  const ours = !active || active === document.body || Boolean(panelNode?.contains(active));
  if (cardNode(id)) return rerenderCard(id, ours ? key : null);
  if (!ours || !panelNode) return;
  const next = nextId ? panelNode.querySelector(`[data-key="${CSS.escape(`approve-${nextId}`)}"]`) : null;
  (next ?? panelNode).focus();
}

async function decide(card, decision, key) {
  const id = card.id;
  ui.busy.add(id);
  ui.errors.delete(id);
  setNotice('');
  markBusy(id, key, decision === 'approve' ? 'Starting…' : (isAuto(card) ? 'Skipping…' : 'Rejecting…'));
  const nextId = neighbourId(id);
  const outcome = await post(id, decision);
  ui.busy.delete(id);
  if (outcome.error) ui.errors.set(id, outcome.error);
  else {
    ui.confirming = null;
    setNotice(successText(card, decision, outcome.queued));
  }
  await hooks.onChanged(); // reload: the card moved, or was decided elsewhere
  restoreFocus(id, key, nextId);
}

function confirmStep(card) {
  const id = card.id;
  const busy = ui.busy.has(id);
  return el('div', { class: 'appr__confirm', role: 'group', 'aria-label': `Confirm approval of ${card.title}` },
    el('p', { class: 'appr__warning' }, el('span', { class: 'appr__warn-icon', 'aria-hidden': 'true' }, '!'),
      card.release ? RELEASE_WARNING : (card.runner === 'claude' ? CLAUDE_TASK_WARNING : APPROVE_WARNING)),
    el('div', { class: 'appr__buttons' },
      button(id, busy ? 'Starting…' : (card.release ? 'Start release' : (card.runner === 'claude' ? 'Approve task' : 'Start worker')), 'btn--primary', `confirm-${id}`, () => decide(card, 'approve', `confirm-${id}`)),
      button(id, 'Cancel', 'btn--plain', `cancel-${id}`, () => { ui.confirming = null; rerenderCard(id, `approve-${id}`); })));
}

function actions(card) {
  const id = card.id;
  const busy = ui.busy.has(id);
  const error = ui.errors.get(id);
  const body = ui.confirming === id
    ? confirmStep(card)
    : el('div', { class: 'appr__buttons' },
      button(id, 'Approve', 'btn--primary', `approve-${id}`, () => { ui.confirming = id; rerenderCard(id, `confirm-${id}`); }),
      button(id, busy ? 'Rejecting…' : 'Reject', 'btn--plain', `reject-${id}`, () => decide(card, 'reject', `reject-${id}`)));
  return el('div', { class: 'appr__actions', 'data-actions': id, 'aria-busy': busy ? 'true' : null },
    body, error ? el('p', { class: 'appr__error', role: 'alert' }, error) : null);
}

/** Redraw only one open card's action area (no refetch), then focus `focusKey` if given. */
function rerenderCard(id, focusKey) {
  const node = cardNode(id);
  const card = node?.__card;
  if (!node || !card) return;
  node.querySelector('.appr__actions')?.replaceWith(actions(card));
  if (focusKey) node.querySelector(`[data-key="${CSS.escape(focusKey)}"]`)?.focus();
}

/** One card's tick box; ticking only redraws the bulk bar, so focus stays on the box. */
function pickBox(card) {
  return el('input', {
    type: 'checkbox', class: 'appr__pick', 'data-key': `pick-${card.id}`, 'aria-label': `Select: ${card.title}`,
    checked: ui.selected.has(card.id), 'aria-disabled': ui.bulk?.running ? 'true' : null,
    title: isBlocked(card) ? `${waitsForText(card.waitingOn)}. Approving now is fine: it runs after those.` : null,
    on: {
      click: (e) => { if (ui.bulk?.running) e.preventDefault(); },
      change: (e) => {
        if (e.target.checked) ui.selected.add(card.id);
        else ui.selected.delete(card.id);
        if (ui.bulk && !ui.bulk.running) ui.bulk = null;
        rerenderBulk(null);
      },
    },
  });
}

const selectedCards = () => openCards.filter((c) => ui.selected.has(c.id));
/** Cards "Select all" ticks: every open card (one waiting on dependencies runs after them). */
const pickable = () => openCards;

function setAllPicks(on) {
  for (const c of pickable()) {
    if (on) ui.selected.add(c.id);
    else ui.selected.delete(c.id);
    const box = cardNode(c.id)?.querySelector('.appr__pick');
    if (box) box.checked = on;
  }
}

function bulkButton(label, cls, key, disabled, onClick) {
  return el('button', {
    type: 'button', class: `btn ${cls}`, 'data-key': key, 'aria-disabled': disabled ? 'true' : null,
    on: { click: () => { if (!disabled) onClick(); } },
  }, label);
}

function bulkConfirm(cards) {
  return el('div', { class: 'appr__confirm', role: 'group', 'aria-label': 'Confirm approval of the selected cards' },
    el('p', { class: 'appr__warning' }, el('span', { class: 'appr__warn-icon', 'aria-hidden': 'true' }, '!'),
      bulkApproveSummary(cards)),
    el('div', { class: 'appr__buttons' },
      bulkButton(`Approve ${cards.length}`, 'btn--primary', 'bulk-confirm', false, () => decideMany('approve')),
      bulkButton('Cancel', 'btn--plain', 'bulk-cancel', false, () => { ui.bulk = null; rerenderBulk('bulk-approve'); })));
}

/** "Select all" plus Approve/Reject selected, above the open cards. Approve asks once for the whole selection. */
function bulkBar() {
  const cards = selectedCards();
  const n = cards.length;
  const running = ui.bulk?.running ?? false;
  const all = el('input', {
    type: 'checkbox', class: 'appr__pick', id: 'appr-pick-all', 'data-key': 'pick-all',
    checked: n > 0 && n === pickable().length, 'aria-disabled': running ? 'true' : null,
    on: {
      click: (e) => { if (running) e.preventDefault(); },
      change: (e) => { setAllPicks(e.target.checked); ui.bulk = null; rerenderBulk('pick-all'); },
    },
  });
  all.indeterminate = n > 0 && n < pickable().length;
  const blocked = openCards.filter(isBlocked).length;
  const status = running
    ? `${ui.bulk.decision === 'approve' ? 'Approving' : 'Rejecting'} ${ui.bulk.done} of ${ui.bulk.total}…`
    : `${n} selected`;
  return el('div', { class: 'appr-bulk', 'data-bulk': '', role: 'group', 'aria-label': 'Decide several cards', 'aria-busy': running ? 'true' : null },
    el('div', { class: 'appr-bulk__row' },
      el('label', { class: 'appr-bulk__all', for: 'appr-pick-all' }, all, `Select all (${pickable().length})`),
      el('span', { class: 'appr-bulk__count' }, status),
      blocked ? el('span', { class: 'appr-bulk__count' }, `${blocked} wait on dependencies (they run after them)`) : null,
      el('div', { class: 'appr__buttons appr-bulk__buttons' },
        bulkButton(`Approve selected${n ? ` (${n})` : ''}`, 'btn--primary', 'bulk-approve', n === 0 || running,
          () => { ui.bulk = { confirming: true }; rerenderBulk('bulk-confirm'); }),
        bulkButton(`Reject selected${n ? ` (${n})` : ''}`, 'btn--plain', 'bulk-reject', n === 0 || running,
          () => decideMany('reject')))),
    ui.bulk?.confirming && n > 0 ? bulkConfirm(cards) : null);
}

function rerenderBulk(focusKey) {
  const node = panelNode?.querySelector('[data-bulk]');
  if (!node) return;
  const next = bulkBar();
  node.replaceWith(next);
  if (focusKey) next.querySelector(`[data-key="${CSS.escape(focusKey)}"]`)?.focus();
}

/**
 * Decide every ticked card, one request at a time through the same routes as the per-card buttons, so each
 * card keeps its own checks and its own inline error. One reload at the end.
 */
async function decideMany(decision) {
  // Oldest first: the queue runs a module's cards in approval order, and the list shows newest first,
  // so approving in display order made a plan's last card (docs/sweep) run before its code cards.
  const picked = selectedCards().filter((c) => !ui.busy.has(c.id)) // one decided on its own right now is skipped
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  // A card waiting on dependencies is approved too: the worker starts it once they are done and integrated.
  const cards = picked;
  let waiting = 0;
  if (picked.length === 0 || ui.bulk?.running) return;
  ui.bulk = { running: true, decision, done: 0, total: cards.length };
  setNotice('');
  for (const c of cards) {
    ui.busy.add(c.id);
    ui.errors.delete(c.id);
    markBusy(c.id, `${decision}-${c.id}`, decision === 'approve' ? 'Starting…' : 'Rejecting…');
  }
  rerenderBulk(null);
  let failed = 0;
  for (const c of cards) {
    const outcome = await post(c.id, decision);
    ui.busy.delete(c.id);
    if (outcome.waiting) {
      waiting += 1;
      ui.errors.set(c.id, outcome.error);
    } else if (outcome.error) {
      failed += 1;
      ui.errors.set(c.id, outcome.error);
    } else ui.selected.delete(c.id);
    ui.bulk.done += 1;
    rerenderBulk(null);
  }
  ui.bulk = null;
  setNotice(bulkResultMessage(decision, picked.length - failed - waiting, failed, waiting));
  await hooks.onChanged();
  const active = document.activeElement;
  if (!active || active === document.body || panelNode?.contains(active)) {
    (panelNode?.querySelector('[data-key="pick-all"]') ?? panelNode)?.focus();
  }
}

/** Skip one auto-approved card before it starts (same reject route as the open cards). */
function skipAction(card) {
  const id = card.id;
  const error = ui.errors.get(id);
  return el('div', { class: 'appr__actions', 'data-skip': id, 'aria-busy': ui.busy.has(id) ? 'true' : null },
    el('div', { class: 'appr__buttons' },
      button(id, ui.busy.has(id) ? 'Skipping…' : 'Skip', 'btn--plain', `reject-${id}`, () => decide(card, 'reject', `reject-${id}`))),
    error ? el('p', { class: 'appr__error', role: 'alert' }, error) : null);
}

const FEEDBACK_LABELS = { comment: 'Comment', changes: 'Changes requested', reject: 'Rejected' };
/** Feedback drafts and open feedback boxes survive the refresh, by card id. */
const feedbackUi = { drafts: new Map(), open: new Set(), busy: new Set(), errors: new Map() };

/** "Request changes" applies to a finished hub card that is not a release. */
const canRequestChanges = (card) => (card.status === 'done' || card.status === 'failed') && card.runner === 'hub' && card.kind !== 'release';

async function sendFeedback(card, kind) {
  const text = (feedbackUi.drafts.get(card.id) ?? '').trim();
  if (kind !== 'reject' && text === '') {
    feedbackUi.errors.set(card.id, kind === 'changes' ? 'Say what should change.' : 'Write a comment first.');
    rerenderFeedback(card.id);
    return;
  }
  feedbackUi.busy.add(card.id);
  feedbackUi.errors.delete(card.id);
  rerenderFeedback(card.id);
  try {
    const { ok, status, body } = await postJson(`/api/cards/${encodeURIComponent(card.id)}/feedback`, { kind, text });
    if (!ok) {
      feedbackUi.errors.set(card.id, body?.message ?? `Could not send (${status}).`);
      return;
    }
    feedbackUi.drafts.delete(card.id);
    feedbackUi.open.delete(card.id);
    setNotice(kind === 'changes' ? `Card ${card.id}: changes requested; follow-up card ${body.followUp.id} is approved.`
      : kind === 'reject' ? `Card ${card.id}: rejected${text ? ' (reason saved)' : ''}.` : `Card ${card.id}: comment saved.`);
  } catch {
    feedbackUi.errors.set(card.id, 'The hub is not reachable.');
  } finally {
    feedbackUi.busy.delete(card.id);
    rerenderFeedback(card.id); // an unchanged payload is not re-rendered
    await hooks.onChanged();
  }
}

/** The owner's feedback on a card, and a box to add more: comment, request changes (finished), reject with reason (open). */
function feedbackBlock(card, now, open) {
  const list = card.feedback ?? [];
  const busy = feedbackUi.busy.has(card.id);
  const box = el('details', { class: 'appr__feedback', 'data-feedback': card.id, ...(feedbackUi.open.has(card.id) ? { open: '' } : {}) },
    el('summary', {}, list.length ? `Feedback (${list.length})` : 'Give feedback'));
  box.addEventListener('toggle', () => { if (box.open) feedbackUi.open.add(card.id); else feedbackUi.open.delete(card.id); });
  const text = el('textarea', {
    rows: '3', maxlength: '2000', 'aria-label': `Feedback on card ${card.id}`,
    placeholder: canRequestChanges(card) ? 'What should change, or a comment' : 'A comment for the worker, or why you reject it',
  });
  text.value = feedbackUi.drafts.get(card.id) ?? '';
  text.addEventListener('input', () => feedbackUi.drafts.set(card.id, text.value));
  const btn = (label, cls, kind) => {
    const b = el('button', { type: 'button', class: `btn ${cls}`, ...(busy ? { disabled: '' } : {}) }, label);
    b.addEventListener('click', () => sendFeedback(card, kind));
    return b;
  };
  const error = feedbackUi.errors.get(card.id);
  box.append(
    list.length
      ? el('ol', { class: 'appr__notes', 'aria-label': 'Feedback' }, list.map((f) => el('li', {},
        el('span', { class: 'appr__note-at' }, `${FEEDBACK_LABELS[f.kind] ?? f.kind} · ${fmtAgo(f.at, now)}`), ' ', f.text,
        f.followUpId ? el('span', { class: 'muted' }, ` → card ${f.followUpId}`) : null)))
      : null,
    text,
    el('div', { class: 'appr__buttons' },
      btn(busy ? 'Sending…' : 'Comment', 'btn--plain', 'comment'),
      canRequestChanges(card) ? btn('Request changes', 'btn--primary', 'changes') : null,
      open ? btn('Reject with reason', 'btn--plain', 'reject') : null),
    el('p', { class: 'card__subtitle' }, 'Comments on a card not run yet reach its worker. Repeated feedback becomes project conventions (Projects tab).'),
    error ? el('p', { class: 'appr__error', role: 'alert' }, error) : null);
  box.__args = [card, now, open];
  return box;
}

function rerenderFeedback(id) {
  for (const node of document.querySelectorAll(`[data-feedback="${CSS.escape(id)}"]`)) {
    if (node.__args) node.replaceWith(feedbackBlock(...node.__args));
  }
}

function cardItem(card, now, { withActions = false, showDetail = false, withSkip = false } = {}) {
  const done = card.status === 'done' || card.status === 'failed';
  // data-card marks open (actionable) cards only, so a decided card in another list is not found as open.
  const item = el('li', { class: 'appr', 'data-card': withActions ? card.id : null },
    el('div', { class: 'appr__head' },
      withActions ? pickBox(card) : null,
      severityBadge(card.kind === 'task' ? 'task' : card.severity),
      webBadge(card),
      card.kind === 'task' ? null : el('span', { class: 'appr__module' }, card.moduleName),
      withActions ? null : statusChip(card)),
    card.position ? el('p', { class: 'appr__turn' }, card.position === 1 ? 'Next for the hub worker' : `#${card.position} for the hub worker`) : null,
    card.autoTurn ? el('p', { class: 'appr__turn' }, `#${card.autoTurn} in the automatic queue`) : null,
    el('p', { class: 'appr__title' }, card.title),
    isBlocked(card) ? waitsLine(card) : null,
    !withActions && card.dependsOn?.length && !isBlocked(card) && ['queued', 'approved'].includes(card.status)
      ? el('p', { class: 'appr__meta' }, `Depends on ${card.dependsOn.join(', ')} (done and integrated)`) : null,
    showDetail && card.detail ? el('p', { class: 'appr__detail' }, card.detail) : null,
    metaLine(card, now),
    card.release
      ? el('p', { class: 'appr__branch' }, 'Release ', el('code', {}, `v${card.release.version}`),
        ' at ', el('code', {}, card.release.target.slice(0, 7)))
      : null,
    card.branch ? el('p', { class: 'appr__branch' }, 'Branch ', el('code', {}, card.branch)) : null,
    card.notes?.length
      ? el('ol', { class: 'appr__notes', 'aria-label': 'Progress notes' },
        card.notes.map((n) => el('li', {}, el('span', { class: 'appr__note-at' }, fmtAgo(n.at, now)), ' ', n.text)))
      : null,
    done && card.result ? el('p', { class: 'appr__result' }, card.result) : null,
    card.next && !withActions ? el('p', { class: 'appr__next' }, el('strong', {}, 'What you need to do: '), card.next) : null,
    resultPanel(card),
    withActions ? actions(card) : null,
    withSkip ? skipAction(card) : null,
    feedbackBlock(card, now, withActions));
  item.__card = card;
  return item;
}

function section(title, subtitle, cards, now, opts, emptyText, toolbar = null, shown = cards.length) {
  const more = cards.length - shown;
  return el('section', { class: 'card' },
    el('div', { class: 'card__head' },
      el('div', {},
        el('h3', { class: 'card__title' }, `${title} (${cards.length})`),
        subtitle ? el('p', { class: 'card__subtitle' }, subtitle) : null)),
    cards.length === 0 ? null : toolbar,
    cards.length === 0
      ? emptyState(emptyText)
      : el('ul', { class: 'appr-list' }, cards.slice(0, shown).map((c) => cardItem(c, now, opts))),
    more > 0 ? el('p', { class: 'card__subtitle' }, `and ${more} more, in this order.`) : null);
}

function telegramNote(telegram) {
  const on = telegram === 'on';
  return el('p', { class: 'appr-telegram' },
    el('span', { class: `appr-telegram__dot${on ? ' is-on' : ''}`, 'aria-hidden': 'true' }),
    on ? 'Telegram: on. Cards are also sent to your Telegram chat.' : 'Telegram: off. Decide here or with hub card approve|reject <id>.');
}

/**
 * Forget UI state for cards that are no longer open (decided here, from Telegram or the CLI). An error
 * for a card that left the open list moves to the panel notice so it is still seen.
 */
function pruneUi(openIds) {
  if (ui.confirming && !openIds.has(ui.confirming)) ui.confirming = null;
  for (const id of [...ui.selected]) if (!openIds.has(id)) ui.selected.delete(id);
  if (ui.bulk && !ui.bulk.running && ui.selected.size === 0) ui.bulk = null;
  for (const [id, message] of [...ui.errors]) {
    if (openIds.has(id) || ui.busy.has(id)) continue;
    ui.errors.delete(id);
    setNotice(`Card ${id}: ${message}`);
  }
}

/** Replace the panel's content but keep the one live-region node (created on first render). */
function resetPanel(panel) {
  panelNode = panel;
  if (!noticeNode) noticeNode = el('p', { class: 'appr-notice', role: 'status' });
  if (noticeNode.parentNode !== panel) panel.replaceChildren(noticeNode);
  for (const child of [...panel.children]) if (child !== noticeNode) child.remove();
  noticeNode.before(el('h2', { class: 'sr-only' }, 'Work'));
}

/**
 * Render the approvals payload into `panel`. `opts.onChanged` reloads the tab after a decision.
 */
/** hub/integration: finished cards merged as they land, and how they reach main. */
function integrationCard(s) {
  if (!s) return null;
  return el('section', { class: 'card appr-intro' },
    el('h2', { class: 'card__title' }, 'Waiting to reach main'),
    el('p', {}, integrationText(s)),
    s.conflicts.length
      ? el('p', { class: 'appr__detail' }, `Recent conflicts (redone once on hub/integration): ${s.conflicts.slice(-5).join(', ')}`)
      : null,
    s.head
      ? el('p', { class: 'appr__detail' }, 'Once the full checks pass, main takes them with ',
        el('code', {}, 'git merge --ff-only hub/integration'), ' (the hub never touches main itself).')
      : null);
}

export function renderApprovals(panel, data, opts = {}) {
  hooks = { ...hooks, ...opts };
  const now = Date.parse(data.generatedAt) || Date.now();
  resetPanel(panel);
  openCards = data.open;
  pruneUi(new Set(data.open.map((c) => c.id)));
  // Decisions first (the reason to open the app on a phone), then the review and task controls. Absent sections are
  // dropped: append() would print a null as text.
  panel.append(...[
    section('Waiting for you', 'Approve to start the work, or reject to drop the card', data.open, now,
      { withActions: true, showDetail: true }, 'Nothing to decide. New cards arrive after each review.', bulkBar()),
    workControls({ onChanged: hooks.onChanged, modules: data.modules ?? [] }),
    el('section', { class: 'card appr-intro' },
      el('p', {}, 'Critical and high findings become cards for you to decide, and Claude files its proposals here too. Approving a '
        + 'finding starts a worker agent in its own worktree; it pushes a hub/* branch for you to review and never merges. '
        + 'Approving a Claude proposal hands it to the Claude session. Medium and low findings are approved automatically '
        + 'and run after the cards you approved; skip any you do not want.'),
      telegramNote(data.telegram)),
    integrationCard(data.integration),
    (data.notIntegrated ?? []).length
      ? section('Needs attention: not on hub/integration', 'Worker cards whose branch never reached hub/integration '
        + '(checks failed, a conflict, or no branch). Their findings stay open until the work is redone or merged by hand.',
      data.notIntegrated, now, {}, '')
      : null,
    section('Running', 'Being worked on now', data.active.filter((c) => c.status === 'running'), now, {}, 'Nothing running.'),
    section('Up next', 'Approved, not started yet, in the order they start. The hub worker runs several cards at once.',
      upNext(data.active.filter((c) => c.status === 'approved' && !isAuto(c) && c.runner !== 'claude')), now, {},
      'Nothing waiting to start.'),
    section('Needs a Claude session', 'The few tasks the hub worker cannot do on its own (it runs everything else, '
      + 'schema changes included). Each one is listed in the hub summary until a session takes it.',
      upNext(data.active.filter((c) => c.status === 'approved' && c.runner === 'claude')), now, {},
      'Nothing waiting for Claude.'),
    section('Approved automatically', 'Medium and low findings. The hub worker runs them after the cards you approved, '
      + 'any time of day.',
      autoQueue(data.active.filter((c) => c.status === 'approved' && isAuto(c))), now, { withSkip: true },
      'Nothing queued. Medium and low findings from the next review land here.', null, AUTO_SHOWN),
    section('Waiting for a free slot', 'Not yet up for your decision: at most 10 wait for you at a time, and each decision frees a slot.',
      data.queued, now, {}, 'Nothing waiting for a slot.'),
    section('History', 'The latest 50 by most recent activity', data.history, now, {}, 'No decisions yet.'),
  ].filter(Boolean));
}
