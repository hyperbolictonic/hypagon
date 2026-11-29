/**
 * Tests for the upgrade advisor: semver comparison, the pure upgrade state, and
 * the CLI on a fixture with and without the version marker.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { compareVersions, upgradeState } from './upgrade-check.mjs';

const GATE = fileURLToPath(new URL('./upgrade-check.mjs', import.meta.url));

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
