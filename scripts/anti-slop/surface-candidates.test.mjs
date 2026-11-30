/**
 * Tests for candidate discovery: content signals (rendered markup, dialog
 * elements) outrank name guesses, declared surfaces are excluded, and the
 * `--candidates` mode never fails a build.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { findCandidates } from './surface-candidates.mjs';
import { scanDeclarations } from './surface-scan.mjs';

const GATE = fileURLToPath(new URL('./check-surfaces.mjs', import.meta.url));

const candidatesIn = (source, fileName) =>
  findCandidates(source, scanDeclarations(source), fileName);

test('findCandidates: an export that renders a layout element is a high signal', () => {
  const source = [
    'export function renderSettings() {',
    '  return `<section class="panel"><h2>Settings</h2></section>`;',
    '}',
  ].join('\n');
  const [found] = candidatesIn(source, 'settings.ts');
  assert.equal(found.name, 'renderSettings');
  assert.equal(found.signal, 'markup');
  assert.equal(found.confidence, 'high');
});

test('findCandidates: innerHTML/insertAdjacentHTML count, comments do not', () => {
  const api = 'export function mountChat(root) {\n  root.innerHTML = build();\n}\n';
  assert.equal(candidatesIn(api, 'chat.ts')[0].signal, 'markup');

  const commented = [
    'export function helper() {',
    '  // returns `<div class="x">` once we need it',
    '  return 1;',
    '}',
  ].join('\n');
  assert.deepEqual(candidatesIn(commented, 'helper.ts'), []);
});

test('findCandidates: a UI name without markup is only a low-confidence guess', () => {
  const [found] = candidatesIn('export function SettingsView() { return 1 }', 'settings.ts');
  assert.equal(found.signal, 'name');
  assert.equal(found.confidence, 'low');
});

test('findCandidates: plain helpers and JSX files produce no candidates', () => {
  assert.deepEqual(candidatesIn('export function add(a, b) { return a + b }', 'math.ts'), []);
  assert.deepEqual(
    candidatesIn('export function SettingsView() { return <div /> }', 'settings.tsx'),
    [],
  );
});

test('findCandidates: an HTML file with a real dialog element is a candidate', () => {
  const [found] = candidatesIn('<main></main>\n<dialog id="confirm">yes</dialog>\n', 'index.html');
  assert.equal(found.signal, 'dialog');
  assert.equal(found.line, 2);
  assert.deepEqual(candidatesIn('<main></main>\n', 'index.html'), []);
});

test('gate: --candidates lists a .ts renderer instead of reporting 0 surfaces', () => {
  const root = fixture({
    'src/settings.ts': 'export function renderSettings() {\n  return `<section>s</section>`;\n}\n',
    'src/plain.ts': 'export const add = (a, b) => a + b;\n',
  });
  const result = run(root, ['--candidates']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /renderSettings/);
  assert.match(result.stdout, /advisory/i);
  assert.doesNotMatch(result.stdout, /plain\.ts/);
  rmSync(root, { recursive: true, force: true });
});

test('gate: --candidates hides exports that already carry a tag', () => {
  const root = fixture({
    'src/settings.ts':
      '/** @surface settings.open - Open settings. */\nexport function renderSettings() {\n  return `<section>s</section>`;\n}\n',
  });
  const result = run(root, ['--candidates']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no surface candidates/);
  rmSync(root, { recursive: true, force: true });
});

test('gate: --candidates exits 0 even on a capability collision', () => {
  const root = fixture({
    'src/a.ts':
      '/** @surface chat.start - Start. */\nexport function startA() {\n  return `<main></main>`;\n}\n',
    'src/b.ts':
      '/** @surface chat.start - Start. */\nexport function startB() {\n  return `<main></main>`;\n}\n',
  });
  const result = run(root, ['--candidates']);
  assert.equal(result.status, 0, result.stderr);
  rmSync(root, { recursive: true, force: true });
});

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-candidates-'));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

function run(root, extra = []) {
  return spawnSync(process.execPath, [GATE, '--src', 'src', ...extra], {
    cwd: root,
    encoding: 'utf8',
  });
}
