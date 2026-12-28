import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { branchIntegration } from '../workers/branchAncestry.js';
import { createCardStore } from '../approvals/cardStore.js';
import type { Bootstrapped } from '../bootstrap.js';
import { HUB_DIR } from '../hubDir.js';
import { loadModules } from '../modules.js';
import { activeProjectDir, listOnboarding, PRIORITY_WEIGHTS, projectConfig, projectDataDir, isPriority, type OnboardingRecord, type Priority } from '../onboarding/onboard.js';
import { WORKFLOW_FILE } from '../onboarding/proposal.js';
import { createOrchestrator } from '../orchestrator.js';
import { createProductivityWrites } from '../productivity/store.js';
import { loadReviewers } from '../reporter/reviewers.js';
import { loadRoles } from '../roles.js';
import { isReviewCadence, type ReviewCadence } from '../scheduler.js';
import { createReviewStore } from '../store/reviewStore.js';
import { createFeedbackStore } from '../feedback/store.js';
import { loadProfile } from './profile.js';
import { scopeProjectState } from './state.js';

/** A project's share of the hub, kept in projects.settings_json (editable: `hub project set`, the dashboard). */
export interface ProjectSettings {
  priority: Priority;
  /** Tokens per rolling 24 h; null = no cap. */
  dailyTokenCap: number | null;
}

const DEFAULT_SETTINGS: ProjectSettings = { priority: 'P2', dailyTokenCap: null };

export function readSettings(db: DatabaseSync, id: string): ProjectSettings {
  const row = db.prepare('SELECT settings_json FROM projects WHERE id = ?').get(id) as { settings_json: string } | undefined;
  if (!row) return DEFAULT_SETTINGS;
  try {
    const s = JSON.parse(row.settings_json) as { priority?: unknown; dailyTokenCap?: unknown };
    return {
      priority: isPriority(s.priority) ? s.priority : DEFAULT_SETTINGS.priority,
      dailyTokenCap: typeof s.dailyTokenCap === 'number' && s.dailyTokenCap > 0 ? s.dailyTokenCap : null,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

/** Change a project's priority or cap (other settings kept). Throws when the project does not exist. */
export function writeSettings(db: DatabaseSync, id: string, patch: Partial<ProjectSettings>): ProjectSettings {
  const row = db.prepare('SELECT settings_json FROM projects WHERE id = ?').get(id) as { settings_json: string } | undefined;
  if (!row) throw new Error(`no project ${id}`);
  let s: Record<string, unknown> = {};
  try {
    s = JSON.parse(row.settings_json) as Record<string, unknown>;
  } catch {
    // replaced below
  }
  if (patch.priority !== undefined) s.priority = patch.priority;
  if (patch.dailyTokenCap !== undefined) s.dailyTokenCap = patch.dailyTokenCap;
  db.prepare('UPDATE projects SET settings_json = ? WHERE id = ?').run(JSON.stringify(s), id);
  return readSettings(db, id);
}

export const weightOf = (s: ProjectSettings): number => PRIORITY_WEIGHTS[s.priority];

interface Workflow { autoApprove: ('low' | 'medium')[]; reviewCadence: ReviewCadence }

function readWorkflow(dir: string): Workflow {
  const file = path.join(dir, WORKFLOW_FILE);
  const fallback: Workflow = { autoApprove: ['low'], reviewCadence: 'daily' };
  if (!existsSync(file)) return fallback;
  try {
    const w = JSON.parse(readFileSync(file, 'utf8')) as { autoApprove?: unknown; reviewCadence?: unknown };
    const auto = Array.isArray(w.autoApprove) ? w.autoApprove.filter((x): x is 'low' | 'medium' => x === 'low' || x === 'medium') : fallback.autoApprove;
    return { autoApprove: auto, reviewCadence: isReviewCadence(w.reviewCadence) ? w.reviewCadence : fallback.reviewCadence };
  } catch {
    return fallback;
  }
}

/** One project the hub runs: its bundle (config, scoped stores, roles, orchestrator) and how often it is reviewed. */
export interface ProjectRuntime {
  id: string;
  boot: Bootstrapped;
  cadence: ReviewCadence;
  /** The configured project (config.projectId): owns the daily summary and the Telegram poller. */
  primary: boolean;
}

/** Onboarded projects that are active, with their files present; the configured project is not among them. */
export function activeProjects(boot: Bootstrapped): OnboardingRecord[] {
  return listOnboarding(boot.db).filter((r) => r.status === 'active' && r.id !== boot.config.projectId
    && existsSync(path.join(activeProjectDir(r.id), 'profile.json')));
}

/**
 * The bundle for an onboarded project, sharing the hub's database, redactor, exec and runner. Its working data
 * (clone, worktrees, run lock, dependency cache) lives under `<data dir>/projects/<id>/`; its files under
 * `<hub home>/projects/<id>/`. Throws when a file does not load.
 */
export function bootstrapProject(hub: Bootstrapped, rec: OnboardingRecord, projectsRoot?: string): ProjectRuntime {
  const dir = activeProjectDir(rec.id, projectsRoot);
  const profile = loadProfile(path.join(dir, 'profile.json'));
  const base = projectConfig(hub.config, rec, profile);
  const contextFiles = ['CLAUDE.md'].filter((f) => existsSync(path.join(base.observedRepoPath, f)));
  const config = { ...base, dataDir: projectDataDir(hub.config, rec.id), contextFiles };
  const roles = loadRoles(path.join(HUB_DIR, 'agents'), path.join(dir, 'agents'));
  const modules = loadModules(path.join(dir, 'modules.json'));
  const reviewers = loadReviewers(path.join(dir, 'reviewers.json'), roles, modules);
  const workflow = readWorkflow(dir);
  const store = scopeProjectState(hub.store, rec.id);
  const boot: Bootstrapped = {
    ...hub, config, roles, modules, reviewers, store,
    orchestrator: createOrchestrator({ config, store, roles, runner: hub.runner }),
    review: createReviewStore(hub.db, hub.redactor, rec.id),
    cards: createCardStore(hub.db, hub.redactor, {
      projectId: rec.id, autoApprove: workflow.autoApprove,
      branchIntegration: (b) => branchIntegration(config.observedRepoPath, b),
    }),
    productivity: { ...hub.productivity, writes: createProductivityWrites(hub.db, rec.id) },
    feedback: createFeedbackStore(hub.db, hub.redactor, rec.id),
  };
  return { id: rec.id, boot, cadence: workflow.reviewCadence, primary: false };
}

/** The bundle of project `id`: the hub's own for the configured project, else an active onboarded one; null otherwise. */
export function projectBoot(hub: Bootstrapped, id: string, projectsRoot?: string): Bootstrapped | null {
  if (id === hub.config.projectId) return hub;
  const rec = listOnboarding(hub.db).find((r) => r.id === id && r.status === 'active');
  if (!rec || !existsSync(path.join(activeProjectDir(id, projectsRoot), 'profile.json'))) return null;
  return bootstrapProject(hub, rec, projectsRoot).boot;
}
