/**
 * Tests for the reuse trigger: pure surface/capability detection, untracked new
 * surfaces, new @surface tags, renames, the disabled switch, and JSON output.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { capabilitiesIn, isSurfacePath, newCapabilities, scopeDecision } from './reuse-scope.mjs';

const GATE = fileURLToPath(new URL('./reuse-scope.mjs', import.meta.url));

test('isSurfacePath: only Dialog/View/Pane/Sheet files', () => {
  assert.ok(isSurfacePath('src/NewChatDialog.tsx'));
  assert.ok(isSurfacePath('src/settings/SettingsPane.jsx'));
  assert.ok(!isSurfacePath('src/helper.ts'));
  assert.ok(!isSurfacePath('src/Preview.tsx'), 'Preview is not PreviewView');
});

test('newCapabilities: only capabilities absent from the base file', () => {
  const base = '/** @surface view.existing - Old. */\nexport function ExistingView() { return null }\n';
  const now = `${base}/** @surface conversation.start - New. */\nexport function NewChatDialog() { return null }\n`;
  assert.deepEqual(newCapabilities(base, now).map((c) => c.capability), ['conversation.start']);
  assert.equal(capabilitiesIn(now).length, 2);
});

test('scopeDecision: a newly implemented interaction asks for reuse', () => {
  const decision = scopeDecision({
    statuses: [{ status: 'M', path: 'src/Handle.tsx' }],
    newCaps: [],
    newSigs: [{ path: 'src/Handle.tsx', kinds: ['pointer-drag'] }],
  });
  assert.equal(decision.needed, true);
  const reason = decision.reasons.find((entry) => entry.kind === 'affordance');
  assert.match(reason.text, /new pointer-drag interaction in src\/Handle\.tsx/);
  assert.equal(reason.summary, 'drag a handle with the pointer');
  assert.equal(reason.path, 'src/Handle.tsx');
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-reuse-scope-'));
  const git = (...args) =>
    spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args], { cwd: root, encoding: 'utf8' });
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(
    path.join(root, 'src', 'ExistingView.tsx'),
    '/** @surface view.existing - Old surface. */\nexport function ExistingView() { return null }\n',
  );
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture' }));
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  return { root, git };
}

function run(root, args = []) {
  return spawnSync(process.execPath, [GATE, '--base', 'HEAD', ...args], { cwd: root, encoding: 'utf8' });
}

test('trigger: an untracked new Dialog file needs a reuse check', () => {
  const { root } = fixture();
  try {
    writeFileSync(
      path.join(root, 'src', 'NewChatDialog.tsx'),
      '/** @surface conversation.start - Start a conversation. */\nexport function NewChatDialog() { return null }\n',
    );
    const r = run(root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[reuse\] needed/);
    assert.match(r.stdout, /new surface file src\/NewChatDialog\.tsx/);
    assert.match(r.stdout, /new capability conversation\.start/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('trigger: a new component implementing a gesture needs a check', () => {
  const { root } = fixture();
  try {
    writeFileSync(
      path.join(root, 'src', 'drag-handle.ts'),
      'export function drag(el: HTMLElement, id: number) { el.setPointerCapture(id) }\n',
    );
    const r = run(root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[reuse\] needed/);
    assert.match(r.stdout, /new pointer-drag interaction in src\/drag-handle\.ts/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('trigger: a new non-surface helper is a skip', () => {
  const { root } = fixture();
  try {
    writeFileSync(path.join(root, 'src', 'helper.ts'), 'export function helper() { return 1 }\n');
    const r = run(root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[reuse\] skip/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('trigger: a new @surface on an existing file needs a check', () => {
  const { root } = fixture();
  try {
    writeFileSync(
      path.join(root, 'src', 'ExistingView.tsx'),
      '/** @surface view.existing - Old surface. */\nexport function ExistingView() { return null }\n' +
        '/** @surface view.second - A second one. */\nexport function SecondView() { return null }\n',
    );
    const r = run(root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /new capability view\.second/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('trigger: renaming a surface file needs a check', () => {
  const { root, git } = fixture();
  try {
    git('mv', 'src/ExistingView.tsx', 'src/RenamedView.tsx');
    const r = run(root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /surface renamed src\/ExistingView\.tsx -> src\/RenamedView\.tsx/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('trigger: reuse.enabled false prints disabled and exits 0', () => {
  const { root } = fixture();
  try {
    writeFileSync(path.join(root, 'anti-slop.config.json'), JSON.stringify({ reuse: { enabled: false } }));
    writeFileSync(path.join(root, 'src', 'NewChatDialog.tsx'), 'export function NewChatDialog() { return null }\n');
    const r = run(root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[reuse\] disabled/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('trigger: --json carries reasons, suggestions and autonomy', () => {
  const { root } = fixture();
  try {
    writeFileSync(path.join(root, 'src', 'NewChatDialog.tsx'), 'export function NewChatDialog() { return null }\n');
    const r = run(root, ['--json']);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.needed, true);
    assert.equal(out.autonomy, 'ask');
    assert.ok(out.suggestions.length > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
