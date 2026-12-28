import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Card } from '../src/approvals/cardStore.js';
import { bootstrap } from '../src/bootstrap.js';
import { main } from '../src/cli.js';

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'cli-task-'));
  mkdirSync(path.join(root, 'repo'));
  const configPath = path.join(root, 'hub.config.json');
  writeFileSync(configPath, JSON.stringify({ observedRepoPath: 'repo', dataDir: 'data', secretEnvFiles: [] }));
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
  const run = (...argv: string[]) => main([...argv, '--config', configPath], io, { env: {} });
  const card = (id: string): Card | null => {
    const boot = bootstrap(configPath, { env: {} });
    try { return boot.cards.get(id); } finally { boot.store.close(); }
  };
  const lastOut = () => out[out.length - 1] ?? '';
  return { run, card, out, err, lastOut, configPath, io };
}

beforeEach(() => {
  vi.stubEnv('HUB_TELEGRAM_TOKEN', '');
  vi.stubEnv('HUB_TELEGRAM_CHAT_ID', '');
});

describe('hub task', () => {
  it('propose prints an id and leaves an open proposal, for the hub worker by default', async () => {
    const s = setup();
    expect(await s.run('task', 'propose', '--title', 'Run npm audit fix', '--detail', 'In-range fixes only')).toBe(0);
    const id = s.lastOut();
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(s.card(id)).toMatchObject({ kind: 'task', status: 'open', source: 'claude', runner: 'hub', detail: 'In-range fixes only' });
  });

  it('propose --runner claude keeps it for a Claude session; a bad runner or empty title exits 1', async () => {
    const s = setup();
    expect(await s.run('task', 'propose', '--title', 'T', '--runner', 'claude')).toBe(0);
    expect(s.card(s.lastOut())?.runner).toBe('claude');
    expect(await s.run('task', 'propose', '--title', 'T', '--runner', 'robot')).toBe(1);
    expect(await s.run('task', 'propose', '--title', '  ')).toBe(1);
    expect(s.err.join('\n')).toMatch(/title must be/);
  });

  it('--role researcher is stored and listed; default fixer; an unknown role exits 1 and creates nothing', async () => {
    const s = setup();
    expect(await s.run('task', 'propose', '--title', 'Market scan', '--role', 'researcher')).toBe(0);
    const id = s.lastOut();
    expect(s.card(id)).toMatchObject({ workerRole: 'researcher', runner: 'hub', status: 'open' });
    expect(await s.run('task', 'start', '--title', 'Own research', '--role', 'researcher')).toBe(0);
    expect(s.card(s.lastOut())).toMatchObject({ workerRole: 'researcher', status: 'running' });
    expect(await s.run('task', 'propose', '--title', 'Plain')).toBe(0);
    expect(s.card(s.lastOut())?.workerRole).toBe('fixer');
    expect(await s.run('task', 'list')).toBe(0);
    expect(s.out).toContain(`${id} open hub researcher Market scan`);
    const before = s.out.length;
    expect(await s.run('task', 'propose', '--title', 'Nope', '--role', 'tester')).toBe(1);
    expect(s.out.length).toBe(before);
    expect(s.err.join('\n')).toMatch(/--role must be one of: fixer, researcher/);
  });

  it('--module puts the task in a configured module; omitted → project; unknown exits 1 and creates nothing', async () => {
    const s = setup();
    expect(await s.run('task', 'propose', '--title', 'Web fix', '--module', 'web')).toBe(0);
    expect(s.card(s.lastOut())?.moduleId).toBe('web');
    expect(await s.run('task', 'start', '--title', 'Api fix', '--module', 'api')).toBe(0);
    expect(s.card(s.lastOut())).toMatchObject({ moduleId: 'api', status: 'running' });
    expect(await s.run('task', 'propose', '--title', 'Anywhere')).toBe(0);
    expect(s.card(s.lastOut())?.moduleId).toBe('project');
    const before = s.out.length;
    expect(await s.run('task', 'propose', '--title', 'Nope', '--module', 'no-such-module')).toBe(1);
    expect(s.out.length).toBe(before);
    expect(s.err.join('\n')).toMatch(/--module must be project or one of: .*web/);
  });

  it('next exits 3 with nothing approved, then prints the approved task', async () => {
    const s = setup();
    await s.run('task', 'propose', '--title', 'Do it', '--runner', 'claude');
    const id = s.lastOut();
    expect(await s.run('task', 'next')).toBe(3);
    expect(await s.run('card', 'approve', id)).toBe(0);
    expect(s.card(id)).toMatchObject({ status: 'approved', decidedVia: 'cli' });
    expect(await s.run('task', 'next')).toBe(0);
    expect(s.lastOut()).toBe(`${id}\tDo it`);
  });

  it('claim, note and done carry a task to done with its branch', async () => {
    const s = setup();
    await s.run('task', 'propose', '--title', 'Do it', '--runner', 'claude');
    const id = s.lastOut();
    await s.run('card', 'approve', id);
    expect(await s.run('task', 'claim', id)).toBe(0);
    expect(s.lastOut()).toBe('running');
    expect(await s.run('task', 'note', id, 'tests', 'green')).toBe(0);
    expect(await s.run('task', 'done', id, '--branch', 'feat/x', '--result', 'ok')).toBe(0);
    expect(s.card(id)).toMatchObject({ status: 'done', branch: 'feat/x', result: 'ok' });
    const boot = bootstrap(s.configPath, { env: {} });
    expect(boot.cards.notes(id).map((n) => n.text)).toEqual(['tests green']);
    boot.store.close();
    expect(await s.run('task', 'claim', id)).toBe(1);
  });

  it('start creates running self-directed work; fail ends it', async () => {
    const s = setup();
    expect(await s.run('task', 'start', '--title', 'Round 10')).toBe(0);
    const id = s.lastOut();
    expect(s.card(id)).toMatchObject({ status: 'running', source: 'claude', runner: 'claude' });
    expect(await s.run('task', 'fail', id, '--result', 'tests red')).toBe(0);
    expect(s.card(id)?.status).toBe('failed');
  });

  it('a note starting with "-" needs --; without it the CLI says so instead of crashing', async () => {
    const s = setup();
    await s.run('task', 'start', '--title', 'T');
    const id = s.lastOut();
    expect(await main(['task', 'note', id, '-x is a bullet', '--config', s.configPath], s.io, { env: {} })).toBe(1);
    expect(s.err[s.err.length - 1]).toContain('put -- before it');
    expect(await main(['task', 'note', id, '--config', s.configPath, '--', '- a bullet note'], s.io, { env: {} })).toBe(0);
    const boot = bootstrap(s.configPath, { env: {} });
    expect(boot.cards.notes(id).map((n) => n.text)).toEqual(['- a bullet note']);
    boot.store.close();
  });

  it('note or done on an unknown id exits 1; done without --result exits 1', async () => {
    const s = setup();
    expect(await s.run('task', 'note', 'deadbeef', 'x')).toBe(1);
    expect(await s.run('task', 'done', 'deadbeef', '--result', 'ok')).toBe(1);
    await s.run('task', 'start', '--title', 'T');
    expect(await s.run('task', 'done', s.lastOut())).toBe(1);
  });

  it('list prints live task cards', async () => {
    const s = setup();
    await s.run('task', 'start', '--title', 'Round 10');
    const id = s.lastOut();
    expect(await s.run('task', 'list')).toBe(0);
    expect(s.lastOut()).toBe(`${id} running claude Round 10`);
  });

  it('approving a Claude-session task from the CLI never runs a hub worker on it', async () => {
    const s = setup();
    await s.run('task', 'propose', '--title', 'Mine', '--runner', 'claude');
    const id = s.lastOut();
    const runCard = vi.fn();
    expect(await main(['card', 'approve', id, '--config', s.configPath], s.io, { env: {}, runCard })).toBe(0);
    expect(runCard).not.toHaveBeenCalled();
    expect(s.lastOut()).toMatch(/waiting for the Claude session/);
    expect(s.card(id)?.status).toBe('approved');
  });
});

describe('hub task --depends-on and hub task deps', () => {
  /** Write the hub's own SQLite directly (the worker's finish, or an approval from before the gate). */
  const sql = (configPath: string, query: string, ...args: string[]) => {
    const db = new DatabaseSync(path.join(path.dirname(configPath), 'data', 'hub.db'));
    try { db.prepare(query).run(...args); } finally { db.close(); }
  };
  const finish = (configPath: string, id: string, result = 'branch hub/x · checks passed · integrated') =>
    sql(configPath, "UPDATE approvals SET status = 'done', result = ? WHERE id = ?", result, id);

  it('propose --depends-on takes ids and prefixes (comma-separated) and stores full ids', async () => {
    const s = setup();
    await s.run('task', 'propose', '--title', 'Time machine 1');
    const one = s.lastOut();
    await s.run('task', 'propose', '--title', 'Time machine 2');
    const two = s.lastOut();
    expect(await s.run('task', 'propose', '--title', 'Time machine 3', '--depends-on', `${one.slice(0, 5)}, ${two}`)).toBe(0);
    const three = s.lastOut();
    expect(s.card(three)?.dependsOn).toEqual([one, two]);
    expect(await s.run('task', 'list')).toBe(0);
    expect(s.out).toContain(`${three} open hub Time machine 3 (depends on ${one},${two})`);
  });

  it('propose --depends-on with an unknown or too short id exits 1 and creates nothing', async () => {
    const s = setup();
    expect(await s.run('task', 'propose', '--title', 'X', '--depends-on', 'deadbeef')).toBe(1);
    expect(s.err.join('\n')).toMatch(/no card matches deadbeef/);
    expect(await s.run('task', 'propose', '--title', 'X', '--depends-on', 'ab')).toBe(1);
    expect(s.err.join('\n')).toMatch(/not a card id: ab/);
    expect(await s.run('task', 'list')).toBe(0);
    expect(s.out).toEqual([]);
  });

  it('deps wires an existing card, shows what it waits for, and clears with no list', async () => {
    const s = setup();
    await s.run('task', 'propose', '--title', 'First');
    const one = s.lastOut();
    await s.run('task', 'propose', '--title', 'Second');
    const two = s.lastOut();
    expect(await s.run('task', 'deps', two.slice(0, 6), '--depends-on', one)).toBe(0);
    expect(s.lastOut()).toBe(`${two} waits for: ${one} First (open)`);
    expect(s.card(two)?.dependsOn).toEqual([one]);
    expect(await s.run('task', 'deps', one, '--depends-on', two)).toBe(1);
    expect(s.err.join('\n')).toMatch(/cycle/);
    finish(s.configPath, one);
    expect(await s.run('task', 'deps', two, '--depends-on', one)).toBe(0);
    expect(s.lastOut()).toBe(`${two} depends on ${one}; all done and integrated`);
    expect(await s.run('task', 'deps', two)).toBe(0);
    expect(s.lastOut()).toBe(`${two} has no dependencies`);
    expect(s.card(two)?.dependsOn).toEqual([]);
    expect(await s.run('task', 'deps', 'ffffffff', '--depends-on', one)).toBe(1);
  });

  it('hub card approve works while a dependency waits (the card then waits approved)', async () => {
    const s = setup();
    await s.run('task', 'propose', '--title', 'First', '--runner', 'claude');
    const one = s.lastOut();
    await s.run('task', 'propose', '--title', 'Second', '--runner', 'claude', '--depends-on', one);
    const two = s.lastOut();
    expect(await s.run('card', 'approve', two)).toBe(0);
    expect(s.card(two)?.status).toBe('approved');
    expect(await s.run('task', 'claim', two)).toBe(1);
    expect(s.err.join('\n')).toContain(`waits for: ${one} First (open)`);
  });

  it('task next skips an approved Claude task whose dependency is not integrated', async () => {
    const s = setup();
    await s.run('task', 'propose', '--title', 'First', '--runner', 'claude');
    const one = s.lastOut();
    await s.run('task', 'propose', '--title', 'Second', '--runner', 'claude', '--depends-on', one);
    const two = s.lastOut();
    sql(s.configPath, "UPDATE approvals SET status = 'approved', decided_at = 'x' WHERE id = ?", two);
    expect(await s.run('task', 'next')).toBe(3);
    expect(await s.run('task', 'claim', two)).toBe(1);
    expect(s.err.join('\n')).toContain(`waits for: ${one} First (open)`);
  });
});
