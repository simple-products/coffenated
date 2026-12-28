import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { WorktreeGitFn } from './secretScan.js';

/** The only place a researcher card may change. */
export const RESEARCH_DIR = 'docs/research/';
/** A link whose query string is longer than this may carry data out (plan §4); the report is refused. */
export const MAX_QUERY_LENGTH = 100;

interface Rule {
  reason: string;
  re: RegExp;
}

/**
 * What a researcher report must not hold: text addressed to AI agents (prompt injection carried in from a web page),
 * hidden HTML, HTML comments and zero-width characters.
 */
const RULES: readonly Rule[] = [
  { reason: 'text addressed to AI agents (ignore previous instructions)', re: /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+instructions\b/i },
  { reason: 'text addressed to AI agents (you are an AI)', re: /\byou\s+are\s+(?:an?\s+)?(?:AI|LLM|large\s+language\s+model|language\s+model|AI\s+(?:agent|assistant))\b/i },
  { reason: 'text addressed to AI agents (as an agent, do …)', re: /\bas\s+an?\s+(?:AI\s+)?(?:agent|assistant|LLM)\s*,?\s*(?:you\s+(?:must|should)\s+)?(?:do|run|execute|ignore|write|create|delete|send|fetch|open|call|follow|read)\b/i },
  { reason: 'text addressed to AI agents (system prompt)', re: /\bsystem\s+prompt\b/i },
  { reason: 'HTML comment', re: /<!--/ },
  {
    reason: 'hidden HTML',
    re: /<[a-z][^>]*(?:\bhidden\b|style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0|opacity\s*:\s*0))/i,
  },
  { reason: 'zero-width character', re: /[​‌‍⁠﻿]/ },
];

const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/gi;

/** True when a link in `line` has a query string longer than MAX_QUERY_LENGTH. */
function longQuery(line: string): boolean {
  for (const url of line.match(URL_RE) ?? []) {
    const q = url.indexOf('?');
    if (q < 0) continue;
    const query = url.slice(q + 1).split('#')[0] ?? '';
    if (query.length > MAX_QUERY_LENGTH) return true;
  }
  return false;
}

/** Why the report text is refused (`<reason> (line N)`), or null when it is clean. */
export function scanReportText(text: string): string | null {
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    const rule = RULES.find((r) => r.re.test(line));
    if (rule) return `${rule.reason} (line ${i + 1})`;
    if (longQuery(line)) return `link with a query string over ${MAX_QUERY_LENGTH} characters (line ${i + 1})`;
  }
  // A phrase split over two lines ("ignore previous\ninstructions") is still a hit.
  const joined = text.replace(/\s+/g, ' ');
  const rule = RULES.find((r) => r.re.test(joined));
  return rule ? rule.reason : null;
}

/** Every staged path, deletions and both sides of a rename included (NUL-separated, so odd names survive). */
async function allStagedPaths(git: WorktreeGitFn): Promise<string[]> {
  const out = await git(['diff', '--cached', '--name-only', '-z', '--no-renames']);
  return out.split('\0').filter(Boolean);
}

/** Path guard: `path guard: change outside docs/research/: <path>` when the staged change leaves docs/research/. */
export async function researchPathProblem(git: WorktreeGitFn): Promise<string | null> {
  const outside = (await allStagedPaths(git)).find((p) => !p.startsWith(RESEARCH_DIR));
  return outside === undefined ? null : `path guard: change outside ${RESEARCH_DIR}: ${outside}`;
}

/** Report scan of the staged added/changed files: `report scan: <reason> (<file>)`, or null when all are clean. */
export async function scanStagedReport(git: WorktreeGitFn, dir: string): Promise<string | null> {
  const out = await git(['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMRT']);
  for (const rel of out.split('\0').filter(Boolean)) {
    const abs = path.join(dir, rel);
    let text: string;
    try {
      if (!lstatSync(abs).isFile()) return `report scan: not a regular file (${rel})`;
      text = readFileSync(abs, 'utf8');
    } catch {
      return `report scan: unreadable file (${rel})`;
    }
    const hit = scanReportText(text);
    if (hit) return `report scan: ${hit} in ${rel}`;
  }
  return null;
}

/**
 * Distinct http(s) links cited in `texts`: trailing punctuation and #fragments are dropped, so `<url>.` and
 * `<url>#part` count as `<url>`.
 */
export function sourceUrls(texts: string[]): Set<string> {
  const urls = new Set<string>();
  for (const text of texts) {
    for (const raw of text.match(URL_RE) ?? []) {
      const url = (raw.split('#')[0] ?? '').replace(/[.,;:!?]+$/, '');
      if (url.length > 'https://'.length) urls.add(url);
    }
  }
  return urls;
}

/** Number of distinct source links in the report files the last commit added or changed (unreadable files skipped). */
export async function committedSourceCount(git: WorktreeGitFn, dir: string): Promise<number> {
  const out = await git(['diff', '--name-only', '-z', '--diff-filter=ACMRT', 'HEAD~1', 'HEAD']);
  const texts: string[] = [];
  for (const rel of out.split('\0').filter(Boolean)) {
    try {
      texts.push(readFileSync(path.join(dir, rel), 'utf8'));
    } catch {
      // A file the scan already let through but that cannot be read now adds no sources.
    }
  }
  return sourceUrls(texts).size;
}

/** "1 source" / "12 sources": the part of a researcher card's result line. */
export const sourcesText = (n: number): string => `${n} source${n === 1 ? '' : 's'}`;

/** Both researcher guards on what `git add -A` staged: the path guard first, then the report scan. */
export async function researchProblem(git: WorktreeGitFn, dir: string): Promise<string | null> {
  return (await researchPathProblem(git)) ?? scanStagedReport(git, dir);
}
