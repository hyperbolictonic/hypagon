/**
 * Tests for the product-surface gate: declaration extraction, lexical ranking,
 * one-surface-per-capability enforcement, catalog generation and the finder.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { extractSurfaces, rankSurfaces } from './check-surfaces.mjs';
import { scanDeclarations } from './surface-scan.mjs';

const GATE = fileURLToPath(new URL('./check-surfaces.mjs', import.meta.url));

test('extractSurfaces: reads the surface tag above a suffixed export', () => {
  const source = [
    '/**',
    ' * Pick agents and open a conversation.',
    ' * @surface conversation.start - Pick agents and open a conversation.',
    ' */',
    'export function NewSessionDialog() { return null }',
  ].join('\n');
  const [found] = extractSurfaces(source);
  assert.equal(found.name, 'NewSessionDialog');
  assert.equal(found.capability, 'conversation.start');
  assert.equal(found.summary, 'Pick agents and open a conversation.');
});

test('extractSurfaces: @primitive marks a shared block, and non-surfaces are ignored', () => {
  const source = [
    '/** @primitive Shared yes/no confirmation dialog. */',
    'export function ConfirmDialog() { return null }',
    '/** Just a row. */',
    'export function Row() { return null }',
  ].join('\n');
  const found = extractSurfaces(source);
  assert.equal(found.length, 1);
  assert.equal(found[0].name, 'ConfirmDialog');
  assert.equal(found[0].primitive, 'Shared yes/no confirmation dialog.');
  assert.equal(found[0].capability, undefined);
});

test('extractSurfaces: default, async, const and class components are surfaces too', () => {
  const source = [
    '/** @surface chat.start - default export */',
    'export default function NewChatDialog() { return null }',
    '/** @surface chat.resume - async export */',
    'export async function ResumeSheet() { return null }',
    '/** @surface chat.list - arrow component */',
    'export const ChatView = () => null',
    '/** @surface chat.settings - typed arrow component */',
    'export const SettingsDialog: FC<Props> = () => null',
    '/** @surface chat.archive - class component */',
    'export class ArchivePane extends Component {}',
  ].join('\n');
  assert.deepEqual(
    extractSurfaces(source).map((entry) => entry.name),
    ['NewChatDialog', 'ResumeSheet', 'ChatView', 'SettingsDialog', 'ArchivePane'],
  );
});

test('extractSurfaces: a suffixed export without a declaration is reported, not dropped', () => {
  const found = extractSurfaces('export function GhostPane() { return null }');
  assert.equal(found.length, 1);
  assert.equal(found[0].hasDoc, false);
});

const CATALOG = [
  {
    capability: 'conversation.start',
    name: 'NewSessionDialog',
    summary: 'Pick agents and open a conversation; inviting extras makes it a chat workspace.',
  },
  {
    capability: 'view.agents',
    name: 'AgentsView',
    summary: 'Roster of app agents and OpenCode agents.',
  },
  {
    capability: 'session.delete',
    name: 'SessionDeleteDialog',
    summary: 'Confirm deleting a session.',
  },
];

test('rankSurfaces: capability language beats a common word in the surface name', () => {
  const ranked = rankSurfaces(CATALOG, 'add a chat and invite agents');
  assert.equal(ranked[0].capability, 'conversation.start');
  assert.ok(ranked[0].coverage > 0.9);
});

test('rankSurfaces: an unrelated job finds nothing', () => {
  assert.deepEqual(rankSurfaces(CATALOG, 'kanban board of missions'), []);
});

test('gate: --candidates names the tagged surfaces it hides; --all audits them', () => {
  const root = fixture({
    'src/settings.ts':
      '/** @surface settings.open - Open settings. */\nexport function renderSettings() {\n  return `<section>s</section>`;\n}\n',
    'src/extra.ts': 'export function renderExtra() {\n  return `<section>x</section>`;\n}\n',
  });
  const hidden = run(root, ['--candidates']);
  assert.match(hidden.stdout, /1 tagged surface\(s\)\/primitive\(s\) hidden/);
  assert.match(hidden.stdout, /--all audits them/);
  assert.match(hidden.stdout, /renderExtra/);
  assert.doesNotMatch(hidden.stdout, /renderSettings/);

  const all = run(root, ['--candidates', '--all']);
  assert.match(all.stdout, /all \d+ row\(s\)/);
  assert.match(all.stdout, /renderSettings/);
  assert.match(all.stdout, /renderExtra/);
  rmSync(root, { recursive: true, force: true });
});

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-surfaces-'));
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, body, 'utf8');
  }
  return root;
}

function run(root, args = []) {
  return spawnSync(process.execPath, [GATE, ...args], { cwd: root, encoding: 'utf8' });
}

const dialog = (name, capability) =>
  `/**\n * Fixture dialog.\n * @surface ${capability} - Fixture dialog for tests.\n */\nexport function ${name}() { return null }\n`;

test('scanDeclarations: top-level export forms, not nested or aliased', () => {
  const source = [
    'export default function A() {}',
    'export async function B() {}',
    'export const C = () => null',
    'export class D {}',
    'function notExported() {}',
    'const nested = { export: 1 };',
    'if (x) { export function Inside() {} }',
  ].join('\n');
  assert.deepEqual(scanDeclarations(source).map((d) => d.name), ['A', 'B', 'C', 'D']);
});

test('extractSurfaces: .ts needs an explicit tag; a suffix name is not enough', () => {
  const tagged = '/** @surface settings.open - Open the settings screen. */\nexport function openSettings() { return null }\n';
  assert.equal(extractSurfaces(tagged, { fileName: 'settings.ts' })[0].capability, 'settings.open');

  const untagged = 'export function SettingsView() { return null }\n';
  assert.deepEqual(extractSurfaces(untagged, { fileName: 'settings.ts' }), []);
  assert.equal(extractSurfaces(untagged, { fileName: 'settings.tsx' })[0].name, 'SettingsView');
});

test('gate: a repo with only untagged .ts files says it found nothing, with a tag hint', () => {
  const root = fixture({ 'src/helper.ts': 'export function openSettings() { return null }\n' });
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /0 surface\(s\) found/);
  assert.match(result.stdout, /@surface/);
  rmSync(root, { recursive: true, force: true });
});

test('gate: a .ts export tagged @surface is found and listed', () => {
  const root = fixture({
    'src/settings.ts':
      '/** @surface settings.open - Open the settings screen. */\nexport function openSettings() { return null }\n',
  });
  const list = run(root, ['--list']);
  assert.match(list.stdout, /settings\.open/);
  rmSync(root, { recursive: true, force: true });
});

test('gate: .js, .mjs and .cjs tag exports are scanned, not silently skipped', () => {
  const root = fixture({
    'src/a.js': '/** @surface chat.start - Start a chat. */\nexport function startChat() { return null }\n',
    'src/b.mjs': '/** @surface chat.resume - Resume a chat. */\nexport function resumeChat() { return null }\n',
    'src/c.cjs': '/** @surface chat.archive - Archive a chat. */\nexport function archiveChat() { return null }\n',
  });
  const list = run(root, ['--list']);
  for (const capability of ['chat.start', 'chat.resume', 'chat.archive']) {
    assert.match(list.stdout, new RegExp(capability.replace('.', '\\.')));
  }
  rmSync(root, { recursive: true, force: true });
});

test('gate: two surfaces for one capability fail and name both files', () => {
  const root = fixture({
    'src/one.tsx': dialog('OneDialog', 'conversation.start'),
    'src/two.tsx': dialog('TwoDialog', 'conversation.start'),
  });
  const result = run(root);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /1 capability collision/);
  assert.match(result.stdout, /one\.tsx/);
  assert.match(result.stdout, /two\.tsx/);
  rmSync(root, { recursive: true, force: true });
});

test('gate: unique capabilities pass, and an untagged surface fails', () => {
  const good = fixture({
    'src/one.tsx': dialog('OneDialog', 'conversation.start'),
    'src/two.tsx': dialog('TwoDialog', 'agent.create'),
  });
  const pass = run(good);
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /2 surface\(s\), one per capability/);
  rmSync(good, { recursive: true, force: true });

  const bad = fixture({ 'src/GhostPane.tsx': 'export function GhostPane() { return null }\n' });
  const fail = run(bad);
  assert.equal(fail.status, 1);
  assert.match(fail.stdout, /without a declaration/);
  rmSync(bad, { recursive: true, force: true });
});

test('gate: .jsx surfaces are scanned, not silently skipped', () => {
  const root = fixture({ 'src/GhostPane.jsx': 'export function GhostPane() { return null }\n' });
  const result = run(root);
  assert.equal(result.status, 1, 'a JSX repo must not read as zero surfaces');
  assert.match(result.stdout, /GhostPane\.jsx/);
  rmSync(root, { recursive: true, force: true });
});

test('gate: --report-only exits 0 even on a capability collision', () => {
  const root = fixture({
    'src/one.tsx': dialog('OneDialog', 'conversation.start'),
    'src/two.tsx': dialog('TwoDialog', 'conversation.start'),
  });
  const result = run(root, ['--report-only']);
  assert.equal(result.status, 0, 'report-only never blocks, as on every other gate');
  assert.match(result.stdout, /capability collision/);
  rmSync(root, { recursive: true, force: true });
});

test('baseline: grandfathers existing untagged surfaces, fails new ones', () => {
  const root = fixture({
    'src/one.tsx': dialog('OneDialog', 'conversation.start'),
    'src/LegacyPane.tsx': 'export function LegacyPane() { return null }\n',
  });
  const seeded = run(root, ['--update-baseline']);
  assert.equal(seeded.status, 0, seeded.stderr);
  const baseline = JSON.parse(readFileSync(path.join(root, 'anti-slop.baseline.json'), 'utf8'));
  assert.equal(baseline.surfaces.files['LegacyPane.tsx'], 1);

  const pass = run(root);
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /within baseline/);

  writeFileSync(path.join(root, 'src', 'NewPane.tsx'), 'export function NewPane() { return null }\n');
  const fail = run(root);
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /NEW untagged surface/);
  rmSync(root, { recursive: true, force: true });
});

test('baseline: a capability collision is never baselined', () => {
  const root = fixture({
    'src/one.tsx': dialog('OneDialog', 'conversation.start'),
    'src/two.tsx': dialog('TwoDialog', 'conversation.start'),
  });
  const result = run(root, ['--update-baseline']);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /collision/);
  rmSync(root, { recursive: true, force: true });
});

test('gate: --write generates the catalog; --find ranks it', () => {
  const root = fixture({
    'src/one.tsx': dialog('OneDialog', 'conversation.start'),
    'src/two.tsx': dialog('TwoDialog', 'session.delete'),
  });
  const write = run(root, ['--write']);
  assert.equal(write.status, 0, write.stderr);
  const catalog = readFileSync(path.join(root, 'docs', 'SURFACES.md'), 'utf8');
  assert.match(catalog, /conversation\.start/);
  assert.match(catalog, /session\.delete/);

  const find = run(root, ['--find', 'delete a session']);
  assert.equal(find.status, 0, find.stderr);
  assert.match(find.stdout, /session\.delete/);

  const none = run(root, ['--find', 'kanban board of missions']);
  assert.equal(none.status, 0);
  assert.match(none.stdout, /No existing surface matches/);
  rmSync(root, { recursive: true, force: true });
});
