/**
 * Tests for the two-tier index: the full inventory keeps the "when to use"
 * descriptions, and the digest (one line per module, capped) is what gets
 * loaded into every session. The cap is the point - an unbounded generated
 * file in `instructions` taxes sessions that never touch shared code.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const GATE = fileURLToPath(new URL('./generate-component-index.mjs', import.meta.url));

/** Temp repo with `n` modules, `k` documented exports each. */
function fixture(n, k = 1) {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-index-'));
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  for (let i = 0; i < n; i++) {
    const exports = Array.from(
      { length: k },
      (_, j) => `/** Does thing ${i}.${j}; use it when you need thing ${i}.${j}. */\nexport function thing${i}_${j}() { return ${i}; }`,
    ).join('\n');
    writeFileSync(path.join(dir, 'src', `mod${i}.ts`), `${exports}\n`);
  }
  return dir;
}

function generate(dir) {
  const run = spawnSync(process.execPath, [GATE, '--src', 'src'], { cwd: dir, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const full = readFileSync(path.join(dir, 'docs', 'COMPONENT_INDEX.md'), 'utf8');
  const digest = readFileSync(path.join(dir, 'docs', 'COMPONENT_INDEX.digest.md'), 'utf8');
  return { full, digest, out: run.stdout };
}

test('index: --style compact drops export names; the recorded lean mode selects it', () => {
  const dir = fixture(3, 8);
  try {
    const compactRun = spawnSync(
      process.execPath,
      [GATE, '--src', 'src', '--style', 'compact'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(compactRun.status, 0, compactRun.stderr);
    const digestFile = path.join(dir, 'docs', 'COMPONENT_INDEX.digest.md');
    const compact = readFileSync(digestFile, 'utf8');
    assert.match(compact, /`mod0\.ts` \| 8 \|/, 'compact keeps the module and its count');
    assert.doesNotMatch(compact, /thing0_0/, 'compact must not list export names');

    // A recorded lean install regenerates compact without needing the flag.
    mkdirSync(path.join(dir, 'scripts', 'anti-slop'), { recursive: true });
    writeFileSync(
      path.join(dir, 'scripts', 'anti-slop', 'kit-version.json'),
      JSON.stringify({ version: '0.7.0', context: 'lean' }),
    );
    const byMode = spawnSync(process.execPath, [GATE, '--src', 'src'], { cwd: dir, encoding: 'utf8' });
    assert.equal(byMode.status, 0, byMode.stderr);
    assert.equal(readFileSync(digestFile, 'utf8'), compact, 'the recorded mode decides the style');

    // Flipping back to standard restores the names.
    writeFileSync(
      path.join(dir, 'scripts', 'anti-slop', 'kit-version.json'),
      JSON.stringify({ version: '0.7.0', context: 'standard' }),
    );
    const standard = spawnSync(process.execPath, [GATE, '--src', 'src'], { cwd: dir, encoding: 'utf8' });
    assert.equal(standard.status, 0, standard.stderr);
    assert.match(readFileSync(digestFile, 'utf8'), /thing0_0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('index: the digest lists modules and export names, and is far smaller than the full index', () => {
  // 3 modules x 8 exports: the full index has 24 description rows, the digest
  // has 3 module rows. Digest size follows MODULE count, not export count.
  const dir = fixture(3, 8);
  const { full, digest } = generate(dir);
  assert.match(digest, /`mod0\.ts` \| 8: thing0_0, thing0_1/);
  assert.match(full, /Does thing 0\.0; use it when you need thing 0\.0\./);
  assert.ok(digest.length < full.length / 2, 'digest should be a fraction of the full index');
  rmSync(dir, { recursive: true, force: true });
});

test('index: the digest is capped and says how many modules were omitted', () => {
  const dir = fixture(125); // cap is 120
  const { digest } = generate(dir);
  const rows = digest.split('\n').filter((l) => l.startsWith('| `'));
  assert.equal(rows.length, 120);
  assert.match(digest, /and 5 more module\(s\)/);
  rmSync(dir, { recursive: true, force: true });
});

test('index: --check accepts a CRLF checkout of identical content', () => {
  // A committed baseline must match on Windows and CI. Byte-exact comparison
  // made every CRLF checkout look stale, so the check failed for a repo whose
  // index was correct (#87-adjacent: a Windows adopter's first local run).
  const dir = fixture(3);
  try {
    generate(dir);
    for (const file of ['COMPONENT_INDEX.md', 'COMPONENT_INDEX.digest.md']) {
      const full = path.join(dir, 'docs', file);
      const lf = readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
      writeFileSync(full, lf.replace(/\n/g, '\r\n'));
    }
    const run = spawnSync(process.execPath, [GATE, '--src', 'src', '--check'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('index: a --context flip is diagnosed as a style change, not a mystery', () => {
  const dir = fixture(3);
  try {
    generate(dir);
    mkdirSync(path.join(dir, 'scripts', 'anti-slop'), { recursive: true });
    writeFileSync(
      path.join(dir, 'scripts', 'anti-slop', 'kit-version.json'),
      JSON.stringify({ version: '0.7.1', context: 'lean' }),
    );
    // The digest on disk is full style; the recorded mode now expects compact.
    const run = spawnSync(process.execPath, [GATE, '--src', 'src', '--check'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /generated in full style/);
    assert.match(run.stderr, /--context flip/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('index: --check verifies both files', () => {
  const dir = fixture(3);
  generate(dir);
  const ok = spawnSync(process.execPath, [GATE, '--src', 'src', '--check'], { cwd: dir, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);

  writeFileSync(path.join(dir, 'docs', 'COMPONENT_INDEX.digest.md'), 'stale\n');
  const stale = spawnSync(process.execPath, [GATE, '--src', 'src', '--check'], { cwd: dir, encoding: 'utf8' });
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /COMPONENT_INDEX\.digest\.md is stale/);
  rmSync(dir, { recursive: true, force: true });
});

test('index: --check reports arming, so a gates.extra entry is not unknown (#98)', () => {
  const dir = fixture(2);
  try {
    generate(dir);
    const check = spawnSync(process.execPath, [GATE, '--src', 'src', '--check'], { cwd: dir, encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /\[arming\] \{"state":"armed","scanned":2\}/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
