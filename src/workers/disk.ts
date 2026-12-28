import { statfsSync } from 'node:fs';

/** Free bytes for this user on the disk holding `dir`; Infinity when it cannot be read (the check then never blocks). */
export function freeBytesAt(dir: string): number {
  try {
    const s = statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return Infinity;
  }
}
