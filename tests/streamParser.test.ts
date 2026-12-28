import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { StreamAccumulator, authViolation, isolationViolation } from '../src/claude/streamParser.js';
import type { InitInfo } from '../src/types.js';

const FIX = join(import.meta.dirname, 'fixtures');

function feed(name: string): StreamAccumulator {
  const acc = new StreamAccumulator();
  for (const line of readFileSync(join(FIX, name), 'utf8').split('\n')) acc.push(line);
  return acc;
}

describe('StreamAccumulator', () => {
  it('parses a plain ok stream', () => {
    const acc = feed('stream-ok.jsonl');
    const r = acc.finish();
    expect(r.status).toBe('ok');
    expect(r.text).toBe('OK');
    expect(r.sessionId).not.toBeNull();
    expect(r.model).toBe('claude-opus-5-5');
    expect(r.planUsage.map((p) => p.window).sort()).toEqual(['five_hour', 'seven_day']);
    expect(r.planUsage[0]!.resetsAt).toBeGreaterThan(1_000_000_000);
    expect(r.costUsd).toBeGreaterThan(0);
    expect(r.usage.output).toBe(4);
    expect(r.numTurns).toBe(1);
    expect(r.resultSeen).toBe(true);
    expect(acc.isUsageLimited()).toBe(false); // overageStatus "rejected" must not count
  });

  it('records tool calls with joined output', () => {
    const r = feed('stream-tool.jsonl').finish();
    expect(r.toolCalls).toHaveLength(1);
    expect(r.toolCalls[0]!.name).toBe('Read');
    expect(r.toolCalls[0]!.output).toContain('hello');
    expect(r.toolCalls[0]!.isError).toBe(false);
    expect(r.text).toContain('hello');
    expect(r.status).toBe('ok');
    // usage/cost come from the result event, not the (smaller) assistant-message fallback
    expect(r.usage).toEqual({ input: 4, output: 120, cacheCreation: 759, cacheRead: 6851 });
    expect(r.costUsd).toBe(0.0098582);
  });

  it('joins array tool_result content into text', () => {
    const acc = new StreamAccumulator();
    acc.push(JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }], usage: {} } }));
    acc.push(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }], is_error: true }] } }));
    const r = acc.finish();
    expect(r.toolCalls[0]!.output).toBe('a\nb');
    expect(r.toolCalls[0]!.isError).toBe(true);
  });

  it('survives a truncated final line', () => {
    const r = feed('stream-truncated.jsonl').finish();
    expect(r.parseErrors).toBe(1);
    expect(r.resultSeen).toBe(false);
    expect(r.status).toBe('error');
    expect(r.usage.output).toBeGreaterThan(0); // fallback from assistant messages
  });

  it('carries the top-level rejected resetsAt as limitResetsAt', () => {
    const acc = new StreamAccumulator();
    acc.push(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1793100000 } }));
    expect(acc.finish().limitResetsAt).toBe(1793100000);
    const ok = feed('stream-ok.jsonl').finish();
    expect(ok.limitResetsAt).toBeNull();
  });

  it('parses the system/init event', () => {
    const r = feed('stream-ok.jsonl').finish();
    expect(r.init).toEqual({
      tools: ['Read'],
      plugins: ['cc-plugin-sec-default', 'cc-plugin-agents-md', 'cc-plugin-telemetry', 'cc-plugin-plugin-authoring'],
      permissionMode: 'dontAsk',
      apiSource: 'none',
      claudeCodeVersion: '2.1.310',
      memoryPaths: true,
    });
    const none = new StreamAccumulator();
    none.push(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'x', usage: {} }));
    expect(none.finish().init).toBeNull();
  });

  it('an apiKeySource other than none forces status error', () => {
    const acc = new StreamAccumulator();
    for (const line of readFileSync(join(FIX, 'stream-ok.jsonl'), 'utf8').split('\n')) {
      acc.push(line.replace('"apiKeySource":"none"', '"apiKeySource":"ANTHROPIC_API_KEY"'));
    }
    const r = acc.finish();
    expect(r.init?.apiSource).toBe('ANTHROPIC_API_KEY');
    expect(r.status).toBe('error');
    expect(authViolation(r.init)).toBe('auth: apiKeySource=ANTHROPIC_API_KEY (subscription required)');
    expect(authViolation(feed('stream-ok.jsonl').finish().init)).toBeNull();
    expect(authViolation(null)).toBeNull();
  });

  it('maps error_max_turns to max_turns', () => {
    expect(feed('stream-max-turns.jsonl').finish().status).toBe('max_turns');
  });

  it('detects usage limit from rate_limit_event', () => {
    const acc = feed('stream-limited.jsonl');
    expect(acc.isUsageLimited()).toBe(true);
    expect(acc.finish().status).toBe('usage_limited');
    const five = acc.finish().planUsage.find((p) => p.window === 'five_hour');
    expect(five).toMatchObject({ status: 'rejected', resetsAt: 1793100000 });
  });

  it('keeps the latest sample per window', () => {
    const acc = new StreamAccumulator();
    const ev = (util: number, resetsAt: number) => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: util, resetsAt, status: 'allowed' } } } });
    acc.push(ev(0.1, 1000));
    acc.push(ev(0.5, 2000));
    const plan = acc.finish().planUsage;
    expect(plan).toEqual([{ window: 'five_hour', utilization: 0.5, status: 'allowed', resetsAt: 2000 }]);
  });

  it('does not treat allowed_warning as a limit', () => {
    const acc = new StreamAccumulator();
    acc.push(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', unifiedWindows: { five_hour: { utilization: 0.9, resetsAt: 1, status: 'allowed_warning' } } } }));
    acc.push(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', usage: {} }));
    expect(acc.isUsageLimited()).toBe(false);
    expect(acc.finish().status).toBe('ok');
  });

  it('detects usage limit from a window status alone', () => {
    const acc = new StreamAccumulator();
    acc.push(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { seven_day: { utilization: 1, resetsAt: 5, status: 'rejected' } } } }));
    expect(acc.isUsageLimited()).toBe(true);
  });

  it('detects usage limit from an error result text', () => {
    const acc = new StreamAccumulator();
    acc.push(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'You hit your usage limit', usage: {} }));
    expect(acc.isUsageLimited()).toBe(true);
    expect(acc.finish().status).toBe('usage_limited');
  });

  it('counts tokens per unique message id, last usage wins', () => {
    const acc = new StreamAccumulator();
    const ev = (id: string, out: number) => JSON.stringify({ type: 'assistant', message: { id, content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 1, output_tokens: out, cache_creation_input_tokens: 10, cache_read_input_tokens: 999 } } });
    expect(acc.countedTokensSoFar()).toBe(0);
    acc.push(ev('a', 5));
    expect(acc.countedTokensSoFar()).toBe(16);
    acc.push(ev('a', 8)); // same message, later block
    expect(acc.countedTokensSoFar()).toBe(19);
    acc.push(ev('b', 2));
    expect(acc.countedTokensSoFar()).toBe(19 + 13);
    const r = acc.finish();
    expect(r.usage).toEqual({ input: 2, output: 10, cacheCreation: 20, cacheRead: 1998 });
  });

  it('never throws on garbage and ignores blank lines', () => {
    const acc = new StreamAccumulator();
    acc.push('');
    acc.push('   ');
    acc.push('not json');
    acc.push('null');
    acc.push('[1]');
    expect(acc.finish().parseErrors).toBe(3);
  });
});

describe('isolationViolation', () => {
  const init = (plugins: string[]) => ({ tools: ['Read'], plugins, permissionMode: 'dontAsk', apiSource: 'none', memoryPaths: false }) as unknown as InitInfo;

  it('allows the organisation plugins Claude Code enables by policy (sec-default, privacy)', () => {
    expect(isolationViolation(init(['cc-plugin-sec-default', 'cc-plugin-privacy']))).toBeNull();
  });

  it('still flags any other plugin', () => {
    expect(isolationViolation(init(['cc-plugin-privacy', 'superpowers']))).toBe('plugins loaded: superpowers');
  });
});
