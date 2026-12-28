import type { ModuleDef } from '../modules.js';
import type { FindingRow } from '../store/reviewStore.js';
import { EXCLUDED_DIRS } from './measures.js';
import type { ReviewerRow } from './reviewers.js';

/** The reply contract example, stated verbatim in every review prompt. */
export const REPLY_CONTRACT =
  '{"modules":[{"moduleId":"billing","score":72,"reasons":"…","findings":[{"key":"rounding-error-in-invoice-total","severity":"high","title":"…","detail":"… file paths …"}]}]}';

export const UNVERIFIED_PREFIX = 'Unverified: no owner-confirmed reference cases yet.';

const list = (items: readonly string[]): string => (items.length ? items.join(', ') : '(none)');

function moduleBlock(m: ModuleDef, unverified: boolean): string {
  const lines = [
    `- ${m.id} (${m.name})`,
    `  frontend: ${list(m.frontendPaths)}`,
    `  backend: ${list(m.backendPaths)}`,
    `  docs: ${list(m.docsPaths)}`,
  ];
  if (unverified) lines.push(`  ${m.id}: start "reasons" with "${UNVERIFIED_PREFIX}"`);
  return lines.join('\n');
}

function scoreRule(row: ReviewerRow): string {
  if (row.dimension === 'domain' || row.dimension === 'docs') {
    return `Give every module a "score" (integer 0-100, ${row.dimension} quality) and a non-empty "reasons" explaining it.`;
  }
  return (
    'Your rows have no score: omit "score" or set it to null for every module — ' +
    "the example's score applies only to scored reviewers. \"reasons\" may be empty."
  );
}

function previousBlock(row: ReviewerRow, previous: FindingRow[]): string {
  if (!previous.length) return 'No open findings from earlier reviews.';
  const prefix = `${row.role}:`;
  const lines = previous.map((f) => {
    const key = f.fingerprint.startsWith(prefix) ? f.fingerprint.slice(prefix.length) : f.fingerprint;
    return `- [${f.moduleId}] ${key} (${f.severity}): ${f.title}`;
  });
  return [
    'Open findings from earlier reviews (reuse the same key when the problem is the same; omit a finding that is fixed):',
    ...lines,
  ].join('\n');
}

const CONTRACT_RULES = [
  'Reply contract. Return exactly one JSON object of this shape, inside one json code fence:',
  REPLY_CONTRACT,
  '- One entry per assigned module id, each id at most once.',
  '- "key": a stable kebab-case slug (a-z, 0-9, single hyphens, at most 60 characters) naming the problem, not the run.',
  '- "severity": critical | high | medium | low.',
  '- "detail": what is wrong, why it matters and the file paths (with line numbers when known).',
  '- "findings" may be an empty array when you find nothing.',
].join('\n');

/** The user message sent to one review agent for one run. */
export function buildReviewPrompt(row: ReviewerRow, mods: ModuleDef[], checks: string, previous: FindingRow[]): string {
  const assigned = mods.filter((m) => row.modules.includes(m.id));
  return [
    `You are reviewing the project as the ${row.role} reviewer. You are read-only: do not attempt to change files.`,
    `Cover every one of these module ids: ${list(assigned.map((m) => m.id))}.`,
    'Assigned modules and their paths (you may read files outside these paths for context, but report only on these modules):',
    assigned.map((m) => moduleBlock(m, row.unverified.includes(m.id))).join('\n'),
    `Ignore these directories entirely: ${EXCLUDED_DIRS.join(', ')}.`,
    `Objective check results for this run:\n${checks.trim() || '(none)'}`,
    previousBlock(row, previous),
    CONTRACT_RULES,
    // After the example on purpose: an unscored agent must not copy the example's score.
    scoreRule(row),
  ].join('\n\n');
}

export interface SummaryInput {
  type: 'light' | 'full';
  checks: string;
  scores: string;
  newFindings: string;
  failures: string[];
}

/** The user message sent to the reporter role to summarise a finished run. */
export function buildSummaryPrompt(input: SummaryInput): string {
  return [
    `Summarise this ${input.type} review run of the project for the product owner.`,
    'Use at most 12 lines of plain text. Report only what is below: no new judgements, no new findings, no advice beyond it.',
    'Lead with what changed (scores up or down, new critical/high findings), then check results, then agent failures.',
    `Check results:\n${input.checks.trim() || '(none)'}`,
    `Scores:\n${input.scores.trim() || '(none)'}`,
    `New findings:\n${input.newFindings.trim() || '(none)'}`,
    `Agent failures: ${input.failures.length ? `\n${input.failures.map((f) => `- ${f}`).join('\n')}` : 'none'}`,
  ].join('\n\n');
}
