/**
 * Tests for the upgrade advisor: semver comparison, the pure upgrade state, and
 * the CLI on a fixture with and without the version marker.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { cachedLatest, compareVersions, upgradeState } from './upgrade-check.mjs';

const GATE = fileURLToPath(new URL('./upgrade-check.mjs', import.meta.url));
const HOOKS = fileURLToPath(new URL('./install-hooks.mjs', import.meta.url));

test('compareVersions: numeric, ignores v prefix and prerelease', () => {
  assert.equal(compareVersions('0.4.7', '0.4.8'), -1);
  assert.equal(compareVersions('v0.4.8', '0.4.8'), 0);
  assert.equal(compareVersions('0.5.0', '0.4.9'), 1);
  assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), 0);
});

test('upgradeState: current kit, protocol and hooks are clean', () => {
  const state = upgradeState({
    installed: '0.4.8',
    latest: '0.4.8',
    agentsProtocol: true,
    hooks: { preCommit: true, prePush: true },
  });
  assert.equal(state.behind, false);
  assert.deepEqual(state.reasons, []);
  assert.deepEqual(state.actions, []);
});

test('upgradeState: behind, no protocol and old hooks produce actions', () => {
  const state = upgradeState({
    installed: '0.4.7',
    latest: '0.4.8',
    agentsProtocol: false,
    hooks: { preCommit: false, prePush: false },
  });
  assert.equal(state.behind, true);
  assert.ok(state.reasons.some((r) => r.includes('0.4.7')));
  assert.ok(state.actions.some((a) => a.includes('npx opencode-anti-slop')));
  assert.ok(state.actions.some((a) => a.includes('install-hooks')));
  assert.ok(state.actions.some((a) => a.includes('AGENTS.md')));
});

test('upgradeState: a missing marker is treated as behind/unknown', () => {
  const state = upgradeState({ installed: null, latest: null, agentsProtocol: true, hooks: { preCommit: true, prePush: true } });
  assert.equal(state.behind, true);
  assert.ok(state.reasons[0].includes('no kit-version.json'));
});

test('CLI: --offline --json reports the installed version and the missing hook', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-upgrade-'));
  try {
    mkdirSync(path.join(root, 'scripts', 'anti-slop'), { recursive: true });
    writeFileSync(path.join(root, 'scripts', 'anti-slop', 'kit-version.json'), JSON.stringify({ version: '0.4.7' }));
    writeFileSync(path.join(root, 'AGENTS.md'), '## Before creating anything\nrun find-reuse\n');
    const r = spawnSync(process.execPath, [GATE, '--offline', '--json'], { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.installed, '0.4.7');
    assert.equal(out.latest, null);
    assert.ok(out.reasons.some((reason) => reason.includes('pre-commit')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cachedLatest: one npm lookup per hour, and --fresh always asks', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-upgrade-cache-'));
  const cacheFile = path.join(dir, '.anti-slop', 'upgrade-check.json');
  let calls = 0;
  const fetchLatest = () => {
    calls += 1;
    return '9.9.9';
  };
  try {
    assert.equal(cachedLatest({ cacheFile, fetchLatest, now: 1000 }), '9.9.9');
    assert.equal(calls, 1, 'the first call asks npm');
    assert.equal(readFileSync(cacheFile, 'utf8').includes('9.9.9'), true, 'and records the answer');

    assert.equal(cachedLatest({ cacheFile, fetchLatest, now: 2000 }), '9.9.9');
    assert.equal(calls, 1, 'inside the hour the answer comes from disk');

    assert.equal(cachedLatest({ cacheFile, fetchLatest, now: 2000, fresh: true }), '9.9.9');
    assert.equal(calls, 2, '--fresh bypasses the cache');

    // The --fresh call above rewrote the cache, so staleness is measured from 2000.
    const later = 2000 + 60 * 60 * 1000 + 1;
    cachedLatest({ cacheFile, fetchLatest, now: later });
    assert.equal(calls, 3, 'a stale cache is not trusted');

    assert.equal(cachedLatest({ offline: true, cacheFile, fetchLatest }), null, 'offline never asks');
    assert.equal(calls, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: hooks installed by this version are reported current (#88)', () => {
  // 0.7.1 batched the pre-push hook to run-gates.mjs --hook, but the detector
  // still looked for the enumerated check-surfaces gate, so every adopter was
  // told the hook was missing - and the suggested fix was a --force reinstall
  // that clobbers local edits.
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-hooks-check-'));
  try {
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    const installed = spawnSync(process.execPath, [HOOKS], { cwd: dir, encoding: 'utf8' });
    assert.equal(installed.status, 0, installed.stderr);

    const run = spawnSync(process.execPath, [GATE, '--offline'], { cwd: dir, encoding: 'utf8' });
    const output = `${run.stdout}\n${run.stderr}`;
    assert.doesNotMatch(output, /pre-push hook/, 'a freshly installed hook must count as current');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
