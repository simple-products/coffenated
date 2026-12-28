import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/**
 * Worker nodes: other machines that run hub cards with their own Claude login and CPU. The coordinator (the machine
 * running hub serve with the database) hands them cards; see docs/nodes.md. A node authenticates with a token shown
 * once when it is added; only its SHA-256 is stored.
 */
export interface NodeCapabilities {
  os: string;
  arch: string;
  /** Concurrent cards the node runs. */
  slots: number;
  /** The node's worker sandbox ('none', 'seatbelt', 'podman'). */
  sandbox: string;
  /** Programs the coordinator asked about (wantTools), and whether the node has them on PATH. */
  tools: Record<string, boolean>;
  /** The hub version the node runs. */
  version?: string;
}

export interface PlanWindow { window: string; utilization: number; resetsAt: number }

export interface HubNode {
  id: string;
  name: string;
  enabled: boolean;
  capabilities: NodeCapabilities | null;
  plan: PlanWindow[];
  lastSeenAt: string | null;
  createdAt: string;
}

export const NODE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
/** A node not heard from for this long is shown offline (its leases expire on their own). */
export const NODE_OFFLINE_MS = 2 * 60_000;

type Row = Record<string, unknown>;
const hash = (token: string): string => createHash('sha256').update(token).digest('hex');

function parse<T>(raw: unknown, fallback: T): T {
  try {
    return typeof raw === 'string' ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

const toNode = (r: Row): HubNode => {
  const caps = parse<Partial<NodeCapabilities>>(r.capabilities_json, {});
  return {
    id: r.id as string, name: r.name as string, enabled: r.enabled === 1,
    capabilities: typeof caps.os === 'string' ? (caps as NodeCapabilities) : null, plan: parse<PlanWindow[]>(r.plan_json, []),
    lastSeenAt: (r.last_seen_at as string | null) ?? null, createdAt: r.created_at as string,
  };
};

export interface NodeRegistry {
  /** A new node and its token (shown once). Throws on a bad or taken name. */
  add(name: string): { node: HubNode; token: string };
  /** A new token for the node (the old one stops working). */
  rotate(name: string): string;
  remove(name: string): boolean;
  setEnabled(name: string, enabled: boolean): boolean;
  list(): HubNode[];
  get(id: string): HubNode | null;
  /** The enabled node holding this token, or null. */
  authenticate(token: string): HubNode | null;
  heartbeat(id: string, capabilities: NodeCapabilities, plan: PlanWindow[], at: Date): void;
}

export function createNodeRegistry(db: DatabaseSync, now: () => Date = () => new Date()): NodeRegistry {
  const byName = (name: string): Row | undefined => db.prepare('SELECT * FROM nodes WHERE name = ?').get(name) as Row | undefined;
  return {
    add(name) {
      if (!NODE_NAME.test(name)) throw new Error('a node name is lowercase letters, digits and dashes, starting with a letter (at most 40)');
      if (byName(name)) throw new Error(`node ${name} already exists`);
      const token = `hubn_${randomBytes(32).toString('base64url')}`;
      const id = randomBytes(4).toString('hex');
      db.prepare('INSERT INTO nodes (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)').run(id, name, hash(token), now().toISOString());
      return { node: toNode(byName(name) as Row), token };
    },
    rotate(name) {
      if (!byName(name)) throw new Error(`no node ${name}`);
      const token = `hubn_${randomBytes(32).toString('base64url')}`;
      db.prepare('UPDATE nodes SET token_hash = ? WHERE name = ?').run(hash(token), name);
      return token;
    },
    remove(name) {
      return Number(db.prepare('DELETE FROM nodes WHERE name = ?').run(name).changes) === 1;
    },
    setEnabled(name, enabled) {
      return Number(db.prepare('UPDATE nodes SET enabled = ? WHERE name = ?').run(enabled ? 1 : 0, name).changes) === 1;
    },
    list() {
      return (db.prepare('SELECT * FROM nodes ORDER BY name').all() as Row[]).map(toNode);
    },
    get(id) {
      const r = db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as Row | undefined;
      return r ? toNode(r) : null;
    },
    authenticate(token) {
      if (typeof token !== 'string' || !token.startsWith('hubn_') || token.length > 200) return null;
      const r = db.prepare('SELECT * FROM nodes WHERE token_hash = ? AND enabled = 1').get(hash(token)) as Row | undefined;
      return r ? toNode(r) : null;
    },
    heartbeat(id, capabilities, plan, at) {
      db.prepare('UPDATE nodes SET capabilities_json = ?, plan_json = ?, last_seen_at = ? WHERE id = ?')
        .run(JSON.stringify(capabilities), JSON.stringify(plan), at.toISOString(), id);
    },
  };
}
