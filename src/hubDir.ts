import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The hub package directory: the code, the generic role prompts and the example project. */
export const HUB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The hub's home: its `.env`, `config/`, `data/` and `projects/<id>/`. Defaults to the package directory, so a plain
 * checkout works as before; set `HUB_HOME` to keep your configuration and project files outside the code.
 */
export const HUB_HOME = process.env['HUB_HOME'] ? path.resolve(process.env['HUB_HOME']) : HUB_DIR;

/** `<hub home>/.env`: Telegram token; never readable by agent-written code. */
export const HUB_ENV_FILE = path.join(HUB_HOME, '.env');

/**
 * Where one project's own files live: `modules.json`, `reviewers.json` and role prompts that name its code.
 * `<hub home>/projects/<id>/` when it exists, else the bundled `projects/<id>/` (the neutral `example` project).
 */
export function projectDir(id: string): string {
  const own = path.join(HUB_HOME, 'projects', id);
  return existsSync(own) ? own : path.join(HUB_DIR, 'projects', id);
}
