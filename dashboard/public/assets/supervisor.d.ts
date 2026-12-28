// Types for the browser-side supervisor.js so the Node test suite typechecks under strict mode.
export interface SupervisorData {
  generatedAt?: string;
  checkedAt: string | null;
  heartbeat: 'never' | 'ok' | 'stale';
  alerts?: Array<{ kind: string; subject: string; text: string; since: string }>;
}
export const SUPERVISOR_HELP: readonly string[];
export function heartbeatText(data: SupervisorData | null, now: number): string | null;
export function renderSupervisor(node: HTMLElement, data: SupervisorData | null): void;
