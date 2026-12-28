import { describe, it, expect } from 'vitest';
import { insertSection, renderSection } from '../src/release/changelog.js';
import { parseCommit } from '../src/release/conventional.js';

const c = (sha: string, subject: string, body = '') => parseCommit(sha, subject, body);

describe('renderSection', () => {
  const commits = [
    c('1111111aaa', 'chore: tidy'),
    c('2222222bbb', 'fix: crash'),
    c('3333333ccc', 'feat(invoice panel): add tab'),
    c('abc1234def', 'fix(api)!: drop v0'),
    c('4444444ddd', 'perf: faster'),
  ];
  const out = renderSection({ version: '0.2.0', date: '2026-10-29', previousTag: 'v0.1.0', commits });

  it('starts with the heading', () => {
    expect(out.startsWith('## [0.2.0] - 2026-10-29\n')).toBe(true);
  });
  it('orders groups and formats lines', () => {
    const order = ['### ⚠ Breaking changes', '### Features', '### Fixes', '### Performance', '### Other changes'];
    const idx = order.map((h) => out.indexOf(h));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
    expect(out).toContain('- **api:** drop v0 (abc1234)');
    expect(out).toContain('- **invoice panel:** add tab (3333333)');
    expect(out).toContain('- crash (2222222)');
    expect(out).toContain('- tidy (1111111)');
  });
  it('omits empty groups', () => {
    const o = renderSection({ version: '0.1.1', date: 'd', previousTag: 'v0.1.0', commits: [c('2222222bbb', 'fix: x')] });
    expect(o).not.toContain('### Features');
    expect(o).toContain('### Fixes');
  });
  it('says Initial release without a previous tag', () => {
    const o = renderSection({ version: '0.1.0', date: 'd', previousTag: null, commits: [c('2222222bbb', 'fix: x')] });
    expect(o.split('\n')[1]).toBe('');
    expect(o.split('\n')[2]).toBe('Initial release.');
  });
});

describe('insertSection', () => {
  it('creates a new file', () => {
    expect(insertSection(null, '## [0.1.0] - d\n')).toBe('# Changelog\n\n## [0.1.0] - d\n');
  });
  it('inserts above the first section', () => {
    const existing = '# Changelog\n\nAll notes.\n\n## [0.1.0] - d\n\nold\n';
    const out = insertSection(existing, '## [0.2.0] - e\n');
    expect(out).toBe('# Changelog\n\nAll notes.\n\n## [0.2.0] - e\n\n## [0.1.0] - d\n\nold\n');
  });
  it('appends when there are no sections yet', () => {
    expect(insertSection('# Changelog\n', '## [0.1.0] - d\n')).toBe('# Changelog\n\n## [0.1.0] - d\n');
  });
});
