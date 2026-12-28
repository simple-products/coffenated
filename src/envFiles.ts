import { readdirSync, type Dirent } from 'node:fs';
import path from 'node:path';

const MAX_DEPTH = 4;
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.worktrees', '.superpowers']);
/** Root-relative, posix-style directory paths that are skipped. */
const SKIP_REL_PATHS = new Set(['.claude/worktrees', 'hub/data']);

const isEnvFile = (name: string): boolean =>
  (name === '.env' || name.startsWith('.env.')) && !name.endsWith('.example');
const isEnvTemplate = (name: string): boolean => /^\.env(\..+)?\.(example|sample|template)$/.test(name);

function readDir(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function walk(root: string, rel: string[], out: string[], match: (name: string) => boolean): void {
  for (const e of readDir(path.join(root, ...rel))) {
    if (e.isFile() && match(e.name)) {
      out.push(path.join(root, ...rel, e.name));
    } else if (e.isDirectory() && rel.length < MAX_DEPTH && !SKIP_DIR_NAMES.has(e.name)
      && !SKIP_REL_PATHS.has([...rel, e.name].join('/'))) {
      walk(root, [...rel, e.name], out, match);
    }
  }
}

/** Finds `.env` / `.env.*` files (not `*.example`) up to 4 directories below `root`. */
export function discoverEnvFiles(root: string): string[] {
  const out: string[] = [];
  walk(root, [], out, isEnvFile);
  return out.sort();
}

/** Finds committed placeholder env files (`.env.example`, `.env.sample`, `.env.template`), same depth and skips. */
export function discoverEnvTemplates(root: string): string[] {
  const out: string[] = [];
  walk(root, [], out, isEnvTemplate);
  return out.sort();
}
