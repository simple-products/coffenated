import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

const HTML = 'text/html; charset=utf-8';
const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.html': HTML,
};

export interface StaticFile { body: Buffer; contentType: string }

/** Read a top-level file from publicDir: the pages, the app manifest and the service worker (which must sit at / for its scope). */
export async function readPage(publicDir: string, name: 'index.html' | 'pair.html' | 'manifest.webmanifest' | 'sw.js'): Promise<StaticFile | null> {
  try {
    return { body: await readFile(path.join(publicDir, name)), contentType: TYPES[path.extname(name)] ?? HTML };
  } catch {
    return null;
  }
}

/** Read `<publicDir>/assets/<rel>`; null when the target escapes the assets directory or is unreadable. */
export async function readAsset(publicDir: string, rel: string): Promise<StaticFile | null> {
  if (rel === '' || rel.includes('\0') || rel.includes('\\')) return null;
  try {
    const root = await realpath(path.join(publicDir, 'assets'));
    const file = await realpath(path.resolve(root, rel));
    if (!file.startsWith(root + path.sep)) return null;
    const contentType = TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    return { body: await readFile(file), contentType };
  } catch {
    return null;
  }
}
