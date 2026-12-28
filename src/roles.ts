import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

export interface RoleDefinition {
  name: string;
  description: string;
  tools: string[];
  allowedTools: string[];
  maxTurns: number;
  model?: string;
  canEdit: boolean;
  /** Markdown body: the role's system prompt. */
  prompt: string;
}

export class RoleError extends Error {
  constructor(file: string, detail: string) {
    super(`Role file ${file}: ${detail}`);
    this.name = 'RoleError';
  }
}

const EDIT_TOOLS = ['edit', 'write', 'multiedit', 'notebookedit'];
const BARE_BASH_ARGS = ['', '*', ':*'];

/** Tool entry name before any `(pattern)`, lowercased. */
const entryName = (entry: string): string => (entry.split('(')[0] as string).trim().toLowerCase();

/** `Bash(npm test:*)` -> `npm test:*`; null when the entry has no pattern. */
function entryPattern(entry: string): string | null {
  const open = entry.indexOf('(');
  return open < 0 ? null : entry.slice(open + 1).replace(/\)\s*$/, '').trim();
}

function assertReadOnly(file: string, fm: z.infer<typeof frontmatterSchema>): void {
  for (const entry of [...fm.tools, ...fm.allowedTools]) {
    if (EDIT_TOOLS.includes(entryName(entry))) {
      throw new RoleError(file, `canEdit is false but tool entry "${entry}" can edit files`);
    }
  }
  if (!fm.tools.some((t) => entryName(t) === 'bash')) return;
  for (const entry of fm.allowedTools.filter((e) => entryName(e) === 'bash')) {
    const pattern = entryPattern(entry);
    if (pattern === null || BARE_BASH_ARGS.includes(pattern)) {
      throw new RoleError(file, `canEdit is false but allowedTools entry "${entry}" allows unrestricted Bash`);
    }
  }
}

/**
 * Editing roles: Bash only through explicit command patterns, and edit tools only through rules scoped to the
 * working directory (`Edit(./…)`, no `..`). A bare `Edit`/`Write` allow would match every path on disk.
 */
function assertEditScoped(file: string, fm: z.infer<typeof frontmatterSchema>): void {
  for (const entry of fm.allowedTools) {
    const name = entryName(entry);
    const pattern = entryPattern(entry);
    if (name === 'bash' && (pattern === null || BARE_BASH_ARGS.includes(pattern))) {
      throw new RoleError(file, `allowedTools entry "${entry}" allows unrestricted Bash`);
    }
    if (EDIT_TOOLS.includes(name) && (pattern === null || !pattern.startsWith('./') || pattern.includes('..'))) {
      throw new RoleError(file, `allowedTools entry "${entry}" must be scoped to the working directory, e.g. Edit(./**)`);
    }
  }
}

const WEB_TOOLS = ['websearch', 'webfetch'];
/** The only place a role with web tools may write. */
export const RESEARCH_WRITE_PREFIX = './docs/research/';

/**
 * A role that can reach the web (WebSearch/WebFetch) must not run commands (no Bash entry at all) and may only
 * write under ./docs/research/, so nothing a web page says can be executed or land in code.
 */
function assertWebConfined(file: string, fm: z.infer<typeof frontmatterSchema>): void {
  const entries = [...fm.tools, ...fm.allowedTools];
  const web = entries.find((e) => WEB_TOOLS.includes(entryName(e)));
  if (!web) return;
  const bash = entries.find((e) => entryName(e) === 'bash');
  if (bash) throw new RoleError(file, `"${web}" (web access) cannot be combined with "${bash}"`);
  for (const entry of fm.allowedTools.filter((e) => EDIT_TOOLS.includes(entryName(e)))) {
    const pattern = entryPattern(entry);
    if (pattern === null || !pattern.startsWith(RESEARCH_WRITE_PREFIX) || pattern.includes('..')) {
      throw new RoleError(file, `"${web}" (web access) allows writes only under ${RESEARCH_WRITE_PREFIX}**, not "${entry}"`);
    }
  }
}

const frontmatterSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  tools: z.array(z.string()),
  allowedTools: z.array(z.string()),
  maxTurns: z.number().int().positive(),
  model: z.string().min(1).optional(),
  canEdit: z.boolean(),
});

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

function parseFrontmatter(file: string, yamlText: string): z.infer<typeof frontmatterSchema> {
  let raw: unknown;
  try {
    raw = parse(yamlText);
  } catch (err) {
    throw new RoleError(file, `invalid YAML frontmatter: ${(err as Error).message}`);
  }
  const parsed = frontmatterSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new RoleError(file, `field ${issue?.path.join('.') ?? '?'}: ${issue?.message ?? 'invalid'}`);
  }
  return parsed.data;
}

export function loadRole(file: string): RoleDefinition {
  const match = FRONTMATTER.exec(readFileSync(file, 'utf8'));
  if (!match) throw new RoleError(file, 'missing YAML frontmatter');
  const fm = parseFrontmatter(file, match[1] as string);
  const prompt = (match[2] as string).trim();
  if (!prompt) throw new RoleError(file, 'field prompt: body is empty');
  if (fm.canEdit) assertEditScoped(file, fm);
  else assertReadOnly(file, fm);
  assertWebConfined(file, fm);
  return { ...fm, prompt };
}

export function loadRoles(dir: string, projectDir?: string): Map<string, RoleDefinition> {
  const roles = new Map<string, RoleDefinition>();
  const read = (from: string, override: boolean): void => {
    for (const f of readdirSync(from).filter((n) => n.endsWith('.md')).sort()) {
      const file = path.join(from, f);
      const role = loadRole(file);
      if (roles.has(role.name) && !override) throw new RoleError(file, `duplicate role name ${role.name}`);
      roles.set(role.name, role);
    }
  };
  read(dir, false);
  if (projectDir && existsSync(projectDir)) read(projectDir, true); // a project's prompt replaces the generic one
  return roles;
}
