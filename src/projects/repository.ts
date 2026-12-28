import { existsSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { OBSERVED_MARKER } from '../reporter/observed.js';
import type { HubConfig } from '../types.js';

/**
 * Whether a project has a repository to work on: a repository URL (onboarded projects), or, for the project the hub
 * config names, its `observedRemote` or a hub-owned clone already on disk. A fresh install's placeholder project has
 * none, so it gets no reviews and no worker slots, and the dashboard asks for a first project instead of failing.
 */
export function projectHasRepository(
  db: DatabaseSync, id: string, config?: Pick<HubConfig, 'projectId' | 'observedRemote' | 'observedRepoPath'>,
): boolean {
  const row = db.prepare('SELECT repo_url FROM projects WHERE id = ?').get(id) as { repo_url: string | null } | undefined;
  if (row?.repo_url) return true;
  if (!config || config.projectId !== id) return false;
  return config.observedRemote !== null || existsSync(path.join(config.observedRepoPath, '.git', OBSERVED_MARKER));
}
