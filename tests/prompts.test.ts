import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { buildReviewPrompt, buildSummaryPrompt, REPLY_CONTRACT } from '../src/reporter/prompts.js';
import { loadReviewers } from '../src/reporter/reviewers.js';
import { loadModules } from '../src/modules.js';
import { loadRoles } from '../src/roles.js';
import type { FindingRow } from '../src/store/reviewStore.js';

const HUB = path.resolve(import.meta.dirname, '..');
const FIXTURE = path.join(HUB, 'tests', 'fixtures', 'project');
const mods = loadModules(path.join(FIXTURE, 'modules.json'));
const rows = loadReviewers(path.join(FIXTURE, 'reviewers.json'), loadRoles(path.join(HUB, 'agents'), path.join(FIXTURE, 'agents')), mods);
const rowOf = (role: string) => {
  const r = rows.find((x) => x.role === role);
  if (!r) throw new Error(role);
  return r;
};

const prev: FindingRow = {
  id: 'f1', runId: 'r0', moduleId: 'pricing', severity: 'high', title: 'Holdup not corrected',
  detail: 'roundingRule.ts', agent: 'finance-expert', fingerprint: 'finance-expert:bb-rounding-no-inclination-correction',
  status: 'open', firstSeenAt: '2026-10-01', lastSeenAt: '2026-10-20',
};

describe('buildReviewPrompt', () => {
  const ff = buildReviewPrompt(rowOf('finance-expert'), mods, 'lint: 0 errors', [prev]);

  it('lists each assigned module with id, name and paths, plus exclusions and checks', () => {
    for (const id of ['billing', 'pricing']) {
      const m = mods.find((x) => x.id === id);
      expect(ff).toContain(id);
      expect(ff).toContain(m?.name ?? '?');
      for (const p of [...(m?.frontendPaths ?? []), ...(m?.backendPaths ?? []), ...(m?.docsPaths ?? [])]) {
        expect(ff).toContain(p);
      }
    }
    expect(ff).not.toContain("Search");
    expect(ff).toContain('DDR_Extractor_source');
    expect(ff).toContain('lint: 0 errors');
  });

  it('lists previous findings by key without the role prefix', () => {
    expect(ff).toContain('bb-rounding-no-inclination-correction');
    expect(ff).not.toContain('finance-expert:bb-rounding');
    expect(ff).toContain('reuse the same key when the problem is the same');
  });

  it('includes the reply contract verbatim', () => {
    expect(ff).toContain(REPLY_CONTRACT);
    expect(REPLY_CONTRACT).toBe(
      '{"modules":[{"moduleId":"billing","score":72,"reasons":"…","findings":[{"key":"rounding-error-in-invoice-total","severity":"high","title":"…","detail":"… file paths …"}]}]}',
    );
  });

  it('adds the Unverified instruction only for finance-expert', () => {
    expect(ff).toContain('Unverified: no owner-confirmed reference cases yet.');
    expect(ff).toMatch(/pricing[^\n]*Unverified: no owner-confirmed reference cases yet\./);
    for (const r of rows.filter((x) => x.role !== 'finance-expert')) {
      expect(buildReviewPrompt(r, mods, '', []), r.role).not.toContain('Unverified:');
    }
  });

  it('asks for a score only when the row has a dimension', () => {
    expect(buildReviewPrompt(rowOf('architect'), mods, '', [])).toMatch(/"score": null|score.*null/);
    expect(buildReviewPrompt(rowOf('docs'), mods, '', [])).toMatch(/integer 0.100/);
  });

  it.each(['architect', 'qa', 'security', 'product-owner'])('states the no-score rule after the example for %s', (role) => {
    const p = buildReviewPrompt(rowOf(role), mods, '', []);
    const rule = p.indexOf('Your rows have no score: omit "score" or set it to null');
    expect(rule).toBeGreaterThan(p.indexOf(REPLY_CONTRACT));
    expect(p).toContain("the example's score applies only to scored reviewers");
  });

  it('states the score rule after the example for a scored row', () => {
    const p = buildReviewPrompt(rowOf('docs'), mods, '', []);
    expect(p.search(/integer 0.100/)).toBeGreaterThan(p.indexOf(REPLY_CONTRACT));
  });

  it('says when there are no previous findings', () => {
    expect(buildReviewPrompt(rowOf('qa'), mods, '', [])).toMatch(/No open findings/);
  });
});

describe('buildSummaryPrompt', () => {
  it('includes the inputs and the 12-line limit', () => {
    const p = buildSummaryPrompt({
      type: 'full', checks: 'tests 10/10', scores: 'billing domain 72', newFindings: '2 high', failures: ['qa: timeout'],
    });
    for (const s of ['full', 'tests 10/10', 'billing domain 72', '2 high', 'qa: timeout', '12 lines']) {
      expect(p).toContain(s);
    }
    expect(p).toMatch(/no new judgements/i);
  });

  it('says none when there are no failures', () => {
    const p = buildSummaryPrompt({ type: 'light', checks: 'c', scores: 's', newFindings: 'n', failures: [] });
    expect(p).toMatch(/Agent failures:\s*none/);
  });
});
