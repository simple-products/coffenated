import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Deterministic facts about a repository, gathered without an agent: what the onboarding agent starts from, and what
 * the owner sees next to its proposal. Bounded: at most MAX_FILES files and MAX_DEPTH levels are looked at.
 */
export interface RepoFacts {
  files: number;
  /** True when the walk stopped at MAX_FILES. */
  truncated: boolean;
  /** Top-level entries (directories end with `/`). */
  topLevel: string[];
  /** File counts by language, most first. */
  languages: { language: string; files: number }[];
  /** Build and dependency manifests, with the scripts they declare where the format has them. */
  manifests: { path: string; kind: string; scripts?: Record<string, string> }[];
  lockfiles: string[];
  ci: string[];
  docker: string[];
  /** README, CLAUDE.md, CONTRIBUTING and files under docs/, at most 40. */
  docs: string[];
  /** Directories holding a manifest: candidate packages (repo-relative, `.` = the root). */
  packageDirs: string[];
  /** Directories named like tests. */
  testDirs: string[];
}

const MAX_FILES = 20_000;
const MAX_DEPTH = 8;
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'vendor', 'dist', 'build', 'out', 'target', '.venv', 'venv', '__pycache__', '.next', '.nuxt',
  'coverage', '.gradle', '.idea', '.vscode', 'bin', 'obj', '.terraform', '.cache', '.turbo', 'Pods',
]);

const LANGUAGES: Record<string, string> = {
  '.ts': 'TypeScript', '.tsx': 'TypeScript', '.mts': 'TypeScript', '.cts': 'TypeScript',
  '.js': 'JavaScript', '.jsx': 'JavaScript', '.mjs': 'JavaScript', '.cjs': 'JavaScript',
  '.py': 'Python', '.go': 'Go', '.rs': 'Rust', '.java': 'Java', '.kt': 'Kotlin', '.kts': 'Kotlin', '.scala': 'Scala',
  '.cs': 'C#', '.fs': 'F#', '.vb': 'Visual Basic', '.rb': 'Ruby', '.php': 'PHP', '.swift': 'Swift', '.m': 'Objective-C',
  '.c': 'C', '.h': 'C', '.cpp': 'C++', '.cc': 'C++', '.hpp': 'C++', '.dart': 'Dart', '.ex': 'Elixir', '.exs': 'Elixir',
  '.erl': 'Erlang', '.clj': 'Clojure', '.hs': 'Haskell', '.lua': 'Lua', '.r': 'R', '.jl': 'Julia', '.sql': 'SQL',
  '.sh': 'Shell', '.ps1': 'PowerShell', '.vue': 'Vue', '.svelte': 'Svelte', '.tf': 'Terraform', '.sol': 'Solidity',
};

const MANIFESTS: Record<string, string> = {
  'package.json': 'npm', 'pyproject.toml': 'python', 'setup.py': 'python', 'requirements.txt': 'python',
  'Pipfile': 'python', 'go.mod': 'go', 'Cargo.toml': 'rust', 'pom.xml': 'maven', 'build.gradle': 'gradle',
  'build.gradle.kts': 'gradle', 'Gemfile': 'ruby', 'composer.json': 'php', 'mix.exs': 'elixir', 'pubspec.yaml': 'dart',
  'Package.swift': 'swift', 'CMakeLists.txt': 'cmake', 'Makefile': 'make', 'deno.json': 'deno',
};

const LOCKFILES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'poetry.lock', 'Pipfile.lock', 'uv.lock',
  'go.sum', 'Cargo.lock', 'Gemfile.lock', 'composer.lock', 'pubspec.lock', 'mix.lock',
]);

const TEST_DIR = /^(tests?|__tests__|spec|specs|e2e|integration[-_]tests?)$/i;
const DOC_FILE = /^(readme|claude|contributing|architecture|agents)(\.[a-z]+)?$/i;

function npmScripts(file: string): Record<string, string> | undefined {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8')) as { scripts?: unknown };
    if (typeof data.scripts !== 'object' || data.scripts === null) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(data.scripts as Record<string, unknown>).slice(0, 30)) {
      if (typeof v === 'string') out[k] = v.slice(0, 200);
    }
    return out;
  } catch {
    return undefined;
  }
}

function makeTargets(file: string): Record<string, string> | undefined {
  try {
    const targets = readFileSync(file, 'utf8').split('\n').map((l) => /^([A-Za-z0-9_.-]+):(?!=)/.exec(l)?.[1])
      .filter((t): t is string => t !== undefined && !t.startsWith('.')).slice(0, 30);
    return targets.length ? Object.fromEntries(targets.map((t) => [t, ''])) : undefined;
  } catch {
    return undefined;
  }
}

const rel = (root: string, p: string): string => path.relative(root, p).split(path.sep).join('/') || '.';

/** Scan `root` (a checked-out repository). */
export function scanRepo(root: string): RepoFacts {
  const facts: RepoFacts = {
    files: 0, truncated: false, topLevel: [], languages: [], manifests: [], lockfiles: [], ci: [], docker: [], docs: [],
    packageDirs: [], testDirs: [],
  };
  const langs = new Map<string, number>();
  const pkgDirs = new Set<string>();
  facts.topLevel = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.name !== '.git')
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort().slice(0, 60);

  const walk = (dir: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (facts.files >= MAX_FILES) {
        facts.truncated = true;
        return;
      }
      const full = path.join(dir, e.name);
      const r = rel(root, full);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (TEST_DIR.test(e.name) && facts.testDirs.length < 40) facts.testDirs.push(r);
        if (r === '.github/workflows' || r === '.circleci' || r === '.gitlab') {
          for (const f of readdirSync(full)) if (facts.ci.length < 30) facts.ci.push(`${r}/${f}`);
        }
        if (depth < MAX_DEPTH) walk(full, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      facts.files++;
      const lang = LANGUAGES[path.extname(e.name).toLowerCase()];
      if (lang) langs.set(lang, (langs.get(lang) ?? 0) + 1);
      const kind = MANIFESTS[e.name];
      if (kind && facts.manifests.length < 60) {
        const scripts = kind === 'npm' ? npmScripts(full) : kind === 'make' ? makeTargets(full) : undefined;
        facts.manifests.push({ path: r, kind, ...(scripts ? { scripts } : {}) });
        if (kind !== 'make') pkgDirs.add(rel(root, dir));
      }
      if (e.name.endsWith('.csproj') || e.name.endsWith('.sln')) {
        facts.manifests.push({ path: r, kind: 'dotnet' });
        pkgDirs.add(rel(root, dir));
      }
      if (LOCKFILES.has(e.name) && facts.lockfiles.length < 40) facts.lockfiles.push(r);
      if (/^(Dockerfile|docker-compose\.ya?ml|compose\.ya?ml)/i.test(e.name) && facts.docker.length < 20) facts.docker.push(r);
      if (facts.docs.length < 40 && (DOC_FILE.test(e.name) || (r.startsWith('docs/') && /\.(md|mdx|rst|txt)$/i.test(e.name)))) {
        facts.docs.push(r);
      }
    }
  };
  walk(root, 0);
  facts.languages = [...langs.entries()].sort((a, b) => b[1] - a[1]).map(([language, files]) => ({ language, files }));
  facts.packageDirs = [...pkgDirs].sort();
  return facts;
}

/** The facts as compact text for the onboarding agent's prompt. */
export function factsText(f: RepoFacts): string {
  const lines = [
    `Files scanned: ${f.files}${f.truncated ? ' (stopped at the limit)' : ''}`,
    `Top level: ${f.topLevel.join(', ') || '(empty)'}`,
    `Languages: ${f.languages.map((l) => `${l.language} ${l.files}`).join(', ') || '(none recognised)'}`,
    `Candidate package directories: ${f.packageDirs.join(', ') || '(none)'}`,
    'Manifests:',
    ...f.manifests.map((m) => `- ${m.path} (${m.kind})${m.scripts ? `: ${Object.entries(m.scripts).map(([k, v]) => (v ? `${k}=${JSON.stringify(v)}` : k)).join(', ')}` : ''}`),
    `Lockfiles: ${f.lockfiles.join(', ') || '(none)'}`,
    `CI: ${f.ci.join(', ') || '(none)'}`,
    `Docker: ${f.docker.join(', ') || '(none)'}`,
    `Test directories: ${f.testDirs.join(', ') || '(none)'}`,
    `Docs: ${f.docs.join(', ') || '(none)'}`,
  ];
  return lines.join('\n');
}

/** Whether `dir` looks like a checkout (has a .git entry). */
export function isCheckout(dir: string): boolean {
  return existsSync(path.join(dir, '.git')) && statSync(dir).isDirectory();
}
