/** Structured change size from `git diff --numstat`: lines by class (source, test, docs) and language. */

export interface LanguageSize {
  added: number;
  removed: number;
}

export interface SizeStats {
  files: number;
  added: number;
  removed: number;
  srcAdded: number;
  srcRemoved: number;
  testAdded: number;
  testRemoved: number;
  docAdded: number;
  docRemoved: number;
  byLanguage: Record<string, LanguageSize>;
  filesTouched: string[];
}

export type PathClass = 'doc' | 'test' | 'src';

/** Generated or vendored files that would drown the real change (lock files, build output, snapshots). */
export const DEFAULT_SIZE_IGNORE: readonly RegExp[] = [
  /(^|\/)package-lock\.json$/, /(^|\/)pnpm-lock\.yaml$/, /(^|\/)yarn\.lock$/, /\.lock$/,
  /(^|\/)dist\//, /(^|\/)build\//, /(^|\/)node_modules\//, /\.snap$/, /(^|\/)__snapshots__\//, /(^|\/)generated\//,
  /\.min\.(js|css)$/, /\.tgz$/,
];

const LANGUAGES: Record<string, string> = {
  ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript',
  js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  json: 'JSON', md: 'Markdown', css: 'CSS', scss: 'CSS', html: 'HTML', sql: 'SQL',
  py: 'Python', yml: 'YAML', yaml: 'YAML', sh: 'Shell',
};

export function classifyPath(path: string): PathClass {
  if (path.endsWith('.md') || path.startsWith('docs/') || /(^|\/)docs\//.test(path)) return 'doc';
  if (/(^|\/)(tests?|__tests__)\//.test(path) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(path)) return 'test';
  return 'src';
}

export function languageOf(path: string): string {
  const ext = path.includes('.') ? path.slice(path.lastIndexOf('.') + 1).toLowerCase() : '';
  return LANGUAGES[ext] ?? 'Other';
}

/** `src/{a => b}/x.ts` and `a.ts => b.ts` rename forms to the new path. */
export function numstatPath(raw: string): string {
  if (!raw.includes(' => ')) return raw;
  const braced = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(raw);
  if (braced) return `${braced[1]}${braced[3]}${braced[4]}`.replace(/\/\//g, '/');
  return raw.slice(raw.lastIndexOf(' => ') + 4);
}

const empty = (): SizeStats => ({
  files: 0, added: 0, removed: 0, srcAdded: 0, srcRemoved: 0, testAdded: 0, testRemoved: 0, docAdded: 0, docRemoved: 0,
  byLanguage: {}, filesTouched: [],
});

function addLines(s: SizeStats, path: string, added: number, removed: number): void {
  s.files += 1;
  s.added += added;
  s.removed += removed;
  s.filesTouched.push(path);
  const cls = classifyPath(path);
  if (cls === 'doc') { s.docAdded += added; s.docRemoved += removed; }
  else if (cls === 'test') { s.testAdded += added; s.testRemoved += removed; }
  else { s.srcAdded += added; s.srcRemoved += removed; }
  const lang = languageOf(path);
  const cur = s.byLanguage[lang] ?? { added: 0, removed: 0 };
  s.byLanguage[lang] = { added: cur.added + added, removed: cur.removed + removed };
}

/** Parse `git diff --numstat`; binary files (`-`) and ignored paths are skipped. */
export function parseNumstat(text: string, ignore: readonly RegExp[] = DEFAULT_SIZE_IGNORE): SizeStats {
  const out = empty();
  for (const line of text.split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m || m[1] === '-' || m[2] === '-') continue;
    const path = numstatPath(m[3] as string);
    if (ignore.some((re) => re.test(path))) continue;
    addLines(out, path, Number(m[1]), Number(m[2]));
  }
  return out;
}

/** Size from the result line the hub writes today (`15 files changed, 965 insertions(+), 40 deletions(-)`). */
export function parseResultLine(result: string | null): Pick<SizeStats, 'files' | 'added' | 'removed'> | null {
  if (!result) return null;
  const m = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(result);
  if (!m) return null;
  return { files: Number(m[1]), added: Number(m[2] ?? 0), removed: Number(m[3] ?? 0) };
}
