/**
 * Integration tests for the docs gate's baseline keys.
 *
 * The full-tree run keys the baseline scan-relative (`x.ts`); the pre-commit
 * hook passes staged paths, which resolve repo-relative (`src/x.ts`). Without
 * normalisation every baselined file looked like new debt on commit, and the
 * only way to satisfy the gate was to write a key the full run never produces.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const GATE = fileURLToPath(new URL('./check-docs.mjs', import.meta.url));

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-docs-'));
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(
    path.join(dir, 'anti-slop.config.json'),
    JSON.stringify({ docs: { src: 'src' } }),
  );
  writeFileSync(
    path.join(dir, 'src', 'x.ts'),
    '/** documented */\nexport const a = 1;\nexport const b = 2;\n',
  );
  return dir;
}

function run(dir, args = []) {
  return spawnSync(process.execPath, [GATE, ...args], { cwd: dir, encoding: 'utf8' });
}

test('docs: a baselined file passes in per-file (staged) mode', () => {
  const dir = fixture();
  const update = run(dir, ['--update-baseline']);
  assert.equal(update.status, 0, update.stderr);

  const baseline = JSON.parse(readFileSync(path.join(dir, 'anti-slop.baseline.json'), 'utf8'));
  assert.deepEqual(Object.keys(baseline.docs.files), ['x.ts'], 'baseline must be scan-relative');

  const perFile = run(dir, ['src/x.ts']);
  assert.equal(perFile.status, 0, perFile.stderr);
  rmSync(dir, { recursive: true, force: true });
});

test('docs: --summary keeps the exit code and caps the file list', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-docs-sum-'));
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'anti-slop.config.json'), JSON.stringify({ docs: { src: 'src' } }));
  for (let i = 0; i < 12; i++) {
    writeFileSync(path.join(dir, 'src', `f${i}.ts`), `export const v${i} = ${i};\n`);
  }
  try {
    const plain = run(dir);
    const summary = run(dir, ['--summary']);
    assert.equal(plain.status, 1);
    assert.equal(summary.status, 1, 'a summary hides rows, never the failure');
    assert.match(summary.stdout, /2 more file\(s\) hidden - run without --summary/);
    const count = (out) => out.split('\n').filter((line) => /^\s{2}f\d+\.ts:/.test(line)).length;
    assert.equal(count(plain.stdout), 12);
    assert.equal(count(summary.stdout), 10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('docs: a genuinely new undocumented export still fails in per-file mode', () => {
  const dir = fixture();
  assert.equal(run(dir, ['--update-baseline']).status, 0);

  writeFileSync(
    path.join(dir, 'src', 'x.ts'),
    '/** documented */\nexport const a = 1;\nexport const b = 2;\nexport const c = 3;\n',
  );
  const perFile = run(dir, ['src/x.ts']);
  assert.equal(perFile.status, 1);
  assert.match(perFile.stdout + perFile.stderr, /NEW undocumented export/);
  rmSync(dir, { recursive: true, force: true });
});

test('docs: a baseline run still reports arming (#93)', () => {
  const dir = fixture();
  try {
    assert.equal(run(dir, ['--update-baseline']).status, 0);
    const after = run(dir);
    assert.equal(after.status, 0, after.stderr);
    assert.match(after.stdout, /\[arming\] \{"state":"armed","scanned":1\}/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('docs: the findings path reports arming without a baseline (#102)', () => {
  const dir = fixture();
  try {
    const failed = run(dir);
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /\[arming\] \{"state":"armed","scanned":1\}/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
