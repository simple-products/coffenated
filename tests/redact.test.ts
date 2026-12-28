import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRedactor, loadKnownSecrets } from '../src/redact.js';

describe('redactor', () => {
  it('redacts known env value inside prose', () => {
    const r = createRedactor(['hunter2hunter2']);
    expect(r.text('pw is hunter2hunter2 ok')).toBe('pw is [REDACTED] ok');
  });
  it('ignores short known values', () => {
    expect(createRedactor(['abc']).text('abc def')).toBe('abc def');
  });
  it('redacts telegram token', () => {
    const t = '123456789:' + 'A'.repeat(35);
    expect(createRedactor([]).text(`bot ${t} end`)).toBe('bot [REDACTED] end');
  });
  it('redacts anthropic key', () => {
    expect(createRedactor([]).text('k sk-ant-abcdefghijklmnopqrstuv!')).toBe('k [REDACTED]!');
  });
  it('redacts PEM block', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nabc\ndef\n-----END RSA PRIVATE KEY-----';
    expect(createRedactor([]).text(`x\n${pem}\ny`)).toBe('x\n[REDACTED]\ny');
  });
  it('redacts ovpn <key> block', () => {
    expect(createRedactor([]).text('a\n<key>\nline1\nline2\n</key>\nb')).toBe('a\n[REDACTED]\nb');
  });
  it('redacts bearer header', () => {
    expect(createRedactor([]).text('Authorization: Bearer abc.def-123==')).toBe('Authorization: [REDACTED]');
  });
  it('redacts bearer case-insensitively', () => {
    const r = createRedactor([]);
    expect(r.text('authorization: bearer abc.def-123')).toBe('authorization: [REDACTED]');
    expect(r.text('BEARER abc.def-123')).toBe('[REDACTED]');
  });
  it('replaces the longest known secret first', () => {
    expect(createRedactor(['secretvalue', 'secretvalue-long']).text('secretvalue-long')).toBe('[REDACTED]');
  });
  it('is safe on large strings', () => {
    const big = 'a'.repeat(2_000_000) + ' <key> no end';
    const start = Date.now();
    expect(createRedactor(['hunter2hunter2']).text(big)).toBe('a'.repeat(2_000_000) + ' [REDACTED]');
    expect(Date.now() - start).toBeLessThan(2000);
  });
  it('redacts telegram token in a URL', () => {
    const t = '123456789:' + 'A'.repeat(35);
    expect(createRedactor([]).text(`https://api.telegram.org/bot${t}/sendMessage`)).toBe(
      'https://api.telegram.org/bot[REDACTED]/sendMessage',
    );
  });
  it('redacts telegram token ending in - at end of string', () => {
    const t = '123456789:' + 'A'.repeat(34) + '-';
    expect(createRedactor([]).text(`tok ${t}`)).toBe('tok [REDACTED]');
  });
  it('redacts unterminated PEM block to end of string', () => {
    expect(createRedactor([]).text('out\n-----BEGIN PRIVATE KEY-----\nMIIabc')).toBe('out\n[REDACTED]');
  });
  it('redacts unterminated ovpn block to end, closed block only the block', () => {
    const r = createRedactor([]);
    expect(r.text('x <cert>\nabc')).toBe('x [REDACTED]');
    expect(r.text('<ca>\nabc\n</ca> tail')).toBe('[REDACTED] tail');
  });
  it('value() handles circular references', () => {
    const o: Record<string, unknown> = { a: 'hi' };
    o.self = o;
    expect(createRedactor([]).value(o)).toEqual({ a: 'hi', self: '[Circular]' });
  });
  it('value() does not mark shared non-circular refs', () => {
    const shared = { n: 1 };
    expect(createRedactor([]).value({ a: shared, b: shared })).toEqual({ a: { n: 1 }, b: { n: 1 } });
  });
  it('value() truncates very deep nesting', () => {
    let o: Record<string, unknown> = { leaf: 'x' };
    for (let i = 0; i < 100_000; i++) o = { c: o };
    expect(() => createRedactor([]).value(o)).not.toThrow();
  });
  it('value() survives throwing getters', () => {
    const o = {
      ok: 'fine',
      get bad(): string {
        throw new Error('boom');
      },
    };
    expect(createRedactor([]).value(o)).toEqual({ ok: 'fine', bad: '[REDACTED]' });
  });
  it('value() redacts by key and by content', () => {
    const out = createRedactor([]).value({ password: 'x', nested: [{ note: 'token sk-ant-abcdefghijklmnopqrstuv' }] });
    expect(out).toEqual({ password: '[REDACTED]', nested: [{ note: 'token [REDACTED]' }] });
  });
});

describe('loadKnownSecrets', () => {
  it('parses env', () => {
    const dir = mkdtempSync(join(tmpdir(), 'redact-'));
    const f = join(dir, '.env');
    writeFileSync(f, 'DB_PASSWORD="s3cretvalue1"\nPORT=3001\n');
    expect(loadKnownSecrets([f, join(dir, 'missing')])).toEqual(['s3cretvalue1']);
    expect(loadKnownSecrets([join(dir, 'nope')])).toEqual([]);
  });
  it('throws on read errors other than ENOENT (unreadable means unredacted)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'redact-'));
    mkdirSync(join(dir, 'adir'));
    expect(() => loadKnownSecrets([join(dir, 'adir')])).toThrow(/EISDIR/);
  });
  it('ignores inline comments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'redact-'));
    const f = join(dir, '.env');
    writeFileSync(f, 'A_SECRET="quotedval1" # note\nB_TOKEN=plainval12 # note\nC_KEY=has#hash12\n');
    expect(loadKnownSecrets([f])).toEqual(['quotedval1', 'plainval12', 'has#hash12']);
  });
});

describe('URL credentials', () => {
  const r = createRedactor([]);
  it('masks the password in scheme://user:secret@host', () => {
    expect(r.text('remote https://bob:p4ss-w0rd@github.com/o/r ok')).toBe('remote https://bob:[REDACTED]@github.com/o/r ok');
    expect(r.text('postgres://app:hunter2@db:5432/x')).toBe('postgres://app:[REDACTED]@db:5432/x');
  });
  it('masks a bare token userinfo for https', () => {
    expect(r.text('fetch https://ghp_abc123TOKEN@github.com/o/r')).toBe('fetch https://[REDACTED]@github.com/o/r');
  });
  it('leaves URLs without credentials alone', () => {
    const s = 'see https://github.com/o/r and ssh://host/path and mail a@b.c';
    expect(r.text(s)).toBe(s);
  });
});

describe('URL redaction performance', () => {
  it('handles 100 kB of "a." without backtracking blow-up', () => {
    const r = createRedactor([]);
    const input = 'a.'.repeat(50_000);
    const t0 = performance.now();
    expect(r.text(input)).toBe(input);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
