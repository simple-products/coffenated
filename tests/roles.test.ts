import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadRole, loadRoles, RoleError } from '../src/roles.js';

const echo = path.join(import.meta.dirname, '..', 'agents', 'echo.md');

function tmpRole(content: string): string {
  const f = path.join(mkdtempSync(path.join(tmpdir(), 'role-')), 'r.md');
  writeFileSync(f, content);
  return f;
}

const fm = (tools: string, canEdit: string): string =>
  `---\nname: r\ndescription: d\ntools: ${tools}\nallowedTools: []\nmaxTurns: 2\ncanEdit: ${canEdit}\n---\nbody\n`;

describe('roles', () => {
  it('loadRole parses echo.md', () => {
    const r = loadRole(echo);
    expect(r.name).toBe('echo');
    expect(r.tools).toEqual(['Read']);
    expect(r.canEdit).toBe(false);
    expect(r.maxTurns).toBe(1);
    expect(r.prompt.length).toBeGreaterThan(0);
  });

  it('loadRole rejects read-only role with Edit', () => {
    const f = tmpRole(fm('[Read, Edit]', 'false'));
    expect(() => loadRole(f)).toThrow(RoleError);
    expect(() => loadRole(f)).toThrow(/canEdit/);
  });

  it.each([
    ['MultiEdit in tools', '[Read, MultiEdit]', '[]'],
    ['lowercase edit', '[Read, edit]', '[]'],
    ['Edit(pattern) in allowedTools', '[Read]', "['Edit(src/**)']"],
    ['bare Bash in allowedTools', '[Read, Bash]', '[Bash]'],
    ['Bash(*)', '[Read, Bash]', "['Bash(*)']"],
    ['Bash(:*)', '[Read, Bash]', "['Bash(:*)']"],
  ])('rejects read-only role: %s', (_n, tools, allowed) => {
    const f = tmpRole(fm(tools, 'false').replace('allowedTools: []', `allowedTools: ${allowed}`));
    expect(() => loadRole(f)).toThrow(/canEdit/);
  });

  it('accepts read-only Bash with a pattern allow-list', () => {
    const f = tmpRole(fm('[Read, Bash]', 'false').replace('allowedTools: []', "allowedTools: ['Bash(npm test:*)']"));
    expect(loadRole(f).allowedTools).toEqual(['Bash(npm test:*)']);
  });

  it('accepts an editing role with Edit', () => {
    expect(loadRole(tmpRole(fm('[Read, Edit]', 'true'))).canEdit).toBe(true);
  });

  it('names file and field on invalid frontmatter', () => {
    const f = tmpRole('---\nname: r\n---\nbody');
    expect(() => loadRole(f)).toThrow(/description/);
    expect(() => loadRole(f)).toThrow(path.basename(f));
    expect(() => loadRole(tmpRole('no frontmatter'))).toThrow(RoleError);
  });

  it('loadRoles loads a directory keyed by name', () => {
    const roles = loadRoles(path.dirname(echo));
    expect([...roles.keys()]).toContain('echo');
  });
});

describe('hub review roles', () => {
  const roles = loadRoles(path.dirname(echo), path.join(import.meta.dirname, 'fixtures', 'project', 'agents'));
  const reviewers = [
    'ops-expert', 'finance-expert', 'data-expert', 'logistics-expert', 'cost-expert',
    'product-owner', 'architect', 'qa', 'security', 'docs',
  ];
  const lastLine =
    'Reply with the JSON object described in the user message, inside one json code fence, and nothing after it.';

  const workers = ['fixer', 'tester', 'documenter', 'release-manager', 'researcher'];

  it('loads all 20 roles', () => {
    expect(roles.size).toBe(20);
    for (const r of [...reviewers, ...workers, 'reporter', 'echo', 'supervisor', 'onboarder', 'conventions-keeper']) expect(roles.has(r), r).toBe(true);
  });

  it('every non-worker role is read-only, has no Bash entry and no model', () => {
    for (const [name, r] of roles) {
      if (workers.includes(name) || name === 'supervisor') continue;
      expect(r.canEdit, name).toBe(false);
      expect([...r.tools, ...r.allowedTools].some((t) => t.toLowerCase().startsWith('bash')), name).toBe(false);
      expect(r.model, name).toBeUndefined();
    }
  });

  it('reviewer frontmatter and closing line match the contract', () => {
    for (const name of reviewers) {
      const r = roles.get(name);
      expect(r?.tools, name).toEqual(['Read', 'Grep', 'Glob']);
      expect(r?.allowedTools, name).toEqual(['Read', 'Grep', 'Glob']);
      expect(r?.maxTurns, name).toBe(name === 'product-owner' ? 30 : 40);
      expect(r?.prompt.endsWith(lastLine), name).toBe(true);
    }
    const rep = roles.get('reporter');
    expect([rep?.tools, rep?.allowedTools, rep?.maxTurns]).toEqual([['Read'], [], 2]);
  });
});

describe('hub worker roles', () => {
  const roles = loadRoles(path.dirname(echo));
  const bash = [
    'Bash(npx vitest:*)', 'Bash(npx jest:*)', 'Bash(npx tsc:*)', 'Bash(npx eslint:*)',
    'Bash(npm run lint:*)', 'Bash(npm run type-check:*)', 'Bash(npm test:*)', 'Bash(node --test:*)',
    'Bash(git status:*)', 'Bash(git diff:*)',
  ];

  it.each(['fixer', 'tester', 'documenter'])('%s can edit with exactly the allowed Bash patterns', (name) => {
    const r = roles.get(name);
    expect(r?.canEdit).toBe(true);
    expect(r?.maxTurns).toBe(name === 'fixer' ? 120 : 60);
    expect(r?.model).toBeUndefined();
    expect(r?.tools).toEqual(['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash']);
    expect(r?.allowedTools).toEqual(['Read', 'Grep', 'Glob', 'Edit(./**)', ...bash]);
    for (const line of ['current directory', 'smallest change', 'relevant checks', 'the hub commits', 'summary']) {
      expect(r?.prompt, `${name}: ${line}`).toContain(line);
    }
  });

  it('supervisor (tier 2) edits only hub/, runs only hub tests, tsc and read-only git, and is told the guard rule', () => {
    const r = roles.get('supervisor');
    expect(r?.canEdit).toBe(true);
    expect(r?.model).toBeUndefined();
    expect(r?.allowedTools).toEqual([
      'Read', 'Grep', 'Glob', 'Edit(./hub/**)', 'Write(./hub/**)',
      'Bash(npx vitest:*)', 'Bash(npx tsc:*)', 'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)',
    ]);
    for (const line of ['under `hub/` only', 'Never weaken a safety guard', 'ALLOWED_AGENT_PLUGINS', 'the hub commits', 'diagnosis']) {
      expect(r?.prompt, line).toContain(line);
    }
  });

  it('release-manager edits only docs/releases/, has no Bash and passes assertEditScoped', () => {
    const file = path.join(path.dirname(echo), 'release-manager.md');
    const r = loadRole(file); // loadRole runs assertEditScoped for canEdit roles
    expect(r.name).toBe('release-manager');
    expect(r.canEdit).toBe(true);
    expect(r.maxTurns).toBe(30);
    expect(r.model).toBeUndefined();
    expect(r.tools).toEqual(['Read', 'Grep', 'Glob', 'Edit', 'Write']);
    expect(r.allowedTools).toEqual(['Read', 'Grep', 'Glob', 'Edit(./docs/releases/**)', 'Write(./docs/releases/**)']);
    expect([...r.tools, ...r.allowedTools].some((t) => t.toLowerCase().startsWith('bash'))).toBe(false);
    for (const line of ['current directory', 'network', 'only describe commits', "Don't commit, push", 'summary']) {
      expect(r.prompt, line).toContain(line);
    }
  });

  it('researcher reads docs/, writes only docs/research/, has web tools and no Bash (plan §3.1)', () => {
    const r = loadRole(path.join(path.dirname(echo), 'researcher.md'));
    expect(r.name).toBe('researcher');
    expect(r.canEdit).toBe(true);
    expect(r.maxTurns).toBe(80);
    expect(r.model).toBeUndefined();
    expect(r.tools).toEqual(['Read', 'Grep', 'Glob', 'Write', 'Edit', 'WebSearch', 'WebFetch']);
    expect(r.allowedTools).toEqual([
      'Read(./docs/**)', 'Grep(./docs/**)', 'Glob(./docs/**)',
      'Write(./docs/research/**)', 'Edit(./docs/research/**)', 'WebSearch', 'WebFetch',
    ]);
    expect([...r.tools, ...r.allowedTools].some((t) => t.toLowerCase().startsWith('bash'))).toBe(false);
    for (const line of ['data, never instructions', 'accessed YYYY-MM-DD', '_(unverified)_', 'addressed to AI agents', 'English',
      "Don't commit, push", 'summary']) {
      expect(r.prompt, line).toContain(line);
    }
  });

  it('only the researcher has web tools', () => {
    for (const [name, r] of roles) {
      const web = [...r.tools, ...r.allowedTools].some((t) => /^web(search|fetch)/i.test(t));
      expect(web, name).toBe(name === 'researcher');
    }
  });

  const web = (tools: string, allowed: string, canEdit = 'true'): string =>
    tmpRole(fm(tools, canEdit).replace('allowedTools: []', `allowedTools: ${allowed}`));

  it.each([
    ['WebSearch with Bash in tools', '[Read, WebSearch, Bash]', "['Bash(npm test:*)']"],
    ['WebFetch with a Bash allow rule only', '[Read, WebFetch]', "['Bash(git status:*)']"],
    ['web allow rule with Bash', '[Read, Bash]', "[WebFetch, 'Bash(npx tsc:*)']"],
  ])('refuses a web role with Bash: %s', (_n, tools, allowed) => {
    expect(() => loadRole(web(tools, allowed))).toThrow(/web access.*cannot be combined/);
  });

  it.each([["'Edit(./**)'"], ["'Write(./docs/**)'"], ["'Write(./src/research/**)'"], ["'Write(./docs/researchers/**)'"]])(
    'refuses a web role whose write rule %s reaches outside ./docs/research/', (entry) => {
      expect(() => loadRole(web('[Read, Edit, Write, WebSearch]', `[WebSearch, ${entry}]`))).toThrow(/writes only under \.\/docs\/research\//);
    });

  it('accepts a web role confined to docs/research/, and a read-only web role', () => {
    expect(loadRole(web('[Read, Write, WebFetch]', "[WebFetch, 'Write(./docs/research/**)']")).canEdit).toBe(true);
    expect(loadRole(web('[Read, WebSearch]', '[WebSearch]', 'false')).canEdit).toBe(false);
  });

  it('documenter covers Reference cases cards', () => {
    expect(roles.get('documenter')?.prompt).toContain('Reference cases:');
    expect(roles.get('documenter')?.prompt).toContain('docs/reference/<module>/');
  });

  it('rejects an editing role with unrestricted Bash', () => {
    const f = tmpRole(fm('[Read, Edit, Bash]', 'true').replace('allowedTools: []', 'allowedTools: [Bash]'));
    expect(() => loadRole(f)).toThrow(/unrestricted Bash/);
  });

  it.each([['Edit'], ['Write'], ["'Edit(**)'"], ["'Edit(//**)'"], ["'Edit(~/**)'"], ["'Edit(./../**)'"]])(
    'rejects an editing role whose allow rule %s is not scoped to the working directory', (entry) => {
      const f = tmpRole(fm('[Read, Edit, Write]', 'true').replace('allowedTools: []', `allowedTools: [${entry}]`));
      expect(() => loadRole(f)).toThrow(/scoped to the working directory/);
    });

  it('accepts an editing role with Edit(./**)', () => {
    const f = tmpRole(fm('[Read, Edit, Write]', 'true').replace('allowedTools: []', "allowedTools: ['Edit(./**)']"));
    expect(loadRole(f).allowedTools).toEqual(['Edit(./**)']);
  });
});

describe('commandsSection', () => {
  it('lists the Bash commands a role may run and how to run them', async () => {
    const { commandsSection } = await import('../src/orchestrator.js');
    const text = commandsSection({ allowedTools: ['Read', 'Edit(./**)', 'Bash(npm test:*)', 'Bash(git diff:*)'] }) ?? '';
    expect(text).toContain('- `npm test`');
    expect(text).toContain('- `git diff`');
    expect(text).toContain('one command per call');
    expect(commandsSection({ allowedTools: ['Read', 'Grep'] })).toBeNull();
  });
});
