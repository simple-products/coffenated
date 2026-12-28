import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { ConfigError } from '../config.js';
import type { ModuleDef } from '../modules.js';
import type { RoleDefinition } from '../roles.js';

/** One review agent's assignment: which role reviews which modules, scoring which dimension. */
export interface ReviewerRow {
  role: string;
  /** Score dimension the agent writes; null = findings only. */
  dimension: 'domain' | 'security' | 'docs' | null;
  modules: string[];
  cadence: 'full' | 'weekly';
  /** Modules with no owner-confirmed reference cases; their reasons must start "Unverified: …". */
  unverified: string[];
}

const rowSchema = z
  .object({
    role: z.string().min(1),
    dimension: z.enum(['domain', 'security', 'docs']).nullable(),
    modules: z.union([z.literal('*'), z.array(z.string().min(1)).min(1)]),
    cadence: z.enum(['full', 'weekly']),
    unverified: z.array(z.string().min(1)).default([]),
  })
  .strict();

const fileSchema = z.array(rowSchema);

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ConfigError(`Cannot read reviewers ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function checkRow(file: string, i: number, row: ReviewerRow, roles: Map<string, RoleDefinition>, ids: string[]): void {
  const at = `Invalid reviewers ${file}: ${i}`;
  const role = roles.get(row.role);
  if (!role) throw new ConfigError(`${at}.role: unknown role "${row.role}"`);
  if (role.canEdit) throw new ConfigError(`${at}.role: role "${row.role}" has canEdit: true; reviewers must be read-only`);
  for (const m of row.modules) {
    if (!ids.includes(m)) throw new ConfigError(`${at}.modules: unknown module "${m}"`);
  }
  for (const m of row.unverified) {
    if (!row.modules.includes(m)) throw new ConfigError(`${at}.unverified: "${m}" is not one of the row's modules`);
  }
}

/** Load the reviewer map; "*" expands to every module id in modules.json order. Throws ConfigError. */
export function loadReviewers(file: string, roles: Map<string, RoleDefinition>, mods: ModuleDef[]): ReviewerRow[] {
  const parsed = fileSchema.safeParse(readJson(file));
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new ConfigError(`Invalid reviewers ${file}: ${msg}`);
  }
  const ids = mods.map((m) => m.id);
  return parsed.data.map((raw, i) => {
    const row: ReviewerRow = { ...raw, modules: raw.modules === '*' ? [...ids] : raw.modules };
    checkRow(file, i, row, roles, ids);
    return row;
  });
}
