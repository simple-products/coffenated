import { describe, expect, it } from 'vitest';
import {
  bandOf, bulkApproveSummary, haltHelp, haltText, upNext, bulkResultMessage, decisionMessage, escapeHtml, fmtAgo, fmtCost, fmtDate, fmtDateTime, fmtDay, fmtDelta, fmtDuration, fmtInt, fmtPct, isResetPassed, isSupersededRequest,
  fmtElapsed, fmtResetAt, fmtTokens, parseRoute, planBand, reviewStartMessage, statusBand, statusLabel, TASK_CHOICES, taskPayload, taskSaveMessage, autoQueue, integrationText,
  isWebWork, WEB_BADGE, waitingList, waitsForText, approvedWaitingLabel, isDoneNotIntegrated, waitingHref,
} from '../dashboard/public/assets/format.js';

describe('fmtTokens', () => {
  it('compacts thousands and millions', () => {
    expect(fmtTokens(6916)).toBe('6.9k');
    expect(fmtTokens(3_000_000)).toBe('3.0M');
    expect(fmtTokens(1000)).toBe('1.0k');
  });
  it('keeps small numbers whole', () => {
    expect(fmtTokens(0)).toBe('0');
    expect(fmtTokens(999)).toBe('999');
    expect(fmtTokens(12.6)).toBe('13');
  });
  it('rolls 999,999 over to millions instead of "1000.0k"', () => {
    expect(fmtTokens(999_999)).toBe('1.0M');
    expect(fmtTokens(999_949)).toBe('999.9k');
  });
  it('renders a dash for null, undefined and non-finite values', () => {
    expect(fmtTokens(null)).toBe('—');
    expect(fmtTokens(undefined)).toBe('—');
    expect(fmtTokens(Number.NaN)).toBe('—');
    expect(fmtTokens(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('fmtCost', () => {
  it('labels cost as API-equivalent and not billed', () => {
    expect(fmtCost(0.0557)).toBe('≈ $0.06 API-equivalent · not billed');
  });
  it('renders a dash for missing or unknown cost, but keeps a real zero', () => {
    expect(fmtCost(null)).toBe('—');
    expect(fmtCost(undefined)).toBe('—');
    expect(fmtCost(Number.NaN)).toBe('—');
    expect(fmtCost(0)).toBe('≈ $0.00 API-equivalent · not billed');
  });
  it('groups thousands', () => {
    expect(fmtCost(999_999)).toBe('≈ $999,999.00 API-equivalent · not billed');
  });
  it('never says spent or cost', () => {
    expect(fmtCost(12)).not.toMatch(/spent|cost/i);
  });
});

describe('isResetPassed', () => {
  const now = Date.parse('2026-10-29T12:00:00Z');
  const sec = now / 1000;
  it('is true when the reset time is at or before now', () => {
    expect(isResetPassed(sec - 10, now)).toBe(true);
    expect(isResetPassed(sec, now)).toBe(true);
  });
  it('is false for a future or unknown reset time', () => {
    expect(isResetPassed(sec + 10, now)).toBe(false);
    expect(isResetPassed(null, now)).toBe(false);
    expect(isResetPassed(0, now)).toBe(false);
  });
});

describe('isSupersededRequest', () => {
  it('is true only when a newer request has started', () => {
    expect(isSupersededRequest(1, 2)).toBe(true);
    expect(isSupersededRequest(2, 2)).toBe(false);
  });
});

describe('fmtAgo', () => {
  const now = Date.parse('2026-10-29T12:00:00Z');
  it('returns "never" for null or missing', () => {
    expect(fmtAgo(null, now)).toBe('never');
    expect(fmtAgo(undefined, now)).toBe('never');
  });
  it('returns "unknown" for an unparseable date, never "Invalid Date"', () => {
    expect(fmtAgo('not a date', now)).toBe('unknown');
  });
  it('uses just now / min / h / d', () => {
    expect(fmtAgo('2026-10-29T11:59:30Z', now)).toBe('just now');
    expect(fmtAgo('2026-10-29T11:55:00Z', now)).toBe('5 min ago');
    expect(fmtAgo('2026-10-29T09:00:00Z', now)).toBe('3 h ago');
    expect(fmtAgo('2026-10-26T12:00:00Z', now)).toBe('3 d ago');
  });
  it('treats future timestamps (clock skew) as just now', () => {
    expect(fmtAgo('2026-10-29T12:05:00Z', now)).toBe('just now');
  });
  it('accepts a Date for now', () => {
    expect(fmtAgo('2026-10-29T09:00:00Z', new Date(now))).toBe('3 h ago');
  });
});

describe('fmtDate', () => {
  it('formats an ISO date as day month year in UTC', () => {
    expect(fmtDate('2026-10-03T23:30:00Z')).toBe('3 Oct 2026');
  });
  it('renders a dash for null or unparseable input', () => {
    expect(fmtDate(null)).toBe('—');
    expect(fmtDate('garbage')).toBe('—');
  });
});

describe('fmtDelta', () => {
  it('signs the change against the previous run', () => {
    expect(fmtDelta(72, 68)).toBe('+4 vs previous run');
    expect(fmtDelta(60, 68)).toBe('−8 vs previous run');
    expect(fmtDelta(68, 68)).toBe('No change vs previous run');
  });
  it('says so when there is no previous run or no score', () => {
    expect(fmtDelta(72, null)).toBe('No previous run');
    expect(fmtDelta(null, 68)).toBe('');
  });
});

describe('bandOf', () => {
  it('uses the Task 3 thresholds', () => {
    expect(bandOf(100)).toBe('good');
    expect(bandOf(80)).toBe('good');
    expect(bandOf(79.9)).toBe('warning');
    expect(bandOf(50)).toBe('warning');
    expect(bandOf(49)).toBe('critical');
    expect(bandOf(0)).toBe('critical');
  });
  it('returns none for null, undefined and NaN', () => {
    expect(bandOf(null)).toBe('none');
    expect(bandOf(undefined)).toBe('none');
    expect(bandOf(Number.NaN)).toBe('none');
  });
});

describe('parseRoute', () => {
  const TABS = ['overview', 'modules', 'ops', 'approvals'];
  const OVERVIEW = { tab: 'overview', detailId: null };
  it('parses tabs and module detail ids', () => {
    expect(parseRoute('#modules', TABS)).toEqual({ tab: 'modules', detailId: null });
    expect(parseRoute('#modules/shipping-invoices', TABS)).toEqual({ tab: 'modules', detailId: 'shipping-invoices' });
    expect(parseRoute('#ops', TABS)).toEqual({ tab: 'ops', detailId: null });
  });
  it('parses an ops run id, decoded per segment', () => {
    expect(parseRoute('#ops/run-1', TABS)).toEqual({ tab: 'ops', detailId: 'run-1' });
    expect(parseRoute('#ops/a%2Fb', TABS)).toEqual({ tab: 'ops', detailId: 'a/b' });
  });
  it('defaults to overview for empty, unknown or extra-segment hashes', () => {
    expect(parseRoute('', TABS)).toEqual(OVERVIEW);
    expect(parseRoute(null, TABS)).toEqual(OVERVIEW);
    expect(parseRoute('#nope', TABS)).toEqual(OVERVIEW);
    expect(parseRoute('#modules/a/b', TABS)).toEqual(OVERVIEW);
    expect(parseRoute('#ops/a/b', TABS)).toEqual(OVERVIEW);
    expect(parseRoute('#ops/', TABS)).toEqual(OVERVIEW);
    expect(parseRoute('#approvals/x', TABS)).toEqual(OVERVIEW);
    expect(parseRoute('#overview/x', TABS)).toEqual(OVERVIEW);
    expect(parseRoute('#modules/', TABS)).toEqual(OVERVIEW);
  });
  it('falls back to overview on a malformed escape instead of throwing', () => {
    expect(parseRoute('#modules/%E0%A4%A', TABS)).toEqual(OVERVIEW);
    expect(parseRoute('#%E0%A4%A', TABS)).toEqual(OVERVIEW);
  });
  it('keeps an encoded slash inside the id', () => {
    expect(parseRoute('#modules/a%2Fb', TABS)).toEqual({ tab: 'modules', detailId: 'a/b' });
  });
});

describe('escapeHtml', () => {
  it('neutralises markup', () => {
    expect(escapeHtml('<img onerror=x>')).toBe('&lt;img onerror=x&gt;');
    expect(escapeHtml(`a&b "c" 'd'`)).toBe('a&amp;b &quot;c&quot; &#39;d&#39;');
  });
  it('stringifies null and numbers safely', () => {
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(42)).toBe('42');
  });
});

describe('fmtPct', () => {
  it('formats a 0-1 utilization as a whole percent', () => {
    expect(fmtPct(0.01)).toBe('1%');
    expect(fmtPct(0)).toBe('0%');
    expect(fmtPct(0.456)).toBe('46%');
    expect(fmtPct(1)).toBe('100%');
  });
  it('shows "<1%" for a non-zero value that would round to zero', () => {
    expect(fmtPct(0.004)).toBe('<1%');
  });
  it('renders a dash for null and non-finite values', () => {
    expect(fmtPct(null)).toBe('—');
    expect(fmtPct(undefined)).toBe('—');
    expect(fmtPct(Number.NaN)).toBe('—');
  });
});

describe('fmtResetAt', () => {
  // Local-time constructors keep these tests independent of the machine's time zone.
  const now = new Date(2026, 9, 29, 10, 0).getTime();
  const sec = (d: Date): number => d.getTime() / 1000;
  it('says "today" with a 24 h local clock time', () => {
    expect(fmtResetAt(sec(new Date(2026, 9, 29, 14, 5)), now)).toBe('Resets today at 14:05');
  });
  it('says "tomorrow" for the next local day', () => {
    expect(fmtResetAt(sec(new Date(2026, 9, 30, 9, 0)), now)).toBe('Resets tomorrow at 09:00');
  });
  it('uses weekday and date further out', () => {
    expect(fmtResetAt(sec(new Date(2026, 10, 3, 9, 30)), now)).toBe('Resets Tue 3 Nov at 09:30');
  });
  it('says the reset time is unknown for missing or invalid input', () => {
    expect(fmtResetAt(null, now)).toBe('Reset time unknown');
    expect(fmtResetAt(0, now)).toBe('Reset time unknown');
    expect(fmtResetAt(Number.NaN, now)).toBe('Reset time unknown');
  });
});

describe('fmtDateTime', () => {
  it('formats an ISO timestamp in local time', () => {
    const iso = new Date(2026, 9, 3, 7, 4).toISOString();
    expect(fmtDateTime(iso)).toBe('3 Oct 2026, 07:04');
  });
  it('renders a dash for null or unparseable input', () => {
    expect(fmtDateTime(null)).toBe('—');
    expect(fmtDateTime('garbage')).toBe('—');
  });
});

describe('fmtDay', () => {
  it('formats a YYYY-MM-DD day as "29 Oct"', () => {
    expect(fmtDay('2026-10-29')).toBe('29 Oct');
    expect(fmtDay('2026-01-01')).toBe('1 Jan');
  });
  it('renders a dash for anything else', () => {
    expect(fmtDay('nope')).toBe('—');
    expect(fmtDay(null)).toBe('—');
  });
});

describe('fmtDuration', () => {
  it('uses seconds below a minute and minutes above', () => {
    expect(fmtDuration(1773)).toBe('1.8 s');
    expect(fmtDuration(400)).toBe('0.4 s');
    expect(fmtDuration(65_000)).toBe('1 min 5 s');
    expect(fmtDuration(3_600_000)).toBe('60 min 0 s');
  });
  it('renders a dash for null, negative and non-finite values', () => {
    expect(fmtDuration(null)).toBe('—');
    expect(fmtDuration(-1)).toBe('—');
    expect(fmtDuration(Number.NaN)).toBe('—');
  });
});

describe('fmtInt', () => {
  it('groups thousands', () => {
    expect(fmtInt(6916)).toBe('6,916');
    expect(fmtInt(0)).toBe('0');
  });
  it('renders a dash for null and non-finite values', () => {
    expect(fmtInt(null)).toBe('—');
    expect(fmtInt(Number.NaN)).toBe('—');
  });
});

describe('planBand', () => {
  it('maps the CLI rate-limit status to a band', () => {
    expect(planBand('allowed')).toBe('good');
    expect(planBand('allowed_warning')).toBe('warning');
    expect(planBand('rejected')).toBe('critical');
  });
  it('falls back to none for unknown statuses', () => {
    expect(planBand('something')).toBe('none');
    expect(planBand(null)).toBe('none');
  });
});

describe('statusBand / statusLabel', () => {
  it('maps run and invocation statuses to bands', () => {
    expect(statusBand('ok')).toBe('good');
    expect(statusBand('failed')).toBe('critical');
    expect(statusBand('error')).toBe('critical');
    expect(statusBand('paused')).toBe('warning');
    expect(statusBand('partial')).toBe('warning');
    expect(statusBand('usage_limited')).toBe('warning');
    expect(statusBand('over_budget')).toBe('warning');
    expect(statusBand('timeout')).toBe('warning');
    expect(statusBand('max_turns')).toBe('warning');
    expect(statusBand('running')).toBe('none');
    expect(statusBand('mystery')).toBe('none');
  });
  it('turns snake_case into words and never returns undefined', () => {
    expect(statusLabel('usage_limited')).toBe('usage limited');
    expect(statusLabel('ok')).toBe('ok');
    expect(statusLabel(null)).toBe('unknown');
  });
});

describe('decisionMessage', () => {
  it('words each server reason and falls back by status', () => {
    expect(decisionMessage(409, 'already_decided')).toBe('Already decided (maybe from Telegram or the CLI).');
    expect(decisionMessage(409, 'not_open')).toBe('This card is not open for a decision.');
    expect(decisionMessage(404, 'not_found')).toBe('This card no longer exists.');
    expect(decisionMessage(403, 'forbidden')).toBe('The hub refused this request (same-origin check). Reload the page and try again.');
    expect(decisionMessage(500, 'internal')).toBe('The hub hit an error (500). Try again.');
    expect(decisionMessage(0)).toBe("Couldn't reach the hub. Try again.");
    expect(decisionMessage(418, 'weird<b>')).toBe('The hub hit an error (418). Try again.');
  });
});

describe('bulkApproveSummary', () => {
  const hub = { runner: 'hub', release: null };
  const claude = { runner: 'claude', release: null };
  const release = { runner: 'hub', release: { version: '0.2.0' } };
  it('says what approving the selection starts, by kind', () => {
    expect(bulkApproveSummary([hub, hub, claude])).toBe(
      'Approve 3 cards? 2 start hub workers, one at a time; each pushes a hub/* branch to origin. 1 goes to the Claude session.');
    expect(bulkApproveSummary([hub])).toBe('Approve 1 card? 1 starts a hub worker; it pushes a hub/* branch to origin.');
    expect(bulkApproveSummary([claude, claude])).toBe('Approve 2 cards? 2 go to the Claude session.');
  });
  it('calls out a release, which also pushes a tag', () => {
    expect(bulkApproveSummary([release, hub])).toBe(
      'Approve 2 cards? 1 starts a hub worker; it pushes a hub/* branch to origin. 1 starts a release: a hub/* branch and the vX.Y.Z tag. main is never pushed.');
  });
});

describe('bulkResultMessage', () => {
  it('counts what went through and what failed', () => {
    expect(bulkResultMessage('approve', 5, 0)).toBe('Approved 5 cards.');
    expect(bulkResultMessage('reject', 1, 0)).toBe('Rejected 1 card.');
    expect(bulkResultMessage('approve', 4, 1)).toBe('Approved 4 of 5 cards. 1 failed; the reason is on the card.');
    expect(bulkResultMessage('reject', 0, 2)).toBe('Rejected 0 of 2 cards. 2 failed; the reason is on each card.');
  });
  it('reports cards skipped because they wait on dependencies', () => {
    expect(bulkResultMessage('approve', 3, 0, 2)).toBe('Approved 3 cards. 2 waiting on dependencies, skipped.');
    expect(bulkResultMessage('approve', 1, 1, 1)).toBe('Approved 1 of 2 cards. 1 failed; the reason is on the card. 1 waiting on dependencies, skipped.');
    expect(bulkResultMessage('approve', 2, 0, 0)).toBe('Approved 2 cards.');
  });
});

describe('dependency wording', () => {
  const w = [{ id: 'aaaa1111', title: 'Time machine 1', status: 'running' }, { id: 'ffff0000', title: '(unknown card)', status: 'missing' }];
  it('lists what an open card waits for, or nothing', () => {
    expect(waitingList(w)).toBe('aaaa1111 Time machine 1 (running), ffff0000 (unknown card) (no such card)');
    expect(waitsForText(w)).toBe('Waits for: aaaa1111 Time machine 1 (running), ffff0000 (unknown card) (no such card)');
    expect(waitsForText([])).toBeNull();
    expect(waitsForText(undefined)).toBeNull();
  });
  it('the tooltip names each reason; a done-but-not-integrated dependency says why and links to its branch row', () => {
    const deps = [
      { id: 'aaaa1111', title: 'Plan 1', status: 'open', reason: 'not done', detail: null },
      { id: 'e52e6aaa', title: 'What-if 1', status: 'done', reason: 'done, not integrated', detail: 'backend-tests failed' },
      { id: 'bbbb2222', title: 'Old', status: 'done', reason: 'done, not integrated', detail: null },
      { id: 'ffff0000', title: '(unknown card)', status: 'missing', reason: 'missing', detail: null },
    ];
    expect(waitsForText(deps)).toBe('Waits for: aaaa1111 Plan 1 (open), e52e6aaa What-if 1 (done, not integrated: backend-tests failed), '
      + 'bbbb2222 Old (done, not integrated), ffff0000 (unknown card) (no such card)');
    expect(deps.map(isDoneNotIntegrated)).toEqual([false, true, true, false]);
    expect(deps.map(waitingHref)).toEqual([null, '#branches/e52e6aaa', '#branches/bbbb2222', null]);
  });
  it('a branches route carries the card id', () => {
    expect(parseRoute('#branches/e52e6aaa', ['overview', 'branches'])).toEqual({ tab: 'branches', detailId: 'e52e6aaa' });
  });
  it('labels an approved card held back by the queue', () => {
    expect(approvedWaitingLabel(w)).toBe('Approved · waiting for aaaa1111, ffff0000');
    expect(approvedWaitingLabel([])).toBeNull();
  });
  it('words the 409 waiting_on reason', () => {
    expect(decisionMessage(409, 'waiting_on')).toBe('This card waits for another card to be done and integrated first.');
  });
});

describe('upNext', () => {
  const c = (id: string, decidedAt: string, runner = 'hub', createdAt = '2026-11-01T00:00:00Z') => ({ id, decidedAt, runner, createdAt });
  it('orders approved cards as the worker takes them and numbers the hub worker\'s turns', () => {
    const out = upNext([
      c('b', '2026-11-02T02:00:00.002Z'), c('t', '2026-11-02T01:00:00Z', 'claude'),
      c('a', '2026-11-02T02:00:00.001Z'), c('z', '2026-11-02T02:00:00.002Z', 'hub', '2026-10-31T00:00:00Z'),
    ]);
    expect(out.map((x) => [x.id, x.position])).toEqual([['t', null], ['a', 1], ['z', 2], ['b', 3]]);
  });
  it('leaves the input untouched', () => {
    const input = [c('b', '2026-11-02T02:00:00Z'), c('a', '2026-11-02T01:00:00Z')];
    upNext(input);
    expect(input.map((x) => x.id)).toEqual(['b', 'a']);
  });
});

describe('autoQueue', () => {
  const c = (id: string, severity: string, createdAt: string) => ({ id, severity, createdAt, decidedVia: 'auto', runner: 'hub' });
  it('orders auto cards as the worker takes them (medium before low, oldest first) and numbers them', () => {
    const out = autoQueue([
      c('l1', 'low', '2026-11-01T00:00:00Z'), c('m2', 'medium', '2026-11-02T00:00:00Z'), c('m1', 'medium', '2026-11-01T00:00:00Z'),
    ]);
    expect(out.map((x) => [x.id, x.autoTurn])).toEqual([['m1', 1], ['m2', 2], ['l1', 3]]);
  });
});

describe('haltText', () => {
  it('says the worker stopped, after how many failures, when, and the last error', () => {
    const now = Date.parse('2026-11-02T04:00:00.000Z');
    expect(haltText({ at: '2026-11-02T03:40:00.000Z', failures: 3, reason: 'worker ended with status error: Failed to authenticate' }, now))
      .toBe('Worker stopped 20 min ago after 3 failed cards in a row. Last error: worker ended with status error: Failed to authenticate');
    expect(haltText({ at: '', failures: 3, reason: 'x' }, now)).toBe('Worker stopped after 3 failed cards in a row. Last error: x');
  });
});

describe('haltHelp', () => {
  it('says what to do for the usual causes, in plain words', () => {
    expect(haltHelp('worker isolation breach: plugins loaded: cc-plugin-privacy'))
      .toBe('Claude Code loaded a plugin the worker does not allow (usually after a Claude Code update). Ask Claude to update the hub, then resume.');
    expect(haltHelp('worker ended with status error: Failed to authenticate'))
      .toBe('The Claude login has expired. Run claude once in a terminal and sign in, then resume.');
    expect(haltHelp('Worker run failed: npm ci failed (timed out):'))
      .toBe('A setup step timed out, usually the Mac sleeping or the network dropping. It tries again by itself within an hour, or Resume now.');
    expect(haltHelp('something else')).toBe('Fix the cause, then resume. It also tries again by itself within an hour.');
  });
});

describe('fmtElapsed', () => {
  it('words running time for the Now strip', () => {
    expect(fmtElapsed(45_000)).toBe('45 s');
    expect(fmtElapsed(20 * 60_000 + 5_000)).toBe('20 min');
    expect(fmtElapsed(3_723_000)).toBe('1 h 2 min');
    expect(fmtElapsed(-1)).toBe('—');
  });
});

describe('reviewStartMessage', () => {
  it('explains why a review did not start', () => {
    expect(reviewStartMessage(409, 'busy')).toBe('A review is already in progress.');
    expect(reviewStartMessage(409, 'busy', 'light review (dashboard light) since 2026-11-10T08:00:00.000Z is still running'))
      .toBe('A review is already in progress: light review (dashboard light) since 2026-11-10T08:00:00.000Z is still running.');
    expect(reviewStartMessage(409, 'no_service')).toBe('Reviews can only be started while hub serve is running.');
    expect(reviewStartMessage(409, 'paused')).toBe('The hub is paused for the usage limit; reviews resume when it ends.');
    expect(reviewStartMessage(0)).toBe("Couldn't reach the hub. Try again.");
    expect(reviewStartMessage(500)).toBe('The hub hit an error (500). Try again.');
  });
});

describe('taskPayload', () => {
  const draft = { title: '  Market scan ', detail: 'd', moduleId: 'project' };

  it('maps the form choice to runner and role; Research (web) is a hub researcher', () => {
    expect(TASK_CHOICES.map((c) => c.key)).toEqual(['claude', 'hub', 'research']);
    expect(TASK_CHOICES[2]?.label).toMatch(/^Research \(web\)/);
    expect(taskPayload({ ...draft, choice: 'research' }))
      .toEqual({ title: 'Market scan', detail: 'd', moduleId: 'project', runner: 'hub', role: 'researcher' });
    expect(taskPayload({ ...draft, choice: 'hub' })).toMatchObject({ runner: 'hub', role: 'fixer' });
    expect(taskPayload({ ...draft, choice: 'claude' })).toMatchObject({ runner: 'claude', role: 'fixer' });
    expect(taskPayload({ ...draft, choice: '??' })).toMatchObject({ runner: 'claude', role: 'fixer' });
  });
});

describe('isWebWork', () => {
  it('marks researcher cards, runs and jobs with the "web" badge, and nothing else', () => {
    expect(WEB_BADGE).toBe('web');
    expect(isWebWork({ workerRole: 'researcher' })).toBe(true);
    expect(isWebWork({ workerRole: 'fixer' })).toBe(false);
    expect(isWebWork({ workerRole: null })).toBe(false);
    expect(isWebWork({})).toBe(false);
    expect(isWebWork(null)).toBe(false);
  });
});

describe('taskSaveMessage', () => {
  it('words a rejected task form', () => {
    expect(taskSaveMessage(400, 'title must be 1–120 characters')).toBe('title must be 1–120 characters');
    expect(taskSaveMessage(413)).toBe('That description is too long.');
    expect(taskSaveMessage(0)).toBe("Couldn't reach the hub. Try again.");
  });
});

describe('integrationText', () => {
  const base = { head: 'abcdef123456', merged: 0, sinceCheck: 0, lastCheck: null, blocked: null, conflicts: [] };
  it('says nothing is waiting before the first merge', () => {
    expect(integrationText({ ...base, head: null })).toBe('No cards merged yet. Cards whose checks pass are merged here as they finish.');
  });
  it('counts merged cards and the last check', () => {
    expect(integrationText({ ...base, merged: 12, sinceCheck: 2, lastCheck: { sha: 'abcdef1', at: '2026-11-05T03:00:00Z', line: 'checks passed' } }))
      .toBe('12 cards merged (head abcdef1). Last full checks: checks passed, 2 merged since.');
  });
  it('leads with a block', () => {
    expect(integrationText({ ...base, merged: 4, blocked: 'origin/main conflicts with hub/integration; resolve it by hand' }))
      .toMatch(/^Blocked: origin\/main conflicts/);
  });
});
