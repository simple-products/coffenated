import http from 'node:http';
import { readJsonBody } from '../dashboard/body.js';
import type { AgentBuild } from './bundle.js';
import { CoordinatorError, LEASE_MS, type Coordinator, type NodeInvocation, type NodeReport } from './coordinator.js';
import type { HubNode, NodeCapabilities, NodeRegistry, PlanWindow } from './registry.js';

/**
 * The worker-node API hub serve listens on (config `nodes`). Every request is a POST with a JSON body and
 * `Authorization: Bearer <node token>`:
 * - /node/v1/heartbeat { capabilities, plan, running }: → { wantTools, lost, leaseMs }; renews the leases of `running`
 * - /node/v1/lease: → 200 { job } or 204 (nothing for this node now)
 * - /node/v1/cards/<id>/finish NodeReport: → { card: { id, status, result } }
 * The heartbeat's reply also names the agent version served (agentVersion), so installed agents update themselves.
 * Two GETs install a node without a clone of the hub (see bundle.ts and installScript.ts):
 * - /node/v1/install.sh: the installer, no token (it holds nothing secret and asks for the token itself)
 * - /node/v1/agent.mjs: the agent bundle, with the node token; header X-Hub-Agent-Version
 */
export const NODE_API_PREFIX = '/node/v1';
const MAX_BODY = 256 * 1024;
const FINISH_PATH = /^\/node\/v1\/cards\/([0-9a-f]{8})\/finish$/;

export interface NodeServerDeps {
  registry: NodeRegistry;
  coordinator: Coordinator;
  now?: () => Date;
  log?: (line: string) => void;
  redact?: (s: string) => string;
  /** The installable agent (built on first use). */
  agent?: { get(): Promise<AgentBuild>; version(): string | null };
  /** The installer script text. */
  installScript?: () => string;
}

class BadRequest extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number, what: string): string => {
  if (typeof v !== 'string' || v.length > max) throw new BadRequest(`${what} must be a string of at most ${max} characters`);
  return v;
};
const num = (v: unknown, min: number, max: number, what: string): number => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new BadRequest(`${what} must be a number from ${min} to ${max}`);
  return v;
};

export function parseCapabilities(v: unknown): NodeCapabilities {
  if (!isObj(v)) throw new BadRequest('capabilities must be an object');
  const tools: Record<string, boolean> = {};
  if (!isObj(v.tools) || Object.keys(v.tools).length > 200) throw new BadRequest('capabilities.tools must be an object of at most 200 programs');
  for (const [k, b] of Object.entries(v.tools)) {
    if (!/^[A-Za-z0-9._+-]{1,64}$/.test(k) || typeof b !== 'boolean') throw new BadRequest(`capabilities.tools.${k.slice(0, 64)} is invalid`);
    tools[k] = b;
  }
  return {
    os: str(v.os, 40, 'capabilities.os'), arch: str(v.arch, 40, 'capabilities.arch'),
    slots: Math.trunc(num(v.slots, 1, 32, 'capabilities.slots')), sandbox: str(v.sandbox, 20, 'capabilities.sandbox'), tools,
    ...(v.version !== undefined ? { version: str(v.version, 40, 'capabilities.version') } : {}),
  };
}

function parsePlan(v: unknown): PlanWindow[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 10) throw new BadRequest('plan must be a list of at most 10 windows');
  return v.map((w, i) => {
    if (!isObj(w)) throw new BadRequest(`plan[${i}] must be an object`);
    return { window: str(w.window, 40, `plan[${i}].window`), utilization: num(w.utilization, 0, 10, `plan[${i}].utilization`), resetsAt: num(w.resetsAt, 0, 1e13, `plan[${i}].resetsAt`) };
  });
}

function parseIds(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 100 || !v.every((x) => typeof x === 'string' && /^[0-9a-f]{8}$/.test(x))) throw new BadRequest('running must be a list of card ids');
  return v as string[];
}

function parseInvocation(v: unknown, i: number): NodeInvocation {
  if (!isObj(v)) throw new BadRequest(`invocations[${i}] must be an object`);
  const tokens = (k: string): number => Math.trunc(num(v[k] ?? 0, 0, 1e9, `invocations[${i}].${k}`));
  return {
    role: str(v.role, 64, `invocations[${i}].role`), status: str(v.status, 20, `invocations[${i}].status`),
    startedAt: str(v.startedAt, 40, `invocations[${i}].startedAt`),
    finishedAt: v.finishedAt === null || v.finishedAt === undefined ? null : str(v.finishedAt, 40, `invocations[${i}].finishedAt`),
    input: tokens('input'), output: tokens('output'), cacheCreation: tokens('cacheCreation'), cacheRead: tokens('cacheRead'),
    costUsd: v.costUsd === null || v.costUsd === undefined ? null : num(v.costUsd, 0, 1e5, `invocations[${i}].costUsd`),
    numTurns: tokens('numTurns'), durationMs: tokens('durationMs'),
    model: v.model === null || v.model === undefined ? null : str(v.model, 80, `invocations[${i}].model`),
  };
}

export function parseReport(v: unknown): NodeReport {
  if (!isObj(v)) throw new BadRequest('the report must be an object');
  if (v.status !== 'done' && v.status !== 'failed' && v.status !== 'paused') throw new BadRequest('status must be done, failed or paused');
  if (!Array.isArray(v.invocations ?? []) || ((v.invocations ?? []) as unknown[]).length > 50) throw new BadRequest('invocations must be a list of at most 50');
  let handoff: NodeReport['handoff'];
  if (v.handoff !== undefined && v.handoff !== null) {
    const h = v.handoff;
    if (!isObj(h)) throw new BadRequest('handoff must be an object');
    const branch = str(h.branch, 200, 'handoff.branch');
    if (!/^hub\/[A-Za-z0-9._/-]+$/.test(branch) || branch.includes('..')) throw new BadRequest('handoff.branch must be a hub/* branch');
    const sha = str(h.sha, 40, 'handoff.sha');
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new BadRequest('handoff.sha must be a full commit sha');
    if (typeof h.checksPassed !== 'boolean') throw new BadRequest('handoff.checksPassed must be true or false');
    handoff = { branch, sha, checksPassed: h.checksPassed };
  }
  return {
    status: v.status, result: str(v.result ?? '', 4000, 'result'),
    ...(handoff ? { handoff } : {}),
    ...(v.resumeAt !== undefined ? { resumeAt: num(v.resumeAt, 0, 1e13, 'resumeAt') } : {}),
    invocations: ((v.invocations ?? []) as unknown[]).map(parseInvocation),
  };
}

function send(res: http.ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) }).end(text);
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, d: NodeServerDeps): Promise<void> {
  const url = req.url ?? '/';
  if (!url.startsWith(`${NODE_API_PREFIX}/`)) {
    req.resume();
    return send(res, 404, { error: 'not_found' });
  }
  const isGet = req.method === 'GET' || req.method === 'HEAD';
  if (isGet && url === `${NODE_API_PREFIX}/install.sh` && d.installScript) {
    req.resume();
    const text = d.installScript();
    res.writeHead(200, { 'Content-Type': 'text/x-shellscript; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' });
    return void res.end(req.method === 'HEAD' ? undefined : text);
  }
  const isAgent = isGet && url === `${NODE_API_PREFIX}/agent.mjs` && d.agent !== undefined;
  if (req.method !== 'POST' && !isAgent) {
    req.resume();
    return send(res.setHeader('Allow', 'POST'), 405, { error: 'method not allowed' });
  }
  const auth = req.headers.authorization ?? '';
  const node: HubNode | null = auth.startsWith('Bearer ') ? d.registry.authenticate(auth.slice(7).trim()) : null;
  if (!node) {
    req.resume();
    return send(res, 401, { error: 'unauthorized' });
  }
  if (isAgent && d.agent) {
    req.resume();
    let build: AgentBuild;
    try {
      build = await d.agent.get();
    } catch (err) {
      (d.log ?? console.error)(`node api: agent build failed: ${err instanceof Error ? err.message : String(err)}`);
      return send(res, 503, { error: 'agent_unavailable' });
    }
    res.writeHead(200, {
      'Content-Type': 'text/javascript; charset=utf-8', 'Content-Length': build.code.length, 'Cache-Control': 'no-store',
      'X-Hub-Agent-Version': build.version,
    });
    return void res.end(req.method === 'HEAD' ? undefined : build.code);
  }
  const body = await readJsonBody(req, MAX_BODY);
  if (!body.ok) return send(res.setHeader('Connection', 'close'), body.status, { error: 'bad_request' });
  try {
    if (url === `${NODE_API_PREFIX}/heartbeat`) {
      const v = isObj(body.value) ? body.value : {};
      const capabilities = parseCapabilities(v.capabilities);
      const plan = parsePlan(v.plan);
      const running = parseIds(v.running);
      d.registry.heartbeat(node.id, capabilities, plan, d.now ? d.now() : new Date());
      const agentVersion = d.agent?.version() ?? null;
      return send(res, 200, {
        wantTools: d.coordinator.wantTools(), lost: d.coordinator.renew(node, running), leaseMs: LEASE_MS, ...(agentVersion ? { agentVersion } : {}),
      });
    }
    if (url === `${NODE_API_PREFIX}/lease`) {
      const fresh = d.registry.get(node.id) ?? node;
      const job = d.coordinator.lease(fresh);
      return job ? send(res, 200, { job }) : send(res, 204);
    }
    const finish = FINISH_PATH.exec(url);
    if (finish) {
      const card = await d.coordinator.finish(node, finish[1] as string, parseReport(body.value));
      return send(res, 200, { card: { id: card.id, status: card.status, result: card.result } });
    }
    return send(res, 404, { error: 'not_found' });
  } catch (err) {
    if (err instanceof BadRequest) return send(res, 400, { error: 'bad_request', message: err.message });
    if (err instanceof CoordinatorError) return send(res, err.status, { error: 'refused', message: err.message });
    throw err;
  }
}

export function createNodeServer(d: NodeServerDeps): http.Server {
  const server = http.createServer((req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    handle(req, res, d).catch((err: unknown) => {
      const m = err instanceof Error ? err.message : String(err);
      (d.log ?? console.error)(`node api: internal error: ${(d.redact ?? ((s: string) => s))(m)}`);
      if (res.headersSent) res.destroy();
      else send(res, 500, { error: 'internal' });
    });
  });
  server.requestTimeout = 60_000;
  return server;
}
