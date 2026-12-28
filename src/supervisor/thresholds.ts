/** Supervisor check thresholds, from hub.config.json `supervisor` (every field optional; defaults below). */
export interface SupervisorThresholds {
  /** hub serve heartbeat older than this: serve is down. */
  serveStaleMin: number;
  /** Approved cards ready but none running (and none finished) for this long: the queue is stalled. */
  idleQueueMin: number;
  /** A running worker card with no agent activity for this long is stuck. */
  stuckCardMin: number;
  /** This many failed cards with the same failure within the window raise repeatedFailure. */
  repeatedFailures: number;
  repeatedFailureWindowMin: number;
  /** This many done-but-not-integrated hub cards (finished within the window) raise integrationBacklog. */
  integrationBacklog: number;
  integrationBacklogWindowDays: number;
  /** hub/integration ahead of main for longer than this raises integrationBacklog (subject `ahead`). */
  integrationAheadHours: number;
  /** Tier 2, the AI supervisor (`supervisor.ai`; `false` = off). Absent = DEFAULT_SUPERVISOR_AI (off). */
  ai?: SupervisorAi;
}

/** Tier 2 (F5): an AI supervisor run for an alert that stays open; at most one at a time. */
export interface SupervisorAi {
  enabled: boolean;
  /** An alert open this long gets a run. */
  openMin: number;
  /** Runs started in any 24 h. */
  perDay: number;
  /** Token budget of the run's one agent call (input + output + cache creation). */
  maxTokens: number;
  /** The agent call's time limit; a run not finished 30 min after it is treated as crashed. */
  timeoutMs: number;
}

export const DEFAULT_SUPERVISOR_AI: SupervisorAi = {
  enabled: false, openMin: 20, perDay: 4, maxTokens: 1_000_000, timeoutMs: 60 * 60_000,
};

/** The F2 thresholds of docs/requirements/product-hub/supervisor.md. */
export const DEFAULT_SUPERVISOR_THRESHOLDS: SupervisorThresholds = {
  serveStaleMin: 10,
  idleQueueMin: 30,
  stuckCardMin: 45,
  repeatedFailures: 2,
  repeatedFailureWindowMin: 120,
  integrationBacklog: 3,
  integrationBacklogWindowDays: 7,
  integrationAheadHours: 48,
};
