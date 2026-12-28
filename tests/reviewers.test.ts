import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadReviewers } from '../src/reporter/reviewers.js';
import { loadModules } from '../src/modules.js';
import { loadRoles, type RoleDefinition } from '../src/roles.js';
import { ConfigError } from '../src/config.js';

const HUB = path.resolve(import.meta.dirname, '..');
const FIXTURE = path.join(HUB, 'tests', 'fixtures', 'project');
const REAL = path.join(FIXTURE, 'reviewers.json');
const mods = loadModules(path.join(FIXTURE, 'modules.json'));
const roles = loadRoles(path.join(HUB, 'agents'), path.join(FIXTURE, 'agents'));

function tmpFile(content: unknown): string {
  const f = path.join(mkdtempSync(path.join(tmpdir(), 'rev-')), 'reviewers.json');
  writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content));
  return f;
}

const row = (over: Record<string, unknown> = {}) => ({
  role: 'data-expert', dimension: 'domain', modules: ['catalog'], cadence: 'full', ...over,
});

describe('loadReviewers', () => {
  it('loads the 10 fixture rows and expands "*" to all 13 modules in order', () => {
    const rows = loadReviewers(REAL, roles, mods);
    expect(rows).toHaveLength(10);
    const sec = rows.find((r) => r.role === 'security');
    expect(sec?.modules).toEqual(mods.map((m) => m.id));
    expect(sec?.modules).toHaveLength(13);
    expect(rows.find((r) => r.role === 'finance-expert')?.unverified).toEqual(['pricing']);
    expect(rows.find((r) => r.role === 'data-expert')?.unverified).toEqual([]);
    const po = rows.find((r) => r.role === 'product-owner');
    expect([po?.dimension, po?.cadence]).toEqual([null, 'weekly']);
    expect(rows.flatMap((r) => (r.dimension === 'domain' ? r.modules : []))).not.toContain('admin');
  });

  it('throws ConfigError for an unknown role', () => {
    expect(() => loadReviewers(tmpFile([row({ role: 'nobody' })]), roles, mods)).toThrow(ConfigError);
    expect(() => loadReviewers(tmpFile([row({ role: 'nobody' })]), roles, mods)).toThrow(/nobody/);
  });

  it('throws ConfigError for an unknown module', () => {
    expect(() => loadReviewers(tmpFile([row({ modules: ['catalog', 'mars'] })]), roles, mods)).toThrow(/mars/);
  });

  it('throws ConfigError for an unverified id outside the row modules', () => {
    const f = tmpFile([row({ unverified: ['search'] })]);
    expect(() => loadReviewers(f, roles, mods)).toThrow(ConfigError);
  });

  it('throws ConfigError for an editing role', () => {
    const edit: RoleDefinition = { ...(roles.get('data-expert') as RoleDefinition), canEdit: true };
    const withEdit = new Map(roles).set('data-expert', edit);
    expect(() => loadReviewers(tmpFile([row()]), withEdit, mods)).toThrow(/canEdit/);
  });

  it('throws ConfigError for bad JSON or schema', () => {
    expect(() => loadReviewers(tmpFile('{nope'), roles, mods)).toThrow(ConfigError);
    expect(() => loadReviewers(tmpFile([row({ cadence: 'daily' })]), roles, mods)).toThrow(ConfigError);
    expect(() => loadReviewers(tmpFile([row({ dimension: 'tests' })]), roles, mods)).toThrow(ConfigError);
  });
});
