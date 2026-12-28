import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Cap test processes (default is one per core). Worker slots, the supervisor and agents' own `npx vitest run <file>`
  // share one machine; an uncapped run overloaded it and timed out git-heavy tests. Keep in step with TEST_WORKERS.
  // Git and process start-up are several times slower on Windows: git-heavy tests need more than the 5 s default.
  test: {
    include: ['tests/**/*.test.ts'], maxWorkers: 3, setupFiles: ['tests/setup.platform.ts'],
    ...(process.platform === 'win32' ? { testTimeout: 30_000 } : {}),
  },
});
