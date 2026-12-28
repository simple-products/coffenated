import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Exec } from '../src/exec.js';
import type { HubConfig } from '../src/types.js';
import {
  generateMigration, keepNewQueries, MIGRATIONS_DIR, migrationName, needsMigration,
} from '../src/workers/migration.js';
import { SANDBOX_EXEC } from '../src/workers/seatbelt.js';

const q = (sql: string): string => `        await queryRunner.query(\`${sql}\`);`;

function migrationFile(cls: string, up: string[], down: string[]): string {
  return [
    'import { MigrationInterface, QueryRunner } from "typeorm";',
    '',
    `export class ${cls} implements MigrationInterface {`,
    `    name = '${cls}'`,
    '',
    '    public async up(queryRunner: QueryRunner): Promise<void> {',
    ...up.map(q),
    '    }',
    '',
    '    public async down(queryRunner: QueryRunner): Promise<void> {',
    ...down.map(q),
    '    }',
    '}',
    '',
  ].join('\n');
}

const DRIFT_UP = ['ALTER TABLE "a" DROP CONSTRAINT "a_fkey"', 'ALTER TABLE "a" ADD CONSTRAINT "FK_1" FOREIGN KEY ("b") REFERENCES "b"("id")'];
const DRIFT_DOWN = ['ALTER TABLE "a" DROP CONSTRAINT "FK_1"', 'ALTER TABLE "a" ADD CONSTRAINT "a_fkey" FOREIGN KEY ("b") REFERENCES "b"("id")'];

describe('needsMigration', () => {
  it('is true when an entity or the entity list changed', () => {
    expect(needsMigration(['backend/src/models/Customer.ts', 'backend/tests/x.test.ts'])).toBe(true);
    expect(needsMigration(['backend/src/config/database.ts'])).toBe(true);
  });

  it('is false for other changes', () => {
    expect(needsMigration(['backend/src/services/billservice.ts', 'docs/x.md', 'frontend/src/models/x.ts'])).toBe(false);
  });
});

describe('migrationName', () => {
  it('is PascalCase from the card title, without a Redo: prefix, at most 48 characters', () => {
    expect(migrationName('Redo: AFE has no line items, no tangible/intangible split')).toBe('AFEHasNoLineItemsNoTangibleIntangibleSplit');
    expect(migrationName('Redo: Customers have no parent customer or kick-off MD, so sidetracks cannot be modelled').length).toBeLessThanOrEqual(48);
    expect(migrationName('2024 rates')).toBe('Hub2024Rates');
    expect(migrationName('!!!')).toBe('HubSchemaChange');
  });
});

describe('keepNewQueries', () => {
  it('drops the statements the base run also emitted and keeps the rest in order', () => {
    const base = migrationFile('Base1', DRIFT_UP, DRIFT_DOWN);
    const card = migrationFile('Card1', [...DRIFT_UP, 'ALTER TABLE "w" ADD "kop_md" numeric'], ['ALTER TABLE "w" DROP COLUMN "kop_md"', ...DRIFT_DOWN]);
    const out = keepNewQueries(card, base);
    expect(out.kept).toBe(2);
    expect(out.dropped).toBe(4);
    expect(out.text).toContain('ADD "kop_md"');
    expect(out.text).toContain('DROP COLUMN "kop_md"');
    expect(out.text).not.toContain('a_fkey');
  });

  it('compares statements with parameters too, and drops those naming the scratch database', () => {
    const del = (db: string): string =>
      `        await queryRunner.query(\`DELETE FROM "typeorm_metadata" WHERE "type" = $1\`, ["GENERATED_COLUMN","${db}"]);`;
    const base = migrationFile('Base1', DRIFT_UP, DRIFT_DOWN).replace('    public async down', `${del('other')}\n    public async down`);
    const card = migrationFile('Card1', ['ALTER TABLE "w" ADD "x" int'], ['ALTER TABLE "w" DROP COLUMN "x"'])
      .replace('    public async down', `${del('other')}\n${del('hub_ab_1')}\n    public async down`);
    const out = keepNewQueries(card, base, 'hub_ab_1');
    expect(out.kept).toBe(2);
    expect(out.dropped).toBe(2);
    expect(out.text).not.toContain('typeorm_metadata');
  });

  it('keeps nothing when the card emitted only the base drift', () => {
    const base = migrationFile('Base1', DRIFT_UP, DRIFT_DOWN);
    expect(keepNewQueries(migrationFile('Card1', DRIFT_UP, DRIFT_DOWN), base).kept).toBe(0);
  });
});

interface Call { cmd: string; args: string[] }

/** psql and git succeed; `migration:generate` writes the base file while HEAD~1 is checked out, else the card file. */
function fakeExec(calls: Call[], files: { base: string | null; card: string | null }, failRun = false): {
  exec: Exec; git: (args: string[]) => Promise<string>;
} {
  let atBase = false;
  const ok = { code: 0, stdout: '', stderr: '', timedOut: false };
  const git = async (args: string[]): Promise<string> => {
    calls.push({ cmd: 'git', args });
    if (args.includes('checkout')) atBase = args.includes('HEAD~1');
    return '';
  };
  const exec: Exec = async (rawCmd, rawArgs) => {
    const wrapped = rawCmd === SANDBOX_EXEC;
    const cmd = wrapped ? (rawArgs[2] as string) : rawCmd;
    const args = wrapped ? rawArgs.slice(3) : rawArgs;
    calls.push({ cmd: wrapped ? `sandboxed ${cmd}` : cmd, args });
    if (cmd === 'npx' && args.includes('migration:run') && failRun) return { ...ok, code: 1, stderr: 'boom' };
    if (cmd === 'npx' && args.includes('migration:generate')) {
      const out = args[args.length - 1] as string;
      const content = atBase ? files.base : files.card;
      if (content === null) return { ...ok, code: 1, stdout: 'No changes in database schema were found' };
      const name = path.basename(out);
      writeFileSync(path.join(path.dirname(out), `1793900000000-${name}.ts`), content.replace(/Base1|Card1/g, `${name}1793900000000`));
    }
    return ok;
  };
  return { exec, git };
}

function setup(): { dir: string; cfg: HubConfig } {
  const root = mkdtempSync(path.join(tmpdir(), 'hub-mig-'));
  const dir = path.join(root, 'wt');
  mkdirSync(path.join(dir, MIGRATIONS_DIR), { recursive: true });
  const cfg = {
    dataDir: path.join(root, 'data'), dashboard: { host: '127.0.0.1', port: 4400 },
    scratchDb: { host: 'localhost', port: 5432, adminUser: 'postgres', role: 'hub_scratch' },
  } as HubConfig;
  return { dir, cfg };
}

const env = { HUB_PG_ADMIN_PASSWORD: 'admin-pw', HUB_SCRATCH_DB_PASSWORD: 'scratch-pw' };

describe('generateMigration', () => {
  it('writes only the card statements, migrates it once more, and drops the scratch database', async () => {
    const { dir, cfg } = setup();
    const calls: Call[] = [];
    const base = migrationFile('Base1', DRIFT_UP, DRIFT_DOWN);
    const card = migrationFile('Card1', [...DRIFT_UP, 'ALTER TABLE "w" ADD "kop_md" numeric'], ['ALTER TABLE "w" DROP COLUMN "kop_md"', ...DRIFT_DOWN]);
    const f = fakeExec(calls, { base, card });
    const res = await generateMigration(cfg, f.exec, {
      git: f.git, dir, cardId: 'abcdef12-0000', title: 'Redo: No kick-off MD', env,
    });
    expect(res?.statements).toBe(2);
    const files = readdirSync(path.join(dir, MIGRATIONS_DIR));
    expect(files).toEqual(['1793900000000-NoKickOffMD.ts']);
    const text = readFileSync(path.join(dir, MIGRATIONS_DIR, files[0] as string), 'utf8');
    expect(text).toContain('export class NoKickOffMD1793900000000');
    expect(text).toContain("name = 'NoKickOffMD1793900000000'");
    expect(text).not.toContain('a_fkey');
    expect(text).toContain('generated by the hub');
    // Agent-written code (typeorm loading the entities) runs sandboxed, as the scratch role, never as admin.
    const npx = calls.filter((c) => c.cmd.endsWith('npx'));
    // Off macOS the suite runs with sandbox none (setup.platform.ts): npx runs directly.
    expect(npx.every((c) => c.cmd === (process.platform === 'darwin' ? 'sandboxed npx' : 'npx'))).toBe(true);
    expect(npx.filter((c) => c.args.includes('migration:run'))).toHaveLength(2);
    const psql = calls.filter((c) => c.cmd === 'psql').map((c) => c.args.join(' '));
    expect(psql[0]).toMatch(/CREATE DATABASE "hub_abcdef12_\w+" OWNER "hub_scratch"/);
    expect(psql[psql.length - 1]).toMatch(/DROP DATABASE IF EXISTS "hub_abcdef12_\w+" WITH \(FORCE\)/);
    // The card's entities are back after the base run.
    const checkouts = calls.filter((c) => c.cmd === 'git' && c.args.includes('checkout')).map((c) => c.args.join(' '));
    expect(checkouts).toEqual(['checkout HEAD~1 -- backend/src', 'checkout HEAD -- backend/src']);
  });

  it('returns null when the card adds no schema statements', async () => {
    const { dir, cfg } = setup();
    const base = migrationFile('Base1', DRIFT_UP, DRIFT_DOWN);
    const f = fakeExec([], { base, card: base });
    const res = await generateMigration(cfg, f.exec, { git: f.git, dir, cardId: 'abcdef12', title: 't', env });
    expect(res).toBeNull();
    expect(readdirSync(path.join(dir, MIGRATIONS_DIR))).toEqual([]);
  });

  it('handles a base with no drift', async () => {
    const { dir, cfg } = setup();
    const card = migrationFile('Card1', ['ALTER TABLE "w" ADD "x" int'], ['ALTER TABLE "w" DROP COLUMN "x"']);
    const f = fakeExec([], { base: null, card });
    const res = await generateMigration(cfg, f.exec, { git: f.git, dir, cardId: 'abcdef12', title: 'Add x', env });
    expect(res?.statements).toBe(2);
  });

  it('drops the scratch database when migrating fails, and reports it', async () => {
    const { dir, cfg } = setup();
    const calls: Call[] = [];
    const f = fakeExec(calls, { base: null, card: null }, true);
    await expect(generateMigration(cfg, f.exec, {
      git: f.git, dir, cardId: 'abcdef12', title: 't', env,
    })).rejects.toThrow(/migration:run failed/);
    expect(calls.some((c) => c.cmd === 'psql' && c.args.join(' ').includes('DROP DATABASE'))).toBe(true);
  });

  it('refuses to run without the database passwords', async () => {
    const { dir, cfg } = setup();
    const f = fakeExec([], { base: null, card: null });
    await expect(generateMigration(cfg, f.exec, {
      git: f.git, dir, cardId: 'abcdef12', title: 't', env: {},
    })).rejects.toThrow(/HUB_PG_ADMIN_PASSWORD/);
  });
});
