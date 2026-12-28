import type { ProjectProfile } from './projects/profile.js';
import type { SupervisorThresholds } from './supervisor/thresholds.js';

/** `onboard`: the one-off analysis of a repository being added to the hub. `learn`: conventions from the owner's feedback. */
export type RunType = 'smoke' | 'light' | 'full' | 'worker' | 'onboard' | 'learn';

export interface RunBudget {
  maxTokensPerRun: number;
  maxTokensPerAgent: number;
  timeoutMs: number;
}

export interface HubConfig {
  /** The project whose files (`projects/<id>/`) the hub uses; default 'example'. */
  projectId: string;
  /** Absolute; the clone agents read. */
  observedRepoPath: string;
  /** Local services the supervisor probes and restarts; empty = none. */
  services: { name: string; container: string; port: number }[];
  /** Default 'main'. */
  observedBranch: string;
  /** Remote the observed clone is made from; null = `hub setup` asks for it. */
  observedRemote: string | null;
  /** Hub-worker cards run at the same time (1-4), each in its own worktree; default 1. */
  workerSlots: number;
  /** Absolute; default <hub home>/data. */
  dataDir: string;
  /** Default 'claude' (posix) / 'claude.exe' (win32). */
  claudeBin: string;
  /**
   * Containment of agent-written code (worker checks, migrations): 'seatbelt' (macOS sandbox-exec, the default)
   * or 'none' (no OS sandbox; the only working choice off macOS). Optional so test fixtures may omit it.
   */
  sandbox?: 'seatbelt' | 'none';
  /**
   * The project's packages and checks, from `projects/<id>/profile.json` (bootstrap loads it); absent = the
   * built-in frontend/backend profile.
   */
  profile?: ProjectProfile;
  /** Repo-relative files injected into every system prompt; default ['CLAUDE.md']. */
  contextFiles: string[];
  /** Absolute .env paths whose values are redacted. */
  secretEnvFiles: string[];
  budgets: Record<RunType, RunBudget>;
  /** Dashboard bind address; loopback only, default 127.0.0.1:4400. */
  dashboard: { host: string; port: number; remoteOrigin?: string | null; pushSubject?: string | undefined };
  /**
   * The worker-node API (docs/nodes.md): where hub serve listens for nodes, token-authenticated. Null (default) = off.
   * Bind it to a private network address (LAN, VPN); it is plain HTTP.
   */
  nodes?: { host: string; port: number; url?: string | undefined } | null;
  /** The project's conventions file, when not in its project directory (worker nodes). */
  conventionsFile?: string;
  /** Release proposals: minimum days since the last release or rejection. Default 7. */
  release: { minDaysBetween: number };
  /**
   * Local Postgres for worker cards that change the schema: the hub makes a throwaway database per card (as
   * `adminUser`, password HUB_PG_ADMIN_PASSWORD) owned by `role` (password HUB_SCRATCH_DB_PASSWORD, no CONNECT on
   * the app database) and generates the migration there. null = off: such cards stop and say so.
   */
  scratchDb: { host: string; port: number; adminUser: string; role: string } | null;
  /** Supervisor check thresholds (`hub supervise`); loadConfig always fills it, absent = the defaults. */
  supervisor?: SupervisorThresholds;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
}

export interface ToolCallRecord {
  toolUseId: string;
  name: string;
  input: unknown;
  output: string;
  isError: boolean;
}

export interface PlanUsageSample {
  window: 'five_hour' | 'seven_day';
  utilization: number;
  status: string;
  resetsAt: number;
}

/** A stored sample plus when it was recorded (ISO), so readers can show how stale it is. */
export interface PlanUsageReading extends PlanUsageSample {
  recordedAt: string;
}

/**
 * What the CLI reported in its system/init event. Field names deliberately avoid the
 * redactor's sensitive-key pattern (key/token/auth/...), which would mask the value.
 */
export interface InitInfo {
  tools: string[];
  plugins: string[];
  permissionMode: string | null;
  /** The CLI's `apiKeySource`; 'none' means subscription login. */
  apiSource: string | null;
  claudeCodeVersion: string | null;
  memoryPaths: boolean;
}

export type CallStatus = 'ok' | 'error' | 'max_turns' | 'over_budget' | 'timeout' | 'usage_limited';

export interface AgentCallResult {
  status: CallStatus;
  text: string;
  toolCalls: ToolCallRecord[];
  usage: TokenUsage;
  costUsd: number | null;
  durationMs: number;
  numTurns: number;
  sessionId: string | null;
  model: string | null;
  planUsage: PlanUsageSample[];
  /** Epoch seconds from a rejected top-level rate_limit_info.resetsAt, else null. */
  limitResetsAt: number | null;
  /** The CLI's system/init event, or null if none was seen. */
  init: InitInfo | null;
  parseErrors: number;
  stderr: string;
}

/** Tokens that count against budgets: input + output + cacheCreation (cacheRead excluded). */
export function countedTokens(u: TokenUsage): number {
  return u.input + u.output + u.cacheCreation;
}
