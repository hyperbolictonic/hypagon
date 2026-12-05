/**
 * Tests for the batched gate runner: the gate list stays complete, the skip
 * decision is conservative, and the tree fingerprint actually changes.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { GATES, gatesDecision, treeHash } from './run-gates.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('GATES: every listed gate script exists in this directory', () => {
  assert.ok(GATES.length >= 10);
  for (const gate of GATES) {
    assert.ok(existsSync(path.join(HERE, gate.script)), `${gate.script} is missing`);
  }
});

test('GATES: full-tree docs and modularity are excluded from the hook subset', () => {
  const hookGates = GATES.filter((gate) => gate.hook !== false).map((gate) => gate.name);
  assert.ok(!hookGates.includes('docs'), 'docs runs on staged files at pre-commit');
  assert.ok(!hookGates.includes('modularity'), 'modularity runs on staged files at pre-commit');
  assert.ok(hookGates.includes('duplicates'));
  assert.ok(hookGates.includes('encoding'));
});

test('gatesDecision: skips only an identical passing hash that covered every requested gate', () => {
  const state = { hash: 'abc', passed: true, gates: ['duplicates', 'encoding'] };
  assert.equal(gatesDecision(state, 'abc', false, ['duplicates']).skip, true);
  assert.equal(gatesDecision(state, 'xyz', false, ['duplicates']).skip, false);
  assert.equal(gatesDecision({ hash: 'abc' }, 'abc', false, ['duplicates']).skip, false, 'a failed run never skips');
  assert.equal(gatesDecision(null, 'abc', false, ['duplicates']).skip, false);
  assert.equal(gatesDecision(state, 'abc', true, ['duplicates']).skip, false);
  assert.equal(
    gatesDecision(state, 'abc', false, ['duplicates', 'docs']).skip,
    false,
    'a hook-subset pass must not satisfy a full run',
  );
});

test('treeHash: changes when a tracked file changes, and is stable otherwise', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-gates-'));
  const git = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  try {
    git(['init']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    git(['add', '.']);
    git(['commit', '-m', 'baseline']);

    const first = treeHash(dir);
    assert.equal(treeHash(dir), first, 'no change, same hash');

    writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    assert.notEqual(treeHash(dir), first, 'edited file changes the hash');

    // The runner's own state file must not invalidate the fingerprint.
    const beforeState = treeHash(dir);
    mkdirSync(path.join(dir, '.anti-slop'), { recursive: true });
    writeFileSync(path.join(dir, '.anti-slop', 'gates.json'), JSON.stringify({ passed: true }));
    assert.equal(treeHash(dir), beforeState, '.anti-slop/ is excluded from the hash');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
