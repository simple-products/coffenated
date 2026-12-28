import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

const BOM = '\uFEFF';

/**
 * Keys loaded from hub/.env by `loadHubEnv`. Module-level registry, written once at startup by
 * `loadHubEnv` and read by the agent child-env builder, so hub-private settings (bot tokens, ...)
 * are never inherited by agent processes.
 */
const loadedKeys = new Set<string>();

/** The keys the last `loadHubEnv` calls found in hub/.env (a copy). */
export const hubEnvKeys = (): string[] => [...loadedKeys];

/**
 * Load `<dir>/.env` into process.env (existing variables win) and return every key the file defines.
 * A leading UTF-8 BOM (PowerShell writes one) is stripped so the first key is not mangled.
 * A missing file is fine and returns an empty list.
 */
export function loadHubEnv(dir: string): string[] {
  const file = path.join(dir, '.env');
  if (!existsSync(file)) return [];
  const text = readFileSync(file, 'utf8');
  const parsed = parseEnv(text.startsWith(BOM) ? text.slice(1) : text);
  const keys = Object.keys(parsed);
  for (const key of keys) {
    if (process.env[key] === undefined) process.env[key] = parsed[key];
    loadedKeys.add(key);
  }
  return keys;
}
