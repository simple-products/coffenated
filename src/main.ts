import { loadHubEnv } from './env.js';
import { HUB_HOME } from './hubDir.js';

/** Process entry point: runs unconditionally (no argv[1] comparison, so symlinks/junctions/mapped drives work). */
async function run(): Promise<void> {
  // Before anything reads process.env (HUB_CONFIG, HUB_TELEGRAM_TOKEN); resolved from this module, never process.cwd().
  loadHubEnv(HUB_HOME);
  const { main } = await import('./cli.js');
  process.exitCode = await main(process.argv.slice(2), { out: console.log, err: console.error });
}

run().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
