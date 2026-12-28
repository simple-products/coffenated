import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { HubConfig } from '../src/types.js';
import { commitScanSecrets } from '../src/workers/cardRun.js';
import { composeDefaults, isPlaceholderSecret } from '../src/workers/publishedSecrets.js';
import { scanStaged } from '../src/workers/secretScan.js';

/** An observed repo root holding `files`, and the commit-scan secrets the hub derives from it. */
function repo(files: Record<string, string>): { root: string; secrets: string[] } {
  const root = mkdtempSync(path.join(tmpdir(), 'scan-'));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), body);
  }
  const secrets = commitScanSecrets({ secretEnvFiles: [], observedRepoPath: root } as unknown as HubConfig, null);
  return { root, secrets };
}

/** Stage `files` in a fresh dir and scan them for `secrets`. */
async function scan(files: Record<string, string>, secrets: string[]): Promise<string | null> {
  const dir = mkdtempSync(path.join(tmpdir(), 'staged-'));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), body);
  }
  const fakeGit = async (args: string[]): Promise<string> =>
    args.includes('--name-only') ? Object.keys(files).join('\0') + '\0' : '';
  return scanStaged(fakeGit, dir, secrets);
}

describe('commitScanSecrets', () => {
  it('leaves out values already committed in a .env.example, so editing the template is not a leak', () => {
    const { secrets } = repo({
      'backend/.env': 'JWT_SECRET=change-me-placeholder\nDB_PASSWORD=real-password-123\n',
      'backend/.env.example': 'JWT_SECRET=change-me-placeholder\nDB_PASSWORD=postgres\n',
    });
    expect(secrets).toContain('real-password-123');
    expect(secrets).not.toContain('change-me-placeholder');
  });

  it('leaves out placeholder values even when no template holds them', () => {
    const { secrets } = repo({
      'backend/.env': [
        'JWT_SECRET=change-me-in-production-use-long-random-string',
        'DB_PASSWORD=your_password_here',
        'API_KEY=<your-api-key>',
        'SESSION_SECRET=replace-me-with-a-long-string',
        'ASSISTANT_API_KEY=sk-ant-api03-Zx9Qw7Er5Ty3Ui1Op0As2Df4Gh6Jk8Lz',
      ].join('\n'),
    });
    expect(secrets).toEqual(['sk-ant-api03-Zx9Qw7Er5Ty3Ui1Op0As2Df4Gh6Jk8Lz']);
  });

  it('leaves out dev defaults committed in the root docker-compose.yml', () => {
    const { secrets } = repo({
      'docker-compose.yml': 'services:\n  db:\n    environment:\n      POSTGRES_PASSWORD: compose_dev_pw_4821\n',
      'backend/.env': 'DB_PASSWORD=compose_dev_pw_4821\nJWT_SECRET=9f2c7a1e5b3d8f04c6a2e9b17d5f3a80\n',
    });
    expect(secrets).toEqual(['9f2c7a1e5b3d8f04c6a2e9b17d5f3a80']);
  });

  it('passes a .env.example and a plan doc that quote placeholders and compose dev defaults', async () => {
    const { secrets } = repo({
      'docker-compose.yml': 'services:\n  api:\n    environment:\n      DB_PASSWORD: compose_dev_pw_4821\n',
      'backend/.env': 'DB_PASSWORD=compose_dev_pw_4821\nJWT_SECRET=change-me-in-production-use-long-random-string\n',
    });
    const out = await scan({
      'backend/.env.example': 'DB_PASSWORD=compose_dev_pw_4821\nJWT_SECRET=change-me-in-production-use-long-random-string\n',
      'docs/plans/integration/customer-data-sync-foundation-plan.md': '      DB_PASSWORD: compose_dev_pw_4821\n',
    }, secrets);
    expect(out).toBeNull();
  });

  it.each([
    ['backend/.env.example', 'JWT_SECRET=9f2c7a1e5b3d8f04c6a2e9b17d5f3a80\n'],
    ['docs/plans/integration/customer-data-sync-foundation-plan.md', 'Use `9f2c7a1e5b3d8f04c6a2e9b17d5f3a80`.\n'],
    ['src/config.ts', 'export const k = "9f2c7a1e5b3d8f04c6a2e9b17d5f3a80";\n'],
  ])('still fails when %s holds a real local secret', async (rel, body) => {
    const { secrets } = repo({
      'docker-compose.yml': 'services:\n  api:\n    environment:\n      DB_PASSWORD: compose_dev_pw_4821\n',
      'backend/.env': 'DB_PASSWORD=compose_dev_pw_4821\nJWT_SECRET=9f2c7a1e5b3d8f04c6a2e9b17d5f3a80\n',
    });
    expect(await scan({ [rel]: body }, secrets)).toBe(`secret detected: content (${rel})`);
  });
});

describe('isPlaceholderSecret', () => {
  it.each([
    'change-me-in-production-use-long-random-string', 'changeme123', 'CHANGE_ME', '<your-secret>',
    'your_password_here', 'your-api-key', '${SYNC_CREDENTIALS_KEY:-}', 'placeholder-token', 'example-secret',
    'dummy_value', 'xxxxxxxx', '********', 'put-your-key-here',
  ])('treats %s as a placeholder', (v) => {
    expect(isPlaceholderSecret(v)).toBe(true);
  });

  it.each([
    'sk-ant-api03-Zx9Qw7Er5Ty3Ui1Op0As2Df4Gh6Jk8Lz', '9f2c7a1e5b3d8f04c6a2e9b17d5f3a80', 'real-password-123',
    'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8', 'AKIAIOSFODNN7QWERTY12', 'Tr0ub4dor&3xyz', 'counterexamples99',
  ])('treats %s as a real secret', (v) => {
    expect(isPlaceholderSecret(v)).toBe(false);
  });
});

describe('composeDefaults', () => {
  it('reads sensitive map and list entries, skips ${VAR} references and non-sensitive keys', () => {
    const { root } = repo({
      'docker-compose.yml': [
        'services:', '  api:', '    environment:',
        '      DB_PASSWORD: "compose_dev_pw_4821"', '      DB_HOST: postgres',
        '      SYNC_CREDENTIALS_KEY: ${SYNC_CREDENTIALS_KEY:-}', '      - JWT_SECRET=dev-jwt-value-1234',
      ].join('\n'),
    });
    expect(composeDefaults(root)).toEqual(['compose_dev_pw_4821', 'dev-jwt-value-1234']);
  });

  it('ignores compose files below the root', () => {
    const { root } = repo({ 'vendor/docker-compose.yml': '      DB_PASSWORD: vendor_secret_value\n' });
    expect(composeDefaults(root)).toEqual([]);
  });
});
