import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { HUB_DIR } from '../hubDir.js';

/**
 * The worker-node agent as one file: `src/nodes/nodeMain.ts` and everything it imports (yaml and zod included) bundled
 * by esbuild into an ES module that needs only Node.js 26+. The coordinator builds it from its own source, so a node
 * always runs the coordinator's version, and serves it to nodes (GET /node/v1/agent.mjs; see server.ts and the
 * installer in installScript.ts). Nothing secret goes into it: the node's token stays in the node's own env file.
 */
export interface AgentBuild {
  code: Buffer;
  /** First 16 hex characters of the code's sha256: what nodes report and compare (capabilities.version). */
  version: string;
}

/** The version id of a bundle's bytes. */
export const agentVersion = (code: Buffer | string): string => createHash('sha256').update(code).digest('hex').slice(0, 16);

export async function buildNodeAgent(hubDir: string = HUB_DIR): Promise<AgentBuild> {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.join(hubDir, 'src', 'nodes', 'nodeMain.ts')],
    bundle: true, platform: 'node', format: 'esm', target: 'node26', write: false, minify: false, legalComments: 'none',
    absWorkingDir: hubDir, logLevel: 'silent',
    // The checks run reporter/frontendSmoke.ts by path ({smokeScript}): the agent writes this copy beside itself.
    define: {
      __HUB_NODE_BUNDLE__: 'true',
      __HUB_SMOKE_SOURCE__: JSON.stringify(readFileSync(path.join(hubDir, 'src', 'reporter', 'frontendSmoke.ts'), 'utf8')),
    },
    // CommonJS dependencies inside an ES module still call require() for node built-ins.
    banner: { js: "import { createRequire as __hubRequire } from 'node:module';\nconst require = __hubRequire(import.meta.url);" },
  });
  const file = out.outputFiles[0];
  if (!file) throw new Error('the node agent build produced no output');
  const code = Buffer.from(file.contents);
  return { code, version: agentVersion(code) };
}

/** Build once, on first use; a failed build is retried on the next call. */
export function lazyAgentBuild(builder: () => Promise<AgentBuild> = () => buildNodeAgent()): {
  get(): Promise<AgentBuild>;
  /** The version once built, else null. */
  version(): string | null;
} {
  let pending: Promise<AgentBuild> | null = null;
  let done: AgentBuild | null = null;
  return {
    get() {
      pending ??= builder().then((b) => { done = b; return b; }, (err: unknown) => { pending = null; throw err; });
      return pending;
    },
    version: () => done?.version ?? null,
  };
}
