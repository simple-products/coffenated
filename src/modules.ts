import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { ConfigError } from './config.js';
import { PROJECT_MODULE_ID } from './store/reviewStore.js';

export interface ModuleDef {
  id: string;
  name: string;
  frontendPaths: string[];
  backendPaths: string[];
  docsPaths: string[];
}

const pathList = z.array(z.string().min(1));

const moduleSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'must be kebab-case'),
    name: z.string().min(1),
    frontendPaths: pathList,
    backendPaths: pathList,
    docsPaths: pathList,
  })
  .strict();

const listSchema = z.array(moduleSchema).superRefine((mods, ctx) => {
  const seen = new Set<string>();
  mods.forEach((m, i) => {
    if (seen.has(m.id)) ctx.addIssue({ code: 'custom', path: [i, 'id'], message: `duplicate id "${m.id}"` });
    if (m.id === PROJECT_MODULE_ID) {
      ctx.addIssue({ code: 'custom', path: [i, 'id'], message: `"${m.id}" is reserved for project-level scores` });
    }
    seen.add(m.id);
  });
});

/**
 * The module a new task belongs to: omitted → the whole project; a configured module id or `project` → itself;
 * anything else → null (unknown module).
 */
export function taskModuleId(modules: ModuleDef[], raw: string | undefined): string | null {
  if (raw === undefined || raw === PROJECT_MODULE_ID) return PROJECT_MODULE_ID;
  return modules.some((m) => m.id === raw) ? raw : null;
}

/** Load the module list the Reporter scores; throws ConfigError naming the offending field. */
export function loadModules(file: string): ModuleDef[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ConfigError(`Cannot read modules ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = listSchema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new ConfigError(`Invalid modules ${file}: ${msg}`);
  }
  return parsed.data;
}
