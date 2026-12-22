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
import { catalogRowCount, sameCatalog } from './catalog-doc.mjs';
import { scanDeclarations } from './surface-scan.mjs';
import { analyseChromeFile, parseChromeTag } from './check-chrome.mjs';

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

test('gate: --summary keeps the exit code and caps the failure list', () => {
  const files = {};
  for (let i = 0; i < 12; i++) {
    files[`src/Ghost${i}Pane.tsx`] = `export function Ghost${i}Pane() { return null }\n`;
  }
  const root = fixture(files);
  try {
    const plain = run(root);
    const summary = run(root, ['--summary']);
    assert.equal(plain.status, 1);
    assert.equal(summary.status, 1, 'a summary hides rows, never the failure');
    assert.match(summary.stdout, /2 more surface\(s\) hidden - run without --summary/);
    const count = (out) => out.split('\n').filter((line) => /^\s{2}Ghost\d+Pane\.tsx:/.test(line)).length;
    assert.equal(count(plain.stdout), 12);
    assert.equal(count(summary.stdout), 10);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
const CHROME_GATE = fileURLToPath(new URL('./check-chrome.mjs', import.meta.url));
const CHROME_CONFIG = {
  primitive: 'DialogContent',
  roles: {
    confirm: { shell: 'components/ConfirmDialog' },
    custom: { reasonRequired: true },
  },
  ignore: ['components/**'],
};

test('parseChromeTag: role, custom reason, and no tag', () => {
  assert.deepEqual(parseChromeTag('/** @chrome confirm */'), { role: 'confirm', reason: null });
  assert.deepEqual(parseChromeTag('@chrome custom(legacy wizard)'), { role: 'custom', reason: 'legacy wizard' });
  assert.equal(parseChromeTag('@surface x - no chrome here'), null);
});

test('analyseChromeFile: a required file without a role fails the declaration rule', () => {
  const { findings } = analyseChromeFile('src/DeleteDialog.tsx', '/** Delete it. */\nexport const X = 1;', CHROME_CONFIG, true);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'chrome.declared');
});

test('analyseChromeFile: a known role must import or render its shell', () => {
  const noShell = analyseChromeFile('src/A.tsx', '/** @chrome confirm */\nexport const A = 1;', CHROME_CONFIG);
  assert.ok(noShell.findings.some((finding) => finding.rule === 'chrome.shell-import'));

  const rendered = analyseChromeFile(
    'src/B.tsx',
    "/** @chrome confirm */\nimport { ConfirmDialog } from '@/components/ConfirmDialog';\nexport const B = () => <ConfirmDialog />;",
    CHROME_CONFIG,
  );
  assert.equal(rendered.findings.length, 0);
});

test('analyseChromeFile: custom needs a reason; unknown roles are named', () => {
  const noReason = analyseChromeFile('src/C.tsx', '/** @chrome custom */\nexport const C = 1;', CHROME_CONFIG);
  assert.ok(noReason.findings.some((finding) => finding.rule === 'chrome.custom-reason'));

  const unknown = analyseChromeFile('src/D.tsx', '/** @chrome wizard */\nexport const D = 1;', CHROME_CONFIG);
  assert.ok(unknown.findings.some((finding) => finding.rule === 'chrome.role-known'));
});

test('analyseChromeFile: using a shell and copying the primitive is the wrapper bug', () => {
  const source = [
    "/** @chrome confirm */",
    "import { ConfirmDialog } from '@/components/ConfirmDialog';",
    "import { DialogContent } from '@/components/ui/dialog';",
    'export const E = () => <ConfirmDialog><DialogContent /></ConfirmDialog>;',
  ].join('\n');
  const { findings } = analyseChromeFile('src/E.tsx', source, CHROME_CONFIG);
  assert.ok(findings.some((finding) => finding.rule === 'chrome.wrapper-copy'));
});

test('analyseChromeFile: a wrapper-only file is exempt from the declaration rule', () => {
  const source = [
    "import { ConfirmDialog } from '@/components/ConfirmDialog';",
    'export const F = () => <ConfirmDialog />;',
  ].join('\n');
  const { findings } = analyseChromeFile('src/F.tsx', source, CHROME_CONFIG, true);
  assert.equal(findings.length, 0);
});

/** One-file chrome fixture with a config at the root. */
function chromeFixture(file, config) {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-chrome-'));
  mkdirSync(path.join(root, 'src', 'dialogs'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'dialogs', file), file.includes('Untagged')
    ? '/** Untagged. */\nimport { DialogContent } from "@/components/ui/dialog";\nexport const U = () => <DialogContent />;\n'
    : "/** @chrome confirm */\nimport { ConfirmDialog } from '@/components/ConfirmDialog';\nexport const D = () => <ConfirmDialog />;\n");
  writeFileSync(path.join(root, 'anti-slop.config.json'), JSON.stringify({ chrome: config }));
  return root;
}

test('CLI: a tagged dialog passes, and --report prints the inventory by role', () => {
  const root = chromeFixture('DeleteDialog.tsx', {
    ...CHROME_CONFIG,
    rules: { 'chrome.declared': 'error' },
  });
  try {
    const run = spawnSync(process.execPath, [CHROME_GATE, '--report'], { cwd: root, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /1 declared surface\(s\), 0 finding\(s\)/);
    assert.match(run.stdout, /chrome inventory \(1 surface\)/);
    assert.match(run.stdout, /confirm \(1\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: an untagged primitive user fails once the declaration rule is error', () => {
  const root = chromeFixture('Untagged.tsx', {
    ...CHROME_CONFIG,
    rules: { 'chrome.declared': 'error' },
  });
  try {
    const run = spawnSync(process.execPath, [CHROME_GATE], { cwd: root, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /chrome\.declared/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: no chrome config is inert, not a failure', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-chrome-none-'));
  try {
    const run = spawnSync(process.execPath, [CHROME_GATE], { cwd: root, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /no contract configured/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('catalog-doc: CRLF and LF of the same catalog compare equal; row counting ignores the header', () => {
  assert.equal(sameCatalog('a\r\nb\r\n', 'a\nb\n'), true);
  assert.equal(sameCatalog('a\nb\n', 'a\nc\n'), false);
  const table = '| Capability | Surface | What it does |\n|---|---|---|\n| `x` | `Y` | z |\n';
  assert.equal(catalogRowCount(table), 1);
});

test('gate: --check verifies the committed catalog and fails when missing or stale', () => {
  const root = fixture({ 'src/one.tsx': dialog('OneDialog', 'conversation.start') });
  try {
    const missing = run(root, ['--check']);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /SURFACES\.md is missing/);

    assert.equal(run(root, ['--write']).status, 0);
    const clean = run(root, ['--check']);
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stdout, /\[ok\] .*SURFACES\.md matches \(1 surface\)/);

    writeFileSync(path.join(root, 'src', 'one.tsx'), dialog('OneDialog', 'chat.open'));
    const stale = run(root, ['--check']);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /is stale: counts agree \(1 surface\)/);
    assert.match(stale.stderr, /--write/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('gate: --write refuses to blank a catalog when the scan finds nothing', () => {
  const root = fixture({ 'src/one.tsx': dialog('OneDialog', 'conversation.start') });
  try {
    assert.equal(run(root, ['--write']).status, 0);
    mkdirSync(path.join(root, 'empty'), { recursive: true });

    const refused = run(root, ['--src', 'empty', '--write']);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /refusing to blank .*SURFACES\.md/);
    assert.match(readFileSync(path.join(root, 'docs', 'SURFACES.md'), 'utf8'), /conversation\.start/);

    const forced = run(root, ['--src', 'empty', '--write', '--force']);
    assert.equal(forced.status, 0, forced.stderr);
    assert.doesNotMatch(readFileSync(path.join(root, 'docs', 'SURFACES.md'), 'utf8'), /conversation\.start/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
