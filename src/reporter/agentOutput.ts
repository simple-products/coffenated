import { z } from 'zod';
import type { Severity } from '../store/reviewStore.js';
import type { ReviewerRow } from './reviewers.js';

export interface AgentFinding {
  key: string;
  severity: Severity;
  title: string;
  detail: string;
}

export interface AgentModuleResult {
  moduleId: string;
  score: number | null;
  reasons: string;
  findings: AgentFinding[];
}

export type AgentReply =
  | { ok: true; modules: AgentModuleResult[]; dropped: string[] }
  | { ok: false; error: string };

const PRODUCT_OWNER = 'product-owner';
const PO_MAX_FINDINGS = 3;
const SCORED = new Set<ReviewerRow['dimension']>(['domain', 'docs']);
const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;

const findingSchema = z.object({
  key: z.string().max(60).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'must be kebab-case'),
  severity: z.enum(SEVERITIES),
  title: z.string().min(1),
  detail: z.string(),
});

const moduleSchema = z.object({
  moduleId: z.string().min(1),
  score: z.number().int().min(0).max(100).nullable().optional(),
  reasons: z.string().optional(),
  findings: z.array(findingSchema).default([]),
});

const replySchema = z.object({ modules: z.array(moduleSchema) }).superRefine((reply, ctx) => {
  const seen = new Set<string>();
  reply.modules.forEach((m, i) => {
    if (seen.has(m.moduleId)) {
      ctx.addIssue({ code: 'custom', path: ['modules', i, 'moduleId'], message: `duplicate moduleId "${m.moduleId}"` });
    }
    seen.add(m.moduleId);
  });
});

type ParsedModule = z.infer<typeof moduleSchema>;

const FENCE = /```json[^\n]*\n([\s\S]*?)```/g;

/** The last ```json fence's body, or the whole text when there is none. */
function extractJson(text: string): string {
  const fences = [...text.matchAll(FENCE)];
  const last = fences[fences.length - 1];
  return last ? (last[1] as string) : text.trim();
}

/** Score rules that depend on the row: required for domain/docs, forbidden otherwise. */
function scoreError(m: ParsedModule, i: number, scored: boolean): string | null {
  const at = `modules.${i}`;
  const hasScore = m.score !== undefined && m.score !== null;
  if (scored && !hasScore) return `${at}.score: required (integer 0..100) for this reviewer`;
  if (!scored && hasScore) return `${at}.score: must be null or absent for this reviewer`;
  if (hasScore && !m.reasons?.trim()) return `${at}.reasons: required when a score is given`;
  return null;
}

const capSeverity = (s: Severity): Severity => (s === 'critical' || s === 'high' ? 'medium' : s);

/** Product owner: first 3 findings in reply order across modules, severity at most medium. */
function capProductOwner(modules: AgentModuleResult[]): AgentModuleResult[] {
  let left = PO_MAX_FINDINGS;
  return modules.map((m) => {
    const kept = m.findings.slice(0, left).map((f) => ({ ...f, severity: capSeverity(f.severity) }));
    left -= kept.length;
    return { ...m, findings: kept };
  });
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(extractJson(text)) };
  } catch (err) {
    return { ok: false, error: `invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Parse and validate one review agent's reply against the contract for `row`. */
export function parseAgentReply(text: string, row: ReviewerRow): AgentReply {
  const json = parseJson(text);
  if (!json.ok) return json;
  const parsed = replySchema.safeParse(json.value);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    return { ok: false, error: `schema mismatch: ${msg}` };
  }
  const scored = SCORED.has(row.dimension);
  const modules: AgentModuleResult[] = [];
  const dropped: string[] = [];
  for (const [i, m] of parsed.data.modules.entries()) {
    const err = scoreError(m, i, scored);
    if (err) return { ok: false, error: `schema mismatch: ${err}` };
    if (!row.modules.includes(m.moduleId)) {
      dropped.push(m.moduleId);
      continue;
    }
    modules.push({ moduleId: m.moduleId, score: m.score ?? null, reasons: m.reasons ?? '', findings: m.findings });
  }
  return { ok: true, modules: row.role === PRODUCT_OWNER ? capProductOwner(modules) : modules, dropped };
}
