import { connect } from 'node:net';
import type { Exec } from '../exec.js';
import { commandEnv } from '../exec.js';
import { HUB_DIR } from '../hubDir.js';

/**
 * The product's local services (for example Postgres and Redis) run as podman containers inside the podman VM. On 2026-12-02 the
 * VM stopped under load and took both ports down, so checks and the review sweep failed until someone restarted them.
 * Tier 0 probes the ports (and reads the VM state for the alert text); tier 1 starts the VM and the containers.
 */

export const PODMAN_MACHINE = 'podman-machine-default';
export interface ServiceContainer { name: string; container: string; port: number }

/** The project's local services (config `services`); empty until `configureServices` runs, which switches the checks off. */
export let SERVICE_CONTAINERS: readonly ServiceContainer[] = [];
export function configureServices(list: readonly ServiceContainer[]): void {
  SERVICE_CONTAINERS = list;
}

export type MachineState = 'running' | 'stopped' | 'unknown';

export interface ServicesState {
  machine: MachineState;
  ports: { name: string; container: string; port: number; up: boolean }[];
}

/** True when something accepts a TCP connection on 127.0.0.1:`port`. */
export type PortProbe = (port: number) => Promise<boolean>;

const PROBE_TIMEOUT_MS = 2_000;
const PODMAN_TIMEOUT_MS = 20_000;

export const tcpProbe: PortProbe = (port) => new Promise((resolve) => {
  const sock = connect({ host: '127.0.0.1', port });
  const done = (up: boolean): void => {
    sock.destroy();
    resolve(up);
  };
  sock.setTimeout(PROBE_TIMEOUT_MS, () => done(false));
  sock.once('connect', () => done(true));
  sock.once('error', () => done(false));
});

/** `podman machine inspect` → the VM state; anything unreadable (no podman, no VM) is 'unknown'. */
export async function machineState(exec: Exec): Promise<MachineState> {
  try {
    const r = await exec('podman', ['machine', 'inspect', PODMAN_MACHINE],
      { cwd: HUB_DIR, timeoutMs: PODMAN_TIMEOUT_MS, env: commandEnv('podman') });
    if (r.code !== 0 || r.timedOut) return 'unknown';
    const v = JSON.parse(r.stdout) as unknown;
    const first = (Array.isArray(v) ? v[0] : v) as { State?: unknown } | undefined;
    const state = typeof first?.State === 'string' ? first.State.toLowerCase() : '';
    if (state === '') return 'unknown';
    return state === 'running' ? 'running' : 'stopped';
  } catch {
    return 'unknown';
  }
}

export async function probeServices(exec: Exec, probe: PortProbe): Promise<ServicesState> {
  const [machine, ups] = await Promise.all([
    machineState(exec),
    Promise.all(SERVICE_CONTAINERS.map((s) => probe(s.port).catch(() => false))),
  ]);
  return { machine, ports: SERVICE_CONTAINERS.map((s, i) => ({ ...s, up: ups[i] ?? false })) };
}
