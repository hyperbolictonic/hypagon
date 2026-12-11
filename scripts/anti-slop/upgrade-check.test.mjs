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

import {
  cachedLatest,
  compareVersions,
  doctorFacts,
  doctorState,
  formatterDrift,
  hasAgentsProtocol,
  isIgnoredPath,
  upgradeState,
} from './upgrade-check.mjs';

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

test('isIgnoredPath: directories, exact files and globs', () => {
  const patterns = ['scripts/anti-slop', 'docs', 'demo/app.css', '*.md', '.opencode/commands/design-ui.md'];
  assert.equal(isIgnoredPath('scripts/anti-slop/run-gates.mjs', patterns), true);
  assert.equal(isIgnoredPath('docs/COMPONENT_INDEX.md', patterns), true);
  assert.equal(isIgnoredPath('demo/app.css', patterns), true);
  assert.equal(isIgnoredPath('README.md', patterns), true, 'a slashless pattern matches a basename');
  assert.equal(isIgnoredPath('.opencode/commands/design-ui.md', patterns), true);
  assert.equal(
    isIgnoredPath('.opencode/commands/delegate.md', patterns),
    true,
    'a slashless glob matches at any depth',
  );
  assert.equal(
    isIgnoredPath(
      '.opencode/commands/delegate.mjs',
      ['scripts/anti-slop', 'docs', 'demo/app.css', '.opencode/commands/design-ui.md'],
    ),
    false,
  );
});

test('formatterDrift: only kit files the formatter would rewrite', () => {
  const files = [
    'scripts/anti-slop/run-gates.mjs',
    'docs/COMPONENT_INDEX.md',
    '.opencode/skills/reuse-before-create/SKILL.md',
    'missing/file.md',
  ];
  const drift = formatterDrift({
    files,
    patterns: ['scripts/anti-slop', 'docs'],
    exists: (rel) => rel !== 'missing/file.md',
  });
  assert.deepEqual(drift, ['.opencode/skills/reuse-before-create/SKILL.md']);
});

test('doctorState: a clean install has no defect and no warning', () => {
  const state = doctorState({
    kit: { manifest: true, missing: [] },
    formatted: [],
    hooks: { preCommit: 'v2', prePush: 'v1' },
    workflows: [{ name: 'ci.yml', gates: true }],
    reuse: { configured: false, semantic: 'unknown', credential: null },
    artifacts: [{ name: 'docs/COMPONENT_INDEX.md', exists: true, gated: true }],
  });
  assert.deepEqual(state.defects, []);
  assert.deepEqual(state.warnings, []);
});

test('doctorState: no manifest is unchecked, not a clean report', () => {
  const state = doctorState({
    kit: { manifest: false, missing: [] },
    formatted: [],
    hooks: { preCommit: 'v2', prePush: 'v1' },
    workflows: [{ name: 'ci.yml', gates: true }],
    reuse: { configured: false, semantic: 'unknown', credential: null },
    artifacts: [{ name: 'docs/COMPONENT_INDEX.md', exists: false, gated: false }],
  });
  assert.deepEqual(state.defects, []);
  assert.equal(state.warnings.length, 1);
  assert.match(state.warnings[0], /no kit-files\.json.*not checked/);
});

test('doctorFacts: no formatter configured means no drift to report', () => {
  // A fresh install has no prettier config, and every kit file is then
  // "not ignored" - which read as "the formatter would rewrite 115 files" and
  // failed --strict on a repo that has no formatter at all.
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-doctor-fmt-'));
  try {
    mkdirSync(path.join(dir, 'scripts', 'anti-slop'), { recursive: true });
    writeFileSync(
      path.join(dir, 'scripts', 'anti-slop', 'kit-files.json'),
      JSON.stringify({ files: { 'scripts/anti-slop/lib.mjs': 'hash' } }),
    );
    writeFileSync(path.join(dir, 'scripts', 'anti-slop', 'lib.mjs'), 'export const a = 1;\n');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x' }));
    const bare = doctorFacts(dir);
    assert.equal(bare.formatter.configured, false);
    assert.deepEqual(bare.formatted, []);

    writeFileSync(path.join(dir, '.prettierrc'), '{}\n');
    const formatted = doctorFacts(dir);
    assert.equal(formatted.formatter.configured, true);
    assert.deepEqual(formatted.formatted, ['scripts/anti-slop/lib.mjs']);

    writeFileSync(path.join(dir, '.prettierignore'), 'scripts/**\n');
    assert.deepEqual(doctorFacts(dir).formatted, [], 'ignored kit files are not drift');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctorState: an empty reuse registry warns that every verdict is "new"', () => {
  // find-reuse builds its registry from reuse.src; a wrong path yields zero
  // entries and answers "new" to every query, which reads as "nothing like this
  // exists". The kit repo itself had this with its code under scripts/.
  const state = doctorState({
    kit: { manifest: true, missing: [] },
    formatted: [],
    hooks: { preCommit: 'v2', prePush: 'v1' },
    workflows: [{ name: 'ci.yml', gates: true }],
    reuse: { configured: false, semantic: 'unknown', credential: null, src: 'app', entries: 0 },
    artifacts: [{ name: 'docs/COMPONENT_INDEX.md', exists: false, gated: false }],
  });
  assert.deepEqual(state.defects, []);
  assert.ok(
    state.warnings.some((w) => /reuse registry is empty/.test(w) && w.includes("'app'")),
    state.warnings.join(' | '),
  );
});

test('doctorState: an unknown reuse invocation is a warning, not a defect', () => {
  const state = doctorState({
    kit: { manifest: true, missing: [] },
    formatted: [],
    hooks: { preCommit: 'v2', prePush: 'v1' },
    workflows: [{ name: 'ci.yml', gates: true }],
    reuse: {
      configured: true,
      semantic: 'unknown',
      semanticReason: 'no scripts.reuse',
      credential: 'env',
    },
    artifacts: [{ name: 'docs/COMPONENT_INDEX.md', exists: false, gated: false }],
  });
  assert.deepEqual(state.defects, []);
  assert.equal(state.warnings.length, 1);
  assert.match(state.warnings[0], /could not tell whether reuse passes --semantic/);
});

test('doctorState: repo omissions are defects, environment is a warning', () => {
  const state = doctorState({
    kit: { manifest: true, missing: ['scripts/anti-slop/lib.mjs'] },
    formatted: ['.opencode/skills/reuse-before-create/SKILL.md'],
    hooks: { preCommit: null, prePush: null },
    workflows: [{ name: 'ci.yml', gates: false }],
    reuse: { configured: true, semantic: 'no', credential: null },
    artifacts: [{ name: 'docs/COMPONENT_INDEX.md', exists: true, gated: false }],
  });
  assert.equal(state.defects.length, 5, 'missing file, format drift, no gate workflow, lexical reuse, ungated artifact');
  assert.ok(state.defects.some((d) => d.includes('kit file(s) missing')));
  assert.ok(state.defects.some((d) => d.includes('formatter rewrites')));
  assert.ok(state.defects.some((d) => d.includes('no workflow runs the gates')));
  assert.ok(state.defects.some((d) => d.includes('--semantic')));
  assert.ok(state.defects.some((d) => d.includes('no gate or workflow checks it')));
  assert.equal(state.warnings.length, 2, 'hooks and credential are environment');
  assert.ok(state.warnings.some((w) => w.includes('hooks are not installed')));
  assert.ok(state.warnings.some((w) => w.includes('no embedding credential')));
});

test('CLI: --doctor is advisory, --strict fails on a defect', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-doctor-'));
  try {
    mkdirSync(path.join(root, '.git'), { recursive: true });
    writeFileSync(path.join(root, 'AGENTS.md'), '<!-- anti-slop:protocol v1 -->\n');

    const advisory = spawnSync(process.execPath, [GATE, '--offline', '--doctor', '--json'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(advisory.status, 0, advisory.stderr);
    const out = JSON.parse(advisory.stdout);
    assert.ok(out.doctor.defects.some((d) => d.includes('no workflow runs the gates')));
    assert.ok(out.doctor.warnings.some((w) => w.includes('hooks are not installed')));
    assert.ok(out.doctor.warnings.some((w) => w.includes('no kit-files.json')));

    const text = spawnSync(process.execPath, [GATE, '--offline', '--doctor'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.match(text.stdout, /kit {6}unchecked \(no kit-files\.json\)/);
    assert.match(text.stdout, /format {3}unchecked \(no kit-files\.json\)/);

    const strict = spawnSync(
      process.execPath,
      [GATE, '--offline', '--doctor', '--strict', '--json'],
      { cwd: root, encoding: 'utf8' },
    );
    assert.equal(strict.status, 1, 'a defect fails only under --strict');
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
    // Absence alone is not evidence: a crash prints neither phrase. Require the
    // advisor to have run and to have recognised the hooks, then the absence.
    assert.equal(run.status, 0, run.stderr);
    assert.match(output, /\[upgrade\] installed/);
    assert.doesNotMatch(output, /pre-push hook/, 'a freshly installed hook must count as current');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hasAgentsProtocol: the marker wins, and pre-marker blocks still count', () => {
  // The marker is the contract: the prose inside the block changes, so a check
  // that greps the prose breaks the day the block is reworded (#88, #89 shape).
  assert.equal(hasAgentsProtocol('## Anti-slop skills\n<!-- anti-slop:protocol v1 -->\n- something new\n'), true);
  assert.equal(hasAgentsProtocol('<!-- anti-slop:protocol v2 -->\n'), true, 'version is not the point');

  // Installs from before the marker: the heading is enough.
  assert.equal(hasAgentsProtocol('## Anti-slop skills\n- run find-reuse\n'), true);

  // Older still: the phrase pair those blocks always had.
  assert.equal(
    hasAgentsProtocol('Before creating anything: run find-reuse, then extend the match.'),
    true,
  );

  assert.equal(hasAgentsProtocol(''), false);
  assert.equal(hasAgentsProtocol('# Notes\n\nNothing about the kit here.\n'), false);
});

test('CLI: a marked AGENTS.md is reported as having the protocol, without its prose', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-agents-marker-'));
  try {
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    writeFileSync(
      path.join(dir, 'AGENTS.md'),
      '# Project\n\n## Anti-slop skills\n<!-- anti-slop:protocol v1 -->\n- reworded rules\n',
    );
    const run = spawnSync(process.execPath, [GATE, '--offline'], { cwd: dir, encoding: 'utf8' });
    const output = `${run.stdout}\n${run.stderr}`;
    // Same reason as the hook test: assert the advisor ran before asserting
    // what it did not say.
    assert.equal(run.status, 0, run.stderr);
    assert.match(output, /\[upgrade\] installed/);
    assert.doesNotMatch(output, /no before-you-build protocol/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
