import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { discoverEnvFiles, discoverEnvTemplates } from '../src/envFiles.js';

function tree(files: string[]): string {
  const root = mkdtempSync(path.join(tmpdir(), 'env-'));
  for (const f of files) {
    const abs = path.join(root, f);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, 'X=1');
  }
  return root;
}

const rel = (root: string, files: string[]): string[] =>
  files.map((f) => path.relative(root, f).split(path.sep).join('/')).sort();

describe('discoverEnvFiles', () => {
  it('finds root and nested .env and .env.* files, skipping examples', () => {
    const root = tree(['.env', 'backend/.env', 'frontend/.env.local', 'a/b/c/.env.production', '.env.example', 'backend/.env.example']);
    expect(rel(root, discoverEnvFiles(root))).toEqual(['.env', 'a/b/c/.env.production', 'backend/.env', 'frontend/.env.local']);
  });

  it('skips node_modules, .git, worktrees, .superpowers and hub/data', () => {
    const root = tree([
      'node_modules/x/.env', '.git/.env', '.claude/worktrees/w/.env', '.worktrees/w/.env',
      '.superpowers/.env', 'hub/data/.env', 'hub/.env', 'frontend/node_modules/y/.env',
    ]);
    expect(rel(root, discoverEnvFiles(root))).toEqual(['hub/.env']);
  });

  it('limits depth to 4 directories below root', () => {
    const root = tree(['a/b/c/d/.env', 'a/b/c/d/e/.env']);
    expect(rel(root, discoverEnvFiles(root))).toEqual(['a/b/c/d/.env']);
  });

  it('returns [] for a missing root', () => {
    expect(discoverEnvFiles(path.join(tmpdir(), 'does-not-exist-xyz'))).toEqual([]);
  });
});

describe('discoverEnvTemplates', () => {
  it('finds committed placeholder env files (.env.example, .env.sample, .env.template), not real ones', () => {
    const root = tree(['.env', 'backend/.env', 'backend/.env.example', 'a/.env.sample', '.env.template', 'node_modules/x/.env.example']);
    expect(rel(root, discoverEnvTemplates(root))).toEqual(['.env.template', 'a/.env.sample', 'backend/.env.example']);
  });
});
