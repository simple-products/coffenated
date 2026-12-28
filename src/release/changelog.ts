import type { ParsedCommit } from './conventional.js';

export interface SectionInput {
  version: string;
  date: string;
  previousTag: string | null;
  commits: ParsedCommit[];
}

const TITLE = '# Changelog';

function groupOf(c: ParsedCommit): number {
  if (c.breaking) return 0;
  if (c.type === 'feat') return 1;
  if (c.type === 'fix') return 2;
  if (c.type === 'perf') return 3;
  return 4;
}

const HEADINGS = ['### ⚠ Breaking changes', '### Features', '### Fixes', '### Performance', '### Other changes'];

function line(c: ParsedCommit): string {
  return `- ${c.scope ? `**${c.scope}:** ` : ''}${c.description} (${c.sha.slice(0, 7)})`;
}

/** Renders one changelog section (ends with a newline), grouped by change kind. */
export function renderSection(input: SectionInput): string {
  const out = [`## [${input.version}] - ${input.date}`, ''];
  if (input.previousTag === null) out.push('Initial release.', '');
  HEADINGS.forEach((heading, g) => {
    const items = input.commits.filter((c) => groupOf(c) === g);
    if (items.length === 0) return;
    out.push(heading, '', ...items.map(line), '');
  });
  return out.join('\n').replace(/\n+$/, '\n');
}

/** Puts a section directly after the title block, above the first `## [`; creates the file when absent. */
export function insertSection(existing: string | null, section: string): string {
  if (existing === null) return `${TITLE}\n\n${section}`;
  const m = /^## \[/m.exec(existing);
  if (!m) return `${existing.replace(/\s+$/, '')}\n\n${section}`;
  const head = existing.slice(0, m.index);
  const tail = existing.slice(m.index);
  return `${head}${section}\n${tail}`;
}
