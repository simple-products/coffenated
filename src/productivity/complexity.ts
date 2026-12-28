/**
 * Complexity version 1: branching points added by a change, counted on the added lines of TypeScript and
 * JavaScript files. Decision keywords and operators; a documented rough measure, not a parser. Bump
 * COMPLEXITY_VERSION when the rule changes so stored figures stay comparable.
 */
export const COMPLEXITY_VERSION = 1;

const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
const TOKENS: readonly RegExp[] = [
  /\bif\b/g, /\bfor\b/g, /\bwhile\b/g, /\bcase\b/g, /\bcatch\b/g, /&&/g, /\|\|/g, /\?\?(?!=)/g,
  // A ternary has spaces around `?`; this skips `a?: T`, `a?.b` and `??`.
  /\s\?\s/g,
];

function stripNoise(line: string): string {
  return line
    .replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '""')
    .replace(/\/\/.*$/, '')
    .replace(/\/\*.*?\*\//g, '');
}

/** Branching points on one source line. Comment-only lines count as zero. */
export function branchingPoints(line: string): number {
  const t = line.trim();
  if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return 0;
  const code = stripNoise(line);
  return TOKENS.reduce((n, re) => n + (code.match(re)?.length ?? 0), 0);
}

export interface DiffComplexity {
  points: number;
  files: string[];
}

/** Complexity added by a unified diff (`git diff -U0`), counting only added lines of script files. */
export function complexityOfDiff(diff: string): DiffComplexity {
  let file: string | null = null;
  let points = 0;
  const files = new Set<string>();
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).replace(/^b\//, '');
      file = p === '/dev/null' || !SCRIPT_FILE.test(p) ? null : p;
      continue;
    }
    if (!file || !line.startsWith('+')) continue;
    const n = branchingPoints(line.slice(1));
    if (n > 0) { points += n; files.add(file); }
  }
  return { points, files: [...files] };
}
