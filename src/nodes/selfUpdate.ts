import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { agentVersion } from './bundle.js';
import { NODE_API_PREFIX } from './server.js';

/** Header carrying the served bundle's version (GET /node/v1/agent.mjs). */
export const AGENT_VERSION_HEADER = 'x-hub-agent-version';

/**
 * Replace the installed agent bundle (`file`) with the coordinator's `want` version: download it with the node's
 * token, check that its bytes hash to `want` (and to the version header), write it beside the old one and rename it
 * over (atomic on one file system). The caller then stops after its running cards; the service manager (launchd
 * KeepAlive, systemd Restart=always) starts the new one. Returns a reason when it did not update.
 */
export async function selfUpdate(o: {
  coordinator: string; token: string; file: string; want: string; fetch?: typeof fetch;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const http = o.fetch ?? fetch;
  let res: Response;
  try {
    res = await http(`${o.coordinator.replace(/\/+$/, '')}${NODE_API_PREFIX}/agent.mjs`, {
      headers: { Authorization: `Bearer ${o.token}` }, signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    return { ok: false, reason: `download failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (res.status !== 200) return { ok: false, reason: `download failed (${res.status})` };
  const code = Buffer.from(await res.arrayBuffer());
  const got = agentVersion(code);
  const header = res.headers.get(AGENT_VERSION_HEADER);
  if (got !== o.want || (header !== null && header !== got)) {
    return { ok: false, reason: `the download is version ${got}, expected ${o.want}` };
  }
  const tmp = `${o.file}.download`;
  try {
    writeFileSync(tmp, code);
    renameSync(tmp, o.file);
  } catch (err) {
    rmSync(tmp, { force: true });
    return { ok: false, reason: `could not replace ${o.file}: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true };
}
