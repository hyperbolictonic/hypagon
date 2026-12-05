/**
 * Guards the `npm test` manifest itself. A *.test.mjs file that exists on disk
 * but is missing from package.json's test script is a silently skipped suite -
 * it passed review, it never ran. (Exactly this happened: check-encoding's
 * tests were orphaned for two releases because a script edit quietly did not
 * match.)
 *
 * Adopter repos receive these tests as reference but may not wire them into
 * their own `npm test`; there the guard skips instead of failing.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]$/, '');

/** Test files in a scan dir, as repo-relative POSIX paths. An installed copy has
 * `scripts/` without the kit's `presets/`, so a missing directory means "none",
 * not a crash that makes the install look broken. */
function testFilesIn(dir) {
  const abs = path.join(ROOT, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs)
    .filter((f) => f.endsWith('.test.mjs'))
    .map((f) => `${dir}/${f}`)
    .sort();
}

test('npm test runs every test file (no orphaned suites)', (t) => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  // An adopter may have no plain `test` script at all; the skip below is the
  // contract, so the read must not throw before it.
  const declared = new Set(
    (pkg.scripts?.test ?? '').split(/\s+/).filter((part) => part.endsWith('.test.mjs')),
  );
  const onDisk = [...testFilesIn('scripts/anti-slop'), ...testFilesIn('presets')];

  if (declared.size === 0) {
    t.skip('this package does not run the gate suites in scripts.test');
    return;
  }

  const notRun = onDisk.filter((f) => !declared.has(f));
  assert.deepEqual(notRun, [], `test file(s) exist but are not in scripts.test: ${notRun.join(', ')}`);

  const missing = [...declared].filter((f) => !onDisk.includes(f));
  assert.deepEqual(missing, [], `scripts.test names file(s) that do not exist: ${missing.join(', ')}`);
});

test('an adopter with no scripts.test skips instead of crashing (#76)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-manifest-'));
  try {
    cpSync(
      fileURLToPath(import.meta.url),
      path.join(dir, 'scripts', 'anti-slop', 'test-manifest.test.mjs'),
      { recursive: false },
    );
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'consumer', version: '1.0.0' }));
    const result = spawnSync(
      process.execPath,
      ['--test', 'scripts/anti-slop/test-manifest.test.mjs'],
      { cwd: dir, encoding: 'utf8' },
    );
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 0, output);
    assert.doesNotMatch(output, /TypeError/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
