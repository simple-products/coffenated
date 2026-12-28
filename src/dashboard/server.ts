import http from 'node:http';
import type { OnboardDeps } from '../onboarding/onboard.js';
import type { UsageReport } from '../projects/usage.js';
import { ONBOARDING_PATH, onboardingRoute, SETTINGS_PATH, settingsRoute } from './onboardingRoutes.js';
import { CONVENTIONS_PATH, conventionsRoute, FEEDBACK_PATH, feedbackRoute, type FeedbackRouteDeps, type FeedbackScope } from './feedbackRoutes.js';
import type { FeedbackStore } from '../feedback/store.js';
import type { LearnDeps } from '../feedback/learn.js';
import type { AddressInfo } from 'node:net';
import {
  buildApprovals, buildModuleDetail, buildModules, buildOps, buildOverview, toApprovalCard, type PayloadDeps,
} from './payloads.js';
import { isTaskRole, TaskInputError, type Card, type CardRunner, type TaskRole } from '../approvals/cardStore.js';
import { readJsonBody } from './body.js';
import { taskModuleId, type ModuleDef } from '../modules.js';
import { readAlertState, supervisorHeartbeat } from '../supervisor/alerts.js';
import { clearHalt } from '../workers/halt.js';
import { BRANCH_HOURS, buildBranches } from './branches.js';
import { buildDelivery, DELIVERY_PERIODS, type Period } from './delivery.js';
import { buildNow } from './now.js';
import { buildCardResult } from './cardResult.js';
import { buildTeam, buildTeamPlayback, TEAM_HOURS } from './team.js';
import { buildTimeline, TIMELINE_HOURS } from './timeline.js';
import { isPeriod } from '../productivity/reads.js';
import { readAsset, readPage, type StaticFile } from './static.js';
import type { ReviewStart } from '../serveLink.js';
import { accessOf, appRoute, isPublicPath, sameOriginAction, type Access, type AppDeps } from './appRoutes.js';

export interface DashboardServerDeps extends PayloadDeps {
  publicDir: string;
  now?: () => Date;
  /** One-line error sink; defaults to stderr. */
  log?: (line: string) => void;
  /** Applied to logged messages. */
  redact?: (s: string) => string;
  /** Called after a card is approved from the dashboard (kicks the worker queue). */
  onApproved?: () => void;
  /** Queued cards a dashboard decision just opened (sent to Telegram under `hub serve`). */
  onCardsOpened?: (cards: Card[]) => void;
  /**
   * Starts a review now: directly under `hub serve`, or as a request to a running `hub serve` from a separate
   * `hub dashboard` ('no_service' when none is running). A busy answer carries the reason.
   */
  startReview?: (type: 'light' | 'full') => ReviewStart;
  /** A worker queue picks up approved cards: hub serve's heartbeat, for a separate `hub dashboard`. */
  workerAttached?: () => boolean;
  /** Onboarding new projects and editing their priority and cap (Projects tab); absent = read-only. */
  onboarding?: OnboardDeps;
  /** Token use and queues per project (GET /api/usage); absent = 404. */
  usage?: (now: Date) => UsageReport;
  /** The configured project's bundle for learning conventions (Projects tab); absent = no conventions routes. */
  learner?: LearnDeps['boot'];
  /** Another active project's stores, for `?project=<id>` on any route; null when it is not active. */
  forProject?: (id: string) => ProjectScope | null;
  /** Where a project's conventions.md lives (tests); default the project's directory. */
  conventionsPath?: (projectId: string) => string;
  /** Start a review of another project (under hub serve). */
  startReviewFor?: (projectId: string, type: 'light' | 'full') => ReviewStart;
  /** The installable app: paired devices, push, the all-projects home. Absent = this machine only, no push. */
  app?: AppDeps;
}

/** What `?project=<id>` swaps in: the views that follow it (overview, modules, work, delivery, branches) read these. */
export type ProjectScope = Pick<PayloadDeps, 'config' | 'review' | 'cards' | 'modules'> & {
  feedback?: FeedbackStore;
  learner?: LearnDeps['boot'];
};

/**
 * The deps for the project a request names (`?project=`). Hub-wide views (runs, timeline, team, ops) are unaffected.
 * Null: the project is not active (404).
 */
function scoped(d: DashboardServerDeps, asked: string | null): DashboardServerDeps | null {
  if (!asked || asked === d.config.projectId) return d;
  const s = d.forProject?.(asked) ?? null;
  if (!s) return null;
  const { startReview: _primaryReview, feedback: _f, learner: _l, ...rest } = d;
  return {
    ...rest, ...s,
    ...(d.startReviewFor ? { startReview: (type: 'light' | 'full') => (d.startReviewFor as NonNullable<typeof d.startReviewFor>)(asked, type) } : {}),
  };
}

function feedbackDeps(hub: DashboardServerDeps, d: DashboardServerDeps): FeedbackRouteDeps {
  const scope = (id: string): FeedbackScope | null => {
    const s = id === hub.config.projectId ? hub : hub.forProject?.(id) ?? null;
    if (!s?.feedback || !s.learner) return null;
    return {
      projectId: id, cards: s.cards, feedback: s.feedback as FeedbackStore, learner: s.learner,
      ...(hub.conventionsPath ? { conventionsPath: hub.conventionsPath(id) } : {}),
    };
  };
  return {
    sendJson, allowed: isSameOriginAction, redact: hub.redact ?? ((x) => x), log: hub.log ?? ((l) => console.error(l)),
    scope, current: d.config.projectId, ...(hub.onApproved ? { onApproved: hub.onApproved } : {}),
  };
}

const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
  + "frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const DEFAULT_DAYS = 14;
const RUNS_LIMIT = 50;
const THREAD_LIMIT = 200;
const MAX_LIMIT = 200;
/** Write routes: POST /api/approvals/<id>/approve|reject, /api/reviews/light|full, /api/tasks, /api/worker/resume. */
const DECISION_PATH = /^\/api\/approvals\/([^/]+)\/(approve|reject)$/;
const REVIEW_PATH = /^\/api\/reviews\/(light|full)$/;
const RESUME_PATH = '/api/worker/resume';
const TASKS_PATH = '/api/tasks';
/** Decision POSTs carry no body (anything sent is discarded); a task POST body is capped at this size. */
const MAX_DISCARD_BYTES = 16_384;

function clampInt(raw: string | null, min: number, max: number, fallback: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function send(res: http.ServerResponse, status: number, body: Buffer | string, contentType: string, extra: http.OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { 'Content-Type': contentType, ...extra });
  res.end(body);
}

function sendJson(res: http.ServerResponse, status: number, value: unknown): void {
  send(res, status, JSON.stringify(value), 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' });
}

const notFound = (res: http.ServerResponse): void => sendJson(res, 404, { error: 'not found' });

function sendPage(res: http.ServerResponse, file: StaticFile | null): void {
  if (!file) return notFound(res);
  send(res, 200, file.body, file.contentType, { 'Cache-Control': 'no-store' });
}

async function handleRoot(res: http.ServerResponse, d: DashboardServerDeps): Promise<void> {
  sendPage(res, await readPage(d.publicDir, 'index.html'));
}

async function handleAsset(pathname: string, res: http.ServerResponse, d: DashboardServerDeps): Promise<void> {
  let rel: string;
  try {
    rel = decodeURIComponent(pathname.slice('/assets/'.length));
  } catch {
    return notFound(res);
  }
  const file = await readAsset(d.publicDir, rel);
  if (!file) return notFound(res);
  send(res, 200, file.body, file.contentType);
}

function runsRoute(parts: string[], url: URL, res: http.ServerResponse, d: DashboardServerDeps): boolean {
  if (parts[0] !== 'runs') return false;
  const q = url.searchParams;
  const offset = clampInt(q.get('offset'), 0, Number.MAX_SAFE_INTEGER, 0);
  if (parts.length === 1) {
    sendJson(res, 200, d.ops.listRuns(clampInt(q.get('limit'), 1, MAX_LIMIT, RUNS_LIMIT), offset));
    return true;
  }
  if (parts.length !== 2) return false;
  const page = d.ops.threadPage(parts[1] as string, offset, clampInt(q.get('limit'), 1, MAX_LIMIT, THREAD_LIMIT));
  if (page) sendJson(res, 200, page);
  else notFound(res);
  return true;
}

async function apiRoute(parts: string[], url: URL, res: http.ServerResponse, d: DashboardServerDeps, now: Date): Promise<void> {
  const [head, id] = parts;
  if (parts.length === 1 && head === 'overview') return sendJson(res, 200, await buildOverview(d, now));
  if (parts.length === 1 && head === 'modules') return sendJson(res, 200, buildModules(d, now));
  if (parts.length === 2 && head === 'modules') {
    const detail = buildModuleDetail(d, id as string, now);
    return detail ? sendJson(res, 200, detail) : notFound(res);
  }
  if (parts.length === 1 && head === 'approvals') return sendJson(res, 200, buildApprovals(d, now));
  if (parts.length === 1 && head === 'timeline') {
    const asked = Number(url.searchParams.get('hours'));
    const hours = (TIMELINE_HOURS as readonly number[]).includes(asked) ? asked : TIMELINE_HOURS[0];
    return sendJson(res, 200, buildTimeline(d, now, hours));
  }
  if (parts.length === 1 && head === 'branches') {
    const raw = url.searchParams.get('hours');
    const asked = raw === null || raw.trim() === '' ? NaN : Number(raw);
    const hours = (BRANCH_HOURS as readonly number[]).includes(asked) ? asked : BRANCH_HOURS[0];
    return sendJson(res, 200, await buildBranches(d, now, hours));
  }
  if (parts.length === 1 && head === 'delivery') {
    const asked = url.searchParams.get('period') ?? '';
    const period = (DELIVERY_PERIODS as readonly string[]).includes(asked) ? (asked as Period) : DELIVERY_PERIODS[0];
    return sendJson(res, 200, await buildDelivery(d, now, period));
  }
  if (head === 'team' && (parts.length === 1 || (parts.length === 2 && id === 'playback'))) {
    const asked = Number(url.searchParams.get('hours'));
    const hours = (TEAM_HOURS as readonly number[]).includes(asked) ? asked : TEAM_HOURS[0];
    return sendJson(res, 200, parts.length === 1 ? buildTeam(d, now, hours) : buildTeamPlayback(d, now, hours));
  }
  if (parts.length === 1 && head === 'now') {
    return sendJson(res, 200, buildNow({ ...d, workerQueue: workerAttached(d), budgets: d.config.budgets }, now));
  }
  if (parts.length === 1 && head === 'supervisor') {
    const state = readAlertState(d.trace);
    return sendJson(res, 200, {
      generatedAt: now.toISOString(), ...state, heartbeat: supervisorHeartbeat(state.checkedAt, now.getTime()),
    });
  }
  if (parts.length === 1 && head === 'productivity') {
    if (!d.productivity) return notFound(res);
    const q = url.searchParams;
    const raw = q.get('period');
    const project = q.get('project') ?? undefined;
    const node = q.get('node') ?? undefined;
    return sendJson(res, 200, d.productivity.build({
      period: isPeriod(raw) ? raw : '7d', ...(project ? { project } : {}), ...(node ? { node } : {}),
    }, now));
  }
  if (parts.length === 3 && head === 'cards' && parts[2] === 'productivity') {
    const detail = d.productivity?.cardDetail(id as string) ?? null;
    return detail ? sendJson(res, 200, detail) : notFound(res);
  }
  if (parts.length === 3 && head === 'cards' && parts[2] === 'result') {
    const card = d.cards.get(id as string);
    if (!card) return notFound(res);
    const repoUrl = d.projects?.list(now).find((p) => p.id === d.config.projectId)?.repoUrl ?? d.config.observedRemote ?? null;
    return sendJson(res, 200, await buildCardResult(card, {
      ops: d.ops, repo: d.config.observedRepoPath, mainBranch: d.config.observedBranch, repoUrl,
      ...(d.exec ? { exec: d.exec } : {}), ...(d.redact ? { redact: d.redact } : {}),
    }));
  }
  if (parts.length === 1 && head === 'usage') return d.usage ? sendJson(res, 200, d.usage(now)) : notFound(res);
  if (parts.length === 1 && head === 'projects') {
    // hubProject: the one in hub.config.json, shown when the dashboard names no project.
    return d.projects ? sendJson(res, 200, { generatedAt: now.toISOString(), hubProject: d.config.projectId, projects: d.projects.list(now) }) : notFound(res);
  }
  if (parts.length === 1 && head === 'ops') {
    return sendJson(res, 200, buildOps(d, now, clampInt(url.searchParams.get('days'), 1, 90, DEFAULT_DAYS)));
  }
  if (!runsRoute(parts, url, res, d)) notFound(res);
}

async function handleApi(url: URL, res: http.ServerResponse, d: DashboardServerDeps): Promise<void> {
  let parts: string[];
  try {
    parts = url.pathname.split('/').slice(2).map(decodeURIComponent);
  } catch {
    return notFound(res);
  }
  if (parts.some((p) => p === '' || p.includes('/'))) return notFound(res);
  await apiRoute(parts, url, res, d, (d.now ?? (() => new Date()))());
}

/**
 * Drop any request body without buffering or waiting for it. Past the cap we stop reading (pause) rather than
 * destroy, so a response already queued is still delivered; `Connection: close` then ends the socket after it.
 */
function discardBody(req: http.IncomingMessage, res: http.ServerResponse): void {
  let seen = 0;
  res.setHeader('Connection', 'close');
  req.on('error', () => undefined);
  req.on('data', (chunk: Buffer) => {
    seen += chunk.length;
    if (seen > MAX_DISCARD_BYTES) req.pause();
  });
}

/** Who each request is, set once the host guard passed (see accessOf). */
const ACCESS = new WeakMap<http.IncomingMessage, { access: Access; remoteOrigin: string | null }>();

/**
 * CSRF guard: the dashboard's custom header, and Origin exactly the origin the page came from: this host over http
 * on this machine, the proxy's https origin for a paired device.
 */
function isSameOriginAction(req: http.IncomingMessage): boolean {
  const a = ACCESS.get(req) ?? { access: { local: true, device: null }, remoteOrigin: null };
  return sameOriginAction(req, a.access, a.remoteOrigin);
}

/**
 * Order (host guard already passed): same-origin + header (403), then the card store (404/409/200). A card whose
 * dependencies are not done and integrated can be approved; the worker starts it once they are (`waitingOn` on the card).
 */
function handleDecision(match: RegExpExecArray, req: http.IncomingMessage, res: http.ServerResponse, d: DashboardServerDeps): void {
  discardBody(req, res);
  if (!isSameOriginAction(req)) return sendJson(res, 403, { error: 'forbidden' });
  let id: string;
  try {
    id = decodeURIComponent(match[1] as string);
  } catch {
    return sendJson(res, 404, { error: 'not_found' });
  }
  const decision = match[2] === 'approve' ? 'approve' : 'reject';
  const result = d.cards.decide(id, decision, 'dashboard');
  if (!result.ok && result.reason === 'waiting_on') return sendJson(res, 409, { error: 'waiting_on', waitingOn: result.waitingOn });
  if (!result.ok) return sendJson(res, result.reason === 'not_found' ? 404 : 409, { error: result.reason });
  const card = toApprovalCard(result.card, d.modules, d.cards, d.feedback);
  refillOpen(d);
  if (decision === 'reject') return sendJson(res, 200, { card });
  try {
    d.onApproved?.();
  } catch (err) {
    logFailure(err, d); // the card is approved; the queue also picks it up on its next kick
  }
  // queued: a worker queue is attached (hub serve); under `hub dashboard` alone the card waits for it.
  sendJson(res, 200, { card, queued: workerAttached(d) });
}

/** Inside hub serve the queue is attached when its kick is; a separate dashboard asks the heartbeat. */
const workerAttached = (d: DashboardServerDeps): boolean => (d.workerAttached ? d.workerAttached() : d.onApproved !== undefined);

/** A decision frees an open slot: the oldest queued card takes it now rather than at the next review. */
function refillOpen(d: DashboardServerDeps): void {
  try {
    const opened = d.cards.promoteQueued();
    if (opened.length > 0) d.onCardsOpened?.(opened);
  } catch (err) {
    logFailure(err, d); // the decision stands; the next review promotes again
  }
}

/** Same guard as decisions: clear the worker halt and kick the queue (a separate hub serve picks it up on its beat). */
function handleResume(req: http.IncomingMessage, res: http.ServerResponse, d: DashboardServerDeps): void {
  discardBody(req, res);
  if (!isSameOriginAction(req)) return sendJson(res, 403, { error: 'forbidden' });
  clearHalt(d.trace);
  try {
    d.onApproved?.();
  } catch (err) {
    logFailure(err, d);
  }
  sendJson(res, 200, { resumed: true });
}

/** Same guard as decisions; 409 no_service without a scheduler, 409 busy (with the reason), else 202. */
function handleStartReview(match: RegExpExecArray, req: http.IncomingMessage, res: http.ServerResponse, d: DashboardServerDeps): void {
  discardBody(req, res);
  if (!isSameOriginAction(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (!d.startReview) return sendJson(res, 409, { error: 'no_service' });
  const started = d.startReview(match[1] === 'full' ? 'full' : 'light');
  if (started.status === 'busy') {
    const reason = d.redact ? d.redact(started.reason) : started.reason;
    return sendJson(res, 409, { error: 'busy', reason });
  }
  if (started.status !== 'started') return sendJson(res, 409, { error: started.status });
  sendJson(res, 202, { started: true });
}

/**
 * `{ title, detail?, runner, moduleId?, role? }` from the task form, or null (moduleId omitted → project; unknown →
 * null; role omitted → fixer; unknown → null). Lengths are checked by the card store.
 */
function taskInput(
  v: unknown, modules: ModuleDef[],
): { title: string; detail: string; runner: CardRunner; moduleId: string; role: TaskRole } | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const { title, detail, runner, moduleId: rawModule, role = 'fixer' } = v as Record<string, unknown>;
  if (typeof title !== 'string' || (detail !== undefined && typeof detail !== 'string')) return null;
  if (runner !== 'hub' && runner !== 'claude') return null;
  if (!isTaskRole(role)) return null;
  if (rawModule !== undefined && typeof rawModule !== 'string') return null;
  const moduleId = taskModuleId(modules, rawModule);
  return moduleId ? { title, detail: detail ?? '', runner, moduleId, role } : null;
}

/** Owner task from the dashboard: created approved (writing it is the decision); hub tasks kick the queue. */
async function handleNewTask(req: http.IncomingMessage, res: http.ServerResponse, d: DashboardServerDeps): Promise<void> {
  if (!isSameOriginAction(req)) {
    discardBody(req, res);
    return sendJson(res, 403, { error: 'forbidden' });
  }
  const body = await readJsonBody(req, MAX_DISCARD_BYTES);
  if (!body.ok) {
    res.setHeader('Connection', 'close');
    return sendJson(res, body.status, { error: body.status === 413 ? 'too_large' : 'bad_request' });
  }
  const input = taskInput(body.value, d.modules);
  if (!input) return sendJson(res, 400, { error: 'bad_request' });
  let card;
  try {
    card = d.cards.createTask({ ...input, source: 'owner', status: 'approved', via: 'dashboard' });
  } catch (err) {
    if (err instanceof TaskInputError) return sendJson(res, 400, { error: 'bad_request', message: err.message });
    throw err;
  }
  if (card.runner === 'hub') {
    try {
      d.onApproved?.();
    } catch (err) {
      logFailure(err, d);
    }
  }
  sendJson(res, 201, { card: toApprovalCard(card, d.modules, d.cards, d.feedback) });
}

async function route(req: http.IncomingMessage, res: http.ServerResponse, d: DashboardServerDeps): Promise<void> {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return sendJson(res, 400, { error: 'bad request' });
  }
  const p = url.pathname;
  const hub = d;
  if (d.app) {
    const access = ACCESS.get(req)?.access ?? { local: true, device: null };
    const handled = await appRoute(p, req, res, {
      app: d.app, access, sendJson, now: d.now ?? (() => new Date()), log: (l) => (d.log ?? console.error)((d.redact ?? ((s: string) => s))(l)),
    });
    if (handled) return;
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && (p === '/pair' || p === '/manifest.webmanifest' || p === '/sw.js')) {
    return sendPage(res, await readPage(d.publicDir, p === '/pair' ? 'pair.html' : p === '/sw.js' ? 'sw.js' : 'manifest.webmanifest'));
  }
  const scopedDeps = scoped(d, url.searchParams.get('project'));
  if (!scopedDeps) {
    req.resume();
    return sendJson(res, 404, { error: 'unknown_project' });
  }
  d = scopedDeps;
  const fb = FEEDBACK_PATH.exec(p);
  if (fb) return feedbackRoute(fb, req, res, feedbackDeps(hub, d));
  const conv = CONVENTIONS_PATH.exec(p);
  if (conv) return conventionsRoute(conv, req, res, feedbackDeps(hub, d));
  const settings = SETTINGS_PATH.exec(p);
  if (settings && d.onboarding) {
    return settingsRoute(settings, req, res, {
      onboarding: d.onboarding, sendJson, allowed: isSameOriginAction, redact: d.redact ?? ((s) => s),
      log: d.log ?? ((l) => console.error(l)),
    });
  }
  const onboard = ONBOARDING_PATH.exec(p);
  if (onboard && d.onboarding) {
    return onboardingRoute(onboard, req, res, {
      onboarding: d.onboarding, sendJson, allowed: isSameOriginAction, redact: d.redact ?? ((s) => s),
      log: d.log ?? ((l) => console.error(l)),
    });
  }
  const decision = DECISION_PATH.exec(p);
  if (decision && req.method === 'POST') return handleDecision(decision, req, res, d);
  const review = REVIEW_PATH.exec(p);
  if (review && req.method === 'POST') return handleStartReview(review, req, res, d);
  if (p === TASKS_PATH && req.method === 'POST') return handleNewTask(req, res, d);
  if (p === RESUME_PATH && req.method === 'POST') return handleResume(req, res, d);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const post = decision || review || p === TASKS_PATH || p === RESUME_PATH;
    return sendJson(res.setHeader('Allow', post ? 'POST' : 'GET, HEAD'), 405, { error: 'method not allowed' });
  }
  if (p === '/') return handleRoot(res, d);
  if (p.startsWith('/assets/')) return handleAsset(p, res, d);
  if (p === '/api' || p.startsWith('/api/')) return handleApi(url, res, d);
  notFound(res);
}

/**
 * DNS-rebinding guard (the dashboard has no token): the Host header must name this machine's loopback
 * on the port actually bound, so a page on another hostname pointed at 127.0.0.1 gets nothing.
 */
function isAllowedHost(host: string | undefined, port: number): boolean {
  return host !== undefined && [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host);
}

function logFailure(err: unknown, d: DashboardServerDeps): void {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const masked = (d.redact ?? ((s: string) => s))(raw).replace(/\s+/g, ' ');
  (d.log ?? console.error)(`dashboard: internal error: ${masked}`);
}

export function createDashboardServer(deps: DashboardServerDeps): http.Server {
  const server = http.createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', CSP);
    const port = (server.address() as AddressInfo | null)?.port;
    const access = port === undefined ? 'host' : accessOf(req, isAllowedHost(req.headers.host, port), deps.app);
    if (access === 'host') return sendJson(res, 403, { error: 'forbidden host' });
    ACCESS.set(req, { access, remoteOrigin: deps.app?.remoteOrigin ?? null });
    if (!access.local && !access.device) {
      // Through the proxy without a paired device: only the pairing page and the app's static files.
      let p = '/';
      try {
        p = new URL(req.url ?? '/', 'http://localhost').pathname;
      } catch { /* route() answers 400 */ }
      if (!isPublicPath(p)) {
        req.resume();
        if (p === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
          res.writeHead(302, { Location: '/pair', 'Cache-Control': 'no-store' });
          return void res.end();
        }
        return sendJson(res, 401, { error: 'pair_required' });
      }
    }
    route(req, res, deps).catch((err: unknown) => {
      try {
        logFailure(err, deps);
      } catch {
        // logging must never take the server down
      }
      if (res.headersSent) res.destroy();
      else sendJson(res, 500, { error: 'internal' });
    });
  });
  return server;
}
