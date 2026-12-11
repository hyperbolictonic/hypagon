/**
 * Tests for the batched gate runner: the gate list stays complete, the skip
 * decision is conservative, and the tree fingerprint actually changes.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { extraGates, GATES, gatesDecision, treeHash } from './run-gates.mjs';
import { claimMatchesPath, claimsTouching, loadClaims } from './claims.mjs';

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

test('extra gates: an allowlisted skip keeps the batch green and is counted', () => {
  // The setup skill tells repo-owned gates to print [skip] and exit 3 when they
  // decline to run. That skip is accepted only when the repo says so.
  const { dir } = tempRepo({
    'src/a.ts': 'const a = 1;\nvoid a;\n',
    'scripts/probe.mjs': 'console.log("[skip] probe: no dependency");\nprocess.exit(3);\n',
    'anti-slop.config.json': JSON.stringify({
      gates: { extra: [{ name: 'probe', script: 'scripts/probe.mjs' }], allowSkips: ['probe'] },
    }),
  });
  try {
    const run = spawnSync(
      process.execPath,
      [path.join(HERE, 'run-gates.mjs'), '--force', '--json'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    const payload = JSON.parse(run.stdout.trim().split('\n').pop());
    assert.equal(payload.arming.probe.state, 'skipped');
    assert.ok(!payload.gates.includes('probe'), 'a skipped gate is not covered by the pass');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extra gates: an unallowlisted skip fails the batch (#92, fail closed)', () => {
  const { dir } = tempRepo({
    'src/a.ts': 'const a = 1;\nvoid a;\n',
    'scripts/probe.mjs': 'console.log("[skip] probe: no dependency");\nprocess.exit(3);\n',
    'anti-slop.config.json': JSON.stringify({ gates: { extra: [{ name: 'probe', script: 'scripts/probe.mjs' }] } }),
  });
  try {
    const refused = spawnSync(
      process.execPath,
      [path.join(HERE, 'run-gates.mjs'), '--force'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(refused.status, 1, 'a skip without an allowlist must not pass');
    assert.match(refused.stderr, /not allowlisted: probe/);
    assert.match(refused.stderr, /gates\.allowSkips/);

    const allowed = spawnSync(
      process.execPath,
      [path.join(HERE, 'run-gates.mjs'), '--force', '--allow-skips'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(allowed.status, 0, allowed.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('arming: a gate that prints no arming line is unknown, never armed', () => {
  const { dir } = tempRepo({
    'src/a.ts': 'const a = 1;\nvoid a;\n',
    'scripts/silent.mjs': 'process.exit(0);\n',
    'anti-slop.config.json': JSON.stringify({ gates: { extra: [{ name: 'silent', script: 'scripts/silent.mjs' }] } }),
  });
  try {
    const run = spawnSync(
      process.execPath,
      [path.join(HERE, 'run-gates.mjs'), '--force', '--json'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    const payload = JSON.parse(run.stdout.trim().split('\n').pop());
    assert.equal(payload.arming.silent.state, 'unknown');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
/** A throwaway git repo with a committed tree, written by node (UTF-8, no BOM). */
function tempRepo(files) {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-extra-'));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), content);
  }
  const git = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'test']);
  git(['add', '.']);
  git(['commit', '-m', 'fixture']);
  return { dir, git };
}

test('extraGates: an entry outside the repo or missing is an error, not a silent skip', () => {
  const { dir } = tempRepo({ 'src/a.ts': 'const a = 1;\nvoid a;\n' });
  try {
    writeFileSync(path.join(dir, 'escape.mjs'), 'process.exit(0);\n');
    writeFileSync(
      path.join(dir, 'anti-slop.config.json'),
      JSON.stringify({ gates: { extra: [{ name: 'escape', script: '../escape.mjs' }, { name: 'ghost', script: 'nope.mjs' }] } }),
    );
    const { gates, errors } = extraGates(dir);
    assert.equal(gates.length, 0);
    assert.equal(errors.length, 2);
    assert.match(errors.join('\n'), /outside the repo/);
    assert.match(errors.join('\n'), /script not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: gates.extra runs a repo-owned gate inside the same batch', () => {
  // The probe writes OUTSIDE the repo: writing inside it would (correctly) be
  // reported as "tree changed during the run" and suppress the verdict.
  const out = path.join(tmpdir(), `antislop-probe-${process.pid}.txt`);
  const { dir } = tempRepo({
    'src/a.ts': 'const a = 1;\nvoid a;\n',
    'scripts/probe.mjs': 'import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], process.argv.slice(3).join(","));\n',
    'anti-slop.config.json': JSON.stringify({ gates: { extra: [{ name: 'probe', script: 'scripts/probe.mjs', args: [out, 'a', 'b'] }] } }),
  });
  try {
    const run = spawnSync(process.execPath, [path.join(HERE, 'run-gates.mjs'), '--force'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.equal(readFileSync(out, 'utf8'), 'a,b');
    assert.match(run.stdout, /\d+ gates: /);
  } finally {
    rmSync(out, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: a failing extra gate blocks the batch and prints its output', () => {
  const { dir } = tempRepo({
    'src/a.ts': 'const a = 1;\nvoid a;\n',
    'scripts/probe.mjs': 'console.error("probe says no");\nprocess.exit(1);\n',
    'anti-slop.config.json': JSON.stringify({ gates: { extra: [{ name: 'probe', script: 'scripts/probe.mjs' }] } }),
  });
  try {
    const run = spawnSync(process.execPath, [path.join(HERE, 'run-gates.mjs'), '--force'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /probe says no/);
    assert.match(run.stderr, /FAILED at probe/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extra gates: exit 3 without a [skip] line still fails the batch', () => {
  // Skip is opt-in. A repo gate that already used exit 3 to mean "failed" keeps
  // failing, because it never opted in by printing [skip].
  const { dir } = tempRepo({
    'src/a.ts': 'const a = 1;\nvoid a;\n',
    'scripts/quiet.mjs': 'process.exit(3);\n',
    'anti-slop.config.json': JSON.stringify({ gates: { extra: [{ name: 'quiet', script: 'scripts/quiet.mjs' }] } }),
  });
  try {
    const run = spawnSync(process.execPath, [path.join(HERE, 'run-gates.mjs'), '--force'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 3);
    assert.match(run.stderr, /FAILED at quiet/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('baseline-growth: a grown baseline fails, a shrunk one passes', () => {
  const gate = path.join(HERE, 'check-baseline-growth.mjs');
  const { dir, git } = tempRepo({
    'anti-slop.baseline.json': JSON.stringify({ duplicates: { files: { 'a.ts': 10 } }, uiGuidelines: { files: { 'b.tsx': 2 } } }),
  });
  try {
    writeFileSync(
      path.join(dir, 'anti-slop.baseline.json'),
      JSON.stringify({ duplicates: { files: { 'a.ts': 12 } }, uiGuidelines: { files: { 'b.tsx': 2 } } }),
    );
    const grown = spawnSync(process.execPath, [gate, '--base', 'HEAD'], { cwd: dir, encoding: 'utf8' });
    assert.equal(grown.status, 1);
    assert.match(grown.stderr, /grew 12 -> 14/);
    assert.match(grown.stderr, /duplicates: 10 -> 12/);

    writeFileSync(
      path.join(dir, 'anti-slop.baseline.json'),
      JSON.stringify({ duplicates: { files: { 'a.ts': 8 } }, uiGuidelines: { files: { 'b.tsx': 2 } } }),
    );
    const shrunk = spawnSync(process.execPath, [gate, '--base', 'HEAD'], { cwd: dir, encoding: 'utf8' });
    assert.equal(shrunk.status, 0, shrunk.stderr);
    assert.match(shrunk.stdout, /did not grow/);
  } finally {
    void git;
    rmSync(dir, { recursive: true, force: true });
  }
});
test('CLI: --staged runs the hook set on staged files only', () => {
  const { dir, git } = tempRepo({ 'src/a.ts': 'const a = 1;\nvoid a;\n', 'src/big.ts': 'const big = 1;\n' });
  try {
    writeFileSync(path.join(dir, 'src/a.ts'), 'const a = 2;\nvoid a;\n');
    git(['add', 'src/a.ts']);
    const clean = spawnSync(process.execPath, [path.join(HERE, 'run-gates.mjs'), '--staged'], { cwd: dir, encoding: 'utf8' });
    assert.equal(clean.status, 0, `${clean.stdout}\n${clean.stderr}`);
    assert.match(clean.stdout, /modularity check on staged files/);

    writeFileSync(path.join(dir, 'src/big.ts'), 'const a = 0;\n'.repeat(501));
    git(['add', 'src/big.ts']);
    const blocked = spawnSync(process.execPath, [path.join(HERE, 'run-gates.mjs'), '--staged'], { cwd: dir, encoding: 'utf8' });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stdout, /big\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: --staged with nothing staged is a no-op, not a failure', () => {
  const { dir } = tempRepo({ 'src/a.ts': 'const a = 1;\nvoid a;\n' });
  try {
    const run = spawnSync(process.execPath, [path.join(HERE, 'run-gates.mjs'), '--staged'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /nothing staged/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: a tree that changes during the run gets no verdict', () => {
  const { dir } = tempRepo({
    'src/a.ts': 'const a = 1;\nvoid a;\n',
    'scripts/probe.mjs': 'import { writeFileSync } from "node:fs";\nwriteFileSync("mid-run.txt", "x");\n',
    'anti-slop.config.json': JSON.stringify({ gates: { extra: [{ name: 'probe', script: 'scripts/probe.mjs' }] } }),
  });
  try {
    const run = spawnSync(process.execPath, [path.join(HERE, 'run-gates.mjs'), '--force'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /tree changed during the run/);
    assert.equal(existsSync(path.join(dir, '.anti-slop', 'gates.json')), false, 'no skip state on a moving tree');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: a failure on a moving tree is reported as unmeasurable, not red', () => {
  const { dir } = tempRepo({
    'src/a.ts': 'const a = 1;\nvoid a;\n',
    'scripts/probe.mjs': 'import { writeFileSync } from "node:fs";\nwriteFileSync("mid-run.txt", "x");\nprocess.exit(1);\n',
    'anti-slop.config.json': JSON.stringify({ gates: { extra: [{ name: 'probe', script: 'scripts/probe.mjs' }] } }),
  });
  try {
    const run = spawnSync(process.execPath, [path.join(HERE, 'run-gates.mjs'), '--force'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, 'a false red would cost a turn; no verdict is the contract');
    assert.match(run.stdout, /failed on the moving tree/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
const CLAIMS_GATE = fileURLToPath(new URL('./claims.mjs', import.meta.url));

/** One owner file in .anti-slop/claims, as the writer would leave it. */
function writeClaim(dir, owner, claims, extra = {}) {
  const folder = path.join(dir, '.anti-slop', 'claims');
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, `${owner}.json`), JSON.stringify({ version: 1, owner, claims, ...extra }));
}

test('claims: expired entries are ignored and malformed files are reported, never thrown', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-claims-'));
  try {
    const now = Date.now();
    writeClaim(root, 'ses_live', [{ paths: ['src/a.ts'], expiresAt: new Date(now + 3_600_000).toISOString() }]);
    writeClaim(root, 'ses_old', [{ paths: ['src/b.ts'], expiresAt: new Date(now - 1000).toISOString() }]);
    mkdirSync(path.join(root, '.anti-slop', 'claims'), { recursive: true });
    writeFileSync(path.join(root, '.anti-slop', 'claims', 'broken.json'), '{nope');

    const { claims, errors } = loadClaims(root, now);
    assert.equal(claims.length, 1);
    assert.equal(claims[0].owner, 'ses_live');
    assert.equal(errors.length, 1);
    assert.match(errors[0], /not valid JSON/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('claims: a path matches exactly, as a directory, or as a glob', () => {
  assert.equal(claimMatchesPath('src/a.ts', 'src/a.ts'), true);
  assert.equal(claimMatchesPath('src/features', 'src/features/x/y.ts'), true);
  assert.equal(claimMatchesPath('src/**/*.tsx', 'src/a/b/Dialog.tsx'), true);
  assert.equal(claimMatchesPath('src/a.ts', 'src/ab.ts'), false);
  assert.equal(claimMatchesPath('src/a.ts', 'src/a.ts.bak'), false);
});

test('claims: a session is not warned about its own claim', () => {
  const claim = { owner: 'ses_me', handle: 'me', paths: ['src/**'] };
  assert.equal(claimsTouching([claim], ['src/a.ts'], 'ses_me').length, 0);
  assert.equal(claimsTouching([claim], ['src/a.ts'], 'ses_other').length, 1);
  assert.equal(claimsTouching([claim], ['docs/x.md'], 'ses_other').length, 0);
});

test('CLI: claims --check skips the owner and stays exit 0', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-claims-cli-'));
  try {
    writeClaim(root, 'ses_other', [{ paths: ['src/features'], expiresAt: new Date(Date.now() + 600_000).toISOString() }]);
    const foreign = spawnSync(process.execPath, [CLAIMS_GATE, '--check', 'src/features/x.ts'], { cwd: root, encoding: 'utf8' });
    assert.equal(foreign.status, 0);
    assert.match(foreign.stdout, /\[claim\] ses_other/);

    const self = spawnSync(process.execPath, [CLAIMS_GATE, '--check', 'src/features/x.ts', '--owner', 'ses_other'], { cwd: root, encoding: 'utf8' });
    assert.equal(self.status, 0);
    assert.doesNotMatch(self.stdout, /\[claim\]/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: --staged warns about a foreign claim and is still exit 0', () => {
  const { dir, git } = tempRepo({ 'src/a.ts': 'const a = 1;\nvoid a;\n' });
  try {
    writeFileSync(path.join(dir, 'src/a.ts'), 'const a = 2;\nvoid a;\n');
    git(['add', 'src/a.ts']);
    writeClaim(dir, 'ses_other', [{ paths: ['src/**'], expiresAt: new Date(Date.now() + 600_000).toISOString() }]);

    const run = spawnSync(process.execPath, [path.join(HERE, 'run-gates.mjs'), '--staged', '--owner', 'ses_me'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /\[claim\] ses_other is editing src\/\*\*/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: an unreadable claim file does not fail --staged', () => {
  const { dir, git } = tempRepo({ 'src/a.ts': 'const a = 1;\nvoid a;\n' });
  try {
    writeFileSync(path.join(dir, 'src/a.ts'), 'const a = 3;\nvoid a;\n');
    git(['add', 'src/a.ts']);
    mkdirSync(path.join(dir, '.anti-slop', 'claims'), { recursive: true });
    writeFileSync(path.join(dir, '.anti-slop', 'claims', 'broken.json'), 'not json');

    const run = spawnSync(process.execPath, [path.join(HERE, 'run-gates.mjs'), '--staged'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stderr, /ignoring 1 unreadable claim file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});