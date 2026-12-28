import { readFileSync } from 'node:fs';
import { NODE_API_PREFIX } from './server.js';

/** install.sh beside this module (read per request: small, and edits apply without a restart). */
const INSTALL_SH = new URL('./install.sh', import.meta.url);

/** The address nodes use for the node API: config nodes.url, else http://host:port. */
export function nodeApiUrl(at: { host: string; port: number; url?: string | undefined }): string {
  if (at.url) return at.url;
  const host = at.host.includes(':') ? `[${at.host}]` : at.host;
  return `http://${host}:${at.port}`;
}

/**
 * The node installer (GET /node/v1/install.sh), for macOS and Linux:
 *   curl -fsSL <url>/node/v1/install.sh | sh                      (or: … | sh -s -- --slots 2, … | sh -s -- --uninstall)
 * It needs only curl, git and Claude Code (logged in). It installs Node.js 26 from nodejs.org (checksum-verified) when
 * no Node 26+ is on PATH, asks for the node token on the terminal (never on the command line) and keeps it in a
 * mode-600 env file, downloads the agent bundle from the coordinator, and runs it as a login service (launchd
 * LaunchAgent on macOS, systemd user unit on Linux) that restarts it, including after it updates itself.
 * Everything lives in ~/.development-hub-node (HUB_NODE_HOME) and ~/.config/development-hub/node.env.
 */
export function installScript(url: string): string {
  const quoted = `'${url.replace(/'/g, `'\\''`)}'`;
  return readFileSync(INSTALL_SH, 'utf8').replace(/\r\n/g, '\n')
    .replace('__HUB_URL__', () => quoted).replace('__API__', () => NODE_API_PREFIX);
}
