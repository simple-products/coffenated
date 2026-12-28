import { describe, expect, it } from 'vitest';
import { DEFAULT_PROFILE, packagesForPaths, parseProfile, ProfileError } from '../src/projects/profile.js';
import { packagesToCheck } from '../src/reporter/checks.js';

describe('project profile', () => {
  it('checks only the packages a change touches, docs need none, root config checks all', () => {
    expect(packagesForPaths(['frontend/src/a.ts'])).toEqual(['frontend']);
    expect(packagesForPaths(['backend/src/a.ts', 'frontend/b.ts'])).toEqual(['frontend', 'backend']);
    expect(packagesForPaths(['docs/x.png', 'README.md'])).toEqual([]);
    expect(packagesForPaths(['package.json'])).toEqual(['frontend', 'backend']);
  });

  it('keeps packagesToCheck behaving as before for the default profile', () => {
    expect(packagesToCheck(['backend/src/a.ts'])).toEqual(['backend']);
    expect(packagesToCheck(['e2e/a.spec.ts'])).toEqual(['frontend', 'backend']);
  });

  it('serves a second project from its own profile', () => {
    const p = parseProfile({ id: 'geo-api', name: 'Geo API', packages: [{ id: 'api', dir: 'services/api' }], rootChangeChecksAll: false });
    expect(packagesForPaths(['services/api/x.py'], p)).toEqual(['api']);
    expect(packagesForPaths(['Makefile'], p)).toEqual([]);
  });

  it('round-trips the default profile and refuses unsafe or incomplete ones', () => {
    expect(parseProfile(JSON.parse(JSON.stringify(DEFAULT_PROFILE)))).toEqual(DEFAULT_PROFILE);
    const bad = (x: unknown): void => expect(() => parseProfile(x)).toThrow(ProfileError);
    bad(null);
    bad({ id: 'A', name: 'x', packages: [{ id: 'a', dir: 'a' }] });
    bad({ id: 'x', name: 'x', packages: [] });
    bad({ id: 'x', name: 'x', packages: [{ id: 'a', dir: '../out' }] });
    bad({ id: 'x', name: 'x', packages: [{ id: 'a', dir: '/abs' }] });
    bad({ id: 'x', name: 'x', packages: [{ id: 'a', dir: 'a' }, { id: 'a', dir: 'b' }] });
  });
});
