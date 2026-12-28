import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { HUB_DIR } from '../hubDir.js';
import { loadModules, type ModuleDef } from '../modules.js';
import { parseProfile, type ProjectProfile } from '../projects/profile.js';
import { loadReviewers } from '../reporter/reviewers.js';
import { loadRoles } from '../roles.js';

/**
 * What the onboarding agent proposes for a repository. The agent writes JSON; the hub turns it into the project's
 * files (profile.json, modules.json, reviewers.json, agents/*.md, conventions.md, workflow) and validates them with
 * the same loaders the hub runs on, so a proposal that loads here loads in production.
 */
export interface Proposal {
  summary: string;
  domain: string;
  stack: string[];
  profile: ProjectProfile;
  modules: ModuleDef[];
  reviewers: unknown[];
  agents: GeneratedAgent[];
  conventions: string;
  workflow: Workflow;
}

/** A domain expert the hub writes as a read-only reviewer role; the agent supplies only words, never tools. */
export interface GeneratedAgent {
  name: string;
  description: string;
  prompt: string;
}

export interface Workflow {
  /** Severities approved without the owner (never high or critical). */
  autoApprove: ('low' | 'medium')[];
  /** How often a light review runs. */
  reviewCadence: 'daily' | 'weekdays' | 'weekly';
}

export class ProposalError extends Error {}

const ROLE_NAME = /^[a-z][a-z0-9-]{1,39}$/;

const agentSchema = z.object({
  name: z.string().regex(ROLE_NAME, 'lowercase letters, digits and dashes'),
  description: z.string().min(1).max(200),
  prompt: z.string().min(40).max(8_000),
}).strict();

const proposalSchema = z.object({
  summary: z.string().min(1).max(2_000),
  domain: z.string().min(1).max(500),
  stack: z.array(z.string().min(1).max(60)).max(20),
  profile: z.unknown(),
  modules: z.array(z.unknown()).min(1).max(60),
  reviewers: z.array(z.unknown()).min(1).max(40),
  agents: z.array(agentSchema).max(8).default([]),
  conventions: z.string().max(8_000).default(''),
  workflow: z.object({
    autoApprove: z.array(z.enum(['low', 'medium'])).default(['low']),
    reviewCadence: z.enum(['daily', 'weekdays', 'weekly']).default('daily'),
  }).strict().default({}),
}).strict();

/** The last ```json block of an agent reply, or its outermost {...}. */
export function extractJson(text: string): unknown {
  const fences = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)];
  const body = fences.length ? (fences[fences.length - 1]?.[1] as string) : text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  try {
    return JSON.parse(body);
  } catch (err) {
    throw new ProposalError(`the reply holds no valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
}

/** Hub role names (agents/*.md in the hub): a project may not replace them. */
export function hubRoleNames(): Set<string> {
  return new Set([...loadRoles(path.join(HUB_DIR, 'agents')).keys()]);
}

const SAFE_PATH = /^[A-Za-z0-9._@-]+(\/[A-Za-z0-9._@*-]+)*\/?$/;

/** Validate the reply's shape and the parts that need no files; throws ProposalError. */
export function parseProposal(raw: unknown, reserved: Set<string> = hubRoleNames()): Proposal {
  const parsed = proposalSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ProposalError(parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '));
  }
  const p = parsed.data;
  let profile: ProjectProfile;
  try {
    profile = parseProfile(p.profile);
  } catch (err) {
    throw new ProposalError(`profile: ${err instanceof Error ? err.message : String(err)}`);
  }
  const names = new Set<string>();
  for (const a of p.agents) {
    if (reserved.has(a.name)) throw new ProposalError(`agents: "${a.name}" is a hub role and cannot be replaced`);
    if (names.has(a.name)) throw new ProposalError(`agents: "${a.name}" is listed twice`);
    names.add(a.name);
  }
  for (const [i, m] of p.modules.entries()) {
    const paths = ['frontendPaths', 'backendPaths', 'docsPaths'].flatMap((k) => {
      const v = (m as Record<string, unknown> | null)?.[k];
      return Array.isArray(v) ? v : [];
    });
    for (const x of paths) {
      if (typeof x !== 'string' || !SAFE_PATH.test(x) || x.split('/').includes('..')) {
        throw new ProposalError(`modules.${i}: unsafe path ${JSON.stringify(x)}`);
      }
    }
  }
  return { ...p, profile, modules: p.modules as ModuleDef[] };
}

/** A generated agent as a role file: read-only tools, set by the hub. */
export function agentFile(a: GeneratedAgent): string {
  return [
    '---',
    `name: ${a.name}`,
    `description: ${JSON.stringify(a.description)}`,
    'tools: [Read, Grep, Glob]',
    'allowedTools: [Read, Grep, Glob]',
    'maxTurns: 40',
    'canEdit: false',
    '---',
    a.prompt.trim(),
    '',
  ].join('\n');
}

export const WORKFLOW_FILE = 'workflow.json';
export const CONVENTIONS_FILE = 'conventions.md';

/** Write the proposal's files into `dir` (emptied first). */
export function stageProposal(dir: string, p: Proposal): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, 'agents'), { recursive: true });
  const json = (name: string, v: unknown): void => writeFileSync(path.join(dir, name), `${JSON.stringify(v, null, 2)}\n`);
  json('profile.json', p.profile);
  json('modules.json', p.modules);
  json('reviewers.json', p.reviewers);
  json(WORKFLOW_FILE, p.workflow);
  json('proposal.json', { summary: p.summary, domain: p.domain, stack: p.stack });
  if (p.conventions.trim()) writeFileSync(path.join(dir, CONVENTIONS_FILE), `${p.conventions.trim()}\n`);
  for (const a of p.agents) writeFileSync(path.join(dir, 'agents', `${a.name}.md`), agentFile(a));
}

/**
 * Load the staged files exactly as the hub will (roles, modules, reviewers, profile). Returns warnings: module
 * paths and package directories that do not exist in `repo`. Throws (ConfigError, RoleError, ProfileError) when a
 * file does not load.
 */
export function validateStaged(dir: string, repo: string): string[] {
  const roles = loadRoles(path.join(HUB_DIR, 'agents'), path.join(dir, 'agents'));
  const modules = loadModules(path.join(dir, 'modules.json'));
  loadReviewers(path.join(dir, 'reviewers.json'), roles, modules);
  const profile = parseProfile(JSON.parse(readFileSync(path.join(dir, 'profile.json'), 'utf8')));
  const warnings: string[] = [];
  const missing = (p: string): boolean => !existsSync(path.join(repo, p.replace(/\/?\*.*$/, '').replace(/\/$/, '') || '.'));
  for (const m of modules) {
    for (const p of [...m.frontendPaths, ...m.backendPaths, ...m.docsPaths]) {
      if (missing(p)) warnings.push(`module ${m.id}: ${p} does not exist`);
    }
  }
  for (const pkg of profile.packages) if (missing(pkg.dir)) warnings.push(`package ${pkg.id}: ${pkg.dir} does not exist`);
  return warnings;
}

/** Files of a staged proposal (relative), for listing to the owner. */
export function stagedFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out.push(path.relative(dir, full).split(path.sep).join('/'));
    }
  };
  walk(dir);
  return out.sort();
}
