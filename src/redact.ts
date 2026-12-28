import { readFileSync } from 'node:fs';

// Copied from backend/src/utils/redactSecrets.ts (hub must not import from backend/).
const SENSITIVE_KEY_PATTERN = /password|secret|token|key|credential|auth|bearer|cookie/i;

const MASK = '[REDACTED]';
const MIN_SECRET_LENGTH = 8;
const MAX_DEPTH = 50;

const PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  /(?<![0-9])\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g,
  /-----BEGIN [A-Z ]+-----[\s\S]*?(?:-----END [A-Z ]+-----|$)/g,
  /<(key|cert|ca|tls-auth|tls-crypt)>[\s\S]*?(?:<\/\1>|$)/g,
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
];

/** Credentials embedded in URLs: keep scheme/user/host, mask the secret part. */
const URL_CREDENTIALS: [RegExp, string][] = [
  // scheme://user:secret@host -> scheme://user:[REDACTED]@host
  [/\b([a-z][a-z0-9+.-]{0,30}:\/\/)([^\s:@/]+):([^\s@/]+)@/gi, `$1$2:${MASK}@`],
  // https://token@host (a bare token as the userinfo) -> https://[REDACTED]@host
  [/\b(https?:\/\/)([^\s:@/]+)@/gi, `$1${MASK}@`],
];

export interface Redactor {
  text(s: string): string;
  value(v: unknown): unknown;
}

export function createRedactor(knownSecrets: string[]): Redactor {
  const secrets = [...new Set(knownSecrets)]
    .filter((s) => s.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);

  const text = (s: string): string => {
    if (typeof s !== 'string' || s.length === 0) return s;
    let out = s;
    for (const secret of secrets) out = out.split(secret).join(MASK);
    for (const re of PATTERNS) out = out.replace(re, MASK);
    for (const [re, replacement] of URL_CREDENTIALS) out = out.replace(re, replacement);
    return out;
  };

  const walk = (v: unknown, depth: number, ancestors: WeakSet<object>): unknown => {
    if (typeof v === 'string') return text(v);
    if (v === null || typeof v !== 'object') return v;
    if (depth > MAX_DEPTH) return '[Truncated]';
    if (ancestors.has(v)) return '[Circular]';
    ancestors.add(v);
    try {
      if (Array.isArray(v)) {
        return v.map((item) => walk(item, depth + 1, ancestors));
      }
      const result: Record<string, unknown> = {};
      for (const k of Object.keys(v)) {
        try {
          result[k] = SENSITIVE_KEY_PATTERN.test(k)
            ? MASK
            : walk((v as Record<string, unknown>)[k], depth + 1, ancestors);
        } catch {
          result[k] = MASK;
        }
      }
      return result;
    } catch {
      return MASK;
    } finally {
      ancestors.delete(v);
    }
  };

  const value = (v: unknown): unknown => walk(v, 0, new WeakSet());

  return { text, value };
}

function parseEnvValue(raw: string): string {
  const v = raw.trim();
  const quote = v[0];
  if (quote === '"' || quote === "'") {
    const end = v.indexOf(quote, 1);
    return end === -1 ? v.slice(1) : v.slice(1, end);
  }
  return v.replace(/\s+#.*$/, '').trim();
}

export function loadKnownSecrets(envFiles: string[]): string[] {
  const found: string[] = [];
  for (const file of envFiles) {
    let content: string;
    try {
      content = readFileSync(file, 'utf8');
    } catch (err) {
      // Only a missing file is skippable; an unreadable one would silently weaken redaction.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    for (const line of content.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=(.*)$/.exec(line);
      if (!m || !SENSITIVE_KEY_PATTERN.test(m[1] ?? '')) continue;
      const val = parseEnvValue(m[2] ?? '');
      if (val) found.push(val);
    }
  }
  return found;
}
