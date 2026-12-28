import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';

/** Runs one hub git command in the worktree (guarded: see worktreeGit) and returns stdout. */
export type WorktreeGitFn = (args: string[]) => Promise<string>;

/** Staged file names that must never be committed by the hub. */
const SECRET_NAME_RES: readonly RegExp[] = [/^\.env/, /\.pem$/, /\.key$/, /^id_rsa/, /^id_ed25519/];
/** Placeholder files (`.env.example`, `x.key.template`) pass the name check; their content is still scanned. */
const TEMPLATE_RE = /\.(example|sample|template)$/;
const MIN_SECRET_LENGTH = 8;

export function isSecretPath(rel: string): boolean {
  const base = path.posix.basename(rel.replace(/\\/g, '/'));
  if (TEMPLATE_RE.test(base)) return false;
  return SECRET_NAME_RES.some((re) => re.test(base));
}

/** `staged nested repository (gitlink): <path>` when the index holds any mode-160000 entry; null otherwise. */
export async function stagedGitlink(git: WorktreeGitFn): Promise<string | null> {
  const entry = (await git(['ls-files', '--stage', '-z'])).split('\0').find((l) => l.startsWith('160000 '));
  return entry ? `staged nested repository (gitlink): ${entry.split('\t')[1] ?? ''}` : null;
}

/** Staged added/changed paths (NUL-separated, so odd names survive). */
async function stagedPaths(git: WorktreeGitFn): Promise<string[]> {
  const out = await git(['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMRT']);
  return out.split('\0').filter(Boolean);
}

function contentOf(abs: string): Buffer | null {
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) return Buffer.from(readlinkSync(abs), 'utf8');
    return st.isFile() ? readFileSync(abs) : null;
  } catch {
    return null;
  }
}

/** Private keys and cloud credentials, whatever their value: PEM/OpenSSH private keys, AWS, GCP service accounts. */
function credentialMarker(buf: Buffer): boolean {
  const text = buf.toString('latin1');
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)) return true;
  if (/aws_secret_access_key/i.test(text)) return true;
  return /"type"\s*:\s*"service_account"/.test(text) && /"private_key"/.test(text);
}

/** True when the staged diff text (rename/mode lines, paths) or a staged file's bytes hold a known secret. */
function holdsSecret(buf: Buffer, needles: Buffer[]): boolean {
  return needles.some((n) => buf.includes(n));
}

/**
 * Scan what `git add -A` staged in `dir`: secret-looking file names, then the known secret values in the
 * staged files' content and in `git diff --cached`. Returns `secret detected: …` (never the secret) or null.
 */
export async function scanStaged(git: WorktreeGitFn, dir: string, secrets: string[]): Promise<string | null> {
  const paths = await stagedPaths(git);
  const needles = [...new Set(secrets)].filter((s) => s.length >= MIN_SECRET_LENGTH).map((s) => Buffer.from(s, 'utf8'));
  /** A path is named in the result only when it does not itself contain a secret. */
  const shown = (rel: string): string => (holdsSecret(Buffer.from(rel, 'utf8'), needles) ? 'content' : rel);
  const named = paths.find(isSecretPath);
  if (named) return `secret detected: ${shown(named)}`;
  for (const rel of paths) {
    const buf = contentOf(path.join(dir, rel));
    if (buf && credentialMarker(buf)) return `secret detected: credential (${shown(rel)})`;
    if (buf && needles.length > 0 && holdsSecret(buf, needles)) return `secret detected: content (${shown(rel)})`;
  }
  if (needles.length === 0) return null;
  const diff = await git(['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv']);
  return holdsSecret(Buffer.from(diff, 'utf8'), needles) ? 'secret detected: content' : null;
}
