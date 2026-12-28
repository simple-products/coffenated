import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { HubConfig, RunBudget, RunType } from './types.js';
import { DEFAULT_SUPERVISOR_AI as AI, DEFAULT_SUPERVISOR_THRESHOLDS as SUP } from './supervisor/thresholds.js';
import { realish } from './workers/paths.js';
import { projectDir } from './hubDir.js';
import { loadProfile, ProfileError } from './projects/profile.js';

/** The dashboard has no access token, so it only listens on loopback. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', 'localhost']);

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const DEFAULT_BUDGETS: Record<RunType, RunBudget> = {
  smoke: { maxTokensPerRun: 50_000, maxTokensPerAgent: 50_000, timeoutMs: 120_000 },
  light: { maxTokensPerRun: 300_000, maxTokensPerAgent: 150_000, timeoutMs: 15 * 60_000 },
  full: { maxTokensPerRun: 3_000_000, maxTokensPerAgent: 400_000, timeoutMs: 60 * 60_000 },
  worker: { maxTokensPerRun: 1_500_000, maxTokensPerAgent: 1_500_000, timeoutMs: 60 * 60_000 },
  onboard: { maxTokensPerRun: 600_000, maxTokensPerAgent: 600_000, timeoutMs: 30 * 60_000 },
  learn: { maxTokensPerRun: 200_000, maxTokensPerAgent: 200_000, timeoutMs: 10 * 60_000 },
};

function budgetSchema(d: RunBudget) {
  return z
    .object({
      maxTokensPerRun: z.number().int().positive().default(d.maxTokensPerRun),
      maxTokensPerAgent: z.number().int().positive().default(d.maxTokensPerAgent),
      timeoutMs: z.number().int().positive().max(2_147_483_647).default(d.timeoutMs),
    })
    .strict()
    .default({});
}

const schema = z
  .object({
    /** Which project's files (`projects/<id>/`) the hub works on. */
    projectId: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).default('example'),
    observedRepoPath: z.string().min(1),
    observedBranch: z.string().min(1).default('main'),
    observedRemote: z.string().min(1).nullable().default(null),
    workerSlots: z.number().int().min(1).max(4).default(1),
    dataDir: z.string().min(1).optional(),
    claudeBin: z.string().min(1).optional(),
    /**
     * Containment of agent-written code: `seatbelt` (macOS sandbox-exec, default on macOS) or `none` (no OS
     * sandbox; required off macOS). Also decides whether worker agents get Claude Code's own Bash sandbox.
     */
    sandbox: z.enum(['seatbelt', 'none']).optional(),
    contextFiles: z.array(z.string().min(1)).default(['CLAUDE.md']),
    /** Local services the supervisor probes and restarts (podman containers). */
    services: z.array(z.object({ name: z.string().min(1), container: z.string().min(1), port: z.number().int().min(1).max(65535) }).strict()).default([]),
    secretEnvFiles: z.array(z.string().min(1)).default([]),
    budgets: z
      .object({
        smoke: budgetSchema(DEFAULT_BUDGETS.smoke),
        light: budgetSchema(DEFAULT_BUDGETS.light),
        full: budgetSchema(DEFAULT_BUDGETS.full),
        worker: budgetSchema(DEFAULT_BUDGETS.worker),
        onboard: budgetSchema(DEFAULT_BUDGETS.onboard),
        learn: budgetSchema(DEFAULT_BUDGETS.learn),
      })
      .strict()
      .default({}),
    dashboard: z
      .object({
        host: z
          .string()
          .refine((h) => LOOPBACK_HOSTS.has(h), {
            message: 'dashboard.host must be 127.0.0.1, ::1 or localhost (the dashboard has no access token, so it is local-only)',
          })
          .default('127.0.0.1'),
        port: z.number().int().min(0).max(65535).default(4400),
        /**
         * The HTTPS origin a private proxy serves this dashboard at for paired devices (the installable app on a phone),
         * e.g. https://pc.tailnet.ts.net from `tailscale serve`. Requests through it need a paired device; see docs/app.md.
         */
        remoteOrigin: z
          .string()
          .refine((o) => { try { const u = new URL(o); return u.protocol === 'https:' && u.origin === o; } catch { return false; } }, {
            message: 'dashboard.remoteOrigin must be an https origin with no path, e.g. https://pc.example.ts.net',
          })
          .nullable()
          .default(null),
        /** VAPID contact for Web Push (mailto: or https:); default remoteOrigin, else a placeholder. */
        pushSubject: z.string().regex(/^(mailto:|https:\/\/)\S+$/).optional(),
      })
      .strict()
      .default({}),
    nodes: z
      .object({
        host: z.string().min(1),
        port: z.number().int().min(1).max(65535).default(4410),
        /** The address nodes reach this API at, when not http://host:port (e.g. https from `tailscale serve`). */
        url: z
          .string()
          .refine((o) => { try { const u = new URL(o); return (u.protocol === 'https:' || u.protocol === 'http:') && u.origin === o; } catch { return false; } }, {
            message: 'nodes.url must be an http(s) origin with no path, e.g. https://pc.example.ts.net:4410',
          })
          .optional(),
      })
      .strict()
      .nullable()
      .default(null),
    release: z
      .object({ minDaysBetween: z.number().int().min(0).max(365).default(7) })
      .strict()
      .default({}),
    scratchDb: z
      .object({
        host: z.string().refine((h) => LOOPBACK_HOSTS.has(h), { message: 'scratchDb.host must be loopback' }).default('localhost'),
        port: z.number().int().min(1).max(65535).default(5432),
        adminUser: z.string().min(1).default('postgres'),
        role: z.string().regex(/^[a-z_][a-z0-9_]*$/).default('hub_scratch'),
      })
      .strict()
      .nullable()
      .default(null),
    supervisor: z
      .object({
        serveStaleMin: z.number().int().min(1).default(SUP.serveStaleMin),
        idleQueueMin: z.number().int().min(1).default(SUP.idleQueueMin),
        stuckCardMin: z.number().int().min(1).default(SUP.stuckCardMin),
        repeatedFailures: z.number().int().min(2).default(SUP.repeatedFailures),
        repeatedFailureWindowMin: z.number().int().min(1).default(SUP.repeatedFailureWindowMin),
        integrationBacklog: z.number().int().min(1).default(SUP.integrationBacklog),
        integrationBacklogWindowDays: z.number().int().min(1).max(365).default(SUP.integrationBacklogWindowDays),
        integrationAheadHours: z.number().int().min(1).default(SUP.integrationAheadHours),
        // `false`/`true` is shorthand for { enabled }.
        ai: z.preprocess(
          (v) => (typeof v === 'boolean' ? { enabled: v } : v),
          z.object({
            enabled: z.boolean().default(AI.enabled),
            openMin: z.number().int().min(1).default(AI.openMin),
            perDay: z.number().int().min(0).max(24).default(AI.perDay),
            maxTokens: z.number().int().positive().default(AI.maxTokens),
            timeoutMs: z.number().int().positive().max(2_147_483_647).default(AI.timeoutMs),
          }).strict().default({}),
        ),
      })
      .strict()
      .default({}),
  })
  .strict();

const within = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel === '' || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..');
};

/**
 * Throws ConfigError when `p` (symlinks resolved) is under a temp dir (/private/tmp, /private/var/folders,
 * os.tmpdir()): the worker checks' Seatbelt profile allows writes there. Skipped under vitest (`VITEST`).
 */
export function assertNotInTempDir(p: string, label: string): void {
  if (process.env.VITEST) return;
  const real = realish(p);
  const temps = ['/private/tmp', '/private/var/folders', realish(os.tmpdir())];
  if (temps.some((t) => within(t, real))) {
    throw new ConfigError(`${label} ${p} is inside a temp directory; the hub refuses temp dirs for the observed clone and data`);
  }
}

/**
 * First run: the repository ships config/hub.config.example.json and ignores hub.config.json (it holds your own
 * addresses). When the config file is missing and an example sits beside it, copy the example into place.
 */
export function copyExampleConfig(file: string): void {
  const example = path.join(path.dirname(file), 'hub.config.example.json');
  if (!existsSync(file) && path.basename(file) === 'hub.config.json' && existsSync(example)) copyFileSync(example, file);
}

/** Load and validate the hub config; relative paths resolve against the config file's directory. */
export function loadConfig(file: string, platform: NodeJS.Platform = process.platform): HubConfig {
  copyExampleConfig(file);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ConfigError(`Cannot read config ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new ConfigError(`Invalid config ${file}: ${msg}`);
  }
  const c = parsed.data;
  const base = path.dirname(path.resolve(file));
  const observedRepoPath = path.resolve(base, c.observedRepoPath);
  const dataDir = path.resolve(base, c.dataDir ?? path.join('..', 'data'));
  assertNotInTempDir(observedRepoPath, `Invalid config ${file}: observedRepoPath`);
  assertNotInTempDir(dataDir, `Invalid config ${file}: dataDir`);
  return {
    projectId: c.projectId,
    services: c.services,
    observedRepoPath,
    observedBranch: c.observedBranch,
    observedRemote: c.observedRemote,
    workerSlots: c.workerSlots,
    dataDir,
    claudeBin: c.claudeBin ?? (platform === 'win32' ? 'claude.exe' : 'claude'),
    sandbox: c.sandbox ?? 'seatbelt',
    contextFiles: c.contextFiles,
    secretEnvFiles: c.secretEnvFiles.map((p) => path.resolve(base, p)),
    budgets: c.budgets,
    dashboard: c.dashboard,
    nodes: c.nodes,
    release: c.release,
    scratchDb: c.scratchDb,
    supervisor: c.supervisor,
    profile: projectProfile(file, c.projectId),
  };
}

/** The project's profile.json (or the built-in profile); a broken one is a config error, never a silent default. */
function projectProfile(file: string, projectId: string): HubConfig['profile'] {
  try {
    return loadProfile(path.join(projectDir(projectId), 'profile.json'));
  } catch (err) {
    if (err instanceof ProfileError) throw new ConfigError(`Invalid config ${file}: ${err.message}`);
    throw err;
  }
}
