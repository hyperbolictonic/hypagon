/**
 * Tests for the per-file upgrade path (#82): a local edit to a kit-owned file
 * must survive `npx ...@latest` without stopping new kit files from arriving.
 *
 * Covers the pure decision matrix plus end-to-end runs of install.mjs, because
 * the failure this fixes was in how the installer combined the marker, the
 * manifest and the copy - not in any single function.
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

const KIT = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]$/, '');

// This suite tests the installer, which is kit-only: `install-kit-files.mjs`
// lives at the repo root and is never copied into a target. The import must
// therefore be conditional - a static one crashes every adopter at load time,
// before a per-test skip can run (#87).
const KIT_REPO = existsSync(path.join(KIT, 'install.mjs'));
const kitTest = (name, fn) =>
  test(name, { skip: KIT_REPO ? false : 'not the kit repository (no install.mjs)' }, fn);
const { hashContent, hashOf, legacyHashContent, planFile, walkRel } = KIT_REPO
  ? await import('../../install-kit-files.mjs')
  : {};
const SKILL_REL = '.opencode/skills/verify-clean-code/SKILL.md';

/** Install the kit into a scratch repo (no TTY prompt in a spawned process). */
function install(dir, ...args) {
  return spawnSync(
    process.execPath,
    [path.join(KIT, 'install.mjs'), '.', '--for', 'default', '--no-reviewer', ...args],
    { cwd: dir, encoding: 'utf8' },
  );
}

function scratch() {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-upgrade-'));
  const run = install(dir);
  assert.equal(run.status, 0, run.stderr);
  return dir;
}

/** Read the manifest the installer wrote. */
function manifestOf(dir) {
  return JSON.parse(readFileSync(path.join(dir, 'scripts', 'anti-slop', 'kit-files.json'), 'utf8'));
}

function writeManifest(dir, manifest) {
  writeFileSync(
    path.join(dir, 'scripts', 'anti-slop', 'kit-files.json'),
    JSON.stringify(manifest, null, 2),
  );
}

// ---------------------------------------------------------------- unit: planner

kitTest('walkRel: every file below the root, nested paths slash-separated and sorted', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-walk-'));
  try {
    mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
    writeFileSync(path.join(dir, 'z.txt'), 'z');
    writeFileSync(path.join(dir, 'a', 'b', 'c.txt'), 'c');
    assert.deepEqual(walkRel(dir), ['a/b/c.txt', 'z.txt']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('hashOf: a missing file is null, not an error (a deleted file is not an edit)', () => {
  assert.equal(hashOf(path.join(tmpdir(), 'definitely-absent-antislop')), null);
});

/** Planner context with sensible defaults so each test states only what it means. */
function ctx(overrides = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-plan-'));
  return {
    dir,
    value: {
      target: dir,
      files: {},
      force: false,
      keepLocal: false,
      dryRun: false,
      upgrading: true,
      hadManifest: true,
      log: () => {},
      ...overrides,
    },
  };
}

kitTest('planFile: a file the repo already has is skipped on a fresh install', () => {
  const { dir, value } = ctx({ upgrading: false, hadManifest: false });
  try {
    const src = path.join(dir, 'src.txt');
    const dest = path.join(dir, 'dest.txt');
    writeFileSync(src, 'kit\n');
    writeFileSync(dest, 'team-owned\n');
    const entry = planFile({ rel: 'dest.txt', src }, value);
    assert.equal(entry.action, 'skip', 'no marker means the file is not ours to take over');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('planFile: unedited is replaced, edited is kept, kit-unchanged is kept silently', () => {
  const { dir, value } = ctx();
  try {
    const src = path.join(dir, 'src.txt');
    writeFileSync(src, 'new kit body\n');
    const dest = path.join(dir, 'dest.txt');

    // Unedited: disk hash equals what the manifest recorded.
    writeFileSync(dest, 'old kit body\n');
    value.files['dest.txt'] = hashContent(Buffer.from('old kit body\n'));
    assert.equal(planFile({ rel: 'dest.txt', src }, value).action, 'write');

    // Edited: on-disk content is neither the recorded version nor the new one.
    writeFileSync(dest, 'local edit\n');
    assert.equal(planFile({ rel: 'dest.txt', src }, value).action, 'conflict');

    // The kit has not moved since the last offer: nothing to merge, no nagging.
    value.files['dest.txt'] = hashOf(src);
    assert.equal(planFile({ rel: 'dest.txt', src }, value).action, 'keep');

    // Missing: a file the repo deleted comes back.
    rmSync(dest);
    assert.equal(planFile({ rel: 'dest.txt', src }, value).action, 'write');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('planFile: --force wins over every preservation rule', () => {
  const { dir, value } = ctx({ force: true });
  try {
    const src = path.join(dir, 'src.txt');
    writeFileSync(src, 'new\n');
    writeFileSync(path.join(dir, 'dest.txt'), 'local edit\n');
    value.files['dest.txt'] = 'sha256:some-old-version';
    assert.equal(planFile({ rel: 'dest.txt', src }, value).action, 'write');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('planFile: no manifest means migration - replace, but mark it for backup', () => {
  const { dir, value } = ctx({ hadManifest: false });
  try {
    const src = path.join(dir, 'src.txt');
    writeFileSync(src, 'new\n');
    writeFileSync(path.join(dir, 'dest.txt'), 'unknown vintage\n');
    const entry = planFile({ rel: 'dest.txt', src }, value);
    assert.equal(entry.action, 'write');
    assert.equal(entry.backup, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ end to end: install

kitTest('install: writes a manifest whose hashes match the files on disk', () => {
  const dir = scratch();
  try {
    const manifest = manifestOf(dir);
    assert.equal(manifest.version, JSON.parse(readFileSync(path.join(KIT, 'package.json'), 'utf8')).version);
    assert.ok(Object.keys(manifest.files).length > 50, 'the manifest must cover the kit, not a sample');
    const target = path.join(dir, SKILL_REL);
    assert.equal(manifest.files[SKILL_REL], hashOf(target));
    assert.equal(manifest.files['scripts/anti-slop/kit-version.json'], undefined, 'never describe the marker');
    assert.equal(manifest.files['scripts/anti-slop/kit-files.json'], undefined, 'never describe itself');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('upgrade: a local edit survives, unmodified files update, deleted files return', () => {
  const dir = scratch();
  try {
    const skill = path.join(dir, SKILL_REL);
    const local = `${readFileSync(skill, 'utf8')}\nLOCAL: verify at commit only.\n`;
    writeFileSync(skill, local);

    // An unmodified file from an older version: stale content, matching hash.
    const stalePath = path.join(dir, 'scripts', 'anti-slop', 'config.mjs');
    const stale = '// stale 0.5.0 body\n';
    writeFileSync(stalePath, stale);
    const manifest = manifestOf(dir);
    manifest.files['scripts/anti-slop/config.mjs'] = hashContent(Buffer.from(stale));
    writeManifest(dir, manifest);

    // A file the repo deleted must come back, not stay missing.
    const deleted = path.join(dir, 'scripts', 'anti-slop', 'check-affordances.mjs');
    rmSync(deleted);

    const run = install(dir);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(skill, 'utf8'), local, 'the local edit must survive the upgrade');
    assert.doesNotMatch(readFileSync(stalePath, 'utf8'), /stale 0\.5\.0/, 'an unedited file must update');
    assert.ok(existsSync(deleted), 'a deleted kit file must be restored');
    assert.match(run.stdout, /\[keep\] .*verify-clean-code/, 'the run must name the kept file');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('upgrade: a changed kit version is offered as .kit-new next to the local edit', () => {
  const dir = scratch();
  try {
    const skill = path.join(dir, SKILL_REL);
    writeFileSync(skill, 'local body\n');
    const manifest = manifestOf(dir);
    // Record an older offer so the kit looks changed since the last upgrade.
    manifest.files[SKILL_REL] = `sha256:${'0'.repeat(64)}`;
    writeManifest(dir, manifest);

    const run = install(dir);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(skill, 'utf8'), 'local body\n', 'local content stays in place');
    const conflict = `${skill}.kit-new`;
    assert.ok(existsSync(conflict), 'the new kit version must be available to merge');
    assert.match(readFileSync(conflict, 'utf8'), /# Verify Clean Code/, 'the .kit-new copy is the kit version');
    assert.match(run.stdout, /kept your local edits/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('upgrade: --keep-local keeps the edit and writes no .kit-new copy', () => {
  const dir = scratch();
  try {
    const skill = path.join(dir, SKILL_REL);
    writeFileSync(skill, 'local body\n');
    const manifest = manifestOf(dir);
    manifest.files[SKILL_REL] = `sha256:${'0'.repeat(64)}`;
    writeManifest(dir, manifest);

    const run = install(dir, '--keep-local');
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(skill, 'utf8'), 'local body\n');
    assert.equal(existsSync(`${skill}.kit-new`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('upgrade: --force restores the clobber-everything behaviour', () => {
  const dir = scratch();
  try {
    const skill = path.join(dir, SKILL_REL);
    writeFileSync(skill, 'local body\n');
    const run = install(dir, '--force');
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(readFileSync(skill, 'utf8'), /local body/);
    assert.equal(existsSync(`${skill}.kit-new`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('--dry-run: reports the plan and writes nothing at all', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-dry-'));
  try {
    const run = install(dir, '--dry-run');
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /\[plan\]/);
    assert.equal(existsSync(path.join(dir, 'scripts')), false, 'no kit files may be written');
    assert.equal(existsSync(path.join(dir, 'anti-slop.config.json')), false, 'no config may be scaffolded');
    assert.equal(existsSync(path.join(dir, 'opencode.json')), false, 'no instructions may be edited');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('upgrade: a pre-manifest install backs up what it replaces, once', () => {
  const dir = scratch();
  try {
    // Simulate an install from before this manifest existed.
    rmSync(path.join(dir, 'scripts', 'anti-slop', 'kit-files.json'));
    const skill = path.join(dir, SKILL_REL);
    writeFileSync(skill, 'local body\n');

    const run = install(dir);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /backed up to \.anti-slop\/pre-upgrade/);
    // The header must not promise preservation on an upgrade that has no hashes
    // to compare: this run replaces the edit, and says where the copy went.
    assert.match(run.stdout, /no per-file hashes yet/);
    assert.doesNotMatch(run.stdout.split('\n')[0], /an edited one is kept/);
    assert.equal(
      readFileSync(path.join(dir, '.anti-slop', 'pre-upgrade', SKILL_REL), 'utf8'),
      'local body\n',
      'the first upgrade must leave the previous content recoverable',
    );
    assert.ok(existsSync(path.join(dir, 'scripts', 'anti-slop', 'kit-files.json')), 'and start tracking from here');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('install: says when AGENTS.md lacks the read-only role statement', () => {
  // agent-roles.test.mjs is kit-only, so in an adopter repo the role split is
  // prose and nothing notices when it is missing. The installer is the one
  // moment the adopter reads its output, so it names the gap and the line to add.
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-roles-'));
  try {
    writeFileSync(path.join(dir, 'AGENTS.md'), '# Project\n\nNo role split here.\n');
    const run = install(dir);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /does not state the read-only role/);
    assert.match(run.stdout, /anti-slop:roles v1/);

    writeFileSync(
      path.join(dir, 'AGENTS.md'),
      '# Project\n\n<!-- anti-slop:roles v1 --> Read-only is a role; the working session keeps edit rights.\n',
    );
    assert.doesNotMatch(install(dir).stdout, /does not state the read-only role/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
kitTest('upgrade: changed kit files left uncommitted are named, not silent', () => {
  // An uncommitted upgrade is indistinguishable from adopter edits to the next
  // manifest, so the installer has to say what still needs one commit.
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-dirtykit-'));
  const git = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  try {
    git(['init']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    writeFileSync(path.join(dir, 'README.md'), '# fixture\n');
    assert.equal(install(dir).status, 0);
    git(['add', '-A']);
    git(['commit', '-m', 'install']);

    const skill = path.join(dir, '.opencode', 'skills', 'reuse-before-create', 'SKILL.md');
    writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nlocal note\n`);
    const run = install(dir);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /left 1 kit-owned file\(s\) uncommitted/);
    assert.match(run.stdout, /reuse-before-create\/SKILL\.md/);
    assert.match(run.stdout, /upgrade to \d+\.\d+\.\d+/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('hashContent: CRLF and LF of the same text hash alike (#99)', () => {
  assert.equal(hashContent('a\r\nb\r\n'), hashContent('a\nb\n'));
});

kitTest('planFile: line-ending normalisation is not a local edit (#99)', () => {
  const { dir, value } = ctx();
  try {
    const src = path.join(dir, 'src.txt');
    const dest = path.join(dir, 'dest.txt');

    // The kit moved on, and the destination is an unmodified copy of the OLD
    // kit file in CRLF. A manifest written by 0.7.14 recorded raw bytes, so the
    // old hash is what has to match; without it this reads as a conflict.
    writeFileSync(src, 'line one\nline two\nline three\n');
    writeFileSync(dest, 'line one\r\nline two\r\n');
    value.files['dest.txt'] = legacyHashContent('line one\r\nline two\r\n');
    assert.equal(planFile({ rel: 'dest.txt', src }, value).action, 'write');

    // Same text, normalised to LF by a Linux checkout or core.autocrlf: still
    // unmodified, so it is replaced rather than reported as an edit.
    writeFileSync(dest, 'line one\nline two\n');
    assert.equal(planFile({ rel: 'dest.txt', src }, value).action, 'write');

    // A real edit still conflicts.
    writeFileSync(dest, 'line one\nline two (edited)\n');
    assert.equal(planFile({ rel: 'dest.txt', src }, value).action, 'conflict');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
