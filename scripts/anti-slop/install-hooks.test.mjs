/**
 * Installer: git hooks are kit-owned files.
 *
 * A re-run or upgrade must refresh a hook this kit wrote — otherwise a repo
 * silently keeps a hook missing every gate added since it was installed. A hook
 * the user wrote must never be touched without --force.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    assert.match(readFileSync(hook(dir, 'pre-commit'), 'utf8'), /run-gates\.mjs --staged/);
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
    assert.match(readFileSync(hook(dir, 'pre-commit'), 'utf8'), /run-gates\.mjs --staged/);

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
    assert.match(readFileSync(hook(dir, 'pre-commit'), 'utf8'), /run-gates\.mjs --staged/);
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

test('hooks: pre-push nudges for review only when review-scope says it is needed', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-nudge-'));
  const scripts = fileURLToPath(new URL('.', import.meta.url));
  const git = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  try {
    cpSync(scripts, path.join(dir, 'scripts', 'anti-slop'), { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'nudge', version: '1.0.0' }));
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n');

    assert.equal(git(['init']).status, 0);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    assert.equal(git(['add', '.']).status, 0);
    assert.equal(git(['commit', '-m', 'baseline']).status, 0);
    assert.equal(run(dir).status, 0);

    // Six untracked modules: past the default maxFiles=5, so review is warranted.
    for (let i = 0; i < 6; i += 1) {
      writeFileSync(path.join(dir, 'src', `module-${i}.ts`), `export const value${i} = ${i};\n`);
    }
    const nudged = spawnSync('git', ['hook', 'run', 'pre-push'], { cwd: dir, encoding: 'utf8' });
    const nudgedOut = `${nudged.stdout}\n${nudged.stderr}`;
    assert.equal(nudged.status, 0, nudgedOut);
    // git hook run routes hook output to stderr, so assert on both streams.
    assert.match(nudgedOut, /\[review\] needed/);
    assert.match(nudgedOut, /nudge: run \/review/);

    // Back to a one-file diff: the nudge must be silent, not noisy.
    for (let i = 0; i < 6; i += 1) rmSync(path.join(dir, 'src', `module-${i}.ts`));
    const quiet = spawnSync('git', ['hook', 'run', 'pre-push'], { cwd: dir, encoding: 'utf8' });
    const quietOut = `${quiet.stdout}\n${quiet.stderr}`;
    assert.equal(quiet.status, 0, quietOut);
    assert.doesNotMatch(quietOut, /nudge: run \/review/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
