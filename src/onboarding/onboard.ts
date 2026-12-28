import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createClaudeRunner, type ClaudeRunner } from '../claude/runner.js';
import type { Exec } from '../exec.js';
import { HUB_DIR, HUB_HOME } from '../hubDir.js';
import { createOrchestrator, HubPausedError } from '../orchestrator.js';
import { PROJECT_ID } from '../projects/ids.js';
import { DEFAULT_PROFILE, parseProfile, type ProjectProfile } from '../projects/profile.js';
import { scopeProjectState } from '../projects/state.js';
import { runChecks, type CheckResult } from '../reporter/checks.js';
import { ensureObservedClone, syncObserved } from '../reporter/observed.js';
import { loadRoles } from '../roles.js';
import type { TraceStore } from '../store/traceStore.js';
import type { HubConfig } from '../types.js';
import { extractJson, parseProposal, stageProposal, stagedFiles, validateStaged } from './proposal.js';
import { factsText, scanRepo, type RepoFacts } from './scan.js';

/** Priority tiers and the weight each gets when projects share the hub's capacity. */
export const PRIORITY_WEIGHTS = { P0: 8, P1: 4, P2: 2, P3: 1 } as const;
export type Priority = keyof typeof PRIORITY_WEIGHTS;
export const isPriority = (v: unknown): v is Priority => typeof v === 'string' && v in PRIORITY_WEIGHTS;

export type OnboardStatus = 'analysing' | 'proposed' | 'failed' | 'active' | 'rejected';

export interface OnboardingRecord {
  id: string;
  name: string;
  repoUrl: string;
  branch: string;
  priority: Priority;
  status: OnboardStatus;
  /** When the status last changed (ISO). */
  at: string;
  error?: string;
  runId?: string;
  summary?: string;
  domain?: string;
  stack?: string[];
  warnings?: string[];
  baseline?: Baseline;
}

/** What the approved checks did on the clean clone. */
export interface Baseline {
  sha: string;
  passing: string[];
  /** Checks that already fail on the default branch: kept, recorded here so their first card is no surprise. */
  failing: { name: string; detail: string }[];
  /** Checks that could not run here: removed from the profile. */
  dropped: { name: string; why: string }[];
}

export class OnboardError extends Error {}

export interface OnboardDeps {
  /** The hub's own config: data dir, budgets, claude binary, sandbox. */
  config: HubConfig;
  db: DatabaseSync;
  /** The unscoped trace store (runs, messages, invocations). */
  store: TraceStore;
  exec: Exec;
  runner?: ClaudeRunner;
  now?: () => Date;
  /** Progress lines. */
  log?: (line: string) => void;
  /** Where approved projects' files go; default `<hub home>/projects`. */
  projectsRoot?: string;
}

const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

/**
 * A git remote the hub may clone: https/ssh/git URLs, `user@host:path`, or a local path. Never something git would
 * read as an option, and no whitespace or control characters.
 */
export function assertRemote(url: string): void {
  if (url.startsWith('-') || /[\s\0-\x1f]/.test(url) || url.length > 500) throw new OnboardError(`not a git remote: ${JSON.stringify(url)}`);
  const ok = /^(https?|ssh|git|file):\/\/[^\s]+$/.test(url) || /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/.test(url)
    || path.isAbsolute(url);
  if (!ok) throw new OnboardError(`not a git remote (https://, ssh://, user@host:path or an absolute path): ${url}`);
}

/** `https://github.com/acme/Freight-API.git` -> `freight-api`. */
export function projectIdFromUrl(url: string): string {
  const last = url.replace(/[/\\]+$/, '').split(/[/\\:]/).pop() ?? '';
  const id = last.replace(/\.git$/i, '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^[^a-z]+/, '').replace(/-+$/, '').slice(0, 40);
  if (!PROJECT_ID.test(id)) throw new OnboardError(`cannot derive a project id from ${url}; pass --id`);
  return id;
}

/** Where the hub keeps one project's working data: its clone and staged proposal. */
export const projectDataDir = (config: HubConfig, id: string): string => path.join(config.dataDir, 'projects', id);
export const proposalDir = (config: HubConfig, id: string): string => path.join(projectDataDir(config, id), 'proposal');
const cloneDir = (config: HubConfig, id: string): string => path.join(projectDataDir(config, id), 'observed');
/** Where an approved project's files go: `<hub home>/projects/<id>` unless `projectsRoot` says otherwise (tests). */
export const activeProjectDir = (id: string, projectsRoot = path.join(HUB_HOME, 'projects')): string => path.join(projectsRoot, id);

/** The hub config as seen by one project: its clone, remote, branch and (once approved) profile. */
export function projectConfig(config: HubConfig, rec: Pick<OnboardingRecord, 'id' | 'repoUrl' | 'branch'>, profile?: ProjectProfile): HubConfig {
  return {
    ...config, projectId: rec.id, observedRepoPath: cloneDir(config, rec.id), observedRemote: rec.repoUrl,
    observedBranch: rec.branch, contextFiles: [], profile: profile ?? DEFAULT_PROFILE,
  };
}

interface Row { id: string; name: string; repo_url: string | null; default_branch: string; settings_json: string; created_at: string }

function toRecord(r: Row): OnboardingRecord | null {
  let s: { priority?: unknown; onboarding?: Partial<OnboardingRecord> };
  try {
    s = JSON.parse(r.settings_json) as typeof s;
  } catch {
    return null;
  }
  if (!s.onboarding || !r.repo_url) return null;
  return {
    ...s.onboarding, id: r.id, name: r.name, repoUrl: r.repo_url, branch: r.default_branch,
    priority: isPriority(s.priority) ? s.priority : 'P2', status: s.onboarding.status ?? 'failed', at: s.onboarding.at ?? r.created_at,
  };
}

/** Projects added by onboarding, newest first. */
export function listOnboarding(db: DatabaseSync): OnboardingRecord[] {
  return (db.prepare('SELECT * FROM projects ORDER BY created_at DESC').all() as unknown as Row[])
    .map(toRecord).filter((r): r is OnboardingRecord => r !== null);
}

export function getOnboarding(db: DatabaseSync, id: string): OnboardingRecord | null {
  const r = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as unknown as Row | undefined;
  return r ? toRecord(r) : null;
}

function save(db: DatabaseSync, rec: OnboardingRecord, enabled: boolean): void {
  const { id, name, repoUrl, branch, priority, ...onboarding } = rec;
  db.prepare('UPDATE projects SET name = ?, repo_url = ?, default_branch = ?, enabled = ?, settings_json = ? WHERE id = ?')
    .run(name, repoUrl, branch, enabled ? 1 : 0, JSON.stringify({ priority, onboarding }), id);
}

const iso = (d: OnboardDeps): string => (d.now?.() ?? new Date()).toISOString();
const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export interface AddInput {
  url: string;
  id?: string;
  name?: string;
  branch?: string;
  priority?: Priority;
}

/**
 * Register a repository for onboarding (status `analysing`). A project that failed or was rejected may be added again;
 * one that is being analysed, waiting for the owner or active may not. Throws OnboardError.
 */
export function registerProject(d: OnboardDeps, input: AddInput): OnboardingRecord {
  assertRemote(input.url);
  const id = input.id ?? projectIdFromUrl(input.url);
  if (!PROJECT_ID.test(id)) throw new OnboardError(`invalid project id: ${id}`);
  const branch = input.branch ?? 'main';
  if (!BRANCH.test(branch) || branch.includes('..')) throw new OnboardError(`invalid branch: ${branch}`);
  const existing = d.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as unknown as Row | undefined;
  if (existing) {
    const rec = toRecord(existing);
    if (!rec || !['failed', 'rejected'].includes(rec.status)) {
      throw new OnboardError(`project ${id} already exists${rec ? ` (${rec.status})` : ''}; choose another --id`);
    }
  } else {
    d.db.prepare('INSERT INTO projects (id, name, created_at, enabled) VALUES (?, ?, ?, 0)').run(id, input.name ?? id, iso(d));
  }
  if (existsSync(activeProjectDir(id, d.projectsRoot)) && readdirSync(activeProjectDir(id, d.projectsRoot)).length > 0) {
    throw new OnboardError(`${activeProjectDir(id, d.projectsRoot)} already holds project files; choose another --id`);
  }
  const rec: OnboardingRecord = {
    id, name: input.name ?? id, repoUrl: input.url, branch, priority: input.priority ?? 'P2', status: 'analysing', at: iso(d),
  };
  save(d.db, rec, false);
  return rec;
}

function analysisPrompt(rec: OnboardingRecord, facts: RepoFacts): string {
  return [
    `Onboard the repository ${rec.repoUrl} (branch ${rec.branch}), project id "${rec.id}". Your working directory is a fresh clone of it.`,
    '',
    'Facts the hub scanned:',
    factsText(facts),
    '',
    'Read what you need, then reply with the JSON object described in your instructions.',
  ].join('\n');
}

/**
 * Clone, scan and ask the onboarding agent for a proposal; stage and validate it. Ends `proposed` (with warnings)
 * or `failed` (with the reason). Never runs a proposed command: that waits for the owner's approval.
 */
export async function analyseProject(d: OnboardDeps, id: string): Promise<OnboardingRecord> {
  const log = d.log ?? ((): void => undefined);
  const rec = getOnboarding(d.db, id);
  if (!rec) throw new OnboardError(`no onboarding for ${id}`);
  const fail = (error: string): OnboardingRecord => {
    const out: OnboardingRecord = { ...rec, status: 'failed', at: iso(d), error };
    save(d.db, out, false);
    return out;
  };
  const cfg = projectConfig(d.config, rec);
  const state = scopeProjectState(d.store, id);
  let facts: RepoFacts;
  try {
    log(`cloning ${rec.repoUrl} (${rec.branch})`);
    await ensureObservedClone(cfg, d.exec, rec.repoUrl);
    // Forced to origin/<branch>; no install: nothing from the repository runs before the owner approves.
    await syncObserved({ ...cfg, profile: { ...DEFAULT_PROFILE, packages: [] } }, d.exec, state);
    facts = scanRepo(cfg.observedRepoPath);
    mkdirSync(projectDataDir(d.config, id), { recursive: true });
    writeFileSync(path.join(projectDataDir(d.config, id), 'facts.json'), `${JSON.stringify(facts, null, 2)}\n`);
  } catch (err) {
    return fail(`clone failed: ${msg(err)}`);
  }
  log(`scanned ${facts.files} files (${facts.languages.slice(0, 3).map((l) => l.language).join(', ') || 'no known language'}); asking the onboarding agent`);
  const roles = loadRoles(path.join(HUB_DIR, 'agents'));
  const orchestrator = createOrchestrator({ config: cfg, store: d.store, roles, runner: d.runner ?? createClaudeRunner() });
  const runId = d.store.createRun('onboard', `onboard ${id}`, id);
  save(d.db, { ...rec, runId, at: iso(d) }, false);
  let text: string;
  try {
    const { result } = await orchestrator.send({
      runId, runType: 'onboard', from: 'hub', to: 'onboarder', prompt: analysisPrompt(rec, facts), parentMessageId: null,
    });
    if (result.status !== 'ok') {
      d.store.finishRun(runId, 'failed', `onboarding agent ended ${result.status}`);
      return { ...fail(`the onboarding agent ended ${result.status}`), runId };
    }
    text = result.text;
  } catch (err) {
    d.store.finishRun(runId, err instanceof HubPausedError ? 'paused' : 'failed', msg(err));
    return { ...fail(err instanceof HubPausedError ? `paused for the usage limit; add the project again after ${new Date(err.resumeAt).toISOString()}` : msg(err)), runId };
  }
  try {
    const proposal = parseProposal(extractJson(text));
    const dir = proposalDir(d.config, id);
    stageProposal(dir, proposal);
    const warnings = validateStaged(dir, cfg.observedRepoPath);
    d.store.finishRun(runId, 'ok', `proposal staged: ${stagedFiles(dir).length} files`);
    const out: OnboardingRecord = {
      ...rec, runId, status: 'proposed', at: iso(d), summary: proposal.summary, domain: proposal.domain, stack: proposal.stack,
      ...(warnings.length ? { warnings } : {}),
    };
    save(d.db, out, false);
    log(`proposal ready: ${stagedFiles(dir).join(', ')}`);
    return out;
  } catch (err) {
    d.store.finishRun(runId, 'failed', `invalid proposal: ${msg(err)}`);
    return { ...fail(`invalid proposal: ${msg(err)}`), runId };
  }
}

/** Register then analyse. */
export async function onboardProject(d: OnboardDeps, input: AddInput): Promise<OnboardingRecord> {
  return analyseProject(d, registerProject(d, input).id);
}

const firstLine = (r: CheckResult): string => (r.tail.split('\n').find((l) => l.trim()) ?? r.status).slice(0, 200);

/**
 * The owner approved the proposal: install dependencies and run its checks on the clean clone (the baseline), drop
 * the checks that cannot run here, then move the files to `<hub home>/projects/<id>/` and enable the project.
 */
export async function approveProject(d: OnboardDeps, id: string): Promise<OnboardingRecord> {
  const log = d.log ?? ((): void => undefined);
  const rec = getOnboarding(d.db, id);
  if (!rec) throw new OnboardError(`no onboarding for ${id}`);
  if (rec.status !== 'proposed') throw new OnboardError(`project ${id} is ${rec.status}, not waiting for approval`);
  const staged = proposalDir(d.config, id);
  const target = activeProjectDir(id, d.projectsRoot);
  if (existsSync(target) && readdirSync(target).length > 0) throw new OnboardError(`${target} already holds project files`);
  const profile = parseProfile(JSON.parse(readFileSync(path.join(staged, 'profile.json'), 'utf8')));
  const cfg = projectConfig(d.config, rec, profile);
  log('syncing the clone and installing dependencies');
  const { sha } = await syncObserved(cfg, d.exec, scopeProjectState(d.store, id));
  log(`running ${profile.packages.reduce((n, p) => n + p.checks.length, 0)} checks on ${sha.slice(0, 12)}`);
  const report = await runChecks(cfg.observedRepoPath, d.exec, { profile });
  const status = new Map(report.results.map((r) => [r.name, r]));
  const baseline: Baseline = {
    sha,
    passing: report.results.filter((r) => r.status === 'pass').map((r) => r.name),
    failing: report.results.filter((r) => r.status === 'fail').map((r) => ({ name: r.name, detail: firstLine(r) })),
    dropped: report.results.filter((r) => r.status === 'error').map((r) => ({ name: r.name, why: firstLine(r) })),
  };
  const kept: ProjectProfile = {
    ...profile,
    packages: profile.packages.map((p) => ({ ...p, checks: p.checks.filter((c) => status.get(`${p.id}-${c.name}`)?.status !== 'error') })),
  };
  writeFileSync(path.join(staged, 'profile.json'), `${JSON.stringify(kept, null, 2)}\n`);
  writeFileSync(path.join(staged, 'baseline.json'), `${JSON.stringify(baseline, null, 2)}\n`);
  writeFileSync(path.join(staged, 'project.json'), `${JSON.stringify({
    id, name: rec.name, repoUrl: rec.repoUrl, branch: rec.branch, priority: rec.priority, onboardedAt: iso(d),
  }, null, 2)}\n`);
  mkdirSync(path.dirname(target), { recursive: true });
  cpSync(staged, target, { recursive: true });
  const out: OnboardingRecord = { ...rec, status: 'active', at: iso(d), baseline };
  save(d.db, out, true);
  log(`activated: ${target}`);
  return out;
}

export function rejectProject(d: OnboardDeps, id: string): OnboardingRecord {
  const rec = getOnboarding(d.db, id);
  if (!rec) throw new OnboardError(`no onboarding for ${id}`);
  if (rec.status !== 'proposed' && rec.status !== 'failed') throw new OnboardError(`project ${id} is ${rec.status}`);
  const out: OnboardingRecord = { ...rec, status: 'rejected', at: iso(d) };
  save(d.db, out, false);
  return out;
}

/** The staged (or active) files of a project with their contents, for the owner to read before approving. */
export function proposalContents(d: Pick<OnboardDeps, 'config' | 'projectsRoot'>, id: string): { file: string; text: string }[] {
  const dir = existsSync(proposalDir(d.config, id)) ? proposalDir(d.config, id) : activeProjectDir(id, d.projectsRoot);
  return stagedFiles(dir).map((file) => ({ file, text: readFileSync(path.join(dir, file), 'utf8') }));
}
