// Types for the browser-side branchesView.js so the Node test suite typechecks under strict mode.
export type Step = 'queued' | 'running' | 'checks' | 'integrated' | 'main';
export type StepState = 'done' | 'current' | 'failed' | 'todo';
export interface ViewRow {
  id: string; title: string; branch: string | null; moduleId: string; moduleName: string; stage: Step | 'failed';
  failedAt: Step | null; failure: { kind: string; reason: string } | null; result: string | null;
}
export const STEPS: Step[];
export const STEP_LABELS: Record<Step, string>;
export const GROUPS: Array<{ key: string; label: string; stages: string[] }>;
export const FAILURE_LABELS: Record<string, string>;
export const WINDOWS: Array<{ hours: number; label: string }>;
export function groupOf(stage: string): string;
export function stepStates(row: Pick<ViewRow, 'stage' | 'failedAt'>): StepState[];
export function filterRows<T extends ViewRow>(rows: T[], f: { module?: string; stage?: string; search?: string }): T[];
export function groupRows<T extends ViewRow>(rows: T[]): Array<{ key: string; label: string; stages: string[]; rows: T[] }>;
export function mainGapText(integration: { aheadOfMain: number | null }, gitOk: boolean): string;
