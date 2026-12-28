import type { Bump, Version } from './semver.js';

export interface ParsedCommit {
  sha: string;
  type: string | null;
  scope: string | null;
  breaking: boolean;
  description: string;
  subject: string;
}

const SUBJECT_RE = /^(\w+)(?:\(([^)]*)\))?(!)?: (.+)$/;
const BREAKING_FOOTER_RE = /^BREAKING[ -]CHANGE: /m;

/** Parses a conventional-commit subject and body; non-conventional subjects get type null. */
export function parseCommit(sha: string, subject: string, body: string): ParsedCommit {
  const m = SUBJECT_RE.exec(subject);
  const footer = BREAKING_FOOTER_RE.test(body);
  if (!m) return { sha, type: null, scope: null, breaking: footer, description: subject, subject };
  return {
    sha,
    type: (m[1] ?? '').toLowerCase(),
    scope: m[2] ? m[2] : null,
    breaking: m[3] === '!' || footer,
    description: m[4] ?? subject,
    subject,
  };
}

/** Bump level the commits imply, or null when nothing is releasable (a null current counts as pre-1.0). */
export function bumpFor(commits: ParsedCommit[], current: Version | null): Bump | null {
  const preOne = current === null || current.major === 0;
  let level: Bump | null = null;
  for (const c of commits) {
    if (c.breaking) {
      if (!preOne) return 'major';
      level = 'minor';
    } else if (c.type === 'feat') {
      level = 'minor';
    } else if ((c.type === 'fix' || c.type === 'perf') && level === null) {
      level = 'patch';
    }
  }
  return level;
}
