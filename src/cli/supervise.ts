import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import type { Bootstrapped } from '../bootstrap.js';
import { HUB_DIR, HUB_ENV_FILE } from '../hubDir.js';
import { aiPass } from '../supervisor/aiPass.js';
import { runAiFix } from '../supervisor/aiRun.js';
import { remediateOnce } from '../supervisor/remediate.js';
import { tcpProbe, type PortProbe } from '../supervisor/services.js';
import { buildSnapshot, superviseOnce } from '../supervisor/supervise.js';
import { saveChatId } from '../telegram/chatId.js';
import { createTelegramClient } from '../telegram/client.js';
import { createTelegram } from './services.js';

interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface SuperviseOptions {
  env: NodeJS.ProcessEnv;
  now: () => number;
  telegramFetch?: typeof fetch;
  /** Dashboard ping (tests); default global fetch. */
  dashboardFetch?: typeof fetch;
  /** Postgres/Redis port probe (tests); default a TCP connect. */
  probePort?: PortProbe;
  /** Tier 1's wait for ports to come up (tests); default a timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Tier 2: starts `hub supervise --ai-run <card>` detached (tests); default spawnAiRun(configPath). */
  spawnRun?: (cardId: string) => void;
  /** The config the detached run is given. */
  configPath: string;
  /** Which service manager restarts serve (tests); default this process's platform. */
  platform?: NodeJS.Platform;
}

/**
 * `hub supervise --ai-run <card>` as its own process, detached from the 5-minute job (it outlives it), logging to
 * data/logs/supervisor-ai.log. Same node, tsx and environment as the job.
 */
export function spawnAiRun(configPath: string, dataDir: string): (cardId: string) => void {
  return (cardId) => {
    const logDir = path.join(dataDir, 'logs');
    mkdirSync(logDir, { recursive: true });
    const fd = openSync(path.join(logDir, 'supervisor-ai.log'), 'a');
    try {
      const child = spawn(process.execPath, [
        path.join(HUB_DIR, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(HUB_DIR, 'src', 'main.ts'),
        'supervise', '--ai-run', cardId, '--config', path.resolve(configPath),
      ], { cwd: HUB_DIR, detached: true, windowsHide: true, stdio: ['ignore', fd, fd], env: process.env });
      child.unref();
    } finally {
      closeSync(fd);
    }
  };
}

/** `hub supervise --ai-run <card>`: the detached tier 2 run (see aiRun.ts). */
export async function aiRunCommand(boot: Bootstrapped, cardId: string, io: Io, o: Pick<SuperviseOptions, 'env' | 'now' | 'telegramFetch'>): Promise<number> {
  const redact = (s: string): string => boot.redactor.text(s);
  const tg = createTelegram(boot, o.env, io.err, o.telegramFetch);
  const out = await runAiFix({
    config: boot.config, store: boot.store, cards: boot.cards, exec: boot.exec, orchestrator: boot.orchestrator,
    notifier: tg.notifier, redact, now: o.now,
  }, cardId);
  io.out(out === null ? `supervise --ai-run ${cardId}: nothing to do` : `supervise --ai-run ${cardId}: ${out}`);
  return 0;
}

/**
 * `hub supervise --once`: one tier 0 pass (alerts), one tier 1 pass (fixes, each a card), then one tier 2 pass
 * (AI runs: crashed ones ended, a ready fix shipped at a boundary, a new run started); prints all three.
 * Exit 0 whatever it finds (1 only on bad usage).
 */
export async function superviseCommand(boot: Bootstrapped, once: boolean, io: Io, o: SuperviseOptions): Promise<number> {
  if (!once) {
    io.err('usage: hub supervise --once (the launchd job runs it every 5 min) | hub supervise --ai-run <card>');
    return 1;
  }
  const redact = (s: string): string => boot.redactor.text(s);
  const tg = createTelegram(boot, o.env, io.err, o.telegramFetch);
  const snapshot = await buildSnapshot({
    config: boot.config, store: boot.store, cards: boot.cards, ops: boot.ops, exec: boot.exec,
    ...(o.dashboardFetch ? { fetch: o.dashboardFetch } : {}),
    ...(o.probePort ? { probePort: o.probePort } : {}),
  }, o.now());
  const r = await superviseOnce({ store: boot.store, notifier: tg.notifier, config: boot.config, redact }, snapshot);
  for (const a of r.raised) io.out(redact(`raised ${a.kind} (${a.subject}): ${a.text.split('\n')[0] ?? ''}`));
  for (const a of r.resolved) io.out(redact(`resolved ${a.kind} (${a.subject})`));
  const fixes = await remediateOnce({
    config: boot.config, store: boot.store, cards: boot.cards, exec: boot.exec, notifier: tg.notifier, redact,
    probePort: o.probePort ?? tcpProbe, uid: process.getuid?.() ?? 0, ...(o.platform ? { platform: o.platform } : {}),
    sleep: o.sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); })),
  }, snapshot, r.open);
  for (const f of fixes) io.out(redact(`fix ${f.kind}${f.cardId ? ` (card ${f.cardId})` : ''}: ${f.ok ? 'ok' : 'failed'}: ${f.text.split('\n')[0] ?? ''}`));
  const ai = await aiPass({
    config: boot.config, store: boot.store, cards: boot.cards, exec: boot.exec, notifier: tg.notifier, redact,
    uid: process.getuid?.() ?? 0, ...(o.platform ? { platform: o.platform } : {}), spawnRun: o.spawnRun ?? spawnAiRun(o.configPath, boot.config.dataDir),
  }, snapshot, r.open);
  for (const a of ai) io.out(redact(`ai ${a.kind}${a.cardId ? ` (card ${a.cardId})` : ''}: ${a.ok ? 'ok' : 'failed'}: ${a.text.split('\n')[0] ?? ''}`));
  io.out(r.open.length === 0 ? 'supervise: all clear'
    : `supervise: ${r.open.length} open alert${r.open.length === 1 ? '' : 's'} (${r.open.map((a) => a.kind).join(', ')})`);
  if (!tg.client) io.out('Telegram off (set HUB_TELEGRAM_TOKEN and HUB_TELEGRAM_CHAT_ID in the hub home .env)');
  return 0;
}

/** `hub telegram chat-id`: read the owner's chat id from the bot's updates and save it to hub/.env. */
export async function telegramCommand(
  sub: string | undefined, io: Io, o: { env: NodeJS.ProcessEnv; envFile?: string; telegramFetch?: typeof fetch },
  redact: (s: string) => string,
): Promise<number> {
  if (sub !== 'chat-id') {
    io.err('usage: hub telegram chat-id');
    return 1;
  }
  const token = o.env['HUB_TELEGRAM_TOKEN'] ?? '';
  if (token === '') {
    io.err('HUB_TELEGRAM_TOKEN is not set (put it in the hub home .env)');
    return 1;
  }
  const scrub = (s: string): string => redact(s).split(token).join('[REDACTED]');
  const client = createTelegramClient({ token, chatId: '', redact: scrub, ...(o.telegramFetch ? { fetch: o.telegramFetch } : {}) });
  try {
    const r = await saveChatId(client, o.envFile ?? HUB_ENV_FILE);
    (r.ok ? io.out : io.err)(scrub(r.message));
    return r.ok ? 0 : 1;
  } catch (err) {
    io.err(scrub(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}
