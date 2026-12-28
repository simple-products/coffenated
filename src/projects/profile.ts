import { existsSync, readFileSync } from 'node:fs';

/**
 * A project profile: what the hub needs to know about one repository to check a change, kept as data so a second
 * project (or a new stack) is a new profile, not a code change. A frontend/backend pair is the built-in default.
 */

/** What a check measures; decides how a failure is rated and whether a failed run is retried. */
export type CheckKind = 'lint' | 'typecheck' | 'tests' | 'build' | 'smoke' | 'other';

/**
 * How a check's output is read. Only parsers live in code; commands are data.
 * - eslint-json: `eslint --format json` on stdout (error count)
 * - tsc: `error TSnnnn:` lines (error count)
 * - jest-json: a jest/vitest JSON report written to `{out}` (passed/failed tests)
 * - junit-xml: a JUnit XML report written to `{out}` (pytest, go-junit-report, gradle, dotnet, cargo2junit, ...)
 * - smoke: the hub's frontend smoke output
 * - exit-code: exit 0 passes, any other exit code fails
 */
export type CheckParser = 'eslint-json' | 'tsc' | 'jest-json' | 'junit-xml' | 'smoke' | 'exit-code';

export interface CheckSpec {
  /** Short name within the package, e.g. `lint`; the check is reported as `<package>-<name>`. */
  name: string;
  kind: CheckKind;
  /** A program on PATH (no path, no shell): run as `cmd args` in the package directory, never through a shell. */
  cmd: string;
  /**
   * Arguments. Placeholders: `{out}` a report file for the parser, `{testWorkers}` the test process limit,
   * `{smokeScript}` the hub's frontend smoke script.
   */
  args: string[];
  parser: CheckParser;
  /** Runs only when this check (a `name` in the same package) passed; otherwise reported as not run. */
  needs?: string;
  /** Runs only when asked for (the frontend smoke); default false. */
  optional?: boolean;
  /** Per-check time limit in ms; default the caller's. */
  timeoutMs?: number;
}

export interface ProfilePackage {
  /** Stable name used by checks, e.g. `frontend`. */
  id: string;
  /** Directory of the package, relative to the repository root (no leading or trailing slash; `.` = the root). */
  dir: string;
  /** Checks of this package in the order they run; empty = nothing to check. */
  checks: CheckSpec[];
}

export interface ProjectProfile {
  id: string;
  name: string;
  /** Packages that have their own lint, type-check and tests, in the order they run. */
  packages: ProfilePackage[];
  /** Changes under these prefixes, or ending in one of the suffixes, need no checks. */
  noCheckPrefixes: string[];
  noCheckSuffixes: string[];
  /** Whether a change outside every package (root config, e2e) checks all packages. */
  rootChangeChecksAll: boolean;
}

export class ProfileError extends Error {}

const ID = /^[a-z][a-z0-9-]{0,39}$/;
const DIR = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
/** A bare program name: no path separators, no shell syntax. */
const CMD = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const KINDS: readonly CheckKind[] = ['lint', 'typecheck', 'tests', 'build', 'smoke', 'other'];
const PARSERS: readonly CheckParser[] = ['eslint-json', 'tsc', 'jest-json', 'junit-xml', 'smoke', 'exit-code'];
/** Parsers that read `{out}`: their args must name it. */
const REPORT_PARSERS: readonly CheckParser[] = ['jest-json', 'junit-xml'];
const MAX_ARG = 400;

const strings = (v: unknown, what: string): string[] => {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new ProfileError(`${what} must be a list of strings`);
  return v as string[];
};

function parseCheck(raw: unknown, pkg: string): CheckSpec {
  const q = (raw ?? {}) as Record<string, unknown>;
  const where = `package ${pkg}: check ${typeof q.name === 'string' ? q.name : '?'}`;
  if (typeof q.name !== 'string' || !ID.test(q.name)) throw new ProfileError(`package ${pkg}: check name must be lowercase letters, digits and dashes`);
  if (typeof q.kind !== 'string' || !(KINDS as readonly string[]).includes(q.kind)) throw new ProfileError(`${where}: kind must be one of ${KINDS.join(', ')}`);
  // The rest of the hub tells test checks by their name (`*-tests`): keep names and kinds in step.
  if ((q.kind === 'tests') !== q.name.endsWith('tests')) throw new ProfileError(`${where}: a tests check is named "tests" or "...-tests", and only it`);
  if (typeof q.cmd !== 'string' || !CMD.test(q.cmd)) throw new ProfileError(`${where}: cmd must be a program name on PATH, without a path or shell syntax`);
  const args = strings(q.args ?? [], `${where}: args`);
  if (args.some((a) => a.length > MAX_ARG || a.includes('\0'))) throw new ProfileError(`${where}: an argument is too long`);
  if (typeof q.parser !== 'string' || !(PARSERS as readonly string[]).includes(q.parser)) throw new ProfileError(`${where}: parser must be one of ${PARSERS.join(', ')}`);
  const parser = q.parser as CheckParser;
  if (REPORT_PARSERS.includes(parser) && !args.some((a) => a.includes('{out}'))) throw new ProfileError(`${where}: parser ${parser} reads {out}; pass it in args`);
  if (q.needs !== undefined && (typeof q.needs !== 'string' || !ID.test(q.needs))) throw new ProfileError(`${where}: needs must name a check`);
  if (q.timeoutMs !== undefined && (typeof q.timeoutMs !== 'number' || !Number.isInteger(q.timeoutMs) || q.timeoutMs < 1_000 || q.timeoutMs > 3_600_000)) {
    throw new ProfileError(`${where}: timeoutMs must be 1000–3600000`);
  }
  return {
    name: q.name, kind: q.kind as CheckKind, cmd: q.cmd, args, parser,
    ...(q.needs !== undefined ? { needs: q.needs as string } : {}),
    ...(q.optional === true ? { optional: true } : {}),
    ...(q.timeoutMs !== undefined ? { timeoutMs: q.timeoutMs as number } : {}),
  };
}

/** Validate untrusted JSON into a profile; throws ProfileError naming the first problem. */
export function parseProfile(raw: unknown): ProjectProfile {
  if (typeof raw !== 'object' || raw === null) throw new ProfileError('profile must be an object');
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !ID.test(r.id)) throw new ProfileError('id must be lowercase letters, digits and dashes');
  if (typeof r.name !== 'string' || r.name.trim() === '') throw new ProfileError('name is required');
  if (!Array.isArray(r.packages) || r.packages.length === 0) throw new ProfileError('packages needs at least one entry');
  const seen = new Set<string>();
  const packages = r.packages.map((p: unknown): ProfilePackage => {
    const q = (p ?? {}) as Record<string, unknown>;
    if (typeof q.id !== 'string' || !ID.test(q.id)) throw new ProfileError('package id must be lowercase letters, digits and dashes');
    if (typeof q.dir !== 'string' || !(q.dir === '.' || DIR.test(q.dir)) || q.dir.split('/').includes('..')) {
      throw new ProfileError(`package ${q.id} has an unsafe dir`);
    }
    if (seen.has(q.id)) throw new ProfileError(`package ${q.id} is listed twice`);
    seen.add(q.id);
    if (q.checks !== undefined && !Array.isArray(q.checks)) throw new ProfileError(`package ${q.id}: checks must be a list`);
    const checks = ((q.checks ?? []) as unknown[]).map((c) => parseCheck(c, q.id as string));
    const names = new Set<string>();
    for (const c of checks) {
      if (names.has(c.name)) throw new ProfileError(`package ${q.id}: check ${c.name} is listed twice`);
      if (c.needs !== undefined && !names.has(c.needs)) throw new ProfileError(`package ${q.id}: check ${c.name} needs ${c.needs}, which must come before it`);
      names.add(c.name);
    }
    return { id: q.id, dir: q.dir, checks };
  });
  return {
    id: r.id, name: r.name, packages,
    noCheckPrefixes: strings(r.noCheckPrefixes ?? [], 'noCheckPrefixes'),
    noCheckSuffixes: strings(r.noCheckSuffixes ?? [], 'noCheckSuffixes'),
    rootChangeChecksAll: r.rootChangeChecksAll === undefined ? true : r.rootChangeChecksAll === true,
  };
}

const ESLINT = (target: string): CheckSpec => ({ name: 'lint', kind: 'lint', cmd: 'npx', args: ['eslint', target, '--format', 'json'], parser: 'eslint-json' });
const TSC: CheckSpec = { name: 'typecheck', kind: 'typecheck', cmd: 'npx', args: ['tsc', '--noEmit'], parser: 'tsc' };

/** The built-in profile: a Vite/vitest frontend and a jest backend, the checks the hub always ran. */
export const DEFAULT_PROFILE: ProjectProfile = {
  id: 'default', name: 'Default',
  packages: [
    {
      id: 'frontend', dir: 'frontend', checks: [
        ESLINT('.'), TSC,
        { name: 'tests', kind: 'tests', cmd: 'npx', parser: 'jest-json',
          args: ['vitest', 'run', '--maxWorkers={testWorkers}', '--reporter=json', '--outputFile={out}'] },
        // Unit tests run in jsdom/node and miss bundle-only failures (e.g. "global is not defined"): build, then load
        // /login from the build in headless system Chrome.
        { name: 'build', kind: 'build', cmd: 'npx', args: ['vite', 'build'], parser: 'exit-code' },
        { name: 'smoke', kind: 'smoke', cmd: 'node', args: ['{smokeScript}', 'dist'], parser: 'smoke', needs: 'build', optional: true },
      ],
    },
    {
      id: 'backend', dir: 'backend', checks: [
        ESLINT('src'), TSC,
        { name: 'tests', kind: 'tests', cmd: 'npx', parser: 'jest-json', args: ['jest', '--maxWorkers={testWorkers}', '--json', '--outputFile={out}'] },
      ],
    },
  ],
  noCheckPrefixes: ['docs/'], noCheckSuffixes: ['.md'], rootChangeChecksAll: true,
};

/** `<hub home>/projects/<id>/profile.json` when present (validated), else DEFAULT_PROFILE. */
export function loadProfile(file: string): ProjectProfile {
  if (!existsSync(file)) return DEFAULT_PROFILE;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ProfileError(`${file}: not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  try {
    return parseProfile(raw);
  } catch (err) {
    throw new ProfileError(`${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Package ids a change needs checked, in profile order. */
export function packagesForPaths(paths: string[], profile: ProjectProfile = DEFAULT_PROFILE): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    if (profile.noCheckPrefixes.some((x) => p.startsWith(x)) || profile.noCheckSuffixes.some((x) => p.endsWith(x))) continue;
    // A root package (`.`) owns only what no other package owns.
    const own = profile.packages.find((k) => k.dir !== '.' && p.startsWith(`${k.dir}/`)) ?? profile.packages.find((k) => k.dir === '.');
    if (own) out.add(own.id);
    else if (profile.rootChangeChecksAll) for (const k of profile.packages) out.add(k.id);
  }
  return profile.packages.map((k) => k.id).filter((id) => out.has(id));
}

/** Directories (repo-relative) of the profile's packages, for dependency installs. */
export function packageDirs(profile: ProjectProfile = DEFAULT_PROFILE): string[] {
  return profile.packages.map((p) => p.dir);
}
