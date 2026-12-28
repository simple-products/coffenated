import { describe, expect, it } from 'vitest';
import { branchingPoints, complexityOfDiff, COMPLEXITY_VERSION } from '../src/productivity/complexity.js';
import { classifyPath, languageOf, numstatPath, parseNumstat, parseResultLine } from '../src/productivity/size.js';

describe('parseNumstat', () => {
  it('splits lines by source, test and docs, and by language', () => {
    const s = parseNumstat([
      '10\t2\tbackend/src/a.ts', '5\t0\tbackend/tests/a.test.ts', '7\t1\tdocs/x.md', '3\t3\tfrontend/src/B.tsx',
    ].join('\n'));
    expect(s).toMatchObject({
      files: 4, added: 25, removed: 6, srcAdded: 13, srcRemoved: 5, testAdded: 5, docAdded: 7, docRemoved: 1,
    });
    expect(s.byLanguage.TypeScript).toEqual({ added: 18, removed: 5 });
    expect(s.byLanguage.Markdown).toEqual({ added: 7, removed: 1 });
  });

  it('skips lock files, build output, snapshots and binary files', () => {
    const s = parseNumstat([
      '900\t10\tfrontend/package-lock.json', '40\t0\tfrontend/dist/app.js', '12\t0\tx/__snapshots__/a.snap',
      '-\t-\tlogo.png', '4\t1\tsrc/ok.ts',
    ].join('\n'));
    expect(s.files).toBe(1);
    expect(s.added).toBe(4);
  });

  it('handles both rename forms', () => {
    expect(numstatPath('src/{a => b}/x.ts')).toBe('src/b/x.ts');
    expect(numstatPath('old.ts => new.ts')).toBe('new.ts');
    expect(parseNumstat('2\t2\tsrc/{a => b}/x.ts').filesTouched).toEqual(['src/b/x.ts']);
  });

  it('classifies paths', () => {
    expect(classifyPath('docs/a/b.txt')).toBe('doc');
    expect(classifyPath('frontend/src/__tests__/a.ts')).toBe('test');
    expect(classifyPath('backend/src/x.spec.ts')).toBe('test');
    expect(classifyPath('backend/src/x.ts')).toBe('src');
    expect(languageOf('a/b.unknown')).toBe('Other');
  });

  it('is empty for no diff', () => {
    expect(parseNumstat('')).toMatchObject({ files: 0, added: 0, removed: 0 });
  });
});

describe('parseResultLine', () => {
  it('reads the stat summary the hub writes today', () => {
    expect(parseResultLine('branch hub/x · checks passed · 15 files changed, 965 insertions(+), 40 deletions(-) · integrated'))
      .toEqual({ files: 15, added: 965, removed: 40 });
    expect(parseResultLine('1 file changed, 3 insertions(+)')).toEqual({ files: 1, added: 3, removed: 0 });
  });

  it('returns null without a stat', () => {
    expect(parseResultLine('no changes')).toBeNull();
    expect(parseResultLine(null)).toBeNull();
  });
});

describe('complexity', () => {
  it('counts decision keywords and operators', () => {
    expect(branchingPoints('if (a && b || c) {')).toBe(3);
    expect(branchingPoints('for (const x of y) while (z) {}')).toBe(2);
    expect(branchingPoints('const v = a ?? b;')).toBe(1);
    expect(branchingPoints('const v = ok ? 1 : 2;')).toBe(1);
    expect(branchingPoints('} catch (e) {')).toBe(1);
    expect(branchingPoints('case "x":')).toBe(1);
  });

  it('ignores strings, comments, optional chaining and optional properties', () => {
    expect(branchingPoints('const s = "if (a && b)";')).toBe(0);
    expect(branchingPoints('// if a then b')).toBe(0);
    expect(branchingPoints(' * if documented')).toBe(0);
    expect(branchingPoints('const v = a?.b;')).toBe(0);
    expect(branchingPoints('interface I { a?: string }')).toBe(0);
    expect(branchingPoints('x ??= 1;')).toBe(0);
  });

  it('counts only added lines of script files in a diff', () => {
    const diff = [
      'diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1,2 @@',
      '-if (old) {', '+if (a && b) {', '+  run();',
      '+++ b/notes.md', '+if this then that',
      '+++ b/c.tsx', '+const v = x ? 1 : 2;',
    ].join('\n');
    const r = complexityOfDiff(diff);
    expect(r.points).toBe(3);
    expect(r.files.sort()).toEqual(['a.ts', 'c.tsx']);
    expect(COMPLEXITY_VERSION).toBe(1);
  });
});
