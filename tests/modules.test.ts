import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadModules } from '../src/modules.js';
import { ConfigError } from '../src/config.js';
import { docsPresence } from '../src/reporter/measures.js';

const REAL = path.resolve(import.meta.dirname, 'fixtures/project/modules.json');
const EXAMPLE = path.resolve(import.meta.dirname, '../projects/example/modules.json');

function tmpRepo(files: string[]): string {
  const root = mkdtempSync(path.join(tmpdir(), 'repo-'));
  for (const f of files) {
    mkdirSync(path.join(root, f), { recursive: true });
    writeFileSync(path.join(root, f, 'doc.md'), '#');
  }
  return root;
}

function tmpFile(content: unknown): string {
  const f = path.join(mkdtempSync(path.join(tmpdir(), 'mods-')), 'modules.json');
  writeFileSync(f, JSON.stringify(content));
  return f;
}

const mod = (id: string) => ({ id, name: id, frontendPaths: [], backendPaths: [], docsPaths: [] });

describe('loadModules', () => {
  it('loads the 13 fixture modules in order', () => {
    const mods = loadModules(REAL);
    expect(mods).toHaveLength(13);
    expect(mods.map((m) => m.id)).toContain('dashboard');
    expect(mods.map((m) => m.id)).toContain('assistant');
    expect(mods.map((m) => m.id)).toContain('leads');
  });

  it('loads the bundled example project', () => {
    expect(loadModules(EXAMPLE).map((m) => m.id)).toEqual(['api', 'web']);
  });

  it('maps sub-routers, settings and the landing page to their modules', () => {
    const byPath = new Map(loadModules(REAL).flatMap((m) => [...m.frontendPaths, ...m.backendPaths].map((p) => [p, m.id])));
    expect(byPath.get('backend/src/routes/accountReports.ts')).toBe('accounts');
    expect(byPath.get('backend/src/routes/accountForecasts.ts')).toBe('accounts');
    expect(byPath.get('backend/src/routes/pricingSettings.ts')).toBe('pricing');
    expect(byPath.get('frontend/src/pages/PricingSettingsTab.tsx')).toBe('pricing');
    expect(byPath.get('frontend/src/pages/LandingPage.tsx')).toBe('dashboard');
  });

  it('gives every module id a unique set of paths', () => {
    const paths = loadModules(REAL).flatMap((m) => [...m.frontendPaths, ...m.backendPaths]);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('derives requirements, plan and spec presence from a module docs paths', () => {
    const repo = tmpRepo(['docs/requirements/billing', 'docs/plans/billing', 'docs/specs/billing', 'docs/requirements/search']);
    const mods = loadModules(REAL);
    expect(docsPresence(mods.find((m) => m.id === 'billing')!, repo)).toEqual({ requirements: true, plan: true, spec: true });
    expect(docsPresence(mods.find((m) => m.id === 'search')!, repo)).toEqual({ requirements: true, plan: false, spec: false });
    expect(docsPresence(mods.find((m) => m.id === 'sync')!, repo)).toEqual({ requirements: false, plan: false, spec: false });
  });

  it('keeps docs paths under docs/ with one folder per kind', () => {
    for (const m of loadModules(REAL)) {
      for (const p of m.docsPaths) expect(p, m.id).toMatch(/^docs\/(requirements|plans|specs)\/[a-z0-9-]+$/);
    }
  });

  it('rejects the reserved project id naming the field', () => {
    expect(() => loadModules(tmpFile([mod('project')]))).toThrowError(ConfigError);
    expect(() => loadModules(tmpFile([mod('project')]))).toThrow(/id.*reserved/);
  });

  it('rejects a duplicate id naming the field', () => {
    expect(() => loadModules(tmpFile([mod('a'), mod('a')]))).toThrowError(ConfigError);
    expect(() => loadModules(tmpFile([mod('a'), mod('a')]))).toThrow(/id/);
  });

  it('rejects a non-kebab-case id', () => {
    expect(() => loadModules(tmpFile([mod('Bad_Id')]))).toThrow(/id/);
  });

  it('rejects an unreadable file', () => {
    expect(() => loadModules('/nonexistent/modules.json')).toThrowError(ConfigError);
  });
});
