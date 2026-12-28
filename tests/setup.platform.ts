import { setSandboxMode } from '../src/workers/seatbelt.js';

// Off macOS there is no sandbox-exec: run the suite as a hub configured with `"sandbox": "none"` (what `hub setup`
// requires there), so card and check flows are tested. The Seatbelt-specific tests are skipped off macOS.
if (process.platform !== 'darwin') setSandboxMode('none');

// Git for Windows marks every .git hidden (core.hideDotFiles), and Windows will not open a hidden file for writing:
// tests that tamper with a worktree's .git pointer need it to stay a plain file.
// A global core.autocrlf=true (the Git for Windows default) would check fixture files out with CRLF, so the fake
// agents' text edits would not match.
if (process.platform === 'win32') {
  let n = Number(process.env['GIT_CONFIG_COUNT'] ?? '0');
  for (const [key, value] of [['core.hideDotFiles', 'false'], ['core.autocrlf', 'false']] as const) {
    process.env[`GIT_CONFIG_KEY_${String(n)}`] = key;
    process.env[`GIT_CONFIG_VALUE_${String(n)}`] = value;
    n += 1;
  }
  process.env['GIT_CONFIG_COUNT'] = String(n);
}
