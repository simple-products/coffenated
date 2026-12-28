/** Release tags are strict `vX.Y.Z`; pre-releases and other tags are ignored. */
export const RELEASE_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export interface Version { major: number; minor: number; patch: number }

export type Bump = 'major' | 'minor' | 'patch';

/** Parses a `vX.Y.Z` tag; null for anything else. */
export function parseTag(tag: string): Version | null {
  const m = RELEASE_TAG_RE.exec(tag);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

/** `0.2.0` (no leading v). */
export function formatVersion(v: Version): string {
  return `${v.major}.${v.minor}.${v.patch}`;
}

/** `v0.2.0`. */
export function tagFor(v: Version): string {
  return `v${formatVersion(v)}`;
}

/** Negative when a < b, positive when a > b, 0 when equal. */
export function compareVersions(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/** Returns the next version for the bump level, resetting lower fields. */
export function applyBump(v: Version, b: Bump): Version {
  if (b === 'major') return { major: v.major + 1, minor: 0, patch: 0 };
  if (b === 'minor') return { major: v.major, minor: v.minor + 1, patch: 0 };
  return { major: v.major, minor: v.minor, patch: v.patch + 1 };
}
