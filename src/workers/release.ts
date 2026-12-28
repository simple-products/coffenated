import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Card } from '../approvals/cardStore.js';
import { assertNotShuttingDown, commandEnv, hubGitArgs, isShuttingDown, type ExecResult } from '../exec.js';
import { createRedactor } from '../redact.js';
import { analyzeRelease } from '../release/analyze.js';
import { insertSection, renderSection } from '../release/changelog.js';
import type { ParsedCommit } from '../release/conventional.js';
import { compareVersions, parseTag } from '../release/semver.js';
import { assertObservedClone } from '../reporter/observed.js';
import {
  agentProblem, askAgent, cleanup, commit, current, fail, HUB_IDENTITY, knownSecrets, message, type Ctx,
} from './cardRun.js';
import { assertGitFileIntact, worktreeProblem, type Worktree } from './integrity.js';
import { pushHubBranch, pushReleaseTag, type PushResult } from './push.js';
import { createWorktree, runCmd, worktreeGit } from './worktree.js';

/** The only paths a release run may change in its worktree: the hub's changelog and the agent's notes. */
export const RELEASE_FILES = (version: string): string[] => ['CHANGELOG.md', `docs/releases/v${version}.md`];

const GIT_TIMEOUT_MS = 120_000;

/** What the run releases, settled by the re-check before any worktree exists. */
interface Plan {
  version: string;
  /** `v<version>`. */
  tag: string;
  /** Full sha the tag will point at. */
  target: string;
  /** Newest release tag reachable from the target (the changelog's previous tag). */
  lastTag: string | null;
  /** Commits lastTag..target. */
  commits: ParsedCommit[];
}

const sha7 = (sha: string): string => sha.slice(0, 7);
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const isRegularFile = (f: string): boolean => existsSync(f) && lstatSync(f).isFile();
const mainRef = (ctx: Ctx): string => `origin/${ctx.deps.config.observedBranch}`;

export function buildReleasePrompt(card: Card, section: string, commits: ParsedCommit[]): string {
  if (!card.release) throw new Error(`card ${card.id} is not a release card`);
  const { version } = card.release;
  return [
    `Approved release card ${card.id} · release v${version}`,
    '',
    `Write the release notes to exactly this file: ${RELEASE_FILES(version)[1] ?? ''}`,
    'It must use these headings, in this order, starting with the title line:',
    `# Release v${version}`,
    '## Highlights',
    '## Changes by module',
    '',
    'Rules: only describe commits listed here; never invent changes. Change no other file (the hub already',
    "wrote CHANGELOG.md; leave it as it is). Don't commit, push or tag; the hub does.",
    '',
    `Commits in this release (${String(commits.length)}):`,
    ...commits.map((c) => `- ${sha7(c.sha)} ${c.subject}`),
    '',
    'Changelog section the hub wrote:',
    section.trimEnd(),
    '',
    'End with a short plain-text summary of what you wrote.',
  ].join('\n');
}

/** A git command in the marker-checked observed clone, returning the raw result (for exit-code checks). */
function observedGit(ctx: Ctx, args: string[]): Promise<ExecResult> {
  const { config, exec } = ctx.deps;
  assertObservedClone(config);
  return exec('git', hubGitArgs(args), { cwd: config.observedRepoPath, timeoutMs: GIT_TIMEOUT_MS, env: commandEnv('git') });
}

/** Delete a local `<tag>` in the observed clone if there is one (only called when origin lacks it). */
async function dropLocalTag(ctx: Ctx, tag: string): Promise<boolean> {
  const r = await observedGit(ctx, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]);
  if (r.code !== 0) return false;
  await runCmd(ctx.deps.exec, 'git', ['tag', '-d', tag], ctx.deps.config.observedRepoPath);
  return true;
}

/** `git ls-remote` output naming exactly `refs/tags/<tag>` (or its peeled `^{}` line). */
function remoteHasTag(out: string, tag: string): boolean {
  const ref = `refs/tags/${tag}`;
  return out.split('\n').some((line) => {
    const name = line.split('\t')[1]?.trim();
    return name === ref || name === `${ref}^{}`;
  });
}

/**
 * Step 1, before any worktree exists: the tag is not on origin, no equal or newer release tag is on main,
 * and the target is still on main. Returns the plan, or why the card fails.
 */
async function precheck(ctx: Ctx, rel: { version: string; target: string }): Promise<Plan | string> {
  const { config, exec } = ctx.deps;
  const repo = config.observedRepoPath;
  const tag = `v${rel.version}`;
  const want = parseTag(tag);
  if (!want) return `invalid release version ${rel.version}`;
  assertObservedClone(config);
  const remote = await runCmd(exec, 'git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`], repo);
  if (remoteHasTag(remote, tag)) return `superseded: tag ${tag} already on origin`;
  // Not on origin, so a local one is a leftover of an earlier run (a crash between tag and push).
  await dropLocalTag(ctx, tag);
  const onMain = await analyzeRelease(repo, exec, mainRef(ctx));
  const last = onMain.lastTag ? parseTag(onMain.lastTag) : null;
  if (last && compareVersions(last, want) >= 0) return `superseded: origin already has ${onMain.lastTag ?? ''}`;
  const anc = await observedGit(ctx, ['merge-base', '--is-ancestor', rel.target, mainRef(ctx)]);
  if (anc.code === 1 && !anc.timedOut) return `target ${sha7(rel.target)} is no longer on ${mainRef(ctx)}`;
  if (anc.code !== 0 || anc.timedOut) {
    const why = anc.timedOut ? 'timed out' : `exit ${String(anc.code)}`;
    return `git merge-base failed (${why}): ${anc.stderr.slice(-500)}`.trim();
  }
  const atTarget = await analyzeRelease(repo, exec, rel.target);
  if (atTarget.commits.length === 0) return `nothing to release: no commits since ${atTarget.lastTag ?? 'the start'}`;
  return { version: rel.version, tag, target: rel.target, lastTag: atTarget.lastTag, commits: atTarget.commits };
}

/** Step 3: the hub writes the changelog section; returns the section and the file's sha256, or why it can't. */
function writeChangelog(ctx: Ctx, wt: Worktree, plan: Plan): { section: string; hash: string } | string {
  const file = path.join(wt.dir, 'CHANGELOG.md');
  if (existsSync(file) && !lstatSync(file).isFile()) return 'CHANGELOG.md is not a regular file';
  const old = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const date = new Date(ctx.deps.now()).toISOString().slice(0, 10);
  const section = renderSection({ version: plan.version, date, previousTag: plan.lastTag, commits: plan.commits });
  writeFileSync(file, insertSection(old, section));
  return { section, hash: sha256(readFileSync(file)) };
}

/** `git status --porcelain -z` paths, both sides of a rename/copy included. */
function porcelainPaths(out: string): string[] {
  const entries = out.split('\0').filter((e) => e.length > 0);
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i] as string;
    paths.push(e.slice(3));
    if (e[0] === 'R' || e[0] === 'C') paths.push(entries[(i += 1)] ?? '');
  }
  return paths;
}

/** Step 5: only RELEASE_FILES changed, the notes start with the title, CHANGELOG.md is as the hub wrote it. */
async function verifyAgentOutput(ctx: Ctx, wt: Worktree, plan: Plan, changelogHash: string): Promise<string | null> {
  const allowed = RELEASE_FILES(plan.version);
  const status = await worktreeGit(ctx.deps.exec, wt, ['status', '--porcelain', '-z', '--untracked-files=all']);
  const extra = porcelainPaths(status).filter((p) => !allowed.includes(p));
  if (extra.length > 0) return `release run changed unexpected files: ${extra.join(', ')}`;
  const notesRel = allowed[1] as string;
  const notes = path.join(wt.dir, notesRel);
  if (!isRegularFile(notes)) return `release notes ${notesRel} are missing`;
  const title = `# Release v${plan.version}`;
  if (readFileSync(notes, 'utf8').split('\n')[0]?.trimEnd() !== title) {
    return `release notes ${notesRel} must start with "${title}"`;
  }
  const changelog = path.join(wt.dir, 'CHANGELOG.md');
  if (!isRegularFile(changelog) || sha256(readFileSync(changelog)) !== changelogHash) {
    return 'CHANGELOG.md was modified by the agent';
  }
  return null;
}

/** Step 8: annotated tag `v<version>` on the target, its message the committed notes after redaction. */
async function createTag(ctx: Ctx, wt: Worktree, plan: Plan): Promise<void> {
  const { config, exec } = ctx.deps;
  const notes = await worktreeGit(exec, wt, ['show', `HEAD:${RELEASE_FILES(plan.version)[1] ?? ''}`]);
  const file = path.join(config.dataDir, `release-notes-${ctx.card.id}.md`);
  writeFileSync(file, createRedactor(knownSecrets(config)).text(notes), { mode: 0o600 });
  try {
    await dropLocalTag(ctx, plan.tag);
    const args = ['-c', 'tag.gpgSign=false', 'tag', '-a', '--cleanup=verbatim', plan.tag, '-F', file, plan.target];
    await runCmd(exec, 'git', args, config.observedRepoPath, { env: HUB_IDENTITY });
  } finally {
    rmSync(file, { force: true });
  }
}

/** Step 6b: the commit holds exactly RELEASE_FILES (an agent `.gitignore` could hide the notes from `add -A`). */
async function committedProblem(ctx: Ctx, wt: Worktree, plan: Plan): Promise<string | null> {
  const out = await worktreeGit(ctx.deps.exec, wt, ['diff', '--name-only', '-z', 'HEAD~1', 'HEAD']);
  const got = [...new Set(out.split('\0').filter((p) => p.length > 0))].sort();
  const want = [...RELEASE_FILES(plan.version)].sort();
  if (got.length === want.length && got.every((p, i) => p === want[i])) return null;
  return `release notes not committed (ignored?): ${got.join(', ') || '(none)'}`;
}

/**
 * Steps 8–10 after the branch push: tag, push the tag. Every failure here (stop, tag error, tag push) fails the
 * card with `branch <b> pushed; …`, drops any local tag and leaves no temp notes file (createTag removes it).
 */
async function tagAfterPush(ctx: Ctx, wt: Worktree, plan: Plan): Promise<Card | null> {
  const { config, exec } = ctx.deps;
  const pushed = `branch ${wt.branch} pushed; `;
  if (isShuttingDown()) return fail(ctx, `${pushed}interrupted: hub stopped before the tag push`);
  try {
    await createTag(ctx, wt, plan);
  } catch (err) {
    await dropLocalTag(ctx, plan.tag).catch(() => undefined);
    return fail(ctx, `${pushed}tag failed: ${message(err)}`);
  }
  let tagged: PushResult;
  try {
    tagged = await pushReleaseTag(config, exec, plan.tag);
  } catch (err) {
    tagged = { ok: false, error: message(err) };
  }
  if (!tagged.ok) {
    await runCmd(exec, 'git', ['tag', '-d', plan.tag], config.observedRepoPath).catch(() => undefined);
    return fail(ctx, `${pushed}tag push failed: ${tagged.error}`);
  }
  return null;
}

/** Steps 7–10: push the branch, tag, push the tag; done (worktree removed) or failed (worktree kept). */
async function tagAndPush(ctx: Ctx, wt: Worktree, plan: Plan): Promise<Card> {
  const { config, exec } = ctx.deps;
  assertNotShuttingDown();
  assertGitFileIntact(wt);
  const pushed = await pushHubBranch(config, exec, wt.dir, wt.branch, wt.gitDir);
  if (!pushed.ok) return fail(ctx, `push failed: ${pushed.error}`);
  const failed = await tagAfterPush(ctx, wt, plan);
  if (failed) return failed;
  const result = `tag ${plan.tag} → ${sha7(plan.target)} · branch ${wt.branch} · ${String(plan.commits.length)} commits`;
  ctx.deps.cards.finish(ctx.card.id, 'done', result);
  ctx.deps.store.finishRun(ctx.runId, 'ok', result);
  await cleanup(ctx);
  return current(ctx);
}

/**
 * A release card's run, inside the run runLocked created after the sync: re-check, worktree, changelog, notes
 * by the release-manager, checks on what changed, commit, branch push, tag, tag push. No checks run (only
 * CHANGELOG.md and the notes can change). Pause, stop and tamper errors propagate to runLocked.
 */
export async function releaseWork(ctx: Ctx): Promise<Card> {
  const { deps, card } = ctx;
  if (!card.release) return fail(ctx, 'release card without a version and target');
  const plan = await precheck(ctx, card.release);
  if (typeof plan === 'string') return fail(ctx, plan);
  // Release runs only write CHANGELOG.md and the notes file and run no checks: skip npm ci.
  const wt = await createWorktree(deps.config, deps.exec, card, { installDeps: false });
  ctx.wt = wt;
  deps.cards.markRunning(card.id, ctx.runId, wt.branch);
  const log = writeChangelog(ctx, wt, plan);
  if (typeof log === 'string') return fail(ctx, log);
  const reply = await askAgent(ctx, wt.dir, buildReleasePrompt(card, log.section, plan.commits));
  assertNotShuttingDown();
  const problem = agentProblem(reply) ?? worktreeProblem(wt) ?? (await verifyAgentOutput(ctx, wt, plan, log.hash));
  if (problem) return fail(ctx, problem);
  assertNotShuttingDown();
  const msg = `release(hub): ${plan.tag}\n\nHub-Card: ${card.id}\nRelease: ${plan.tag}\nRelease-Target: ${plan.target}`;
  const secret = await commit(ctx, wt, msg);
  if (secret) return fail(ctx, secret);
  const notCommitted = await committedProblem(ctx, wt, plan);
  if (notCommitted) return fail(ctx, notCommitted);
  return tagAndPush(ctx, wt, plan);
}
