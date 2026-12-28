import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bootstrap, telegramConfigured } from '../src/bootstrap.js';
import type { ClaudeRunner } from '../src/claude/runner.js';
import type { AgentCallResult } from '../src/types.js';

const RESULT: AgentCallResult = {
  status: 'ok', text: 'OK', toolCalls: [], usage: { input: 1, output: 1, cacheCreation: 0, cacheRead: 0 },
  costUsd: null, durationMs: 1, numTurns: 1, sessionId: null, model: null,
  planUsage: [], limitResetsAt: null, init: null, parseErrors: 0, stderr: '',
};

describe('bootstrap redaction', () => {
  it('redacts values from auto-discovered .env files not listed in the config', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'boot-'));
    mkdirSync(path.join(root, 'repo', 'frontend'), { recursive: true });
    writeFileSync(path.join(root, 'repo', 'CLAUDE.md'), 'RULES');
    writeFileSync(path.join(root, 'repo', 'frontend', '.env'), 'VITE_API_TOKEN=live-secret-value-77\n');
    const configPath = path.join(root, 'hub.config.json');
    writeFileSync(configPath, JSON.stringify({ observedRepoPath: 'repo', dataDir: 'data', secretEnvFiles: [] }));
    const runner: ClaudeRunner = { run: vi.fn(async () => RESULT) };
    const { orchestrator, store } = bootstrap(configPath, { runner });
    const runId = store.createRun('smoke', 't');
    await orchestrator.send({
      runId, runType: 'smoke', from: 'system', to: 'echo',
      prompt: 'leak live-secret-value-77 here', parentMessageId: null,
    });
    expect(store.getThread(runId)[0]?.body).toBe('leak [REDACTED] here');
    store.close();
  });

  it('exposes modules, reviewers and the exec override', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'boot-'));
    mkdirSync(path.join(root, 'repo'), { recursive: true });
    const configPath = path.join(root, 'hub.config.json');
    writeFileSync(configPath, JSON.stringify({ observedRepoPath: 'repo', dataDir: 'data', secretEnvFiles: [] }));
    const exec = vi.fn();
    const b = bootstrap(configPath, { exec });
    expect(b.modules.map((m) => m.id)).toContain('api');
    expect(b.reviewers.map((r) => r.role)).toContain('security');
    expect(b.exec).toBe(exec);
    b.store.close();
  });

  it('knows the Telegram token and chat id as secrets', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'boot-'));
    mkdirSync(path.join(root, 'repo'), { recursive: true });
    const configPath = path.join(root, 'hub.config.json');
    writeFileSync(configPath, JSON.stringify({ observedRepoPath: 'repo', dataDir: 'data', secretEnvFiles: [] }));
    const env = { HUB_TELEGRAM_TOKEN: 'tg-token-value-abcdef', HUB_TELEGRAM_CHAT_ID: '987654321' };
    const b = bootstrap(configPath, { env });
    expect(b.redactor.text('x tg-token-value-abcdef 987654321')).toBe('x [REDACTED] [REDACTED]');
    b.store.close();
  });
});

describe('telegramConfigured', () => {
  it('is true only when both the bot token and the chat id are set', () => {
    expect(telegramConfigured({ HUB_TELEGRAM_TOKEN: 't', HUB_TELEGRAM_CHAT_ID: '1' })).toBe(true);
    expect(telegramConfigured({ HUB_TELEGRAM_TOKEN: 't' })).toBe(false);
    expect(telegramConfigured({ HUB_TELEGRAM_TOKEN: 't', HUB_TELEGRAM_CHAT_ID: '' })).toBe(false);
    expect(telegramConfigured({})).toBe(false);
  });
});
