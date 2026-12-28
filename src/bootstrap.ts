import { mkdirSync } from 'node:fs';
import { createFeedbackStore, type FeedbackStore } from './feedback/store.js';
import { adoptLegacyProject, scopeProjectState } from './projects/state.js';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createCardStore, createNotificationStore, type CardStore, type NotificationStore } from './approvals/cardStore.js';
import { createClaudeRunner, type ClaudeRunner } from './claude/runner.js';
import { loadConfig } from './config.js';
import { discoverEnvFiles } from './envFiles.js';
import { createExec, type Exec } from './exec.js';
import { loadModules, type ModuleDef } from './modules.js';
import { createOrchestrator, type Orchestrator } from './orchestrator.js';
import { createRedactor, loadKnownSecrets, type Redactor } from './redact.js';
import { createProductivityReads, type ProductivityReads } from './productivity/reads.js';
import { createProductivityWrites, type ProductivityWrites } from './productivity/store.js';
import { createProjectReads, type ProjectReads } from './projects/registry.js';
import { loadReviewers, type ReviewerRow } from './reporter/reviewers.js';
import { loadRoles, type RoleDefinition } from './roles.js';
import { createOpsReads, type OpsReads } from './store/opsReads.js';
import { createReviewStore, type ReviewStore } from './store/reviewStore.js';
import { createTraceStore, openDatabase, type TraceStore } from './store/traceStore.js';
import type { HubConfig } from './types.js';
import { configureServices } from './supervisor/services.js';
import { HUB_DIR, HUB_HOME, projectDir } from './hubDir.js';
import { branchIntegration } from './workers/branchAncestry.js';
import { setSandboxMode } from './workers/seatbelt.js';

export { HUB_DIR, HUB_HOME };

/** Telegram settings read from process.env (hub/.env); always known secrets to the redactor. */
export const TELEGRAM_ENV_KEYS = ['HUB_TELEGRAM_TOKEN', 'HUB_TELEGRAM_CHAT_ID'] as const;

/** Telegram is on only when both the bot token and the owner chat id are set. */
export function telegramConfigured(env: NodeJS.ProcessEnv): boolean {
  return TELEGRAM_ENV_KEYS.every((k) => (env[k] ?? '') !== '');
}

export const DEFAULT_CONFIG_PATH = path.join(HUB_HOME, 'config', 'hub.config.json');

export interface ProductivityBundle {
  writes: ProductivityWrites;
  reads: ProductivityReads;
}

export interface Bootstrapped {
  orchestrator: Orchestrator;
  store: TraceStore;
  config: HubConfig;
  roles: Map<string, RoleDefinition>;
  redactor: Redactor;
  review: ReviewStore;
  ops: OpsReads;
  modules: ModuleDef[];
  reviewers: ReviewerRow[];
  exec: Exec;
  cards: CardStore;
  notes: NotificationStore;
  /** The owner's feedback on this project's cards, and the conventions proposed from it. */
  feedback?: FeedbackStore;
  productivity: ProductivityBundle;
  projects: ProjectReads;
  /** The open database, for one-off maintenance jobs such as the productivity backfill. */
  db: DatabaseSync;
  /** The Claude runner (shared by every project's orchestrator). */
  runner: ClaudeRunner;
}

export function bootstrap(
  configPath: string,
  overrides: { runner?: ClaudeRunner; exec?: Exec; now?: () => number; env?: NodeJS.ProcessEnv } = {},
): Bootstrapped {
  const config = loadConfig(configPath);
  setSandboxMode(config.sandbox ?? 'seatbelt');
  const envFiles = [...new Set([...config.secretEnvFiles, ...discoverEnvFiles(config.observedRepoPath)])];
  const env = overrides.env ?? process.env;
  const telegram = TELEGRAM_ENV_KEYS.map((k) => env[k] ?? '').filter((v) => v !== '');
  const redactor = createRedactor([...loadKnownSecrets(envFiles), ...telegram]);
  mkdirSync(config.dataDir, { recursive: true });
  const db = openDatabase(path.join(config.dataDir, 'hub.db'));
  db.prepare(`INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?, ?, ?)`)
    .run(config.projectId, config.projectId, new Date().toISOString());
  adoptLegacyProject(db, config.projectId);
  // Project-owned hub_state keys (halt, integration, review lane and schedule) are private to the configured project.
  const store = scopeProjectState(createTraceStore(db, redactor), config.projectId);
  configureServices(config.services);
  const project = projectDir(config.projectId);
  const roles = loadRoles(path.join(HUB_DIR, 'agents'), path.join(project, 'agents'));
  const modules = loadModules(path.join(project, 'modules.json'));
  const reviewers = loadReviewers(path.join(project, 'reviewers.json'), roles, modules);
  const runner = overrides.runner ?? createClaudeRunner();
  const orchestrator = createOrchestrator({
    config, store, roles,
    runner,
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  return {
    orchestrator, store, config, roles, redactor,
    review: createReviewStore(db, redactor, config.projectId), ops: createOpsReads(db),
    modules, reviewers, exec: overrides.exec ?? createExec(),
    cards: createCardStore(db, redactor, { projectId: config.projectId, branchIntegration: (b) => branchIntegration(config.observedRepoPath, b) }),
    notes: createNotificationStore(db),
    feedback: createFeedbackStore(db, redactor, config.projectId),
    productivity: { writes: createProductivityWrites(db, config.projectId), reads: createProductivityReads(db) },
    projects: createProjectReads(db), db, runner,
  };
}
