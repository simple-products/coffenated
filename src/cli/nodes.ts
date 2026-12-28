import path from 'node:path';
import type { Bootstrapped } from '../bootstrap.js';
import { HUB_HOME } from '../hubDir.js';
import { startNodeAgent, type NodeAgent, type NodeAgentOptions } from '../nodes/agent.js';
import { nodeApiUrl } from '../nodes/installScript.js';
import { NODE_API_PREFIX } from '../nodes/server.js';
import { createNodeRegistry, NODE_OFFLINE_MS } from '../nodes/registry.js';

export interface NodesIo {
  out(line: string): void;
  err(line: string): void;
}

export const NODES_USAGE = 'usage: hub nodes list | hub nodes add|rotate|remove|enable|disable <name>'
  + ' | hub node --coordinator <url> [--slots 1] [--data <dir>] [--sandbox none|seatbelt] (token in HUB_NODE_TOKEN)';

/** `hub nodes …` on the coordinator: register worker nodes and show them. */
export function nodesCommand(boot: Bootstrapped, args: string[], io: NodesIo, now: Date = new Date()): number {
  const [sub, name] = args;
  const reg = createNodeRegistry(boot.db);
  try {
    if (sub === 'list' || sub === undefined) {
      const nodes = reg.list();
      if (!boot.config.nodes) io.out('the node API is off: set "nodes": { "host": "<private address>", "port": 4410 } in the hub config and restart hub serve');
      if (nodes.length === 0) io.out('no nodes; add one with: hub nodes add <name>');
      const leased = boot.db.prepare("SELECT node_id, COUNT(*) AS n FROM approvals WHERE status = 'running' AND node_id != 'local' GROUP BY node_id")
        .all() as { node_id: string; n: number }[];
      const held = new Map(leased.map((r) => [r.node_id, Number(r.n)]));
      for (const n of nodes) {
        const seen = n.lastSeenAt ? now.getTime() - Date.parse(n.lastSeenAt) : null;
        const state = !n.enabled ? 'disabled' : seen === null ? 'never seen' : seen <= NODE_OFFLINE_MS ? 'online' : `offline (last seen ${n.lastSeenAt})`;
        const caps = n.capabilities;
        const missing = caps ? Object.entries(caps.tools).filter(([, ok]) => !ok).map(([t]) => t) : [];
        const plan = n.plan.map((w) => `${w.window} ${Math.round(w.utilization * 100)}%`).join(', ');
        io.out([
          n.name.padEnd(16), state,
          caps ? `${caps.os}/${caps.arch}, ${caps.slots} slot(s), sandbox ${caps.sandbox}` : '',
          `${held.get(n.name) ?? 0} card(s) running`, plan ? `plan ${plan}` : '', missing.length ? `missing: ${missing.join(', ')}` : '',
        ].filter(Boolean).join(' · '));
      }
      return 0;
    }
    if (!name) {
      io.err(NODES_USAGE);
      return 1;
    }
    if (sub === 'add' || sub === 'rotate') {
      const token = sub === 'add' ? reg.add(name).token : reg.rotate(name);
      io.out(`node ${name}: token (shown once, keep it secret):`);
      io.out(token);
      if (boot.config.nodes) {
        io.out(`Install it on the node (macOS or Linux; it asks for this token): curl -fsSL ${nodeApiUrl(boot.config.nodes)}${NODE_API_PREFIX}/install.sh | sh`);
      } else {
        io.out('Turn the node API on first ("nodes" in the hub config, then restart hub serve); see docs/nodes.md.');
      }
      return 0;
    }
    if (sub === 'remove' || sub === 'enable' || sub === 'disable') {
      const ok = sub === 'remove' ? reg.remove(name) : reg.setEnabled(name, sub === 'enable');
      if (!ok) {
        io.err(`no node ${name}`);
        return 1;
      }
      io.out(`node ${name}: ${sub === 'remove' ? 'removed' : `${sub}d`}${sub === 'enable' ? '' : ' (cards it holds go back to approved when their lease ends)'}`);
      return 0;
    }
    io.err(NODES_USAGE);
    return 1;
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

export interface NodeFlags {
  coordinator?: string | undefined;
  slots?: string | undefined;
  data?: string | undefined;
  sandbox?: string | undefined;
}

/** `hub node`: run as a worker node until SIGINT/SIGTERM. */
export async function nodeCommand(
  flags: NodeFlags, env: NodeJS.ProcessEnv, io: NodesIo, opts: { stop?: Promise<void>; start?: (o: NodeAgentOptions) => NodeAgent } = {},
): Promise<number> {
  const token = env['HUB_NODE_TOKEN'] ?? '';
  const url = flags.coordinator ?? env['HUB_COORDINATOR'] ?? '';
  if (!/^https?:\/\/[^\s/]+(\/.*)?$/.test(url) || !token) {
    io.err(`${NODES_USAGE}\n(needs --coordinator <url> and HUB_NODE_TOKEN)`);
    return 1;
  }
  const slots = Number(flags.slots ?? 1);
  if (!Number.isInteger(slots) || slots < 1 || slots > 32) {
    io.err('--slots must be a whole number from 1 to 32');
    return 1;
  }
  const sandbox = flags.sandbox ?? (process.platform === 'darwin' ? 'seatbelt' : 'none');
  if (sandbox !== 'none' && sandbox !== 'seatbelt') {
    io.err('--sandbox must be none or seatbelt (seatbelt is macOS only)');
    return 1;
  }
  const dataDir = path.resolve(flags.data ?? path.join(HUB_HOME, 'data', 'node'));
  const agent = (opts.start ?? startNodeAgent)({ coordinator: url, token, dataDir, slots, sandbox, log: io.out });
  io.out(`node: working for ${url} with ${slots} slot(s), data in ${dataDir}; Ctrl+C stops after the running cards`);
  await (opts.stop ?? new Promise<void>((resolve) => {
    process.once('SIGINT', () => resolve());
    process.once('SIGTERM', () => resolve());
  }));
  io.out('node: stopping (waiting for running cards)');
  await agent.stop();
  return 0;
}
