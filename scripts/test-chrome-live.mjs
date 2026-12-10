#!/usr/bin/env node
/**
 * Live Chrome smoke suite runner.
 *
 * Runs `packages/chrome/test/live.test.ts` (the raw CDP packages) and
 * `src/main/engine/chrome-engine.live.test.ts` (the app's engine launch path)
 * against the Chrome installed on this machine. Both suites are skipped by
 * default, so this script is the only thing that turns them on: it sets
 * `CHROME_SMOKE=1` in the child's environment instead of relying on shell
 * syntax, which keeps it cross-platform.
 *
 * It is not part of `test:sdk` or any gate; CI stays hermetic.
 *
 * Usage: npm run test:chrome:live
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

const child = spawn(
  process.execPath,
  [
    '--import',
    './scripts/sdk-package-register.mjs',
    '--test',
    'packages/chrome/test/live.test.ts',
    'src/main/engine/chrome-engine.live.test.ts',
  ],
  {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, CHROME_SMOKE: '1' },
  },
);

child.on('error', (error) => {
  console.error(`failed to start the Chrome live suite: ${error.message}`);
  process.exitCode = 1;
});

child.on('exit', (code, signal) => {
  if (signal) {
    console.error(`the Chrome live suite terminated by ${signal}`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = code ?? 1;
});
