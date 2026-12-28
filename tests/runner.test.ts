import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { loadHubEnv } from '../src/env.js';
import path, { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { buildChildEnv, createClaudeRunner, type ChildLike, type SpawnFn } from '../src/claude/runner.js';
import type { AgentCallSpec } from '../src/claude/args.js';

const FIX = join(import.meta.dirname, 'fixtures');
const spec: AgentCallSpec = {
  claudeBin: 'claude',
  cwd: 'C:\\Ann Le',
  prompt: 'hello',
  systemPromptFile: 'p.md',
  tools: ['Read'],
  allowedTools: [],
  maxTurns: 3,
  tokenBudget: 1_000_000,
  timeoutMs: 60_000,
};

interface Fake {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
  close(code: number | null): void;
  error(err: Error): void;
  stdinData: () => string;
  opts: unknown[];
  spawnFn: SpawnFn;
}

function fake(): Fake {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const kill = vi.fn(() => true);
  let onClose: (c: number | null) => void = () => {};
  let onError: (e: Error) => void = () => {};
  const chunks: string[] = [];
  stdin.on('data', (d: Buffer) => chunks.push(d.toString()));
  const child: ChildLike = {
    stdin,
    stdout,
    stderr,
    kill,
    on(e: 'close' | 'error', cb: unknown) {
      if (e === 'close') onClose = cb as (c: number | null) => void;
      else onError = cb as (err: Error) => void;
    },
  };
  const opts: unknown[] = [];
  const spawnFn: SpawnFn = (_c, _a, o) => {
    opts.push(o);
    return child;
  };
  return {
    stdin, stdout, stderr, kill, opts, spawnFn,
    close: (c) => onClose(c),
    error: (e) => onError(e),
    stdinData: () => chunks.join(''),
  };
}

const fixture = (n: string): string => readFileSync(join(FIX, n), 'utf8');
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

afterEach(() => vi.useRealTimers());

describe('createClaudeRunner', () => {
  it('spawns without shell and pipes prompt via stdin', async () => {
    const f = fake();
    const p = createClaudeRunner(f.spawnFn).run(spec);
    f.stdout.end(fixture('stream-ok.jsonl'));
    await tick();
    f.close(0);
    await p;
    expect(f.opts[0]).toMatchObject({ cwd: 'C:\\Ann Le', shell: false, windowsHide: true });
    expect(f.stdinData()).toBe('hello');
    expect(f.stdin.writableEnded).toBe(true);
  });

  it('an apiKeySource other than none is an error with the reason in stderr', async () => {
    const f = fake();
    const p = createClaudeRunner(f.spawnFn).run(spec);
    f.stdout.end(fixture('stream-ok.jsonl').replace('"apiKeySource":"none"', '"apiKeySource":"ANTHROPIC_API_KEY"'));
    await tick();
    f.close(0);
    const r = await p;
    expect(r.status).toBe('error');
    expect(r.stderr).toContain('auth: apiKeySource=ANTHROPIC_API_KEY (subscription required)');
  });

  it('ok run', async () => {
    const f = fake();
    const p = createClaudeRunner(f.spawnFn).run(spec);
    f.stdout.end(fixture('stream-ok.jsonl'));
    await tick();
    f.close(0);
    const r = await p;
    expect(r.status).toBe('ok');
    expect(r.text).toBe('OK');
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
    expect(f.kill).not.toHaveBeenCalled();
  });

  it('handles lines split across chunks, CRLF, and a partial trailing line', async () => {
    const f = fake();
    const p = createClaudeRunner(f.spawnFn).run(spec);
    const text = fixture('stream-ok.jsonl').trimEnd().replace(/\n/g, '\r\n');
    for (let i = 0; i < text.length; i += 37) f.stdout.write(text.slice(i, i + 37));
    await tick();
    f.close(0);
    const r = await p;
    expect(r.status).toBe('ok');
    expect(r.text).toBe('OK');
    expect(r.parseErrors).toBe(0);
  });

  it('decodes multi-byte characters split across chunks', async () => {
    const f = fake();
    const p = createClaudeRunner(f.spawnFn).run(spec);
    const want = 'Xin chào ✓';
    const line = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: want, usage: {} }) + '\n';
    const buf = Buffer.from(line, 'utf8');
    const cut = buf.indexOf(Buffer.from('✓', 'utf8')) + 1; // middle of the 3-byte char
    f.stdout.write(buf.subarray(0, cut));
    f.stdout.write(buf.subarray(cut));
    await tick();
    f.close(0);
    const r = await p;
    expect(r.text).toBe(want);
    expect(r.parseErrors).toBe(0);
  });

  it('over budget kills', async () => {
    const f = fake();
    const p = createClaudeRunner(f.spawnFn).run({ ...spec, tokenBudget: 100 });
    f.stdout.write(fixture('stream-ok.jsonl'));
    await tick();
    expect(f.kill).toHaveBeenCalled();
    f.close(null);
    const r = await p;
    expect(r.status).toBe('over_budget');
  });

  it('timeout kills', async () => {
    vi.useFakeTimers();
    const f = fake();
    const p = createClaudeRunner(f.spawnFn).run({ ...spec, timeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(50);
    expect(f.kill).toHaveBeenCalled();
    f.close(null);
    const r = await p;
    expect(r.status).toBe('timeout');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves timeout via SIGKILL grace when the child ignores kill and never closes', async () => {
    vi.useFakeTimers();
    const f = fake();
    const p = createClaudeRunner(f.spawnFn).run({ ...spec, timeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(50);
    expect(f.kill).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    const r = await p;
    expect(r.status).toBe('timeout');
    expect(f.kill).toHaveBeenCalledTimes(2);
    expect(f.kill).toHaveBeenLastCalledWith('SIGKILL');
    f.close(null);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('nonzero exit without result is error with stderr tail capped', async () => {
    const f = fake();
    const p = createClaudeRunner(f.spawnFn).run(spec);
    f.stderr.write('x'.repeat(5000) + 'TAIL');
    await tick();
    f.close(1);
    const r = await p;
    expect(r.status).toBe('error');
    expect(r.stderr.length).toBe(4000);
    expect(r.stderr.endsWith('TAIL')).toBe(true);
  });

  it('spawn error resolves error once, even if close follows', async () => {
    const f = fake();
    const p = createClaudeRunner(f.spawnFn).run(spec);
    f.error(new Error('spawn claude ENOENT'));
    f.close(1);
    const r = await p;
    expect(r.status).toBe('error');
    expect(r.stderr).toContain('ENOENT');
  });

  it('a throwing spawnFn resolves error', async () => {
    const r = await createClaudeRunner(() => {
      throw new Error('boom');
    }).run(spec);
    expect(r.status).toBe('error');
    expect(r.stderr).toContain('boom');
  });
});

describe('buildChildEnv', () => {
  it('strips API-billing credentials and keeps everything else', () => {
    const env = buildChildEnv({ PATH: '/bin', ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't', HOME: '/h' });
    expect(env).toEqual({ PATH: '/bin', HOME: '/h' });
  });
  it('strips every ANTHROPIC_* key (any case) and the provider switches, keeps PATH', () => {
    const env = buildChildEnv({
      PATH: '/bin', ANTHROPIC_BASE_URL: 'u', ANTHROPIC_CUSTOM_HEADERS: 'h', anthropic_model: 'm',
      CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: '1', CLAUDE_CODE_OTHER: 'k',
    }, []);
    expect(env).toEqual({ PATH: '/bin', CLAUDE_CODE_OTHER: 'k' });
  });
  it('never passes the dashboard token to agent processes', () => {
    expect(buildChildEnv({ HUB_DASHBOARD_TOKEN: 'x'.repeat(40), PATH: '/bin' })).toEqual({ PATH: '/bin' });
  });
  it('removes every key hub/.env defined, such as the Telegram bot token', () => {
    const env = buildChildEnv({ TELEGRAM_BOT_TOKEN: 'x', PATH: '/bin', hub_other: 'y' }, ['TELEGRAM_BOT_TOKEN', 'HUB_OTHER']);
    expect(env).toEqual({ PATH: '/bin' });
  });
  it('uses the keys registered by loadHubEnv by default', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'hubenv-'));
    writeFileSync(path.join(dir, '.env'), 'TELEGRAM_BOT_TOKEN=abc\n');
    delete process.env['TELEGRAM_BOT_TOKEN'];
    try {
      loadHubEnv(dir);
      expect(buildChildEnv(process.env)['TELEGRAM_BOT_TOKEN']).toBeUndefined();
    } finally {
      delete process.env['TELEGRAM_BOT_TOKEN'];
    }
  });
  it('matches names case-insensitively (Windows)', () => {
    expect(buildChildEnv({ Anthropic_Api_Key: 'k', Path: 'x' })).toEqual({ Path: 'x' });
  });
});

describe('buildChildEnv protected keys', () => {
  it('keeps PATH even when hub/.env defines it; drops FOO and ANTHROPIC_API_KEY', () => {
    expect(buildChildEnv({ PATH: '/x', ANTHROPIC_API_KEY: 'k', FOO: 'y' }, ['PATH', 'FOO'])).toEqual({ PATH: '/x' });
  });
});
