// Pure display helpers shared by every dashboard view. No DOM access here.

const DASH = '—';
const MINUS = '−';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const isNum = (n) => typeof n === 'number' && Number.isFinite(n);

/** 6916 → "6.9k", 3_000_000 → "3.0M", null → "—". */
export function fmtTokens(n) {
  if (!isNum(n)) return DASH;
  const sign = n < 0 ? '-' : '';
  const a = Math.abs(n);
  if (a < 1000) return sign + String(Math.round(a));
  const k = Math.round(a / 100) / 10;
  if (k < 1000) return `${sign}${k.toFixed(1)}k`;
  return `${sign}${(Math.round(a / 100_000) / 10).toFixed(1)}M`;
}

/** Always worded as an estimate that is not billed; never "spent" or "cost". */
export function fmtCost(usd) {
  if (!isNum(usd)) return DASH;
  const s = usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `≈ $${s} API-equivalent · not billed`;
}

/** "3 h ago"; null → "never"; unparseable → "unknown". */
export function fmtAgo(iso, now = Date.now()) {
  if (iso === null || iso === undefined || iso === '') return 'never';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return 'unknown';
  const nowMs = now instanceof Date ? now.getTime() : now;
  const sec = Math.max(0, (nowMs - t) / 1000);
  if (sec < 60) return 'just now';
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
  if (sec < 86_400) return `${Math.floor(sec / 3600)} h ago`;
  return `${Math.floor(sec / 86_400)} d ago`;
}

/** "3 Oct 2026" (UTC); null or unparseable → "—". */
export function fmtDate(iso) {
  if (typeof iso !== 'string') return DASH;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return DASH;
  const d = new Date(t);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** Signed change of a score against the previous run. */
export function fmtDelta(current, previous) {
  if (!isNum(current)) return '';
  if (!isNum(previous)) return 'No previous run';
  const d = Math.round(current - previous);
  if (d === 0) return 'No change vs previous run';
  return `${d > 0 ? '+' : MINUS}${Math.abs(d)} vs previous run`;
}

/** Same thresholds as the server's bandFor(): ≥80 good, ≥50 warning, else critical. */
export function bandOf(score) {
  if (!isNum(score)) return 'none';
  if (score >= 80) return 'good';
  if (score >= 50) return 'warning';
  return 'critical';
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape for HTML text or attribute context. Views prefer textContent; this is the fallback. */
export function escapeHtml(s) {
  if (s === null || s === undefined) return '';
  return String(s).replace(/[&<>"']/g, (c) => ESC[c]);
}

const pad2 = (n) => String(n).padStart(2, '0');
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** 6916 → "6,916"; null → "—". For exact numbers in tables. */
export function fmtInt(n) {
  return isNum(n) ? Math.round(n).toLocaleString('en-US') : DASH;
}

/** Utilization 0–1 → "46%"; a non-zero value that rounds to 0 → "<1%". */
export function fmtPct(u) {
  if (!isNum(u)) return DASH;
  if (u > 0 && u < 0.005) return '<1%';
  return `${Math.round(u * 100)}%`;
}

const startOfLocalDay = (ms) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

/** Epoch seconds → "Resets today at 14:05" / "tomorrow" / "Tue 3 Nov", in the viewer's local time. */
export function fmtResetAt(epochSec, now = Date.now()) {
  if (!isNum(epochSec) || epochSec <= 0) return 'Reset time unknown';
  const d = new Date(epochSec * 1000);
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const days = Math.round((startOfLocalDay(d.getTime()) - startOfLocalDay(now)) / 86_400_000);
  if (days === 0) return `Resets today at ${time}`;
  if (days === 1) return `Resets tomorrow at ${time}`;
  return `Resets ${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} at ${time}`;
}

/** A request is superseded when a newer one has since taken the sequence number; its result or error is stale. */
export function isSupersededRequest(seq, currentSeq) {
  return seq !== currentSeq;
}

/** True when a window's reset time (epoch seconds) is known and already in the past. */
export function isResetPassed(epochSec, now = Date.now()) {
  return isNum(epochSec) && epochSec > 0 && epochSec * 1000 <= now;
}

/** ISO → "3 Oct 2026, 07:04" in local time; null or unparseable → "—". */
export function fmtDateTime(iso) {
  if (typeof iso !== 'string') return DASH;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return DASH;
  const d = new Date(t);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** "2026-10-29" → "29 Oct"; anything else → "—". */
export function fmtDay(day) {
  const m = typeof day === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(day) : null;
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && month ? `${Number(m[3])} ${month}` : DASH;
}

/** 1773 → "1.8 s", 65000 → "1 min 5 s"; null or negative → "—". */
export function fmtDuration(ms) {
  if (!isNum(ms) || ms < 0) return DASH;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)} min ${s % 60} s`;
}

const PLAN_BANDS = { allowed: 'good', allowed_warning: 'warning', rejected: 'critical' };

/** The CLI's rate-limit window status → display band. */
export function planBand(status) {
  return PLAN_BANDS[status] ?? 'none';
}

const STATUS_BANDS = {
  ok: 'good',
  partial: 'warning',
  failed: 'critical',
  error: 'critical',
  paused: 'warning',
  usage_limited: 'warning',
  over_budget: 'warning',
  timeout: 'warning',
  max_turns: 'warning',
};

/** Run status (running/ok/partial/failed/paused) or invocation status (ok/error/timeout/…) → band. */
export function statusBand(status) {
  return STATUS_BANDS[status] ?? 'none';
}

/** "usage_limited" → "usage limited"; null → "unknown". */
export function statusLabel(status) {
  return typeof status === 'string' && status !== '' ? status.replaceAll('_', ' ') : 'unknown';
}

const DEFAULT_ROUTE = Object.freeze({ tab: 'overview', detailId: null });
/** The app's start screen when the dashboard has one. */
const HOME_ROUTE = Object.freeze({ tab: 'home', detailId: null });
const DETAIL_TABS = new Set(['modules', 'ops', 'branches']);

/**
 * Parse "#tab", "#modules/<id>", "#ops/<runId>" or "#branches/<cardId>". Splits first, then decodes each segment, so "%2F" stays inside
 * the id; malformed escapes, unknown tabs and extra segments fall back to the overview.
 */
export function parseRoute(hash, tabs) {
  let parts;
  try {
    parts = String(hash ?? '').replace(/^#/, '').split('/').map(decodeURIComponent);
  } catch {
    return DEFAULT_ROUTE;
  }
  const [tab, id, ...extra] = parts;
  if (!tabs.includes(tab) || extra.length > 0) return tabs.includes('home') ? HOME_ROUTE : DEFAULT_ROUTE;
  if (id === undefined) return { tab, detailId: null };
  if (!DETAIL_TABS.has(tab) || id === '') return DEFAULT_ROUTE;
  return { tab, detailId: id };
}

const DECISION_MESSAGES = {
  already_decided: 'Already decided (maybe from Telegram or the CLI).',
  not_open: 'This card is not open for a decision.',
  not_found: 'This card no longer exists.',
  waiting_on: 'This card waits for another card to be done and integrated first.',
  forbidden: 'The hub refused this request (same-origin check). Reload the page and try again.',
};

/** Inline wording for a failed approve/reject; status 0 means the request never got an answer. */
export function decisionMessage(status, error) {
  if (status === 0) return "Couldn't reach the hub. Try again.";
  if (Object.hasOwn(DECISION_MESSAGES, error ?? '')) return DECISION_MESSAGES[error];
  return `The hub hit an error (${status}). Try again.`;
}

/**
 * Approved cards in the order they start: by approval time, then creation (the hub's nextApproved order).
 * `position` is the turn with the hub worker (1 = next); Claude-session cards get null.
 */
export function upNext(cards) {
  let turn = 0;
  return [...cards]
    .sort((a, b) => Date.parse(a.decidedAt) - Date.parse(b.decidedAt) || Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map((c) => ({ ...c, position: c.runner === 'claude' ? null : ++turn }));
}

/** Auto-approved (medium/low) cards in the order the worker takes them: medium first, then oldest; numbered. */
export function autoQueue(cards) {
  const rank = (c) => (c.severity === 'low' ? 1 : 0);
  return [...cards]
    .sort((a, b) => rank(a) - rank(b) || Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map((c, i) => ({ ...c, autoTurn: i + 1 }));
}

/** One line on hub/integration for the Work tab. */
export function integrationText(s) {
  if (s.blocked) return `Blocked: ${s.blocked}. ${cardCount(s.merged)} merged so far.`;
  if (!s.head) return 'No cards merged yet. Cards whose checks pass are merged here as they finish.';
  const check = s.lastCheck ? `Last full checks: ${s.lastCheck.line}, ${s.sinceCheck} merged since.` : 'Full checks run every 10 merges.';
  return `${cardCount(s.merged)} merged (head ${s.head.slice(0, 7)}). ${check}`;
}

const cardCount = (n) => `${n} card${n === 1 ? '' : 's'}`;

/** Confirm text for "Approve selected": what the selection starts, by runner; releases also push a tag. */
export function bulkApproveSummary(cards) {
  const releases = cards.filter((c) => c.release).length;
  const claude = cards.filter((c) => !c.release && c.runner === 'claude').length;
  const hub = cards.length - releases - claude;
  const parts = [`Approve ${cardCount(cards.length)}?`];
  if (hub === 1) parts.push('1 starts a hub worker; it pushes a hub/* branch to origin.');
  if (hub > 1) parts.push(`${hub} start hub workers, one at a time; each pushes a hub/* branch to origin.`);
  if (claude) parts.push(`${claude} ${claude === 1 ? 'goes' : 'go'} to the Claude session.`);
  if (releases) {
    parts.push(`${releases} ${releases === 1 ? 'starts a release' : 'start releases'}: a hub/* branch and the vX.Y.Z tag. main is never pushed.`);
  }
  return parts.join(' ');
}

/**
 * Notice after a bulk approve/reject: `ok` went through, `failed` kept their inline error, `waiting` were skipped
 * because they wait on dependencies (not done and integrated yet).
 */
export function bulkResultMessage(decision, ok, failed, waiting = 0) {
  const verb = decision === 'approve' ? 'Approved' : 'Rejected';
  const base = !failed ? `${verb} ${cardCount(ok)}.`
    : `${verb} ${ok} of ${cardCount(ok + failed)}. ${failed} failed; the reason is on ${failed === 1 ? 'the card' : 'each card'}.`;
  return waiting ? `${base} ${waiting} waiting on dependencies, skipped.` : base;
}

/** A dependency that is done but whose work never reached hub/integration (shown in a warning colour). */
export const isDoneNotIntegrated = (w) => w?.reason === 'done, not integrated';

/** Why one dependency holds a card back: `open`, `no such card`, `done, not integrated: backend-tests failed`. */
export function waitingReason(w) {
  if (w.status === 'missing') return 'no such card';
  if (isDoneNotIntegrated(w)) return w.detail ? `done, not integrated: ${w.detail}` : 'done, not integrated';
  return w.status;
}

/** Where a done-but-not-integrated dependency's branch is shown (its Branches-tab row), else null. */
export function waitingHref(w) {
  return isDoneNotIntegrated(w) ? `#branches/${encodeURIComponent(w.id)}` : null;
}

/** `a1b2c3d4 Title (open), …` for a card's unsatisfied dependencies (server `waitingOn`). */
export function waitingList(waitingOn) {
  return (waitingOn ?? []).map((w) => `${w.id} ${w.title} (${waitingReason(w)})`).join(', ');
}

/** Open card line and Approve tooltip: what it waits for, or null when it is free to approve. */
export function waitsForText(waitingOn) {
  return waitingOn?.length ? `Waits for: ${waitingList(waitingOn)}` : null;
}

/** Approved card that the worker passes over until its dependencies land: `Approved · waiting for <id>, <id>`. */
export function approvedWaitingLabel(waitingOn) {
  return waitingOn?.length ? `Approved · waiting for ${waitingOn.map((w) => w.id).join(', ')}` : null;
}

/** The Now strip's halt banner: when the worker stopped, after how many failures, and the last error. */
export function haltText(halt, now) {
  const when = halt.at ? ` ${fmtAgo(halt.at, now)}` : '';
  return `Worker stopped${when} after ${halt.failures} failed cards in a row. Last error: ${halt.reason}`;
}

const HALT_HELP = [
  [/isolation breach/, 'Claude Code loaded a plugin the worker does not allow (usually after a Claude Code update). Ask Claude to update the hub, then resume.'],
  [/authenticat|login|apiKeySource/i, 'The Claude login has expired. Run claude once in a terminal and sign in, then resume.'],
  [/timed out/, 'A setup step timed out, usually the Mac sleeping or the network dropping. It tries again by itself within an hour, or Resume now.'],
];

/** What the owner should do about a halt, from its last error. */
export function haltHelp(reason) {
  return HALT_HELP.find(([re]) => re.test(reason ?? ''))?.[1] ?? 'Fix the cause, then resume. It also tries again by itself within an hour.';
}

/** Running time for the Now strip: "45 s", "20 min", "1 h 2 min"; negative or null → "—". */
export function fmtElapsed(ms) {
  if (!isNum(ms) || ms < 0) return DASH;
  if (ms < 60_000) return `${Math.floor(ms / 1000)} s`;
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${min % 60} min`;
}

const REVIEW_START_MESSAGES = {
  busy: 'A review is already in progress.',
  no_service: 'Reviews can only be started while hub serve is running.',
  paused: 'The hub is paused for the usage limit; reviews resume when it ends.',
};

/** Why "Run … review" did not start (busy: with the server's reason); status 0 means the request never got an answer. */
export function reviewStartMessage(status, error, reason) {
  if (status === 0) return "Couldn't reach the hub. Try again.";
  if (error === 'busy' && typeof reason === 'string' && reason) return `A review is already in progress: ${reason}.`;
  if (Object.hasOwn(REVIEW_START_MESSAGES, error ?? '')) return REVIEW_START_MESSAGES[error];
  return `The hub hit an error (${status}). Try again.`;
}

/**
 * The task form's "Who does it" choices and the runner + role each sends to POST /api/tasks. Research runs on a
 * hub worker as the researcher role (web access, writes docs/research/ only).
 */
export const TASK_CHOICES = [
  { key: 'claude', label: 'Claude session', runner: 'claude', role: 'fixer' },
  { key: 'hub', label: 'Hub worker (sandboxed, makes a hub/* branch)', runner: 'hub', role: 'fixer' },
  { key: 'research', label: 'Research (web): hub worker that reads docs/ and the web, writes docs/research/ only', runner: 'hub', role: 'researcher' },
];

/** The POST /api/tasks body for a form draft (`choice` is a TASK_CHOICES key; unknown → Claude session). */
export function taskPayload(draft) {
  const choice = TASK_CHOICES.find((c) => c.key === draft.choice) ?? TASK_CHOICES[0];
  return { title: draft.title.trim(), detail: draft.detail, moduleId: draft.moduleId, runner: choice.runner, role: choice.role };
}

/** The badge research cards carry on the Work tab, Now strip and timeline. */
export const WEB_BADGE = 'web';

/** True for a researcher card, run or job (anything with `workerRole: 'researcher'`): it reads the web. */
export function isWebWork(item) {
  return item?.workerRole === 'researcher';
}

/** Why the task form was not saved: the server's own message for a 400, else a fixed line. */
export function taskSaveMessage(status, message) {
  if (status === 0) return "Couldn't reach the hub. Try again.";
  if (status === 413) return 'That description is too long.';
  if (status === 400 && message) return message;
  return `The hub hit an error (${status}). Try again.`;
}
