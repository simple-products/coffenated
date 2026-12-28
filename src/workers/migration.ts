import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Exec } from '../exec.js';
import { HUB_HOME } from '../hubDir.js';
import type { HubConfig } from '../types.js';
import { sandboxed, sandboxEnv } from './seatbelt.js';
import { runCmd } from './worktree.js';

/**
 * Migrations for worker cards that change the schema. The worker agent has no network, so it only edits the
 * entities; the hub then generates the migration against a throwaway Postgres database, following
 * backend/src/database/README.md: the generator is run for real, and only the statements it emits for the card's
 * change are kept. The generator also emits pre-existing drift (foreign keys whose applied names differ from
 * TypeORM's naming, ~750 statements); a second run with the base commit's entities emits exactly that drift, so
 * the card's migration is its run minus the base run. Nothing is added that the generator did not emit.
 */
export const SCHEMA_PATHS = ['backend/src/models/', 'backend/src/config/database.ts'];
export const MIGRATIONS_DIR = 'backend/src/database/migrations';
const DATA_SOURCE = 'src/config/database.ts';
const TYPEORM = 'typeorm-ts-node-commonjs';
const STEP_TIMEOUT_MS = 300_000;
const NAME_MAX = 48;

export const needsMigration = (changed: string[]): boolean =>
  changed.some((p) => SCHEMA_PATHS.some((s) => p === s || p.startsWith(s)));

/** PascalCase migration name from a card title (no `Redo:` prefix), at most NAME_MAX characters, whole words. */
export function migrationName(title: string): string {
  const words = title.replace(/^redo:\s*/i, '').split(/[^A-Za-z0-9]+/).filter(Boolean);
  let name = '';
  for (const w of words) {
    const next = name + w[0]!.toUpperCase() + w.slice(1);
    if (next.length > NAME_MAX) break;
    name = next;
  }
  if (!name) return 'HubSchemaChange';
  return /^[0-9]/.test(name) ? `Hub${name}` : name;
}

/** One generated statement per line, with or without parameters (`query(`…`, [...]);`). */
const QUERY_LINE = /^\s*await queryRunner\.query\(`.*\);\s*$/;

/**
 * The card file without the query lines the base file also has, nor any naming `database` (typeorm_metadata rows
 * for the scratch database only fit that database); `kept` = query lines left.
 */
export function keepNewQueries(card: string, base: string, database?: string): { text: string; kept: number; dropped: number } {
  const drift = new Set(base.split('\n').filter((l) => QUERY_LINE.test(l)).map((l) => l.trim()));
  let kept = 0;
  let dropped = 0;
  const lines = card.split('\n').filter((l) => {
    if (!QUERY_LINE.test(l)) return true;
    if (drift.has(l.trim()) || (database !== undefined && l.includes(`"${database}"`))) {
      dropped += 1;
      return false;
    }
    kept += 1;
    return true;
  });
  return { text: lines.join('\n'), kept, dropped };
}

export interface MigrationRequest {
  /** The card worktree; its HEAD is the hub's commit of the card, HEAD~1 the base. */
  dir: string;
  /** git in the worktree (worktreeGit). */
  git: (args: string[]) => Promise<string>;
  cardId: string;
  title: string;
  /** HUB_PG_ADMIN_PASSWORD and HUB_SCRATCH_DB_PASSWORD. */
  env: Record<string, string | undefined>;
}

/**
 * Generate the card's migration into MIGRATIONS_DIR; null when the card emits no schema statement of its own.
 * Throws when Postgres or a typeorm step fails. The scratch database is dropped in every case.
 */
export async function generateMigration(
  cfg: HubConfig, exec: Exec, req: MigrationRequest,
): Promise<{ file: string; statements: number } | null> {
  const db = cfg.scratchDb;
  if (!db) throw new Error('scratchDb is not configured');
  const adminPw = req.env['HUB_PG_ADMIN_PASSWORD'];
  const rolePw = req.env['HUB_SCRATCH_DB_PASSWORD'];
  if (!adminPw || !rolePw) throw new Error('HUB_PG_ADMIN_PASSWORD and HUB_SCRATCH_DB_PASSWORD must be set in the hub home .env');
  const name = `hub_${req.cardId.replace(/[^a-z0-9]/gi, '').slice(0, 8).toLowerCase()}_${Date.now().toString(36)}`;
  const admin = (sql: string, database: string): Promise<string> => runCmd(exec, 'psql', [
    '-h', db.host, '-p', String(db.port), '-U', db.adminUser, '-d', database, '-v', 'ON_ERROR_STOP=1', '-q', '-c', sql,
  ], req.dir, { env: { PGPASSWORD: adminPw }, timeoutMs: STEP_TIMEOUT_MS });
  const backend = path.join(req.dir, 'backend');
  // Agent-written code (typeorm loads the entities): sandboxed like the checks, as the scratch role, which has no
  // CONNECT on the app database; hub/.env (which holds both passwords) stays unreadable.
  const policy = { writableRoot: req.dir, hubDir: HUB_HOME, dataDir: cfg.dataDir, dashboardPort: cfg.dashboard.port };
  const typeorm = async (args: string[]): Promise<{ code: number | null; out: string }> => {
    const call = sandboxed('npx', [TYPEORM, ...args.slice(0, 1), '-d', DATA_SOURCE, ...args.slice(1)], policy);
    const env = sandboxEnv('npx', {
      NODE_ENV: 'test', DB_HOST: db.host, DB_PORT: String(db.port), DB_NAME: name, DB_USER: db.role,
      DB_PASSWORD: rolePw, DB_SSL: '',
    });
    const r = await exec(call.cmd, call.args, { cwd: backend, timeoutMs: STEP_TIMEOUT_MS, env });
    return { code: r.timedOut ? null : r.code, out: `${r.stdout}\n${r.stderr}`.trim().slice(-400) };
  };
  const migrate = async (): Promise<void> => {
    const r = await typeorm(['migration:run']);
    if (r.code !== 0) throw new Error(`migration:run failed (exit ${String(r.code)}): ${r.out}`);
  };
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'hub-migration-'));
  /** The generated file, or null when the generator found no change. */
  const generate = async (label: string): Promise<{ file: string; text: string } | null> => {
    const r = await typeorm(['migration:generate', path.join(tmp, label)]);
    const file = readdirSync(tmp).find((f) => f.endsWith(`-${label}.ts`));
    if (file) return { file, text: readFileSync(path.join(tmp, file), 'utf8') };
    if (/No changes in database schema/.test(r.out)) return null;
    throw new Error(`migration:generate failed (exit ${String(r.code)}): ${r.out}`);
  };
  try {
    await admin(`CREATE DATABASE "${name}" OWNER "${db.role}"`, 'postgres');
    await admin('CREATE EXTENSION IF NOT EXISTS postgis; CREATE EXTENSION IF NOT EXISTS "uuid-ossp"', name);
    await migrate();
    let base: { file: string; text: string } | null;
    await req.git(['checkout', 'HEAD~1', '--', 'backend/src']);
    try {
      base = await generate('Base');
    } finally {
      await req.git(['checkout', 'HEAD', '--', 'backend/src']);
      await req.git(['clean', '-fdq', '--', 'backend/src']);
    }
    const card = await generate('Card');
    if (!card) return null;
    const out = keepNewQueries(card.text, base?.text ?? '', name);
    if (out.kept === 0) return null;
    const stamp = card.file.slice(0, card.file.indexOf('-'));
    const cls = migrationName(req.title);
    const header = [
      '',
      '/**',
      ` * Card ${req.cardId}: ${req.title.replace(/\*\//g, '* /')}`,
      ' *',
      ' * generated by the hub: `npm run migration:generate` against a freshly migrated scratch Postgres, keeping only',
      ` * the statements this change emits; the ${out.dropped} statements of pre-existing drift that the base commit's`,
      ' * entities also emit were left out (the "pre-existing drift" exception in src/database/README.md).',
      ' */',
    ];
    const text = out.text
      .replaceAll(`Card${stamp}`, `${cls}${stamp}`)
      .replace(/^(import [^\n]*\n)/, `$1${header.join('\n')}\n`);
    const rel = path.join(MIGRATIONS_DIR, `${stamp}-${cls}.ts`);
    writeFileSync(path.join(req.dir, rel), text);
    // It must apply on top of everything before it.
    await migrate();
    return { file: rel, statements: out.kept };
  } finally {
    await admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`, 'postgres').catch(() => undefined);
    rmSync(tmp, { recursive: true, force: true });
  }
}
