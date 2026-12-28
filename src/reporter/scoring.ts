import type { Dimension, Severity } from '../store/reviewStore.js';

export interface Presence {
  requirements: boolean;
  plan: boolean;
  spec: boolean;
}

const clamp = (n: number): number => Math.min(100, Math.max(0, Math.round(n)));

export function testsScore(ref: { referenced: number; total: number }, passed: number, failed: number): number {
  const ran = passed + failed;
  if (ref.total <= 0 || ran <= 0) return 0;
  return clamp(100 * (ref.referenced / ref.total) * (passed / ran));
}

const PENALTY: Record<Severity, number> = { critical: 40, high: 20, medium: 8, low: 2 };

export function securityScore(severities: Severity[]): number {
  return clamp(100 - severities.reduce((sum, s) => sum + PENALTY[s], 0));
}

export function docsScore(p: Presence, quality: number | null): number {
  const present = [p.requirements, p.plan, p.spec].filter(Boolean).length;
  if (quality === null) return clamp((100 * present) / 3);
  return clamp((50 * present) / 3 + (50 * quality) / 100);
}

export function overallScore(dims: (number | null)[]): number | null {
  const v = dims.filter((d): d is number => d !== null);
  if (v.length === 0) return null;
  return clamp(v.reduce((a, b) => a + b, 0) / v.length);
}

const BASE_DIMS = ['domain', 'tests', 'security', 'docs'] as const;

export function projectScores(
  perModule: Map<string, Partial<Record<Dimension, number>>>,
): Partial<Record<Dimension, number>> {
  const out: Partial<Record<Dimension, number>> = {};
  for (const dim of BASE_DIMS) {
    const vals: number[] = [];
    for (const dims of perModule.values()) {
      const v = dims[dim];
      if (v !== undefined) vals.push(v);
    }
    if (vals.length > 0) out[dim] = clamp(vals.reduce((a, b) => a + b, 0) / vals.length);
  }
  const overall = overallScore(BASE_DIMS.map((d) => out[d] ?? null));
  if (overall !== null) out.overall = overall;
  return out;
}
