import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Same key test the redactor uses for env files. */
const SENSITIVE_KEY_RE = /password|secret|token|key|credential|auth|bearer|cookie/i;

/**
 * Values that only stand in for a secret: `change-me…`, `<your-secret>`, `your_password_here`, `${VAR:-}`,
 * `placeholder`, `example`, `xxxxxxxx`. A local `.env` copied from a template keeps these, and they show up in
 * templates and docs, so they must not block a commit. Anything else (random keys, real passwords) still counts.
 */
const PLACEHOLDER_RES: readonly RegExp[] = [
  /change[-_ ]?me/i,
  /replace[-_ ]?(me|this|with)/i,
  /placeholder/i,
  /(^|[^a-z])example([^a-z]|$)/i,
  /(^|[^a-z])dummy([^a-z]|$)/i,
  /^your[-_ ]/i,
  /[-_ ]here$/i,
  /^<[^<>]*>$/,
  /^\$\{[^}]*\}$/,
  /^(x+|\*+|\.+)$/i,
];

export function isPlaceholderSecret(value: string): boolean {
  return PLACEHOLDER_RES.some((re) => re.test(value.trim()));
}

const COMPOSE_FILE_RE = /^(docker-)?compose([.-][\w.-]+)?\.ya?ml$/;
/** `KEY: value` (map form) or `- KEY=value` (list form) in a compose `environment:` / `args:` block. */
const COMPOSE_ENTRY_RE = /^\s*(?:-\s*)?["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?\s*[:=]\s*(.+?)\s*$/;

function unquote(raw: string): string {
  const v = raw.replace(/\s+#.*$/, '').trim();
  const q = v[0];
  if ((q === '"' || q === "'") && v.endsWith(q) && v.length >= 2) return v.slice(1, -1);
  return v;
}

/**
 * Dev-default secrets committed in the observed repo's root compose files (e.g. `DB_PASSWORD: <dev default>`).
 * They are already public in the repo, so quoting them in docs or templates is not a leak.
 */
export function composeDefaults(root: string): string[] {
  let names: string[];
  try {
    names = readdirSync(root).filter((n) => COMPOSE_FILE_RE.test(n));
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const name of names) {
    let text: string;
    try {
      text = readFileSync(path.join(root, name), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const m = COMPOSE_ENTRY_RE.exec(line);
      if (!m || !SENSITIVE_KEY_RE.test(m[1] ?? '')) continue;
      const val = unquote(m[2] ?? '');
      if (val && !val.startsWith('${')) found.push(val);
    }
  }
  return found;
}
