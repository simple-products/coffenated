import { hubGitArgs } from '../exec.js';
import type { Card } from '../approvals/cardStore.js';
import { dependencySatisfied, NOTHING_TO_CHANGE } from '../approvals/cardDeps.js';
import type { OpsReads } from '../store/opsReads.js';
import { defaultExec, type ExecFileFn } from './releases.js';

/**
 * What a finished (or running) card produced, for its Result panel: the agent's own summary, the commits and files on
 * its branch with their diffs, where the work is now (branch, hub/integration, main), links to the repo host, and the
 * run whose full log the Agents tab shows. Read-only git on the project's observed clone; never fetches.
 */

export interface ResultFile {
  path: string;
  /** git's letter: A added, M modified, D deleted, R renamed. */
  status: string;
  added: number | null;
  removed: number | null;
  /** Unified diff of this file; null when it was cut to stay under PATCH_LIMIT (see `truncated`). */
  patch: string | null;
}

export interface CardResult {
  id: string;
  title: string;
  status: Card['status'];
  /** The run with the full step-by-step log (#ops/<runId>); null before the card started. */
  runId: string | null;
  /** The worker agent's own closing summary, or null when it has not replied yet. */
  summary: string | null;
  /** The hub's one-line result (checks, size, integrated or why not). */
  result: string | null;
  branch: string | null;
  /** Where the work is: only on its branch, merged into hub/integration, or already on main. Null when git cannot say. */
  stage: 'branch' | 'integration' | 'main' | null;
  commits: { sha: string; subject: string }[];
  files: ResultFile[];
  /** Some patches were left out to keep the answer small; the links show them in full. */
  truncated: boolean;
  /** Why there is no diff (branch not fetched yet, no branch), else null. */
  gitNote: string | null;
  links: { branch: string | null; compare: string | null; integration: string | null };
  /** What the owner should do now, in one sentence. */
  next: string;
}

export interface CardResultDeps {
  ops: Pick<OpsReads, 'lastMessage'>;
  /** The project's observed clone and its main branch. */
  repo: string;
  mainBranch: string;
  /** The project's repo URL (links only for https GitHub/GitLab-style hosts). */
  repoUrl: string | null;
  exec?: ExecFileFn;
  redact?: (s: string) => string;
}

/** Total diff text returned; files past it come without a patch. */
export const PATCH_LIMIT = 200_000;
const MAX_COMMITS = 50;
const INTEGRATION = 'hub/integration';

/** `https://host/owner/repo` (no credentials, no .git) for https remotes; null otherwise. */
export function webBase(repoUrl: string | null): string | null {
  if (!repoUrl) return null;
  let u: URL;
  try {
    u = new URL(repoUrl);
  } catch {
    const ssh = /^git@([^:]+):(.+?)(\.git)?$/.exec(repoUrl);
    return ssh ? `https://${ssh[1]}/${ssh[2]}` : null;
  }
  if (u.protocol !== 'https:') return null;
  return `https://${u.host}${u.pathname.replace(/\.git$/, '').replace(/\/$/, '')}`;
}

/** The owner's next step for a card, from its status and where its work is. */
export function nextStep(card: Pick<Card, 'status' | 'result' | 'runner' | 'kind'>, stage: CardResult['stage'] = null): string {
  switch (card.status) {
    case 'open': return 'Approve to start the work, or reject it.';
    case 'queued': return 'Nothing yet. It comes to you for a decision when a slot frees up.';
    case 'approved':
      return card.runner === 'claude'
        ? 'Open a Claude Code session in this project. It picks the task up at the start of its next turn.'
        : 'Nothing. It starts when a worker is free (this PC or a node).';
    case 'running': return 'Nothing. A worker is on it; open the live log to watch.';
    case 'rejected':
    case 'obsolete': return 'Nothing.';
    case 'failed':
      return 'Read why it failed below, then use Request changes to have it redone, or reject the idea.';
    case 'done': {
      if (card.kind === 'release') return 'Nothing. The release branch and tag are pushed.';
      if (card.runner === 'claude') return 'Nothing. The Claude session finished it.';
      if (NOTHING_TO_CHANGE.test(card.result ?? '')) return 'Nothing. The worker checked and no file needed changing; its summary says what it found.';
      if (!dependencySatisfied(card)) return 'It did not reach hub/integration. Read why below, then request changes or merge the branch by hand.';
      if (stage === 'main') return 'Nothing. It is on main.';
      return 'Look over the result below. If you like it, merge hub/integration into main (on GitHub, or approve the next release). If not, use Request changes.';
    }
    default: return 'Nothing.';
  }
}

async function git(exec: ExecFileFn, repo: string, args: string[]): Promise<string> {
  return (await exec('git', hubGitArgs(args), { cwd: repo })).stdout;
}

async function resolve(exec: ExecFileFn, repo: string, names: string[]): Promise<string | null> {
  for (const n of names) {
    try {
      return (await git(exec, repo, ['rev-parse', '--verify', '--quiet', `${n}^{commit}`])).trim() || null;
    } catch { /* try the next name */ }
  }
  return null;
}

async function isAncestor(exec: ExecFileFn, repo: string, a: string, b: string | null): Promise<boolean> {
  if (!b) return false;
  try {
    await git(exec, repo, ['merge-base', '--is-ancestor', a, b]);
    return true;
  } catch {
    return false;
  }
}

/**
 * The card's own commits: its branch's first-parent chain from the tip back to where it was cut, which is a commit on
 * hub/integration's first-parent chain (each card branch starts from its tip) or on main.
 */
async function cardBase(exec: ExecFileFn, repo: string, tip: string, integration: string | null, main: string | null): Promise<string | null> {
  const chain = (await git(exec, repo, ['rev-list', '--first-parent', `--max-count=${MAX_COMMITS + 1}`, tip])).split('\n').filter(Boolean);
  const stops = new Set<string>();
  if (integration) {
    for (const s of (await git(exec, repo, ['rev-list', '--first-parent', '--max-count=2000', integration])).split('\n')) if (s) stops.add(s);
  }
  for (const sha of chain.slice(1)) {
    if (stops.has(sha) || (main && await isAncestor(exec, repo, sha, main))) return sha;
  }
  return main ? (await git(exec, repo, ['merge-base', tip, main])).trim() || null : null;
}

function splitPatch(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of raw.split(/^(?=diff --git )/m)) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(part);
    if (m) out.set(m[2] as string, part);
  }
  return out;
}

/** Added and removed lines of one file's patch (null, null for a binary file). */
function lineCounts(patch: string): [number | null, number | null] {
  if (/^Binary files /m.test(patch)) return [null, null];
  let added = 0;
  let removed = 0;
  let body = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) body = true;
    else if (body && line.startsWith('+')) added += 1;
    else if (body && line.startsWith('-')) removed += 1;
  }
  return [added, removed];
}

export async function buildCardResult(card: Card, d: CardResultDeps): Promise<CardResult> {
  const exec = d.exec ?? defaultExec;
  const redact = d.redact ?? ((s: string) => s);
  const last = card.runId ? d.ops.lastMessage(card.runId) : null;
  const summary = last && last.from !== 'reporter' ? redact(last.body) : null;
  const web = webBase(d.repoUrl);
  const enc = (b: string): string => b.split('/').map(encodeURIComponent).join('/');
  const base: CardResult = {
    id: card.id, title: card.title, status: card.status, runId: card.runId, summary, result: card.result, branch: card.branch,
    stage: null, commits: [], files: [], truncated: false, gitNote: null,
    links: {
      branch: web && card.branch ? `${web}/tree/${enc(card.branch)}` : null,
      compare: web && card.branch ? `${web}/compare/${enc(d.mainBranch)}...${enc(card.branch)}` : null,
      integration: web ? `${web}/compare/${enc(d.mainBranch)}...${enc(INTEGRATION)}` : null,
    },
    next: nextStep(card),
  };
  if (NOTHING_TO_CHANGE.test(card.result ?? '')) return { ...base, gitNote: 'No files changed.' };
  if (!card.branch) return { ...base, gitNote: card.status === 'done' || card.status === 'failed' ? 'This card left no branch.' : null };
  try {
    const tip = await resolve(exec, d.repo, [`refs/heads/${card.branch}`, `refs/remotes/origin/${card.branch}`]);
    if (!tip) return { ...base, gitNote: 'Its branch is not in this machine\'s copy yet (a node pushed it). The links open it on the repo host.' };
    const integration = await resolve(exec, d.repo, [`refs/remotes/origin/${INTEGRATION}`, `refs/heads/${INTEGRATION}`]);
    const main = await resolve(exec, d.repo, [`refs/remotes/origin/${d.mainBranch}`, `refs/heads/${d.mainBranch}`]);
    const stage = await isAncestor(exec, d.repo, tip, main) ? 'main' : await isAncestor(exec, d.repo, tip, integration) ? 'integration' : 'branch';
    const from = await cardBase(exec, d.repo, tip, integration, main);
    if (!from) return { ...base, stage, next: nextStep(card, stage), gitNote: 'Could not find where this branch started.' };
    const range = `${from}..${tip}`;
    const commits = (await git(exec, d.repo, ['log', '--format=%H%x09%s', `--max-count=${MAX_COMMITS}`, range]))
      .split('\n').filter(Boolean).map((l) => {
        const [sha, ...rest] = l.split('\t');
        return { sha: sha as string, subject: redact(rest.join('\t')) };
      });
    const statuses = new Map<string, string>();
    for (const l of (await git(exec, d.repo, ['diff', '--name-status', '-M', range])).split('\n').filter(Boolean)) {
      const cols = l.split('\t');
      statuses.set(cols[cols.length - 1] as string, (cols[0] as string).charAt(0));
    }
    const patches = splitPatch(redact(await git(exec, d.repo, ['diff', '-M', '--no-color', range])));
    let budget = PATCH_LIMIT;
    let truncated = false;
    const files: ResultFile[] = [...statuses].map(([path, status]) => {
      const p = patches.get(path) ?? null;
      const fits = p !== null && p.length <= budget;
      if (fits) budget -= (p as string).length;
      else if (p !== null) truncated = true;
      const [added, removed] = p === null ? [null, null] : lineCounts(p);
      return { path, status, added, removed, patch: fits ? p : null };
    });
    return { ...base, stage, commits, files, truncated, next: nextStep(card, stage) };
  } catch {
    return { ...base, gitNote: 'git could not read this branch right now.' };
  }
}
