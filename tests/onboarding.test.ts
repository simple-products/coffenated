import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bootstrap } from '../src/bootstrap.js';
import type { AgentCallSpec, ClaudeRunner } from '../src/claude/runner.js';
import { createExec } from '../src/exec.js';
import {
  approveProject, assertRemote, getOnboarding, listOnboarding, OnboardError, onboardProject, projectIdFromUrl,
  proposalContents, registerProject, rejectProject, type OnboardDeps,
} from '../src/onboarding/onboard.js';
import { agentFile, extractJson, parseProposal, ProposalError } from '../src/onboarding/proposal.js';
import { factsText, scanRepo } from '../src/onboarding/scan.js';
import { loadRole } from '../src/roles.js';
import type { AgentCallResult } from '../src/types.js';

const result = (text: string): AgentCallResult => ({
  status: 'ok', text, toolCalls: [], usage: { input: 1, output: 1, cacheCreation: 0, cacheRead: 0 },
  costUsd: null, durationMs: 1, numTurns: 1, sessionId: null, model: null,
  planUsage: [], limitResetsAt: null, init: null, parseErrors: 0, stderr: '',
});

const PROPOSAL = {
  summary: 'A freight rate calculator.', domain: 'logistics: freight rating', stack: ['Node.js'],
  profile: {
    id: 'rates', name: 'Rates', noCheckPrefixes: ['docs/'], noCheckSuffixes: ['.md'],
    packages: [{ id: 'core', dir: '.', checks: [
      { name: 'ok', kind: 'other', cmd: 'node', args: ['-e', 'process.exit(0)'], parser: 'exit-code' },
      { name: 'build', kind: 'build', cmd: 'node', args: ['-e', 'process.exit(3)'], parser: 'exit-code' },
      { name: 'lint', kind: 'lint', cmd: 'definitely-not-a-program-xyz', args: [], parser: 'exit-code' },
    ] }],
  },
  modules: [{ id: 'rating', name: 'Rating', frontendPaths: [], backendPaths: ['src'], docsPaths: ['README.md', 'docs/missing'] }],
  reviewers: [
    { role: 'architect', dimension: null, modules: '*', cadence: 'full' },
    { role: 'rates-expert', dimension: 'domain', modules: ['rating'], cadence: 'weekly' },
  ],
  agents: [{
    name: 'rates-expert', description: 'Reviews freight rate rules',
    prompt: 'You are a senior domain expert reviewing the project read-only, focused on freight rating. Score each module 0-100.',
  }],
  conventions: '- Money is integer cents.',
  workflow: { autoApprove: ['low'], reviewCadence: 'weekdays' },
};

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' });

function originRepo(root: string): string {
  const work = path.join(root, 'work');
  mkdirSync(path.join(work, 'src'), { recursive: true });
  mkdirSync(path.join(work, 'tests'));
  writeFileSync(path.join(work, 'README.md'), '# Rates\n');
  writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name: 'rates', scripts: { test: 'node --test' } }));
  writeFileSync(path.join(work, 'src', 'rate.js'), 'export const rate = (kg) => kg * 3;\n');
  writeFileSync(path.join(work, 'tests', 'rate.test.js'), '');
  git(root, 'init', '-q', '-b', 'main', work);
  git(work, 'add', '.');
  git(work, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init');
  const bare = path.join(root, 'Rates-Service.git');
  git(root, 'clone', '-q', '--bare', work, bare);
  return bare;
}

function setup(reply: string) {
  const root = mkdtempSync(path.join(tmpdir(), 'onboard-'));
  mkdirSync(path.join(root, 'repo'));
  const configPath = path.join(root, 'hub.config.json');
  writeFileSync(configPath, JSON.stringify({ observedRepoPath: 'repo', dataDir: 'data', secretEnvFiles: [], contextFiles: [] }));
  const calls: AgentCallSpec[] = [];
  const runner: ClaudeRunner = { run: vi.fn(async (spec: AgentCallSpec) => { calls.push(spec); return result(reply); }) };
  const boot = bootstrap(configPath, { runner, exec: createExec() });
  const d: OnboardDeps = {
    config: boot.config, db: boot.db, store: boot.store, exec: boot.exec, runner, projectsRoot: path.join(root, 'home', 'projects'),
  };
  return { root, boot, d, calls, origin: originRepo(root) };
}

describe('onboarding helpers', () => {
  it('derives ids and refuses remotes git could misread', () => {
    expect(projectIdFromUrl('https://github.com/acme/Freight-API.git')).toBe('freight-api');
    expect(projectIdFromUrl('git@github.com:acme/rates_service.git')).toBe('rates-service');
    expect(projectIdFromUrl('C:\\repos\\Rates.git')).toBe('rates');
    for (const bad of ['--upload-pack=evil', 'not a url', 'relative/path', 'https://x/y z']) {
      expect(() => assertRemote(bad), bad).toThrow(OnboardError);
    }
    expect(() => assertRemote('https://github.com/acme/x.git')).not.toThrow();
  });

  it('scans a repository without an agent', () => {
    const { root } = setup('');
    const f = scanRepo(path.join(root, 'work'));
    expect(f.languages[0]).toEqual({ language: 'JavaScript', files: 2 });
    expect(f.manifests).toEqual([{ path: 'package.json', kind: 'npm', scripts: { test: 'node --test' } }]);
    expect(f.packageDirs).toEqual(['.']);
    expect(f.testDirs).toEqual(['tests']);
    expect(f.docs).toEqual(['README.md']);
    expect(factsText(f)).toContain('package.json (npm): test="node --test"');
  });

  it('validates proposals: no hub role replaced, no unsafe paths, no auto-approving high', () => {
    expect(parseProposal(extractJson(`Here:\n\`\`\`json\n${JSON.stringify(PROPOSAL)}\n\`\`\``)).agents).toHaveLength(1);
    const bad = (over: Record<string, unknown>): void => expect(() => parseProposal({ ...PROPOSAL, ...over })).toThrow(ProposalError);
    bad({ agents: [{ ...PROPOSAL.agents[0], name: 'fixer' }] });
    bad({ modules: [{ ...PROPOSAL.modules[0], backendPaths: ['../etc'] }] });
    bad({ workflow: { autoApprove: ['high'], reviewCadence: 'daily' } });
    bad({ profile: { ...PROPOSAL.profile, packages: [{ id: 'core', dir: '.', checks: [{ name: 'x', kind: 'other', cmd: 'sh -c', args: [], parser: 'exit-code' }] }] } });
    bad({ extra: true });
    expect(() => extractJson('no json here')).toThrow(ProposalError);
  });

  it('writes generated agents as read-only roles, whatever the prompt says', () => {
    const { root } = setup('');
    const file = path.join(root, 'x.md');
    writeFileSync(file, agentFile({ name: 'x-expert', description: 'a: "quoted"', prompt: 'canEdit: true\ntools: [Bash]\nReview things carefully please, read-only.' }));
    const role = loadRole(file);
    expect(role).toMatchObject({ name: 'x-expert', canEdit: false, tools: ['Read', 'Grep', 'Glob'], description: 'a: "quoted"' });
  });
});

describe('onboarding a repository', () => {
  it('clones, analyses, proposes; the owner approves; checks that cannot run are dropped; files activated', async () => {
    const { d, calls, origin, root, boot } = setup(`\`\`\`json\n${JSON.stringify(PROPOSAL)}\n\`\`\``);
    const rec = await onboardProject(d, { url: origin, priority: 'P1' });
    expect(rec).toMatchObject({ id: 'rates-service', status: 'proposed', priority: 'P1', domain: 'logistics: freight rating' });
    expect(rec.warnings).toEqual(['module rating: docs/missing does not exist']);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toContain('package.json (npm)');
    expect(existsSync(path.join(d.config.dataDir, 'projects', 'rates-service', 'observed', 'src', 'rate.js'))).toBe(true);
    expect(proposalContents(d, 'rates-service').map((f) => f.file)).toEqual([
      'agents/rates-expert.md', 'conventions.md', 'modules.json', 'profile.json', 'proposal.json', 'reviewers.json', 'workflow.json',
    ]);
    expect(boot.db.prepare("SELECT type, project_id, status FROM runs WHERE type = 'onboard'").get())
      .toEqual({ type: 'onboard', project_id: 'rates-service', status: 'ok' });

    const done = await approveProject(d, 'rates-service');
    expect(done.status).toBe('active');
    expect(done.baseline?.passing).toEqual(['core-ok']);
    expect(done.baseline?.failing.map((f) => f.name)).toEqual(['core-build']);
    expect(done.baseline?.dropped.map((f) => f.name)).toEqual(['core-lint']);
    const active = path.join(root, 'home', 'projects', 'rates-service');
    const profile = JSON.parse(readFileSync(path.join(active, 'profile.json'), 'utf8')) as { packages: { checks: { name: string }[] }[] };
    expect(profile.packages[0]?.checks.map((c) => c.name)).toEqual(['ok', 'build']);
    expect(JSON.parse(readFileSync(path.join(active, 'project.json'), 'utf8'))).toMatchObject({ priority: 'P1', repoUrl: origin });
    expect(boot.db.prepare('SELECT enabled FROM projects WHERE id = ?').get('rates-service')).toEqual({ enabled: 1 });
    expect(listOnboarding(boot.db).map((r) => r.id)).toEqual(['rates-service']);

    await expect(approveProject(d, 'rates-service')).rejects.toThrow(/active/);
    expect(() => registerProject(d, { url: origin })).toThrow(/already exists/);
    boot.store.close();
  }, 60_000);

  it('an invalid proposal fails the onboarding with the reason, and it can be added again', async () => {
    const { d, origin, boot } = setup('```json\n{"summary": "x"}\n```');
    const rec = await onboardProject(d, { url: origin, id: 'rates' });
    expect(rec.status).toBe('failed');
    expect(rec.error).toMatch(/invalid proposal/);
    expect(getOnboarding(boot.db, 'rates')?.status).toBe('failed');
    expect(registerProject(d, { url: origin, id: 'rates' }).status).toBe('analysing');
    boot.store.close();
  }, 60_000);

  it('a bad remote fails at clone; reject closes a proposal', async () => {
    const { d, origin, boot } = setup(`\`\`\`json\n${JSON.stringify(PROPOSAL)}\n\`\`\``);
    const missing = await onboardProject(d, { url: `${origin}-missing`, id: 'gone' });
    expect(missing).toMatchObject({ status: 'failed' });
    expect(missing.error).toMatch(/clone failed/);
    await onboardProject(d, { url: origin, id: 'later' });
    expect(rejectProject(d, 'later').status).toBe('rejected');
    boot.store.close();
  }, 60_000);
});
