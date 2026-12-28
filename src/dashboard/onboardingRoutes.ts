import type http from 'node:http';
import {
  analyseProject, approveProject, getOnboarding, isPriority, listOnboarding, OnboardError, proposalContents,
  registerProject, rejectProject, type OnboardDeps, type OnboardingRecord,
} from '../onboarding/onboard.js';
import { readJsonBody } from './body.js';
import { writeSettings } from '../projects/runtime.js';

/**
 * Onboarding from the dashboard:
 * - GET  /api/onboarding                      projects added by onboarding, with what is running now
 * - GET  /api/onboarding/<id>                 one project and its proposed files
 * - POST /api/onboarding                      { url, id?, name?, branch?, priority? }: register, then analyse in the background
 * - POST /api/onboarding/<id>/approve|reject  approve runs the baseline and activates, in the background
 * One job (analysis or approval) at a time: each spends agent tokens or runs the repository's checks.
 */
export const ONBOARDING_PATH = /^\/api\/onboarding(?:\/([a-z][a-z0-9-]{0,39})(?:\/(approve|reject))?)?$/;

export interface OnboardingRouteDeps {
  onboarding: OnboardDeps;
  sendJson: (res: http.ServerResponse, status: number, value: unknown) => void;
  /** The dashboard's CSRF check for write requests. */
  allowed: (req: http.IncomingMessage) => boolean;
  redact: (s: string) => string;
  log: (line: string) => void;
}

const MAX_BODY = 4_096;

/** The job running now, shared by every request this process serves. */
let running: { id: string; kind: 'analysing' | 'approving' } | null = null;

/** Tests only. */
export function resetOnboardingJobs(): void {
  running = null;
}

const view = (r: OnboardingRecord): OnboardingRecord & { job: string | null } => ({ ...r, job: running?.id === r.id ? running.kind : null });

function background(d: OnboardingRouteDeps, id: string, kind: 'analysing' | 'approving', job: () => Promise<unknown>): void {
  running = { id, kind };
  void job().catch((err: unknown) => {
    d.log(`dashboard: onboarding ${id} failed: ${d.redact(err instanceof Error ? err.message : String(err))}`);
  }).finally(() => {
    running = null;
  });
}

/** Handles the request when it is an onboarding route; returns false otherwise. */
export async function onboardingRoute(
  match: RegExpExecArray, req: http.IncomingMessage, res: http.ServerResponse, d: OnboardingRouteDeps,
): Promise<void> {
  const [, id, action] = match;
  const o = d.onboarding;
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (action) return d.sendJson(res.setHeader('Allow', 'POST'), 405, { error: 'method not allowed' });
    if (!id) return d.sendJson(res, 200, { projects: listOnboarding(o.db).map(view), running });
    const rec = getOnboarding(o.db, id);
    if (!rec) return d.sendJson(res, 404, { error: 'not found' });
    const files = proposalContents(o, id).map((f) => ({ file: f.file, text: d.redact(f.text) }));
    return d.sendJson(res, 200, { project: view(rec), files });
  }
  if (req.method !== 'POST' || (id && !action) || (!id && action)) {
    return d.sendJson(res.setHeader('Allow', id && !action ? 'GET, HEAD' : 'POST'), 405, { error: 'method not allowed' });
  }
  if (!d.allowed(req)) {
    req.resume();
    return d.sendJson(res, 403, { error: 'forbidden' });
  }
  const body = id ? { ok: true as const, value: {} } : await readJsonBody(req, MAX_BODY);
  if (id) req.resume();
  if (!body.ok) return d.sendJson(res.setHeader('Connection', 'close'), body.status, { error: 'bad_request' });
  if (running && action !== 'reject') return d.sendJson(res, 409, { error: 'busy', running });
  try {
    if (!id) {
      const v = (body.value ?? {}) as Record<string, unknown>;
      const str = (k: string): string | undefined => (typeof v[k] === 'string' && (v[k] as string).trim() !== '' ? (v[k] as string).trim() : undefined);
      const url = str('url');
      if (!url) return d.sendJson(res, 400, { error: 'bad_request', message: 'url is required' });
      const priority = str('priority');
      if (priority !== undefined && !isPriority(priority)) return d.sendJson(res, 400, { error: 'bad_request', message: 'priority must be P0–P3' });
      const rec = registerProject(o, {
        url, ...(str('id') ? { id: str('id') as string } : {}), ...(str('name') ? { name: str('name') as string } : {}),
        ...(str('branch') ? { branch: str('branch') as string } : {}), ...(isPriority(priority) ? { priority } : {}),
      });
      background(d, rec.id, 'analysing', () => analyseProject(o, rec.id));
      return d.sendJson(res, 202, { project: view(rec) });
    }
    if (action === 'reject') {
      if (running?.id === id) return d.sendJson(res, 409, { error: 'busy', running });
      return d.sendJson(res, 200, { project: view(rejectProject(o, id)) });
    }
    const rec = getOnboarding(o.db, id);
    if (!rec) return d.sendJson(res, 404, { error: 'not found' });
    if (rec.status !== 'proposed') return d.sendJson(res, 409, { error: 'not_proposed', status: rec.status });
    background(d, id, 'approving', () => approveProject(o, id));
    return d.sendJson(res, 202, { project: view(rec) });
  } catch (err) {
    if (err instanceof OnboardError) return d.sendJson(res, 400, { error: 'bad_request', message: d.redact(err.message) });
    throw err;
  }
}

/** POST /api/projects/<id>/settings { priority?: 'P0'..'P3', dailyTokenCap?: number | null }: a project's share. */
export const SETTINGS_PATH = /^\/api\/projects\/([a-z][a-z0-9-]{0,39})\/settings$/;

export async function settingsRoute(
  match: RegExpExecArray, req: http.IncomingMessage, res: http.ServerResponse, d: OnboardingRouteDeps,
): Promise<void> {
  if (req.method !== 'POST') return d.sendJson(res.setHeader('Allow', 'POST'), 405, { error: 'method not allowed' });
  if (!d.allowed(req)) {
    req.resume();
    return d.sendJson(res, 403, { error: 'forbidden' });
  }
  const body = await readJsonBody(req, MAX_BODY);
  if (!body.ok) return d.sendJson(res.setHeader('Connection', 'close'), body.status, { error: 'bad_request' });
  const v = (body.value ?? {}) as Record<string, unknown>;
  const id = match[1] as string;
  if (v.priority !== undefined && !isPriority(v.priority)) return d.sendJson(res, 400, { error: 'bad_request', message: 'priority must be P0–P3' });
  const cap = v.dailyTokenCap;
  if (cap !== undefined && cap !== null && (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 10_000)) {
    return d.sendJson(res, 400, { error: 'bad_request', message: 'dailyTokenCap must be a whole number of tokens (at least 10000) or null' });
  }
  if (!d.onboarding.db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(id)) return d.sendJson(res, 404, { error: 'not found' });
  const settings = writeSettings(d.onboarding.db, id, {
    ...(isPriority(v.priority) ? { priority: v.priority } : {}), ...(cap !== undefined ? { dailyTokenCap: cap as number | null } : {}),
  });
  return d.sendJson(res, 200, { id, settings });
}
