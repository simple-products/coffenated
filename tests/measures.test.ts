import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadModules, type ModuleDef } from '../src/modules.js';
import { countRoutes, docsPresence, measure, routeSources, testReferences, unmappedFiles } from '../src/reporter/measures.js';

const here = dirname(fileURLToPath(import.meta.url));
const mod = (o: Partial<ModuleDef> = {}): ModuleDef => ({
  id: 'x', name: 'X', frontendPaths: [], backendPaths: [], docsPaths: [], ...o,
});
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'measures-'));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  return root;
}

describe('countRoutes', () => {
  it('counts built vs placeholders', () => {
    const src = [
      '<Route path="/a" element={<A />} />',
      '<Route path="/b" element={ph("B")} />',
      '<Route path="/c" element={<PlaceholderPage />} />',
      '<Route path="/d" element={<D />} />',
      'const x = 1;',
    ].join('\n');
    expect(countRoutes(src)).toEqual({ built: 2, total: 4 });
  });
  it('counts module-manifest routes and their placeholders', () => {
    const src = [
      "    { path: '/a', component: A },",
      "    { path: '/b', placeholder: { title: 'B' } },",
      "    { path: '/c', redirectTo: '/a' },",
      "    menu: [{ group: 'g', label: 'A', path: '/a' }],",
    ].join('\n');
    expect(countRoutes(src)).toEqual({ built: 2, total: 3 });
  });
  it('reads App.tsx and module manifests through routeSources', () => {
    const repo = tree({
      'frontend/src/App.tsx': '<Route path="/a" element={<A />} />\n<Route path="/b" element={ph("B")} />',
      'frontend/src/modules/m1/module.ts': "{ path: '/c', component: C },\n{ path: '/d', placeholder: { title: 'D' } },",
    });
    expect(countRoutes(routeSources(repo) ?? '')).toEqual({ built: 2, total: 4 });
    expect(routeSources(tree({}))).toBeNull();
  });
});

describe('testReferences', () => {
  it('counts referenced existing module files', () => {
    const repo = tree({
      'frontend/src/pages/GasPipelineSimPage.tsx': '',
      'backend/src/roundingRule.ts': '',
      'backend/src/other.ts': '',
    });
    const m = mod({
      frontendPaths: ['frontend/src/pages/GasPipelineSimPage.tsx', 'frontend/src/missing.tsx'],
      backendPaths: ['backend/src/roundingRule.ts', 'backend/src/other.ts'],
    });
    const tests = [{ path: 't.ts', content: 'import roundingRule; render(GasPipelineSimPage)' }];
    expect(testReferences(m, tests, repo)).toEqual({ referenced: 2, total: 3 });
  });
});

describe('docsPresence', () => {
  it('detects only requirements', () => {
    const repo = tree({ 'docs/requirements/x/a.md': '#' });
    expect(docsPresence(mod({ docsPaths: ['docs/specs/x'] }), repo)).toEqual({
      requirements: true, plan: false, spec: false,
    });
  });
  it('empty docsPaths gives all false', () => {
    expect(docsPresence(mod(), tree({}))).toEqual({ requirements: false, plan: false, spec: false });
  });
  it('finds requirements and spec for the dashboard fixture module', () => {
    const repo = tree({ 'docs/requirements/dashboard/a.md': '#', 'docs/specs/dashboard/a.md': '#' });
    const dash = loadModules(join(here, 'fixtures/project/modules.json')).find((m) => m.id === 'dashboard');
    expect(dash).toBeDefined();
    expect(docsPresence(dash as ModuleDef, repo)).toMatchObject({ requirements: true, spec: true });
  });
  it('finds requirements, plan and spec for the planning fixture module', () => {
    const repo = tree({
      'docs/requirements/planning/a.md': '#', 'docs/plans/planning/a.md': '#', 'docs/specs/planning/a.md': '#',
    });
    const planning = loadModules(join(here, 'fixtures/project/modules.json')).find((m) => m.id === 'planning');
    expect(planning).toBeDefined();
    expect(docsPresence(planning as ModuleDef, repo)).toEqual({ requirements: true, plan: true, spec: true });
  });
});

describe('unmappedFiles', () => {
  it('lists unlisted pages and routes, sorted', () => {
    const repo = tree({
      'frontend/src/pages/A.tsx': '', 'frontend/src/pages/B.tsx': '', 'backend/src/routes/r.ts': '',
    });
    const m = mod({ frontendPaths: ['frontend/src/pages/A.tsx'] });
    expect(unmappedFiles([m], repo)).toEqual(['backend/src/routes/r.ts', 'frontend/src/pages/B.tsx']);
  });
});

describe('measure', () => {
  it('assembles measures and skips excluded dirs', () => {
    const repo = tree({
      'frontend/src/App.tsx': '<Route path="/a" element={<A />} />',
      'frontend/src/pages/A.tsx': '',
      'frontend/src/a.test.tsx': 'A',
      'frontend/src/node_modules/z.test.ts': 'A',
      'backend/tests/b.test.ts': 'nothing',
    });
    const m = mod({ frontendPaths: ['frontend/src/pages/A.tsx'] });
    const r = measure(repo, [m]);
    expect(r.routes).toEqual({ built: 1, total: 1 });
    expect(r.tests.get('x')).toEqual({ referenced: 1, total: 1 });
    expect(r.docs.get('x')).toEqual({ requirements: false, plan: false, spec: false });
    expect(r.unmapped).toEqual([]);
    expect(measure(tree({}), [m]).routes).toEqual({ built: 0, total: 0 });
  });
  it('ignores tests only inside excluded dirs', () => {
    const repo = tree({
      'frontend/src/pages/A.tsx': '',
      'frontend/src/node_modules/z.test.ts': 'A',
    });
    const r = measure(repo, [mod({ frontendPaths: ['frontend/src/pages/A.tsx'] })]);
    expect(r.tests.get('x')).toEqual({ referenced: 0, total: 1 });
  });

  it('skips dangling symlinks everywhere it walks', () => {
    const repo = mkdtempSync(join(tmpdir(), 'measure-dangling-'));
    mkdirSync(join(repo, 'frontend/src/pages'), { recursive: true });
    mkdirSync(join(repo, 'backend/tests'), { recursive: true });
    mkdirSync(join(repo, 'docs/requirements/invoices'), { recursive: true });
    writeFileSync(join(repo, 'frontend/src/pages/Invoices.tsx'), 'x');
    writeFileSync(join(repo, 'frontend/src/Invoices.test.tsx'), 'Invoices');
    symlinkSync(join(repo, 'nowhere-a'), join(repo, 'frontend/src/Gone.test.tsx'));
    symlinkSync(join(repo, 'nowhere-b'), join(repo, 'frontend/src/gone-dir'));
    symlinkSync(join(repo, 'nowhere-c'), join(repo, 'frontend/src/pages/Ghost.tsx'));
    symlinkSync(join(repo, 'nowhere-d'), join(repo, 'backend/tests/x.test.ts'));
    symlinkSync(join(repo, 'nowhere-e'), join(repo, 'docs/requirements/invoices/req.md'));
    const mod: ModuleDef = {
      id: 'invoices', name: 'Invoices', frontendPaths: ['frontend/src/pages/Invoices.tsx'], backendPaths: [], docsPaths: ['docs/requirements/invoices'],
    };
    const m = measure(repo, [mod]);
    expect(m.tests.get('invoices')).toEqual({ referenced: 1, total: 1 });
    expect(m.docs.get('invoices')).toEqual({ requirements: false, plan: false, spec: false });
    expect(m.unmapped).toEqual([]);
  });
});
