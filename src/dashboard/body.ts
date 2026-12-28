import type http from 'node:http';

export type JsonBody = { ok: true; value: unknown } | { ok: false; status: 400 | 413 };

/**
 * Read a JSON request body of at most `maxBytes`. Past the cap it stops reading (pause, as discardBody does) and
 * reports 413 without parsing; the caller's response should carry `Connection: close`. Bad JSON is 400.
 */
export function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<JsonBody> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let seen = 0;
    let settled = false;
    const settle = (out: JsonBody): void => {
      if (settled) return;
      settled = true;
      resolve(out);
    };
    req.on('error', () => settle({ ok: false, status: 400 }));
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      seen += chunk.length;
      if (seen > maxBytes) {
        req.pause();
        settle({ ok: false, status: 413 });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        settle({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown });
      } catch {
        settle({ ok: false, status: 400 });
      }
    });
  });
}
