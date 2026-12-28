import type { Bootstrapped } from '../bootstrap.js';
import type { ClaudeRunner } from '../claude/runner.js';
import { writeSettings } from '../projects/runtime.js';
import { conventionsCommand } from './feedback.js';
import { usageReport } from '../projects/usage.js';
import {
  analyseProject, approveProject, getOnboarding, isPriority, listOnboarding, OnboardError, onboardProject,
  proposalContents, registerProject, rejectProject, type OnboardDeps, type OnboardingRecord,
} from '../onboarding/onboard.js';

export interface ProjectsIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface ProjectFlags {
  id?: string | undefined;
  name?: string | undefined;
  branch?: string | undefined;
  priority?: string | undefined;
  cap?: string | undefined;
}

export const PROJECT_USAGE = 'usage: hub project add <git-url> [--id <id>] [--name <name>] [--branch main] [--priority P0|P1|P2|P3]'
  + ' | hub project list | hub project show <id> | hub project approve|reject|retry <id>'
  + ' | hub project set <id> [--priority P0-P3] [--cap <tokens per 24 h>|none] | hub project enable|disable <id> | hub project usage'
  + ' | hub project conventions <id> [learn|accept|reject]';

const fmtTokens = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const pct = (x: number): string => `${Math.round(x * 100)}%`;

function printUsage(boot: Bootstrapped, io: ProjectsIo): number {
  const u = usageReport(boot.db, new Date());
  if (u.plan.length) io.out(`subscription: ${u.plan.map((p) => `${p.window} ${pct(p.utilization)}`).join(', ')}${u.pressure ? ' · under pressure: only P0/P1 start new work' : ''}`);
  io.out('project      prio cap      24h     7d      share(7d)/fair  running approved waiting');
  for (const p of u.projects) {
    io.out([
      p.id.padEnd(12), p.priority.padEnd(4), (p.dailyTokenCap === null ? '—' : fmtTokens(p.dailyTokenCap)).padEnd(8),
      fmtTokens(p.spent24h).padEnd(7), fmtTokens(p.spent7d).padEnd(7), `${pct(p.share7d)}/${pct(p.fairShare)}`.padEnd(15),
      String(p.running).padEnd(7), String(p.approved).padEnd(8), String(p.waitingForOwner),
      p.capped ? ' · at cap' : '', p.enabled ? '' : ' · disabled',
    ].join(' '));
  }
  return 0;
}

const line = (r: OnboardingRecord): string => `${r.id} ${r.status} ${r.priority} ${r.repoUrl}${r.error ? ` · ${r.error}` : ''}`;

function deps(boot: Bootstrapped, io: ProjectsIo, runner?: ClaudeRunner): OnboardDeps {
  return {
    config: boot.config, db: boot.db, store: boot.store, exec: boot.exec, log: (l) => io.out(boot.redactor.text(l)),
    ...(runner ? { runner } : {}),
  };
}

function report(r: OnboardingRecord, io: ProjectsIo): number {
  io.out(line(r));
  if (r.summary) io.out(`summary: ${r.summary}`);
  if (r.domain) io.out(`domain: ${r.domain}`);
  if (r.stack?.length) io.out(`stack: ${r.stack.join(', ')}`);
  for (const w of r.warnings ?? []) io.out(`warning: ${w}`);
  if (r.baseline) {
    io.out(`baseline at ${r.baseline.sha.slice(0, 12)}: ${r.baseline.passing.length} passing`);
    for (const f of r.baseline.failing) io.out(`  already failing: ${f.name} · ${f.detail}`);
    for (const x of r.baseline.dropped) io.out(`  dropped (could not run): ${x.name} · ${x.why}`);
  }
  if (r.status === 'proposed') io.out(`review with: hub project show ${r.id}; then hub project approve ${r.id} (or reject)`);
  return r.status === 'failed' ? 1 : 0;
}

/** `hub project …`: onboard a repository, list, show, approve, reject or retry. */
export async function projectsCommand(
  boot: Bootstrapped, args: string[], flags: ProjectFlags, io: ProjectsIo, runner?: ClaudeRunner,
): Promise<number> {
  const [sub, ref] = args;
  const d = deps(boot, io, runner);
  try {
    if (sub === 'list') {
      const all = listOnboarding(boot.db);
      if (all.length === 0) io.out('no onboarded projects; add one with: hub project add <git-url>');
      for (const r of all) io.out(line(r));
      return 0;
    }
    if (sub === 'usage') return printUsage(boot, io);
    if (sub === 'conventions') return await conventionsCommand(boot, ref, args[2], io);
    if ((sub === 'enable' || sub === 'disable') && ref) {
      const r = boot.db.prepare('UPDATE projects SET enabled = ? WHERE id = ?').run(sub === 'enable' ? 1 : 0, ref);
      if (Number(r.changes) === 0) throw new OnboardError(`no project ${ref}`);
      io.out(sub === 'enable'
        ? `${ref}: on (a running hub serve picks it up within a minute)`
        : `${ref}: off. No scheduled reviews, worker cards or node leases (a running hub serve applies it within a minute; cards already running finish)`);
      return 0;
    }
    if (sub === 'set' && ref) {
      if (flags.priority !== undefined && !isPriority(flags.priority)) {
        io.err('--priority must be P0, P1, P2 or P3');
        return 1;
      }
      const cap = flags.cap === undefined ? undefined : flags.cap === 'none' ? null : Number(flags.cap.replace(/_/g, ''));
      if (cap !== undefined && cap !== null && (!Number.isInteger(cap) || cap < 10_000)) {
        io.err('--cap must be a whole number of tokens (at least 10000) or "none"');
        return 1;
      }
      if (flags.priority === undefined && cap === undefined) {
        io.err(PROJECT_USAGE);
        return 1;
      }
      const exists = boot.db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').get(ref);
      if (!exists) throw new OnboardError(`no project ${ref}`);
      const st = writeSettings(boot.db, ref, {
        ...(isPriority(flags.priority) ? { priority: flags.priority } : {}), ...(cap !== undefined ? { dailyTokenCap: cap } : {}),
      });
      io.out(`${ref}: priority ${st.priority}, daily cap ${st.dailyTokenCap === null ? 'none' : st.dailyTokenCap} (a running hub serve applies it within a minute)`);
      return 0;
    }
    if (sub === 'add' && ref) {
      if (flags.priority !== undefined && !isPriority(flags.priority)) {
        io.err('--priority must be P0, P1, P2 or P3');
        return 1;
      }
      return report(await onboardProject(d, {
        url: ref,
        ...(flags.id ? { id: flags.id } : {}), ...(flags.name ? { name: flags.name } : {}),
        ...(flags.branch ? { branch: flags.branch } : {}), ...(isPriority(flags.priority) ? { priority: flags.priority } : {}),
      }), io);
    }
    if (!ref || !['show', 'approve', 'reject', 'retry'].includes(sub ?? '')) {
      io.err(PROJECT_USAGE);
      return 1;
    }
    if (sub === 'show') {
      const r = getOnboarding(boot.db, ref);
      if (!r) throw new OnboardError(`no onboarding for ${ref}`);
      report(r, io);
      for (const f of proposalContents(d, ref)) io.out(`\n===== ${f.file} =====\n${f.text.trimEnd()}`);
      return 0;
    }
    if (sub === 'approve') return report(await approveProject(d, ref), io);
    if (sub === 'reject') return report(rejectProject(d, ref), io);
    // retry: a failed or rejected project is analysed again from its existing registration.
    const r = getOnboarding(boot.db, ref);
    if (!r) throw new OnboardError(`no onboarding for ${ref}`);
    registerProject(d, { url: r.repoUrl, id: r.id, name: r.name, branch: r.branch, priority: r.priority });
    return report(await analyseProject(d, ref), io);
  } catch (err) {
    if (err instanceof OnboardError) {
      io.err(err.message);
      return 1;
    }
    throw err;
  }
}
