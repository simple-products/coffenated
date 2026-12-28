import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { projectDir } from './hubDir.js';
import type { ClaudeRunner } from './claude/runner.js';
import type { RoleDefinition } from './roles.js';
import type { TraceStore } from './store/traceStore.js';
import { isUnderWorktrees, samePath } from './workers/paths.js';
import { countedTokens, type AgentCallResult, type HubConfig, type RunBudget, type RunType } from './types.js';

export interface SendInput {
  runId: string;
  runType: RunType;
  from: string;
  to: string;
  prompt: string;
  parentMessageId: string | null;
  /** Agent working directory: the observed clone (default) or a directory under `<dataDir>/worktrees/`. */
  cwd?: string;
  /** Replaces the run type's budget (the AI supervisor's own token budget and time limit). */
  budget?: RunBudget;
}

export interface AgentReply {
  requestMessageId: string;
  replyMessageId: string;
  invocationId: string;
  result: AgentCallResult;
}

export class HubPausedError extends Error {
  /** Epoch milliseconds. */
  readonly resumeAt: number;
  constructor(resumeAt: number) {
    super(`Hub paused for usage limit until ${new Date(resumeAt).toISOString()}`);
    this.name = 'HubPausedError';
    this.resumeAt = resumeAt;
  }
}

export class RunBudgetExceededError extends Error {
  constructor(runId: string, used: number, max: number) {
    super(`Run ${runId} token budget spent (${used}/${max})`);
    this.name = 'RunBudgetExceededError';
  }
}

export interface Orchestrator {
  send(input: SendInput): Promise<AgentReply>;
}

export interface OrchestratorDeps {
  config: HubConfig;
  store: TraceStore;
  runner: ClaudeRunner;
  roles: Map<string, RoleDefinition>;
  now?: () => number;
}

/** hub_state key holding the epoch-ms time a usage-limit pause ends. */
export const PAUSE_KEY = 'paused_until';
const DEFAULT_PAUSE_MS = 5 * 60 * 60 * 1000;

function buildSystemPrompt(config: HubConfig, role: RoleDefinition): string {
  const sections = config.contextFiles.map((rel) => {
    const abs = path.join(config.observedRepoPath, rel);
    let content: string;
    try {
      content = readFileSync(abs, 'utf8');
    } catch (err) {
      throw new Error(`Cannot read context file ${rel} (${abs}): ${(err as Error).message}`);
    }
    return `## Project context: ${rel}\n\n${content}`;
  });
  // Conventions the onboarding proposed (and the owner approved) for this project: kept in the hub, not the repo.
  const conventions = config.conventionsFile ?? path.join(projectDir(config.projectId), 'conventions.md');
  if (existsSync(conventions)) sections.push(`## Project conventions\n\n${readFileSync(conventions, 'utf8')}`);
  const commands = commandsSection(role);
  return [role.prompt, ...(commands ? [commands] : []), ...sections].join('\n\n');
}

/**
 * The shell commands a role may run (its Bash(...) allow rules), so the agent does not take one denied command for
 * "the shell is blocked" and skip the checks it is allowed to run. Null for roles without Bash rules.
 */
export function commandsSection(role: Pick<RoleDefinition, 'allowedTools'>): string | null {
  const cmds = role.allowedTools
    .map((t) => /^Bash\((.+?)(?::\*)?\)$/.exec(t)?.[1])
    .filter((c): c is string => c !== undefined);
  if (cmds.length === 0) return null;
  return [
    '## Commands you can run',
    '',
    'Only commands that start with one of these are allowed. Anything else is denied without asking:',
    '',
    ...cmds.map((c) => `- \`${c}\``),
    '',
    'Run one command per call, with no `;`, `&&`, `||` or pipes, or the whole call is denied. Use Read, Glob and Grep',
    'instead of `ls`, `cat` or `find`. One denied command does not mean the shell is blocked: still run the checks',
    'above. If the check you need is not on the list, say so in your summary.',
  ].join('\n');
}

function writePromptFile(dataDir: string, invocationId: string, text: string): string {
  const dir = path.join(dataDir, 'prompts');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${invocationId}.md`);
  writeFileSync(file, text, 'utf8');
  return file;
}

function resumeTimeFor(result: AgentCallResult, now: number): number {
  const candidates = result.planUsage.filter((s) => s.status === 'rejected').map((s) => s.resetsAt * 1000);
  if (result.limitResetsAt !== null) candidates.push(result.limitResetsAt * 1000);
  const resume = Math.max(0, ...candidates.filter(Number.isFinite));
  // Fails closed: a missing, zero or already-past reset time still pauses for the default window.
  return resume > now ? resume : now + DEFAULT_PAUSE_MS;
}

function errorResult(message: string): AgentCallResult {
  return {
    status: 'error', text: '', toolCalls: [],
    usage: { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 },
    costUsd: null, durationMs: 0, numTurns: 0, sessionId: null, model: null,
    planUsage: [], limitResetsAt: null, init: null, parseErrors: 0, stderr: message,
  };
}

interface Ctx extends Omit<OrchestratorDeps, 'now'> {
  clock: () => number;
}

/** Fails closed: an unparseable stored value is replaced by a fresh 5 h pause. */
function assertNotPaused({ store, clock }: Ctx): void {
  const stored = store.getState(PAUSE_KEY);
  if (stored === null) return;
  let pausedUntil = Number(stored);
  if (!Number.isFinite(pausedUntil)) {
    pausedUntil = clock() + DEFAULT_PAUSE_MS;
    store.setState(PAUSE_KEY, String(pausedUntil));
  }
  if (pausedUntil > clock()) throw new HubPausedError(pausedUntil);
}

/**
 * The agent cwd. Read-only roles: the observed clone (default) or a dir strictly under `<dataDir>/worktrees/`.
 * Editing roles: a dir under `<dataDir>/worktrees/` is REQUIRED. Anything else throws.
 */
function agentCwd(config: HubConfig, role: RoleDefinition, cwd: string | undefined): string {
  if (role.canEdit) {
    if (cwd !== undefined && isUnderWorktrees(config, cwd)) return cwd;
    throw new Error(`Editing role ${role.name} needs a cwd under ${config.dataDir}/worktrees/ (got ${cwd ?? 'none'})`);
  }
  if (cwd === undefined) return config.observedRepoPath;
  if (samePath(cwd, config.observedRepoPath) || isUnderWorktrees(config, cwd)) return cwd;
  throw new Error(`Agent cwd ${cwd} is neither the observed clone nor under ${config.dataDir}/worktrees/`);
}

function runAgent(ctx: Ctx, input: SendInput, role: RoleDefinition, invocationId: string,
  systemPrompt: string, used: number): Promise<AgentCallResult> {
  const { config } = ctx;
  const budget = input.budget ?? config.budgets[input.runType];
  return Promise.resolve().then(() => ctx.runner.run({
    claudeBin: config.claudeBin,
    cwd: agentCwd(config, role, input.cwd),
    // Claude Code's Bash sandbox is macOS/Linux-only: with config `sandbox: none` (Windows) editing roles keep
    // their deny rules but run Bash unsandboxed, instead of every call failing on failIfUnavailable.
    ...(role.canEdit && config.sandbox === 'none' ? { editing: true } : { sandbox: role.canEdit }),
    prompt: input.prompt,
    systemPromptFile: writePromptFile(config.dataDir, invocationId, systemPrompt),
    tools: role.tools,
    allowedTools: role.allowedTools,
    maxTurns: role.maxTurns,
    ...(role.model ? { model: role.model } : {}),
    tokenBudget: Math.min(budget.maxTokensPerAgent, budget.maxTokensPerRun - used),
    timeoutMs: budget.timeoutMs,
  }));
}

function record(ctx: Ctx, input: SendInput, invocationId: string, requestMessageId: string,
  result: AgentCallResult): string {
  const replyMessageId = ctx.store.addMessage({
    runId: input.runId, fromAgent: input.to, toAgent: input.from,
    body: result.text || `[${result.status}] ${result.stderr}`, parentId: requestMessageId,
  });
  ctx.store.finishInvocation(invocationId, result, replyMessageId);
  return replyMessageId;
}

async function execute(ctx: Ctx, input: SendInput, role: RoleDefinition, requestMessageId: string,
  invocationId: string, systemPrompt: string, used: number): Promise<AgentReply> {
  const result = await runAgent(ctx, input, role, invocationId, systemPrompt, used);
  const replyMessageId = record(ctx, input, invocationId, requestMessageId, result);
  if (result.status === 'usage_limited') {
    ctx.store.setState(PAUSE_KEY, String(resumeTimeFor(result, ctx.clock())));
  }
  return { requestMessageId, replyMessageId, invocationId, result };
}

/** Best-effort: never masks the original error. */
function recordFailure(ctx: Ctx, input: SendInput, invocationId: string, requestMessageId: string, err: unknown): void {
  try {
    record(ctx, input, invocationId, requestMessageId, errorResult(err instanceof Error ? err.message : String(err)));
  } catch {
    // recording failed too; the original error is what matters
  }
}

async function send(ctx: Ctx, input: SendInput): Promise<AgentReply> {
  const { config, store } = ctx;
  const role = ctx.roles.get(input.to);
  if (!role) throw new Error(`Unknown role: ${input.to}`);
  agentCwd(config, role, input.cwd);
  assertNotPaused(ctx);
  const budget = input.budget ?? config.budgets[input.runType];
  const used = countedTokens(store.runTokens(input.runId));
  if (used >= budget.maxTokensPerRun) {
    throw new RunBudgetExceededError(input.runId, used, budget.maxTokensPerRun);
  }
  const systemPrompt = buildSystemPrompt(config, role);
  const requestMessageId = store.addMessage({
    runId: input.runId, fromAgent: input.from, toAgent: input.to,
    body: input.prompt, parentId: input.parentMessageId,
  });
  const invocationId = store.createInvocation({
    runId: input.runId, role: role.name, requestMessageId, systemPrompt,
  });
  try {
    return await execute(ctx, input, role, requestMessageId, invocationId, systemPrompt, used);
  } catch (err) {
    recordFailure(ctx, input, invocationId, requestMessageId, err);
    throw err;
  }
}

export function createOrchestrator(deps: OrchestratorDeps): Orchestrator {
  const ctx: Ctx = { config: deps.config, store: deps.store, runner: deps.runner, roles: deps.roles, clock: deps.now ?? Date.now };
  return { send: (input) => send(ctx, input) };
}
