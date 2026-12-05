/**
 * Tests for the `--context` mode (#45): the mode is recorded, it changes which
 * instruction entries are written, it survives a reinstall, and it never changes
 * a gate. The safety contract that makes a mode acceptable is that enforcement
 * is mode-independent, so the last test compares the installed gate scripts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_CONTEXT_MODE, isContextMode, readContextMode, writeContextMode, MARKER_REL,
} from './context-mode.mjs';

const KIT = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]$/, '');
const KIT_REPO = existsSync(path.join(KIT, 'install.mjs'));

function install(dir, ...args) {
  return spawnSync(
    process.execPath,
    [path.join(KIT, 'install.mjs'), '.', '--for', 'default', '--no-reviewer', ...args],
    { cwd: dir, encoding: 'utf8' },
  );
}

function scratch() {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-context-mode-'));
  const run = install(dir);
  assert.equal(run.status, 0, run.stderr);
  return dir;
}

const instructionsOf = (dir) =>
  JSON.parse(readFileSync(path.join(dir, 'opencode.json'), 'utf8')).instructions ?? [];

test('isContextMode: only the two documented values are accepted', () => {
  assert.equal(isContextMode('lean'), true);
  assert.equal(isContextMode('standard'), true);
  assert.equal(isContextMode('tiny'), false);
  assert.equal(isContextMode(undefined), false);
  assert.equal(DEFAULT_CONTEXT_MODE, 'standard', 'a first install is teaching-oriented');
});

test('readContextMode: a repo without a marker or without a mode reads as standard', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-mode-'));
  try {
    assert.equal(readContextMode(dir), 'standard');
    mkdirSync(path.dirname(path.join(dir, MARKER_REL)), { recursive: true });
    writeFileSync(path.join(dir, MARKER_REL), JSON.stringify({ version: '0.6.4' }));
    assert.equal(readContextMode(dir), 'standard', 'pre-mode installs are not lean');
    writeFileSync(path.join(dir, MARKER_REL), JSON.stringify({ version: '0.7.0', context: 'lean' }));
    assert.equal(readContextMode(dir), 'lean');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeContextMode: records the mode and keeps the version', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-mode-'));
  try {
    mkdirSync(path.dirname(path.join(dir, MARKER_REL)), { recursive: true });
    writeFileSync(path.join(dir, MARKER_REL), JSON.stringify({ version: '0.7.0' }));
    assert.equal(writeContextMode(dir, 'lean'), true);
    const marker = JSON.parse(readFileSync(path.join(dir, MARKER_REL), 'utf8'));
    assert.equal(marker.context, 'lean');
    assert.equal(marker.version, '0.7.0', 'flipping the mode is not a version bump');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('install --context lean: records the mode and stops loading the digest', { skip: !KIT_REPO && 'not the kit repository' }, () => {
  const dir = scratch();
  try {
    assert.ok(instructionsOf(dir).includes('docs/COMPONENT_INDEX.digest.md'), 'standard registers the digest');

    const lean = install(dir, '--context', 'lean');
    assert.equal(lean.status, 0, lean.stderr);
    assert.equal(readContextMode(dir), 'lean');
    assert.equal(
      instructionsOf(dir).includes('docs/COMPONENT_INDEX.digest.md'),
      false,
      'lean must not leave the digest loaded',
    );
    assert.match(lean.stdout, /\[context\] standard -> lean/);

    // A plain reinstall keeps the choice: the mode is recorded, not a shell alias.
    const again = install(dir);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(readContextMode(dir), 'lean');
    assert.equal(instructionsOf(dir).includes('docs/COMPONENT_INDEX.digest.md'), false);

    const back = install(dir, '--context', 'standard');
    assert.equal(back.status, 0, back.stderr);
    assert.equal(readContextMode(dir), 'standard');
    assert.ok(instructionsOf(dir).includes('docs/COMPONENT_INDEX.digest.md'), 'flipping back restores it');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('install --context tiny: rejected before anything is written', { skip: !KIT_REPO && 'not the kit repository' }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-mode-'));
  try {
    const run = install(dir, '--context', 'tiny');
    assert.equal(run.status, 1);
    assert.match(run.stderr, /--context must be one of/);
    assert.equal(existsSync(path.join(dir, 'scripts')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acceptance: an installed repo spends at most half its default context in lean', { skip: !KIT_REPO && 'not the kit repository' }, () => {
  const standard = scratch();
  try {
    // The digest only exists once the repo generates it, and it is exactly what
    // lean stops loading — so the comparison needs it on disk to be meaningful.
    const gen = spawnSync(
      process.execPath,
      [path.join(standard, 'scripts', 'anti-slop', 'generate-component-index.mjs'), '--src', 'scripts'],
      { cwd: standard, encoding: 'utf8' },
    );
    assert.equal(gen.status, 0, gen.stderr);

    const compare = spawnSync(
      process.execPath,
      [path.join(standard, 'scripts', 'anti-slop', 'measure-context.mjs'), '--compare'],
      { cwd: standard, encoding: 'utf8' },
    );
    assert.equal(compare.status, 0, `${compare.stdout}\n${compare.stderr}`);
    assert.match(compare.stdout, /\[ok\] lean is at or under half/);
  } finally {
    rmSync(standard, { recursive: true, force: true });
  }
});

test('lean changes prose only: the installed gate scripts are byte-identical', { skip: !KIT_REPO && 'not the kit repository' }, () => {
  const standard = scratch();
  const lean = mkdtempSync(path.join(tmpdir(), 'antislop-mode-lean-'));
  try {
    const run = install(lean, '--context', 'lean');
    assert.equal(run.status, 0, run.stderr);

    const files = (dir) => JSON.parse(
      readFileSync(path.join(dir, 'scripts', 'anti-slop', 'kit-files.json'), 'utf8'),
    ).files;
    const a = files(standard);
    const b = files(lean);
    const gates = Object.keys(a).filter((rel) => rel.startsWith('scripts/anti-slop/'));
    assert.ok(gates.length > 30, 'the gate scripts must be in the manifest');
    for (const rel of gates) {
      assert.equal(a[rel], b[rel], `${rel} differs between modes — a mode must not change enforcement`);
    }
  } finally {
    rmSync(standard, { recursive: true, force: true });
    rmSync(lean, { recursive: true, force: true });
  }
});
