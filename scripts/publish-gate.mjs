// Publish gate: fails when the tracked tree holds something that must not be in a public repository.
// Run by CI and by hand before every push: `node scripts/publish-gate.mjs`.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);

// Patterns of things that should never be committed: credentials, personal paths, private hosts.
const RULES = [
  ['telegram bot token', /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['aws access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['github token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['anthropic key', /\bsk-ant-[A-Za-z0-9_-]{20,}\b/],
  ['home path', /\/Users\/[a-z][a-z0-9._-]*\//i],
  ['private git host', /ssh\.dev\.azure\.com|dev\.azure\.com\/[a-z]/i],
  // git@host is an ssh remote (git@github.com:owner/repo), not an address.
  ['email address', /(?<![A-Za-z0-9._%+-])(?!git@)[A-Za-z0-9._%+-]+@(?!users\.noreply\.github\.com|example\.|development-hub\.invalid)[A-Za-z0-9.-]+\.(com|net|org|io|vn|jp)\b/],
];
// Extra words the owner keeps out of the tree, one regular expression per line in an untracked local file.
let extra = [];
try {
  extra = readFileSync(new URL('./publish-gate.local', import.meta.url), 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#'))
    .map((l) => [`local rule ${l}`, new RegExp(l, 'i')]);
} catch { /* no local rules */ }

// Test fixtures hold fake credentials, example paths and addresses on purpose; only the owner's own words apply there.
const FIXTURE_OK = new Set(['telegram bot token', 'private key', 'aws access key', 'github token', 'anthropic key', 'home path', 'private git host', 'email address']);
const SELF = 'scripts/publish-gate.mjs';
const BINARY = /\.(png|jpg|jpeg|gif|ico|woff2?|pdf)$/i;
const hits = [];
for (const f of files) {
  if (f === SELF || BINARY.test(f)) continue;
  if (/(^|\/)\.env$/.test(f)) hits.push(`${f}: a .env file is tracked`);
  const text = readFileSync(f, 'utf8');
  text.split('\n').forEach((line, i) => {
    for (const [name, re] of [...RULES, ...extra]) {
      if (f.startsWith('tests/') && FIXTURE_OK.has(name)) continue;
      if (re.test(line)) hits.push(`${f}:${i + 1}: ${name}`);
    }
  });
}
if (hits.length > 0) {
  console.error(`publish gate: ${hits.length} finding(s)\n${hits.join('\n')}`);
  process.exit(1);
}
console.log(`publish gate: ${files.length} files clean`);
