/** The project of rows written before projects were tracked: the column default in the v12 migration. */
export const DEFAULT_PROJECT_ID = 'example';

/** A project id: lowercase letters, digits and dashes, starting with a letter (also a directory and state-key part). */
export const PROJECT_ID = /^[a-z][a-z0-9-]{0,39}$/;

/** A hub_state key private to one project: `p:<id>:<key>`. */
export function projectStateKey(projectId: string, key: string): string {
  if (!PROJECT_ID.test(projectId)) throw new Error(`invalid project id: ${projectId}`);
  return `p:${projectId}:${key}`;
}
