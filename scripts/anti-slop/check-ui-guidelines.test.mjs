/**
 * Tests for the UI guidelines gate: one fixture per rule (positive), an allowed
 * form per rule (negative), warn/error/off severities, baseline adoption, and
 * the kit itself staying clean.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { applySeverity, detect, RULES, validateRules, vendorIgnorePaths } from './check-ui-guidelines.mjs';

const GATE = fileURLToPath(new URL('./check-ui-guidelines.mjs', import.meta.url));
const ids = (source) => detect(source).map((finding) => finding.rule);

test('rule table: fourteen rules, unique ids', () => {
  assert.equal(RULES.length, 14);
  assert.equal(new Set(RULES.map((rule) => rule.id)).size, 14);
});

const CASES = [
  ['ui.outline-none', '<button aria-label="x" className="rounded outline-none" />', '<button aria-label="x" className="outline-none focus-visible:ring-2" />'],
  ['ui.transition-all', '<div className="transition-all" />', '<div className="transition-[opacity,transform]" />'],
  ['ui.icon-button-label', '<button><Icon /></button>', '<button aria-label="Close"><Icon /></button>'],
  ['ui.click-div', '<div onClick={() => go()} />', '<div role="button" onClick={() => go()} />'],
  ['ui.paste-blocked', '<input onPaste={(e) => e.preventDefault()} />', '<input onPaste={(e) => log(e)} />'],
  ['ui.img-alt', '<img src="x" width={10} height={10} />', '<img src="x" alt="" width={10} height={10} />'],
  ['ui.img-dimensions', '<img src="x" alt="" />', '<img src="x" alt="" width={10} height={10} />'],
  ['ui.zoom-disabled', '<meta name="viewport" content="width=device-width, user-scalable=no" />', '<meta name="viewport" content="width=device-width" />'],
  ['ui.ellipsis', "const label = 'Loading...';", 'const label = "Loading…";'],
  ['ui.drag-affordance', 'el.setPointerCapture(1);', 'el.setPointerCapture(1); // select-none touch-none'],
  ['ui.reduced-motion', "const css = '@keyframes spin { to { transform: rotate(1turn) } }';", 'const css = "@media (prefers-reduced-motion: reduce) { }";'],
  ['ui.hardcoded-intl', 'const s = d.toLocaleDateString();', "const s = d.toLocaleDateString('en-GB');"],
  ['ui.min-w-0', '<div className="flex-1 truncate" />', '<div className="flex-1 truncate min-w-0" />'],
];

for (const [rule, bad, good] of CASES) {
  test(`${rule}: one fixture fails, the allowed form passes`, () => {
    assert.deepEqual(ids(bad), [rule], `expected only ${rule} for: ${bad}`);
    assert.deepEqual(ids(good), [], `expected no findings for: ${good}`);
  });
}

test('applySeverity: default warn, off rules removed', () => {
  const findings = [{ rule: 'ui.img-alt', file: 'a.tsx', line: 1, message: 'x' }];
  assert.equal(applySeverity(findings)[0].severity, 'warn');
  assert.equal(applySeverity(findings, { 'ui.img-alt': 'error' })[0].severity, 'error');
  assert.deepEqual(applySeverity(findings, { 'ui.img-alt': 'off' }), []);
});

test('validateRules: a typo in the id or the severity is reported, not hidden', () => {
  assert.deepEqual(validateRules({ 'ui.img-alt': 'error' }), { unknownRules: [], badSeverities: [] });
  assert.deepEqual(validateRules({ 'ui.img-altt': 'error' }), { unknownRules: ['ui.img-altt'], badSeverities: [] });
  assert.deepEqual(validateRules({ 'ui.img-alt': 'Error' }), { unknownRules: [], badSeverities: ['ui.img-alt="Error"'] });
  // An unrecognised severity must behave as warn rather than printing the misspelling.
  const findings = [{ rule: 'ui.img-alt', file: 'a.tsx', line: 1, message: 'x' }];
  assert.equal(applySeverity(findings, { 'ui.img-alt': 'Error' })[0].severity, 'warn');
});

test('CLI: config typos warn on stderr and still exit 0', () => {
  const root = fixture({ 'src/a.tsx': '<img src="x" />' });
  try {
    writeFileSync(
      path.join(root, 'anti-slop.config.json'),
      JSON.stringify({ uiGuidelines: { rules: { 'ui.no-such-rule': 'error' } } }),
    );
    const run1 = run(root);
    assert.equal(run1.status, 0, run1.stderr);
    assert.match(run1.stderr, /unknown rule id\(s\): ui\.no-such-rule/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: warnings exit 0, error rules exit 1, --report-only exits 0', () => {
  const root = fixture({ 'src/a.tsx': '<img src="x" />' });
  try {
    const warn = run(root);
    assert.equal(warn.status, 0, warn.stderr);
    assert.match(warn.stdout, /ui\.img-alt/);
    assert.match(warn.stdout, /Warnings do not fail/);

    writeFileSync(path.join(root, 'anti-slop.config.json'), JSON.stringify({ uiGuidelines: { rules: { 'ui.img-alt': 'error' } } }));
    const fail = run(root);
    assert.equal(fail.status, 1, fail.stderr);
    assert.equal(run(root, ['--report-only']).status, 0);

    writeFileSync(path.join(root, 'anti-slop.config.json'), JSON.stringify({ uiGuidelines: { rules: { 'ui.img-alt': 'off' } } }));
    const off = run(root);
    assert.equal(off.status, 0);
    assert.doesNotMatch(off.stdout, /ui\.img-alt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: says it is report-only when no rule can fail', () => {
  // `rules: {}` is the shipped config, so every finding is a warning and the
  // exit code is always 0. Say so instead of letting green read as coverage.
  const root = fixture({ 'src/a.tsx': '<img src="x" />' });
  try {
    const warn = run(root);
    assert.equal(warn.status, 0, warn.stderr);
    assert.match(warn.stdout, /no rule is set to "error": this gate is report-only and cannot fail/);

    writeFileSync(
      path.join(root, 'anti-slop.config.json'),
      JSON.stringify({ uiGuidelines: { rules: { 'ui.img-alt': 'error' } } }),
    );
    assert.doesNotMatch(run(root).stdout, /report-only and cannot fail/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: --update-baseline lets an existing repo adopt the gate', () => {
  const root = fixture({ 'src/a.tsx': '<img src="x" />' });
  try {
    writeFileSync(
      path.join(root, 'anti-slop.config.json'),
      JSON.stringify({ uiGuidelines: { rules: { 'ui.img-alt': 'error' } } }),
    );
    assert.equal(run(root, ['--update-baseline']).status, 0);
    assert.equal(run(root).status, 0, 'baselined errors do not fail');

    writeFileSync(path.join(root, 'src/b.tsx'), '<img src="y" />');
    assert.equal(run(root).status, 1, 'new debt fails even with a baseline');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: --summary shows one row per rule and says how many it hid', () => {
  const root = fixture({
    'src/a.tsx': '<img src="a" />',
    'src/b.tsx': '<img src="b" />',
    'src/c.tsx': '<img src="c" />',
  });
  try {
    const full = run(root);
    assert.equal(full.status, 0, full.stderr);
    assert.equal((full.stdout.match(/ui\.img-alt/g) ?? []).length, 3, 'full mode prints every finding');

    const summary = run(root, ['--summary']);
    assert.equal(summary.status, full.status, 'rendering must never change the decision');
    assert.match(summary.stdout, /ui\.img-alt\s+3\s+first a\.tsx:1/);
    assert.match(summary.stdout, /4 row\(s\) hidden/);
    assert.ok(summary.stdout.length < full.stdout.length, 'the summary must actually be shorter');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: config output:summary governs a bare run; --no-summary overrides it', () => {
  const root = fixture({ 'src/a.tsx': '<img src="a" />', 'src/b.tsx': '<img src="b" />' });
  try {
    writeFileSync(path.join(root, 'anti-slop.config.json'), JSON.stringify({ output: 'summary' }));
    const bare = run(root);
    assert.match(bare.stdout, /row\(s\) hidden/, 'a hook passes no flags, so config must decide');

    const full = run(root, ['--no-summary']);
    assert.match(full.stdout, /<img> without alt/, 'per-finding messages come back');
    assert.equal(bare.status, full.status);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: ui.class-list-bulk flags a literal list past the threshold, with its families', () => {
  const long =
    'flex flex-1 items-center justify-between gap-4 rounded-lg border border-neutral-200 bg-white p-4 text-sm text-neutral-700 shadow-sm transition-colors';
  const root = fixture({
    'src/a.tsx': `<div className="${long}" />`,
    'src/b.tsx': '<div className="flex items-center gap-2" />',
  });
  try {
    const result = run(root);
    assert.equal(result.status, 0, result.stderr);
    const bullets = result.stdout.split('\n').filter((line) => line.includes('ui.class-list-bulk'));
    assert.equal(bullets.length, 1, 'only the long list is flagged');
    assert.match(bullets[0], /className with 14 utility classes/);
    assert.match(bullets[0], /\(layout \d+, spacing \d+, surface \d+, type \d+, interaction \d+\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: cn() composition is not counted as one simultaneous list', () => {
  const root = fixture({
    'src/a.tsx':
      '<div className={cn("flex items-center gap-2 rounded-lg border bg-white p-4 text-sm", isOn && "bg-neutral-900 text-white shadow-lg")} />',
  });
  try {
    const result = run(root);
    assert.doesNotMatch(result.stdout, /ui\.class-list-bulk/, 'variants are alternatives, not a bulk list');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: bulkClassTokens config raises the bar', () => {
  const long =
    'flex flex-1 items-center justify-between gap-4 rounded-lg border border-neutral-200 bg-white p-4 text-sm text-neutral-700 shadow-sm truncate';
  const root = fixture({ 'src/a.tsx': `<div className="${long}" />` });
  try {
    assert.match(run(root).stdout, /ui\.class-list-bulk/);
    writeFileSync(
      path.join(root, 'anti-slop.config.json'),
      JSON.stringify({ uiGuidelines: { bulkClassTokens: 40 } }),
    );
    assert.doesNotMatch(run(root).stdout, /ui\.class-list-bulk/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: the extraction advice names the project stack', () => {
  const long =
    'flex flex-1 items-center justify-between gap-4 rounded-lg border border-neutral-200 bg-white p-4 text-sm text-neutral-700 shadow-sm truncate';
  const root = fixture({ 'src/a.tsx': `<div className="${long}" />` });
  try {
    const none = run(root);
    assert.match(none.stdout, /No Tailwind detected: extract each concern into a CSS module class/);

    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ devDependencies: { tailwindcss: '^4.3.5' } }),
    );
    const v4 = run(root);
    assert.match(v4.stdout, /Tailwind 4 detected: one `@utility` per concern/);

    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ devDependencies: { tailwindcss: '^3.4.0' } }),
    );
    assert.match(run(root).stdout, /Tailwind 3 detected: one `@layer components` class per concern/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: --list prints every rule', () => {
  const root = fixture({ 'src/a.tsx': '<div />' });
  try {
    const list = run(root, ['--list']);
    assert.equal(list.status, 0);
    for (const rule of RULES) assert.match(list.stdout, new RegExp(rule.id.replace(/\./g, '\\.')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: uiGuidelines.ignorePaths exempts files and prints the exemption', () => {
  const root = fixture({
    'src/app/panel.tsx': '<img src="a" />',
    'src/vendor/widget.tsx': '<img src="b" />',
  });
  try {
    writeFileSync(
      path.join(root, 'anti-slop.config.json'),
      JSON.stringify({ uiGuidelines: { ignorePaths: ['vendor/**'] } }),
    );
    const run1 = run(root);
    assert.equal(run1.status, 0, run1.stderr);
    assert.match(run1.stdout, /Ignoring 1 file\(s\) matching uiGuidelines\.ignorePaths \(vendor\/\*\*\)/);
    assert.match(run1.stdout, /app\/panel\.tsx/);
    assert.doesNotMatch(run1.stdout, /vendor\/widget\.tsx/, 'an ignored file must not report findings');
    assert.match(run1.stdout, /in 1 file\(s\)/, 'the scanned count must exclude ignored files');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('vendorIgnorePaths: the shadcn marker names the vendor dir, no marker means no exemption', () => {
  const root = fixture({ 'src/app/panel.tsx': '<div />' });
  try {
    assert.deepEqual(vendorIgnorePaths(root), [], 'no components.json -> no default exemption');
    writeFileSync(
      path.join(root, 'components.json'),
      JSON.stringify({ aliases: { ui: '@/components/ui' } }),
    );
    assert.deepEqual(vendorIgnorePaths(root), ['**/components/ui/**']);
    writeFileSync(path.join(root, 'components.json'), '{ broken');
    assert.deepEqual(vendorIgnorePaths(root), [], 'a broken marker must not invent an exemption');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: the shadcn vendor default applies, and an explicit [] turns it off', () => {
  const root = fixture({
    'components.json': JSON.stringify({ aliases: { ui: '@/components/ui' } }),
    'src/components/ui/button.tsx': '<img src="x" />',
    'src/app/panel.tsx': '<img src="y" alt="" width={1} height={1} />',
  });
  try {
    const byDefault = run(root);
    assert.equal(byDefault.status, 0, byDefault.stderr);
    assert.match(byDefault.stdout, /components\.json found: ignoring \*\*\/components\/ui\/\*\*/);
    assert.doesNotMatch(byDefault.stdout, /components\/ui\/button\.tsx/);

    writeFileSync(
      path.join(root, 'anti-slop.config.json'),
      JSON.stringify({ uiGuidelines: { ignorePaths: [] } }),
    );
    const disabled = run(root);
    assert.match(disabled.stdout, /components\/ui\/button\.tsx/, '[] means no exemptions at all');
    assert.doesNotMatch(disabled.stdout, /components\.json found/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the kit itself has no findings (no JSX sources, gate stays inert)', () => {
  const result = spawnSync(process.execPath, [GATE, '--src', 'scripts/anti-slop'], {
    cwd: path.resolve(fileURLToPath(new URL('../..', import.meta.url))),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[inert\]/);
  assert.doesNotMatch(result.stdout, /0 UI guideline finding/);
});

test('a src with no UI file is INERT, not a green pass', () => {
  // The reported footgun: `src` holding plain .js, or a demo whose UI lives in
  // demo/ while uiGuidelines.src still points at src/. The old line was
  // "[ok] 0 UI guideline finding(s) in 0 file(s)", which reads as coverage.
  const root = fixture({
    'src/app.js': 'export const x = 1;\n',
    'anti-slop.config.json': JSON.stringify({
      uiGuidelines: { rules: { 'ui.outline-none': 'error' } },
    }),
  });
  try {
    const result = run(root);
    assert.equal(result.status, 0, 'inert is not a failure');
    assert.match(result.stdout, /\[inert\]/);
    assert.match(result.stdout, /uiGuidelines\.src/);
    assert.doesNotMatch(result.stdout, /0 UI guideline finding/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-ui-'));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

function run(root, args = []) {
  return spawnSync(process.execPath, [GATE, ...args], { cwd: root, encoding: 'utf8' });
}
