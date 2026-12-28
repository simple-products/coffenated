// Types for the browser-side format.js so the Node test suite typechecks under strict mode.
export type Band = 'good' | 'warning' | 'critical' | 'none';
export function fmtTokens(n: number | null | undefined): string;
export function fmtCost(usd: number | null | undefined): string;
export function fmtAgo(iso: string | null | undefined, now?: number | Date): string;
export function fmtDate(iso: string | null | undefined): string;
export function fmtDelta(current: number | null | undefined, previous: number | null | undefined): string;
export function bandOf(score: number | null | undefined): Band;
export function fmtInt(n: number | null | undefined): string;
export function fmtPct(u: number | null | undefined): string;
export function fmtResetAt(epochSec: number | null | undefined, now?: number): string;
export function isResetPassed(epochSec: number | null | undefined, now?: number): boolean;
export function isSupersededRequest(seq: number, currentSeq: number): boolean;
export function fmtDateTime(iso: string | null | undefined): string;
export function fmtDay(day: string | null | undefined): string;
export function fmtDuration(ms: number | null | undefined): string;
export function planBand(status: string | null | undefined): Band;
export function statusBand(status: string | null | undefined): Band;
export function statusLabel(status: string | null | undefined): string;
export function decisionMessage(status: number, error?: string | null): string;
export function escapeHtml(s: unknown): string;
export interface Route { tab: string; detailId: string | null }
export function parseRoute(hash: string | null | undefined, tabs: readonly string[]): Route;
export function fmtElapsed(ms: number | null): string;
export function reviewStartMessage(status: number, error?: string | null, reason?: string | null): string;
export interface TaskChoice { key: string; label: string; runner: 'claude' | 'hub'; role: 'fixer' | 'researcher' }
export const TASK_CHOICES: TaskChoice[];
export function taskPayload(draft: { title: string; detail: string; moduleId: string; choice: string }):
  { title: string; detail: string; moduleId: string; runner: 'claude' | 'hub'; role: 'fixer' | 'researcher' };
export const WEB_BADGE: string;
export function isWebWork(item: { workerRole?: string | null } | null | undefined): boolean;
export function taskSaveMessage(status: number, message?: string | null): string;
export function bulkApproveSummary(cards: Array<{ runner: string; release: unknown }>): string;
export function bulkResultMessage(decision: 'approve' | 'reject', ok: number, failed: number, waiting?: number): string;
export interface WaitingOnLike { id: string; title: string; status: string; reason?: string; detail?: string | null }
export function isDoneNotIntegrated(w: WaitingOnLike | null | undefined): boolean;
export function waitingReason(w: WaitingOnLike): string;
export function waitingHref(w: WaitingOnLike): string | null;
export function waitingList(waitingOn: readonly WaitingOnLike[] | null | undefined): string;
export function waitsForText(waitingOn: readonly WaitingOnLike[] | null | undefined): string | null;
export function approvedWaitingLabel(waitingOn: readonly WaitingOnLike[] | null | undefined): string | null;
export function autoQueue<T extends { severity: string; createdAt: string }>(cards: T[]): Array<T & { autoTurn: number }>;
export function upNext<T extends { decidedAt: string | null; createdAt: string; runner: string }>(cards: T[]): Array<T & { position: number | null }>;
export function haltHelp(reason: string): string;
export function haltText(halt: { at: string; failures: number; reason: string }, now: number): string;
export function integrationText(s: {
  head: string | null; merged: number; sinceCheck: number; blocked: string | null; conflicts: string[];
  lastCheck: { sha: string; at: string; line: string } | null;
}): string;
