import { describe, it, expect } from 'vitest';
import { applyBump, compareVersions, formatVersion, parseTag, tagFor } from '../src/release/semver.js';

describe('semver', () => {
  it('parses strict release tags', () => {
    expect(parseTag('v1.2.3')).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseTag('v01.2.3')).toBeNull();
    expect(parseTag('1.2.3')).toBeNull();
    expect(parseTag('v1.2.3-rc.1')).toBeNull();
  });
  it('formats versions and tags', () => {
    expect(formatVersion({ major: 0, minor: 2, patch: 0 })).toBe('0.2.0');
    expect(tagFor({ major: 0, minor: 2, patch: 0 })).toBe('v0.2.0');
  });
  it('compares versions', () => {
    const a = { major: 0, minor: 9, patch: 0 };
    const b = { major: 0, minor: 10, patch: 0 };
    expect(compareVersions(a, b)).toBeLessThan(0);
    expect(compareVersions(b, a)).toBeGreaterThan(0);
    expect(compareVersions(a, { ...a })).toBe(0);
  });
  it('applies bumps', () => {
    expect(applyBump({ major: 0, minor: 3, patch: 4 }, 'minor')).toEqual({ major: 0, minor: 4, patch: 0 });
    expect(applyBump({ major: 1, minor: 2, patch: 3 }, 'major')).toEqual({ major: 2, minor: 0, patch: 0 });
    expect(applyBump({ major: 1, minor: 2, patch: 3 }, 'patch')).toEqual({ major: 1, minor: 2, patch: 4 });
  });
});
