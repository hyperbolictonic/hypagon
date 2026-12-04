/**
 * Installer: git hooks are kit-owned files.
 *
 * A re-run or upgrade must refresh a hook this kit wrote — otherwise a repo
 * silently keeps a hook missing every gate added since it was installed. A hook
 * the user wrote must never be touched without --force.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOOKS = fileURLToPath(new URL('./install-hooks.mjs', import.meta.url));
const SIGNATURE = 'installed by scripts/anti-slop/install-hooks.mjs';

/** A repo-shaped dir: install-hooks only needs a .git directory to exist. */
function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-hooks-'));
  mkdirSync(path.join(dir, '.git', 'hooks'), { recursive: true });
  return dir;
}

const run = (dir, args = []) => spawnSync(process.execPath, [HOOKS, ...args], { cwd: dir, encoding: 'utf8' });
const hook = (dir, name) => path.join(dir, '.git', 'hooks', name);

test('hooks: a fresh install writes both, carrying the kit signature', () => {
  const dir = repo();
  try {
    const result = run(dir);
    assert.equal(result.status, 0, result.stderr);
    for (const name of ['pre-commit', 'pre-push']) {
      const body = readFileSync(hook(dir, name), 'utf8');
      assert.match(body, new RegExp(SIGNATURE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    assert.match(readFileSync(hook(dir, 'pre-commit'), 'utf8'), /check-modularity\.mjs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hooks: a kit hook is refreshed on re-run, a user hook is left alone', () => {
  const dir = repo();
  try {
    assert.equal(run(dir).status, 0);

    // Stale kit hook: signature present, body from an older version.
    writeFileSync(
      hook(dir, 'pre-commit'),
      `#!/bin/sh\n# anti-slop pre-commit gate (${SIGNATURE})\n# stale body\nexit 0\n`,
    );
    const refreshed = run(dir);
    assert.equal(refreshed.status, 0, refreshed.stderr);
    assert.match(refreshed.stdout, /\[refresh\] pre-commit/);
    assert.match(readFileSync(hook(dir, 'pre-commit'), 'utf8'), /check-modularity\.mjs/);

    // Someone else's hook: no signature, so it must survive untouched.
    const custom = '#!/bin/sh\n# my own hook\nnpm test\n';
    writeFileSync(hook(dir, 'pre-commit'), custom);
    const skipped = run(dir);
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.match(skipped.stderr, /not written by the kit/);
    assert.equal(readFileSync(hook(dir, 'pre-commit'), 'utf8'), custom);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hooks: --force still overwrites a hook the kit did not write', () => {
  const dir = repo();
  try {
    const custom = '#!/bin/sh\n# my own hook\n';
    writeFileSync(hook(dir, 'pre-commit'), custom);
    const result = run(dir, ['--force']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(readFileSync(hook(dir, 'pre-commit'), 'utf8'), /check-modularity\.mjs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hooks: --pre-commit-only still leaves pre-push uninstalled', () => {
  const dir = repo();
  try {
    const result = run(dir, ['--pre-commit-only']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\[skip\] pre-push/);
    assert.equal(existsSync(hook(dir, 'pre-push')), false, 'pre-push must not be written');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
