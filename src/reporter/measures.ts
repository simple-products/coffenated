import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { ModuleDef } from '../modules.js';
import type { Presence } from './scoring.js';

export interface Measures {
  routes: { built: number; total: number };
  tests: Map<string, { referenced: number; total: number }>;
  docs: Map<string, Presence>;
  unmapped: string[];
}

export interface TestFile {
  path: string;
  content: string;
}

/** Directories every measure and every review agent ignores. */
export const EXCLUDED_DIRS = ['DDR_Extractor_source', 'node_modules', '.superpowers', 'dist', 'build', 'coverage'] as const;
const EXCLUDED = new Set<string>(EXCLUDED_DIRS);

/**
 * Counts routes in route source text: JSX `<Route path=…>` lines (App.tsx) and module-manifest entries
 * (`{ path: '…', component | placeholder | redirectTo … }` in frontend/src/modules/<id>/module.ts).
 * A route is a placeholder when it renders PlaceholderPage (`ph(`, `<PlaceholderPage`, `placeholder:`).
 */
export function countRoutes(source: string): { built: number; total: number } {
  let total = 0;
  let placeholders = 0;
  for (const line of source.split('\n')) {
    const jsxRoute = line.includes('<Route') && line.includes('path=');
    const manifestRoute = /\{\s*path:\s*['"]/.test(line);
    if (!jsxRoute && !manifestRoute) continue;
    total += 1;
    if (line.includes('ph(') || line.includes('<PlaceholderPage') || /\bplaceholder:/.test(line)) placeholders += 1;
  }
  return { built: total - placeholders, total };
}

/** App.tsx plus every frontend module manifest, joined, for countRoutes. */
export function routeSources(repo: string): string | null {
  const parts: string[] = [];
  const app = readOrNull(join(repo, 'frontend/src/App.tsx'));
  if (app !== null) parts.push(app);
  const modulesDir = join(repo, 'frontend/src/modules');
  if (existsSync(modulesDir)) {
    for (const id of readdirSync(modulesDir).sort()) {
      for (const name of ['module.ts', 'module.tsx']) {
        const text = readOrNull(join(modulesDir, id, name));
        if (text !== null) parts.push(text);
      }
    }
  }
  return parts.length ? parts.join('\n') : null;
}

/** Module paths (frontend + backend) that exist under repo, referenced when a test mentions the basename. */
export function testReferences(
  mod: ModuleDef,
  tests: TestFile[],
  repo: string,
): { referenced: number; total: number } {
  const existing = [...mod.frontendPaths, ...mod.backendPaths].filter((p) => existsSync(join(repo, p)));
  const referenced = existing.filter((p) => {
    const name = basename(p, extname(p));
    return tests.some((t) => t.content.includes(name));
  });
  return { referenced: referenced.length, total: existing.length };
}

/** 'dir' | 'file' for a readable entry; null for dangling symlinks and entries that cannot be stat'ed. */
function kindOf(full: string): 'dir' | 'file' | null {
  try {
    const st = statSync(full);
    if (st.isDirectory()) return 'dir';
    return st.isFile() ? 'file' : null;
  } catch {
    return null;
  }
}

function readOrNull(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function hasMarkdown(dir: string): boolean {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return false;
  }
  return entries.some((e) => {
    const full = join(dir, e);
    const kind = kindOf(full);
    if (e.endsWith('.md') && kind === 'file') return true;
    return kind === 'dir' && hasMarkdown(full);
  });
}

export function docsPresence(mod: ModuleDef, repo: string): Presence {
  const result: Presence = { requirements: false, plan: false, spec: false };
  for (const entry of mod.docsPaths) {
    const m = /^docs\/[^/]+\/(.+)$/.exec(entry.replace(/\/+$/, ''));
    const name = m?.[1];
    if (!name) continue;
    if (hasMarkdown(join(repo, 'docs/requirements', name))) result.requirements = true;
    if (hasMarkdown(join(repo, 'docs/plans', name))) result.plan = true;
    if (hasMarkdown(join(repo, 'docs/specs', name))) result.spec = true;
  }
  return result;
}

function listFiles(dir: string, ext: string): string[] {
  try {
    return readdirSync(dir).filter((f) => f.endsWith(ext) && kindOf(join(dir, f)) === 'file');
  } catch {
    return [];
  }
}

export function unmappedFiles(mods: ModuleDef[], repo: string): string[] {
  const mapped = new Set(mods.flatMap((m) => [...m.frontendPaths, ...m.backendPaths]));
  const candidates = [
    ...listFiles(join(repo, 'frontend/src/pages'), '.tsx').map((f) => `frontend/src/pages/${f}`),
    ...listFiles(join(repo, 'backend/src/routes'), '.ts').map((f) => `backend/src/routes/${f}`),
  ];
  return candidates.filter((c) => !mapped.has(c)).sort();
}

function walkTests(dir: string, pattern: RegExp, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const e of entries) {
    if (EXCLUDED.has(e)) continue;
    const full = join(dir, e);
    const kind = kindOf(full);
    if (kind === 'dir') walkTests(full, pattern, out);
    else if (kind === 'file' && pattern.test(e)) out.push(full);
  }
}

function collectTests(repo: string): TestFile[] {
  const files: string[] = [];
  walkTests(join(repo, 'frontend/src'), /\.test\.tsx?$/, files);
  walkTests(join(repo, 'backend/tests'), /\.test\.ts$/, files);
  return files.flatMap((path) => {
    const content = readOrNull(path);
    return content === null ? [] : [{ path, content }];
  });
}

export function measure(repo: string, mods: ModuleDef[]): Measures {
  const sources = routeSources(repo);
  const routes = sources !== null ? countRoutes(sources) : { built: 0, total: 0 };
  const tests = collectTests(repo);
  return {
    routes,
    tests: new Map(mods.map((m) => [m.id, testReferences(m, tests, repo)])),
    docs: new Map(mods.map((m) => [m.id, docsPresence(m, repo)])),
    unmapped: unmappedFiles(mods, repo),
  };
}
