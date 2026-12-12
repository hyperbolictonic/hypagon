/**
 * Tests for the context measurement harness: what counts as always-on, what
 * must not (bodies), determinism, and the opt-in budget check.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { collectContext, estimateTokens, parseFrontmatter, renderBlock } from './measure-context.mjs';
import { contextDrift, parseContextBlock } from './context-baseline.mjs';

const GATE = fileURLToPath(new URL('./measure-context.mjs', import.meta.url));

/** A repo with every surface type plus one large body that must be excluded. */
function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-context-'));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

const BODY = 'x'.repeat(20_000);

const REPO = {
  'opencode.json': JSON.stringify({ instructions: ['docs/INDEX.md'] }),
  'AGENTS.md': 'a'.repeat(400),
  'docs/INDEX.md': 'b'.repeat(800),
  '.opencode/skills/widget/SKILL.md': `---\nname: widget\ndescription: Build a widget.\n---\n${BODY}\n`,
  '.opencode/commands/check.md': '---\ndescription: Check a thing.\n---\n',
  '.opencode/agents/helper.md': '---\ndescription: Help out.\n---\n',
};

test('estimateTokens: chars / 4, rounded up', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abc'), 1);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
});

test('parseFrontmatter: reads fields, ignores the body', () => {
  const fields = parseFrontmatter('---\nname: x\ndescription: Does y.\n---\nbody here\n');
  assert.equal(fields.name, 'x');
  assert.equal(fields.description, 'Does y.');
  assert.deepEqual(parseFrontmatter('no frontmatter'), {});
});

test('collectContext: counts instruction files and description surfaces only', () => {
  const root = fixture(REPO);
  try {
    const report = collectContext(root);
    const byGroup = (group) => report.entries.filter((entry) => entry.group === group);

    assert.deepEqual(byGroup('instructions').map((entry) => entry.label), ['docs/INDEX.md', 'AGENTS.md']);
    assert.equal(byGroup('skills').length, 1);
    assert.equal(byGroup('commands').length, 1);
    assert.equal(byGroup('agents').length, 1);

    // The 20,000-char skill body must not appear anywhere in the count.
    assert.ok(report.total < 500, `total ${report.total} suggests a body was counted`);
    assert.equal(report.groups.skills.count, 1);
    assert.equal(report.groups.skills.tokens, estimateTokens('widget: Build a widget.'));
    assert.equal(
      report.total,
      report.entries.reduce((sum, entry) => sum + entry.tokens, 0),
      'the total is the sum of the entries',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('collectContext: lean mode does not count the digest instruction', () => {
  const root = fixture({
    ...REPO,
    'opencode.json': JSON.stringify({ instructions: ['docs/COMPONENT_INDEX.digest.md', 'docs/INDEX.md'] }),
    'docs/COMPONENT_INDEX.digest.md': 'd'.repeat(4000),
  });
  try {
    const standard = collectContext(root, 'standard');
    const lean = collectContext(root, 'lean');
    assert.ok(
      standard.entries.some((entry) => entry.label === 'docs/COMPONENT_INDEX.digest.md'),
      'standard counts the digest: it is an instruction there',
    );
    assert.ok(
      !lean.entries.some((entry) => entry.label === 'docs/COMPONENT_INDEX.digest.md'),
      'lean reads the digest on demand, so it is not always-on',
    );
    assert.ok(lean.total < standard.total);
    assert.equal(lean.mode, 'lean');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: --compare passes at half and fails over it', () => {
  const lean = fixture({
    ...REPO,
    'opencode.json': JSON.stringify({ instructions: ['docs/COMPONENT_INDEX.digest.md'] }),
    'docs/COMPONENT_INDEX.digest.md': 'd'.repeat(4000),
  });
  const heavy = fixture({
    'AGENTS.md': 'a'.repeat(4000),
    'scripts/anti-slop/kit-version.json': JSON.stringify({ version: '0.7.0', context: 'standard' }),
  });
  try {
    const ok = spawnSync(process.execPath, [GATE, '--compare'], { cwd: lean, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /lean .* \(\d+% of standard\)/);

    // An installed repo whose own AGENTS.md is already above half the target can
    // never reach it: lean only owns the digest. Report the floor, do not fail.
    const unreachable = spawnSync(process.execPath, [GATE, '--compare'], { cwd: heavy, encoding: 'utf8' });
    assert.equal(unreachable.status, 0, unreachable.stderr);
    assert.match(unreachable.stdout, /target unreachable here/);
    assert.match(unreachable.stdout, /AGENTS\.md and metadata/);

    // The kit source has no marker and cannot be lean-installed: report, do not fail.
    rmSync(path.join(heavy, 'scripts'), { recursive: true, force: true });
    const source = spawnSync(process.execPath, [GATE, '--compare'], { cwd: heavy, encoding: 'utf8' });
    assert.equal(source.status, 0, source.stderr);
    assert.match(source.stdout, /no kit marker/);
  } finally {
    rmSync(lean, { recursive: true, force: true });
    rmSync(heavy, { recursive: true, force: true });
  }
});

test('CLI: a lean install is not failed for its own AGENTS.md (#89)', () => {
  // The reporter's shape: the digest is 1277 tok out of 3854, the rest is their
  // AGENTS.md and metadata. lean removes the digest and nothing else, so 67% is
  // the floor - not a failure.
  const root = fixture({
    'opencode.json': JSON.stringify({ instructions: [] }),
    'docs/COMPONENT_INDEX.digest.md': 'd'.repeat(5108),
    'AGENTS.md': 'a'.repeat(6784),
    '.opencode/skills/widget/SKILL.md': '---\nname: widget\ndescription: Build a widget.\n---\n',
    'scripts/anti-slop/kit-version.json': JSON.stringify({ version: '0.7.4', context: 'lean' }),
  });
  try {
    const run = spawnSync(process.execPath, [GATE, '--compare'], { cwd: root, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /digest\s+1277 tok/, 'the digest saving is reported on its own line');
    assert.match(run.stdout, /target unreachable here/);
    assert.doesNotMatch(run.stderr, /over half/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: --compare fails when the recorded mode and the config disagree', () => {
  // The failure that can actually happen: someone flips the mode by hand, or
  // edits opencode.json back. Comparing two computed totals cannot see it,
  // because each total is filtered by the mode it was asked for.
  const files = {
    'AGENTS.md': 'a'.repeat(1000),
    'docs/COMPONENT_INDEX.digest.md': 'd'.repeat(4000),
    'scripts/anti-slop/kit-version.json': JSON.stringify({ version: '0.7.5', context: 'lean' }),
    'opencode.json': JSON.stringify({ instructions: ['docs/COMPONENT_INDEX.digest.md'] }),
  };
  const leanButRegistered = fixture(files);
  const standardButUnregistered = fixture({
    ...files,
    'scripts/anti-slop/kit-version.json': JSON.stringify({ version: '0.7.5', context: 'standard' }),
    'opencode.json': JSON.stringify({ instructions: [] }),
  });
  try {
    const lean = spawnSync(process.execPath, [GATE, '--compare'], {
      cwd: leanButRegistered,
      encoding: 'utf8',
    });
    assert.equal(lean.status, 1);
    assert.match(lean.stderr, /mode drift: .*records "lean"/);
    assert.match(lean.stderr, /still registers/);

    const standard = spawnSync(process.execPath, [GATE, '--compare'], {
      cwd: standardButUnregistered,
      encoding: 'utf8',
    });
    assert.equal(standard.status, 1);
    assert.match(standard.stderr, /mode drift: .*records "standard"/);
    assert.match(standard.stderr, /does not register/);
  } finally {
    rmSync(leanButRegistered, { recursive: true, force: true });
    rmSync(standardButUnregistered, { recursive: true, force: true });
  }
});

test('CLI: an unknown --context value is rejected, not silently ignored', () => {
  const root = fixture(REPO);
  try {
    const result = spawnSync(process.execPath, [GATE, '--context', 'tiny'], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--context must be one of/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('collectContext: an empty repo measures zero, not an error', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-empty-'));
  try {
    const report = collectContext(root);
    assert.equal(report.total, 0);
    assert.deepEqual(report.entries, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: --json is deterministic and matches the table total', () => {
  const root = fixture(REPO);
  try {
    const run = () => spawnSync(process.execPath, [GATE, '--json'], { cwd: root, encoding: 'utf8' });
    const first = run();
    const second = run();
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout, second.stdout, 'a measurement must not drift between runs');
    const report = JSON.parse(first.stdout);
    assert.ok(report.total > 0);
    assert.equal(report.total, report.entries.reduce((sum, entry) => sum + entry.tokens, 0));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: --max-tokens is opt-in and fails only when exceeded', () => {
  const root = fixture(REPO);
  try {
    const total = collectContext(root).total;
    const under = spawnSync(process.execPath, [GATE, '--max-tokens', String(total)], { cwd: root, encoding: 'utf8' });
    assert.equal(under.status, 0, under.stderr);
    const over = spawnSync(process.execPath, [GATE, '--max-tokens', String(total - 1)], { cwd: root, encoding: 'utf8' });
    assert.equal(over.status, 1);
    assert.match(over.stderr, /over the --max-tokens budget/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('collectContext: a CRLF checkout measures the same as an LF one', () => {
  // The baseline is committed and checked in CI. If chars counted the CR, a
  // Windows checkout and a Linux one would disagree and the check could never
  // pass in both places.
  const lf = fixture({ 'AGENTS.md': 'line one\nline two\nline three\n' });
  const crlf = fixture({ 'AGENTS.md': 'line one\r\nline two\r\nline three\r\n' });
  try {
    assert.equal(collectContext(lf).total, collectContext(crlf).total);
    assert.equal(
      collectContext(lf).groups.instructions.tokens,
      collectContext(crlf).groups.instructions.tokens,
    );
  } finally {
    rmSync(lf, { recursive: true, force: true });
    rmSync(crlf, { recursive: true, force: true });
  }
});

test('CLI: --write refreshes only the generated block; --check fails when stale', () => {
  const root = fixture({
    ...REPO,
    'docs/CONTEXT.md': [
      '# Context',
      '',
      'Prose above stays.',
      '',
      '<!-- context:begin -->',
      'stale numbers',
      '<!-- context:end -->',
      '',
      'Prose below stays.',
      '',
    ].join('\n'),
  });
  try {
    const doc = path.join(root, 'docs/CONTEXT.md');
    const stale = spawnSync(process.execPath, [GATE, '--check', 'docs/CONTEXT.md'], { cwd: root, encoding: 'utf8' });
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /is stale/);

    const write = spawnSync(process.execPath, [GATE, '--write', 'docs/CONTEXT.md'], { cwd: root, encoding: 'utf8' });
    assert.equal(write.status, 0, write.stderr);
    assert.match(write.stdout, /updated docs\/CONTEXT\.md/);

    const text = readFileSync(doc, 'utf8');
    assert.match(text, /^Prose above stays\.$/m);
    assert.match(text, /^Prose below stays\.$/m);
    assert.doesNotMatch(text, /stale numbers/);
    assert.match(text, /\| \*\*total\*\* \| \*\*\d+\*\* \| \|/);

    const fresh = spawnSync(process.execPath, [GATE, '--check', 'docs/CONTEXT.md'], { cwd: root, encoding: 'utf8' });
    assert.equal(fresh.status, 0, fresh.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: a CRLF doc block passes --check after --write and keeps its endings', () => {
  const doc = ['# Context', '', '<!-- context:begin -->', 'stale', '<!-- context:end -->', ''].join('\r\n');
  const root = fixture({ ...REPO, 'docs/CONTEXT.md': doc });
  try {
    const file = path.join(root, 'docs/CONTEXT.md');
    const write = spawnSync(process.execPath, [GATE, '--write', 'docs/CONTEXT.md'], { cwd: root, encoding: 'utf8' });
    assert.equal(write.status, 0, write.stderr);
    assert.ok(readFileSync(file, 'utf8').includes('\r\n'), 'the file keeps its CRLF endings');

    const check = spawnSync(process.execPath, [GATE, '--check', 'docs/CONTEXT.md'], { cwd: root, encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: --write without a marker block fails instead of appending silently', () => {
  const root = fixture({ ...REPO, 'docs/CONTEXT.md': '# Context\n\nno markers here\n' });
  try {
    const result = spawnSync(process.execPath, [GATE, '--write', 'docs/CONTEXT.md'], { cwd: root, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /no context:begin/);
    assert.equal(readFileSync(path.join(root, 'docs/CONTEXT.md'), 'utf8'), '# Context\n\nno markers here\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the kit measures its own context without crashing', { skip: !existsSync(path.resolve(fileURLToPath(new URL('../..', import.meta.url)), 'AGENTS.md')) && 'no AGENTS.md: not the kit repository' }, () => {
  const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const result = spawnSync(process.execPath, [GATE, '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  const agentsFile = report.entries.find((entry) => entry.label === 'AGENTS.md');
  assert.ok(agentsFile, 'AGENTS.md is auto-loaded, so it must be measured');
  assert.ok(readFileSync(path.join(root, 'AGENTS.md'), 'utf8').length > 1000);
});

test('parseContextBlock: reads the generated totals back', () => {
  const report = {
    groups: { instructions: { tokens: 120, count: 1 }, skills: { tokens: 40, count: 2 } },
    total: 160,
  };
  assert.deepEqual(parseContextBlock(renderBlock(report)), {
    instructions: 120, skills: 40, commands: 0, agents: 0, total: 160,
  });
  assert.equal(parseContextBlock('no block here'), null);
});

test('contextDrift: names the group that moved and the total', () => {
  const report = {
    groups: { instructions: { tokens: 120, count: 1 }, skills: { tokens: 40, count: 2 } },
    total: 160,
  };
  const drift = contextDrift({ instructions: 100, skills: 40, total: 140 }, report);
  assert.deepEqual(drift.map((row) => row.label).sort(), ['instructions', 'total']);
  assert.equal(drift.find((row) => row.label === 'instructions').delta, 20);
  assert.deepEqual(contextDrift(null, report), []);
});

test('--check names the group that moved, not just "stale"', () => {
  const root = fixture({ 'AGENTS.md': 'a'.repeat(400), 'docs/CONTEXT.md': '# Context\n' });
  try {
    const report = collectContext(root, 'standard');
    const shorter = report.groups.instructions.tokens - 5;
    const stale = renderBlock({
      groups: { instructions: { tokens: shorter, count: 1 } },
      total: report.total - 5,
    });
    writeFileSync(path.join(root, 'docs', 'CONTEXT.md'), `# Context\n\n${stale}\n`);
    const run = spawnSync(process.execPath, [GATE, '--check', 'docs/CONTEXT.md'], { cwd: root, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /instructions\s+\d+\s+->\s+\d+\s+\(\+\d+\)/);
    assert.match(run.stderr, /total/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
