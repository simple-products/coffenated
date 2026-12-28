import { describe, it, expect } from 'vitest';
import { bumpFor, parseCommit } from '../src/release/conventional.js';

const c = (subject: string, body = '') => parseCommit('abcdef1234', subject, body);

describe('parseCommit', () => {
  it('parses type and scope with spaces', () => {
    expect(c('feat(invoice panel): add tab')).toMatchObject({
      type: 'feat', scope: 'invoice panel', breaking: false, description: 'add tab',
    });
  });
  it('detects ! as breaking', () => {
    expect(c('fix(api)!: drop v0').breaking).toBe(true);
  });
  it('treats non-conventional subjects as untyped', () => {
    expect(c('Update README.md')).toMatchObject({ type: null, description: 'Update README.md' });
    expect(c("Merge branch 'a'").type).toBeNull();
  });
  it('detects a BREAKING CHANGE footer', () => {
    expect(c('chore: x', 'text\n\nBREAKING CHANGE: y').breaking).toBe(true);
    expect(c('chore: x', 'BREAKING-CHANGE: y').breaking).toBe(true);
    expect(c('chore: x', 'not BREAKING CHANGE: y').breaking).toBe(false);
  });
});

describe('bumpFor', () => {
  const v = (major: number, minor: number) => ({ major, minor, patch: 0 });
  it('returns null when nothing is releasable', () => {
    expect(bumpFor([c('docs: a'), c('test: b'), c('Update x')], v(0, 1))).toBeNull();
    expect(bumpFor([], null)).toBeNull();
  });
  it('picks patch, minor', () => {
    expect(bumpFor([c('fix: a')], v(1, 0))).toBe('patch');
    expect(bumpFor([c('perf: a')], v(1, 0))).toBe('patch');
    expect(bumpFor([c('fix: a'), c('feat: b')], v(1, 0))).toBe('minor');
  });
  it('breaking is minor below 1.0.0 and major from 1.0.0', () => {
    expect(bumpFor([c('feat!: a')], v(0, 3))).toBe('minor');
    expect(bumpFor([c('feat!: a')], v(1, 0))).toBe('major');
    expect(bumpFor([c('chore: a', 'BREAKING CHANGE: b')], v(1, 0))).toBe('major');
  });
  it('handles no previous tag', () => {
    expect(bumpFor([c('feat: a')], null)).toBe('minor');
    expect(bumpFor([c('fix: a')], null)).toBe('patch');
  });
});
