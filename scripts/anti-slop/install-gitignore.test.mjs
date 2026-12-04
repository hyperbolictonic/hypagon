/**
 * Installer: .gitignore hygiene. The local key file and the model cache must be
 * ignored on a fresh install, without rewriting a user's file or duplicating
 * entries on a re-run.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const INSTALLER = fileURLToPath(new URL('../../install.mjs', import.meta.url));

// Kit-only suite: an installed copy has scripts/ but not the installer or
// presets. Skip rather than fail, so a consumer running the shipped tests does
// not read a layout assumption as a broken install.
const KIT_REPO = existsSync(INSTALLER);
const kitTest = (name, fn) =>
  test(name, { skip: KIT_REPO ? false : 'not the kit repository (no install.mjs)' }, fn);


const install = (dir) =>
  spawnSync(process.execPath, [INSTALLER, dir, '--for', 'default'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60000,
  });

kitTest('installer: a fresh install ignores the local key file and the cache', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-gitignore-'));
  try {
    const result = install(dir);
    assert.equal(result.status, 0, result.stderr);
    const ignore = readFileSync(path.join(dir, '.gitignore'), 'utf8');
    assert.match(ignore, /^anti-slop\.local\.json$/m);
    assert.match(ignore, /^\.anti-slop\/$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('installer: an existing .gitignore is preserved and not duplicated', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-gitignore-'));
  try {
    const file = path.join(dir, '.gitignore');
    writeFileSync(file, 'node_modules/\n# mine\ndist/\n');
    assert.equal(install(dir).status, 0);
    const once = readFileSync(file, 'utf8');
    assert.match(once, /node_modules\//);
    assert.match(once, /# mine/);
    assert.match(once, /dist\//);

    assert.equal(install(dir).status, 0);
    const twice = readFileSync(file, 'utf8');
    assert.equal(twice.match(/anti-slop\.local\.json/g).length, 1, 'the entry is not duplicated');
    assert.equal(twice.match(/^\.anti-slop\/$/gm).length, 1);
    assert.equal(twice.split('\n').filter((line) => line === 'node_modules/').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('installer: a file missing its trailing newline is handled', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-gitignore-'));
  try {
    const file = path.join(dir, '.gitignore');
    writeFileSync(file, 'dist');
    assert.equal(install(dir).status, 0);
    const text = readFileSync(file, 'utf8');
    assert.match(text, /^dist$/m);
    assert.match(text, /^anti-slop\.local\.json$/m);
    assert.ok(existsSync(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
