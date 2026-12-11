/**
 * Integration tests for the duplicates gate's absolute guards.
 *
 * `threshold` is a RATIO across the scanned tree, so adding a large clean file
 * lowers the percentage without removing a single clone. `maxDuplicatedLines`
 * (config) and the baseline's stored `totalDuplicatedLines` are absolute, and
 * must fail regardless of what the ratio says.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const GATE = fileURLToPath(new URL('./check-duplicates.mjs', import.meta.url));

/** A 30-line block that is byte-identical in both files (well over 50 tokens). */
const SHARED = Array.from({ length: 30 }, (_, i) => `  const v${i} = ${i};`).join('\n');

/** Two files sharing SHARED; only the function names differ. */
function fixture(duplicates = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-dup-'));
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(
    path.join(dir, 'anti-slop.config.json'),
    JSON.stringify({
      duplicates: { src: 'src', minTokens: 50, threshold: 100, ...duplicates },
    }),
  );
  writeFileSync(path.join(dir, 'src', 'a.ts'), `export function alpha() {\n${SHARED}\n  return v0;\n}\n`);
  writeFileSync(path.join(dir, 'src', 'b.ts'), `export function beta() {\n${SHARED}\n  return v0;\n}\n`);
  return dir;
}

function run(dir, args = []) {
  return spawnSync(process.execPath, [GATE, ...args], { cwd: dir, encoding: 'utf8' });
}

test('duplicates: the ratio alone can pass while real duplication exists', () => {
  const dir = fixture();
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  rmSync(dir, { recursive: true, force: true });
});

test('duplicates: maxDuplicatedLines fails regardless of the ratio', () => {
  const dir = fixture({ maxDuplicatedLines: 5 });
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /absolute budget: \d+ duplicated lines > maxDuplicatedLines 5/);
  rmSync(dir, { recursive: true, force: true });
});

test('duplicates: config output:summary caps the report, --no-summary restores it', () => {
  const dir = fixture();
  try {
    writeFileSync(
      path.join(dir, 'anti-slop.config.json'),
      JSON.stringify({ duplicates: { src: 'src', minTokens: 50, threshold: 100 }, output: 'summary' }),
    );
    const summary = run(dir);
    assert.equal(summary.status, 0, summary.stderr);
    assert.match(summary.stdout, /Showing up to 3/, 'the config default must govern a bare hook invocation');

    const full = run(dir, ['--no-summary']);
    assert.equal(full.status, 0, full.stderr);
    assert.match(full.stdout, /Showing up to 40/, 'a flag must override the repo default');
    assert.equal(summary.status, full.status, 'rendering must never change the decision');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('duplicates: a baseline total lower than current fails even with no new per-file debt', () => {
  const dir = fixture();
  const written = run(dir, ['--update-baseline']);
  assert.equal(written.status, 0, written.stderr);

  const file = path.join(dir, 'anti-slop.baseline.json');
  const snapshot = JSON.parse(readFileSync(file, 'utf8'));
  snapshot.duplicates.totalDuplicatedLines = 1; // stale/tampered: per-file counts unchanged
  writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`);

  const r = run(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /baseline total: \d+ duplicated lines > accepted 1/);
  rmSync(dir, { recursive: true, force: true });
});

test('duplicates: a baseline total at or above current passes', () => {
  const dir = fixture();
  const written = run(dir, ['--update-baseline']);
  assert.equal(written.status, 0, written.stderr);

  const file = path.join(dir, 'anti-slop.baseline.json');
  const snapshot = JSON.parse(readFileSync(file, 'utf8'));
  snapshot.duplicates.totalDuplicatedLines = 9999;
  writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`);

  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  rmSync(dir, { recursive: true, force: true });
});
test('duplicates: the failure-policy threshold is not part of the config stamp', () => {
  const dir = fixture();
  try {
    assert.equal(run(dir, ['--update-baseline']).status, 0);
    const file = path.join(dir, 'anti-slop.baseline.json');
    const stamped = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal('threshold' in (stamped.duplicates.config ?? {}), false, 'threshold changes failure, not counting');

    // A 0.7.12 stamp carries threshold; it must not warn against today's shape.
    stamped.duplicates.config.threshold = 0;
    writeFileSync(file, JSON.stringify(stamped, null, 2));
    const check = run(dir);
    assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
    assert.doesNotMatch(`${check.stdout}${check.stderr}`, /baseline config was/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('duplicates: a counted-set change (minTokens) still warns', () => {
  const dir = fixture();
  try {
    assert.equal(run(dir, ['--update-baseline']).status, 0);
    const file = path.join(dir, 'anti-slop.baseline.json');
    const stamped = JSON.parse(readFileSync(file, 'utf8'));
    stamped.duplicates.config.minTokens = 40;
    writeFileSync(file, JSON.stringify(stamped, null, 2));
    const check = run(dir);
    assert.equal(check.status, 0, check.stderr);
    assert.match(`${check.stdout}${check.stderr}`, /baseline config was/);
    assert.match(`${check.stdout}${check.stderr}`, /minTokens/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});