import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { scanStaged, stagedGitlink } from '../src/workers/secretScan.js';
import { git } from './workerFixture.js';

/** A temp dir with the given files and a fake git whose `diff --cached --name-only -z` lists them. */
function staged(files: Record<string, string>): { dir: string; fakeGit: (args: string[]) => Promise<string> } {
  const dir = mkdtempSync(path.join(tmpdir(), 'scan-'));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), body);
  }
  const fakeGit = async (args: string[]): Promise<string> =>
    args.includes('--name-only') ? Object.keys(files).join('\0') + '\0' : '';
  return { dir, fakeGit };
}

describe('scanStaged credential markers', () => {
  it.each([
    ['an RSA private key', '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----\n'],
    ['an OpenSSH private key', '-----BEGIN OPENSSH PRIVATE KEY-----\nb3Bl\n'],
    ['a PKCS8 private key', 'x = """-----BEGIN PRIVATE KEY-----\nMIIE"""'],
    ['an AWS secret key name', '[default]\naws_secret_access_key = abc\n'],
    ['a GCP service account', '{ "type": "service_account", "project_id": "p", "private_key": "x" }'],
  ])('fails on %s, naming only the path', async (_n, body) => {
    const { dir, fakeGit } = staged({ 'src/ok.ts': 'export const a = 1;\n', 'config/creds.txt': body });
    const out = await scanStaged(fakeGit, dir, []);
    expect(out).toBe('secret detected: credential (config/creds.txt)');
  });

  it('passes ordinary content, a public key and a service account without a key', async () => {
    const { dir, fakeGit } = staged({
      'a.ts': 'const s = "-----BEGIN PUBLIC KEY-----";\n',
      'b.json': '{ "type": "service_account", "project_id": "p" }',
    });
    expect(await scanStaged(fakeGit, dir, [])).toBeNull();
  });
});

describe('scanStaged path denylist', () => {
  it.each(['.env.example', 'backend/.env.sample', 'deploy/server.key.template'])(
    'lets the template %s through when its content is clean', async (rel) => {
      const { dir, fakeGit } = staged({ [rel]: 'API_TOKEN=changeme\n' });
      expect(await scanStaged(fakeGit, dir, ['sk-live-0123456789abcdef'])).toBeNull();
    });

  it('still scans a template\'s content', async () => {
    const { dir, fakeGit } = staged({ '.env.example': 'API_TOKEN=sk-live-0123456789abcdef\n' });
    expect(await scanStaged(fakeGit, dir, ['sk-live-0123456789abcdef'])).toBe('secret detected: content (.env.example)');
  });

  it.each(['.env', '.env.local', 'backend/.env.production', 'server.pem', 'id_rsa'])('refuses %s', async (rel) => {
    const { dir, fakeGit } = staged({ [rel]: 'x\n' });
    expect(await scanStaged(fakeGit, dir, [])).toBe(`secret detected: ${rel}`);
  });
});

describe('stagedGitlink', () => {
  it('reports a staged nested repository (mode 160000)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gitlink-'));
    git(dir, 'init', '-q', '-b', 'main', '.');
    writeFileSync(path.join(dir, 'a.txt'), 'a');
    const sub = path.join(dir, 'sub');
    mkdirSync(sub);
    git(sub, 'init', '-q', '-b', 'main', '.');
    writeFileSync(path.join(sub, 'b.txt'), 'b');
    git(sub, 'add', '.');
    git(sub, 'commit', '-qm', 'sub');
    git(dir, 'add', 'a.txt', 'sub');
    rmSync(path.join(sub, '.git'), { recursive: true });
    const run = async (args: string[]): Promise<string> => git(dir, ...args);
    expect(await stagedGitlink(run)).toBe('staged nested repository (gitlink): sub');
    git(dir, 'update-index', '--force-remove', 'sub');
    expect(await stagedGitlink(run)).toBeNull();
  });
});
