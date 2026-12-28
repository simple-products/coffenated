import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startNodeAgent } from './agent.js';
import { agentVersion } from './bundle.js';
import { selfUpdate } from './selfUpdate.js';

/**
 * Entry point of the installable worker-node agent (the bundle built by bundle.ts, run by the installer's service):
 *   node hub-node.mjs --coordinator <url> [--slots 1] [--data <dir>] [--sandbox none|seatbelt]   (token in HUB_NODE_TOKEN)
 * Like `hub node`, plus self-update: when the coordinator's heartbeat names another agent version, it downloads that
 * bundle over itself, finishes its running cards and exits, and the service manager starts the new one.
 */
declare const __HUB_NODE_BUNDLE__: boolean;
/** reporter/frontendSmoke.ts, embedded by the bundle build: the checks run it by path, beside this file. */
declare const __HUB_SMOKE_SOURCE__: string;

/** Write the frontend smoke script where the bundled checks look for it (new URL('./frontendSmoke.ts', bundle)). */
function writeSmokeScript(self: string): void {
  const file = path.join(path.dirname(self), 'frontendSmoke.ts');
  if (!existsSync(file) || readFileSync(file, 'utf8') !== __HUB_SMOKE_SOURCE__) writeFileSync(file, __HUB_SMOKE_SOURCE__);
}

const USAGE = 'usage: hub-node --coordinator <url> [--slots 1] [--data <dir>] [--sandbox none|seatbelt] | --version  (token in HUB_NODE_TOKEN)';
/** After a failed update, wait this long before trying the same version again. */
const RETRY_MS = 30 * 60_000;

async function main(): Promise<number> {
  const self = fileURLToPath(import.meta.url);
  const bundled = typeof __HUB_NODE_BUNDLE__ !== 'undefined';
  const version = bundled ? agentVersion(readFileSync(self)) : 'source';
  if (bundled) writeSmokeScript(self);
  const { values } = parseArgs({
    options: {
      coordinator: { type: 'string' }, slots: { type: 'string' }, data: { type: 'string' }, sandbox: { type: 'string' },
      version: { type: 'boolean' }, help: { type: 'boolean' },
    },
    strict: true,
  });
  if (values.version) {
    console.log(version);
    return 0;
  }
  const token = process.env['HUB_NODE_TOKEN'] ?? '';
  const coordinator = values.coordinator ?? process.env['HUB_COORDINATOR'] ?? '';
  if (values.help || !/^https?:\/\/[^\s/]+(\/.*)?$/.test(coordinator) || !token) {
    console.error(USAGE);
    return values.help ? 0 : 1;
  }
  const slots = Number(values.slots ?? 1);
  if (!Number.isInteger(slots) || slots < 1 || slots > 32) {
    console.error('--slots must be a whole number from 1 to 32');
    return 1;
  }
  const sandbox = values.sandbox ?? (process.platform === 'darwin' ? 'seatbelt' : 'none');
  if (sandbox !== 'none' && sandbox !== 'seatbelt') {
    console.error('--sandbox must be none or seatbelt (seatbelt is macOS only)');
    return 1;
  }
  const dataDir = path.resolve(values.data ?? path.join(path.dirname(self), '..', 'data'));
  const log = (line: string): void => console.log(`${new Date().toISOString()} ${line}`);

  let resolveStop: () => void = () => undefined;
  const stop = new Promise<void>((r) => { resolveStop = r; });
  process.once('SIGINT', () => resolveStop());
  process.once('SIGTERM', () => resolveStop());

  let updating = false;
  const failedAt = new Map<string, number>();
  const onAgentVersion = (want: string): void => {
    if (!bundled || updating || want === version) return;
    if (Date.now() - (failedAt.get(want) ?? -Infinity) < RETRY_MS) return;
    updating = true;
    void selfUpdate({ coordinator, token, file: self, want }).then((r) => {
      if (r.ok) {
        log(`node: updated the agent ${version} → ${want}; restarting after the running cards`);
        resolveStop();
      } else {
        failedAt.set(want, Date.now());
        log(`node: agent update to ${want} not done: ${r.reason}`);
        updating = false;
      }
    });
  };

  const agent = startNodeAgent({ coordinator, token, dataDir, slots, sandbox, log, version, onAgentVersion });
  log(`node: agent ${version} working for ${coordinator} with ${slots} slot(s), data in ${dataDir}`);
  await stop;
  log('node: stopping (waiting for running cards)');
  await agent.stop();
  return 0;
}

main().then((code) => { process.exitCode = code; }, (err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}).finally(() => {
  // Leftover handles (a slow fetch) must not keep a stopped node alive: the service manager restarts it.
  setTimeout(() => process.exit(), 2000).unref();
});
