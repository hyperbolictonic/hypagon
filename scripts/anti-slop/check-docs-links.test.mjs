/**
 * Tests for the docs link checker: GitHub-style slugs, local-disk reference
 * rejection, repo-root escape rejection, and anchor validation (regression:
 * CRLF files made headingSlugs return nothing because '.' does not match \r
 * and '$' does not match before it — fixed by splitting on /\r?\n/).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  githubSlug, headingSlugs, checkMarkdown, repoMarkdownFiles,
} from './check-docs-links.mjs';

const GATE = fileURLToPath(new URL('./check-docs-links.mjs', import.meta.url));

test('githubSlug: matches GitHub anchor conventions', () => {
  assert.equal(githubSlug('Quick start'), 'quick-start');
  assert.equal(
    githubSlug("What counts as duplication — and what doesn't"),
    'what-counts-as-duplication--and-what-doesnt',
  );
  assert.equal(githubSlug('Tuning per repo: `anti-slop.config.json`'), 'tuning-per-repo-anti-slopconfigjson');
  assert.equal(githubSlug("What's inside"), 'whats-inside');
});

test('githubSlug regression: CRLF input via headingSlugs is covered separately', () => {
  // The CRLF regression lives in the headingSlugs test below.
});

test('headingSlugs: CRLF files are handled (regression: 0 slugs on Windows docs)', () => {
  const slugs = headingSlugs('## Quick start\r\n\r\n## The problem\r\n');
  assert.equal(slugs.size, 2);
  assert.ok(slugs.has('quick-start'));
  assert.ok(slugs.has('the-problem'));
});

test('headingSlugs: explicit HTML anchors count, fenced ones do not', () => {
  const slugs = headingSlugs(
    '<a id="sec-quickstart"></a>\n## Quick start\n<a name="legacy"></a>\n```\n<a id="fenced"></a>\n```\n',
  );
  assert.ok(slugs.has('sec-quickstart'));
  assert.ok(slugs.has('legacy'));
  assert.ok(!slugs.has('fenced'));
});

test('headingSlugs: fenced pseudo-headings are ignored', () => {
  const slugs = headingSlugs('## Real\n\n```\n## Fake in a fence\n```\n');
  assert.deepEqual([...slugs], ['real']);
});

function fixture(docs) {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-links-'));
  for (const [rel, content] of Object.entries(docs)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

test('checkMarkdown: local-disk references are rejected', () => {
  const dir = fixture({ 'README.md': '[x](C:\\repo\\secret.md) and [y](file:///etc/passwd)' });
  const problems = checkMarkdown(path.join(dir, 'README.md'), dir);
  assert.equal(problems.filter((p) => p.reason === 'local-disk').length, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('checkMarkdown: links escaping the repo root are rejected', () => {
  const dir = fixture({ 'docs/x.md': '[outside](../../secrets.md)' });
  const problems = checkMarkdown(path.join(dir, 'docs', 'x.md'), dir);
  assert.equal(problems.filter((p) => p.reason === 'escapes-root').length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('checkMarkdown: good relative links and anchors pass', () => {
  const dir = fixture({
    'README.md': '## intro\n\n[guide](presets/README.md#lifecycle) and [toc](#intro)',
    'presets/README.md': '## Lifecycle\n\n[plain link](../README.md)',
  });
  const problems = checkMarkdown(path.join(dir, 'README.md'), dir);
  assert.deepEqual(problems, []);
  rmSync(dir, { recursive: true, force: true });
});

test('checkMarkdown: links inside inline code spans are documentation, not links', () => {
  const dir = fixture({
    'README.md': 'Resolves `[text](href)` against the page URL.\n',
  });
  assert.deepEqual(checkMarkdown(path.join(dir, 'README.md'), dir), []);
  rmSync(dir, { recursive: true, force: true });
});

test('checkMarkdown: a real link beside a code span is still checked', () => {
  const dir = fixture({
    'README.md': 'Syntax is `[text](href)`; full guide: [gone](nope.md)\n',
  });
  const problems = checkMarkdown(path.join(dir, 'README.md'), dir);
  assert.deepEqual(problems, [{ link: 'nope.md', reason: 'missing-target' }]);
  rmSync(dir, { recursive: true, force: true });
});

test('checkMarkdown: a code span containing a real-looking path is ignored', () => {
  const dir = fixture({
    'README.md': 'Then `[docs](../secrets.md)` stays illustrative.\n',
  });
  assert.deepEqual(checkMarkdown(path.join(dir, 'README.md'), dir), []);
  rmSync(dir, { recursive: true, force: true });
});

test('checkMarkdown: missing target and stale anchor are flagged', () => {
  const dir = fixture({ 'README.md': '[gone](nope.md) and [stale](#no-such-heading)' });
  const problems = checkMarkdown(path.join(dir, 'README.md'), dir);
  assert.deepEqual(problems.map((p) => p.reason).sort(), ['missing-anchor', 'missing-target']);
  rmSync(dir, { recursive: true, force: true });
});

test('repoMarkdownFiles: skips tooling dirs, includes nested docs', () => {
  const dir = fixture({
    'README.md': 'x',
    'presets/README.md': 'x',
    'data/logs/x.md': 'x',
    'node_modules/pkg/x.md': 'x',
  });
  const rels = repoMarkdownFiles(dir).map((f) => f.rel);
  assert.deepEqual(rels.sort(), ['presets/README.md', 'README.md'].sort());
  rmSync(dir, { recursive: true, force: true });
});

test('checkMarkdown: a generated .html link accepts its checked-in .md source', () => {
  const dir = fixture({
    'README.md': '[guide](./GUIDE.html) and [missing](./MISSING.html)',
    'GUIDE.md': '## Intro\n',
  });
  const problems = checkMarkdown(path.join(dir, 'README.md'), dir);
  assert.deepEqual(problems.map((p) => p.link), ['./MISSING.html']);
  assert.equal(problems[0].reason, 'missing-target');
  rmSync(dir, { recursive: true, force: true });
});

test('checkMarkdown: an anchor in a generated .html link checks the .md sibling', () => {
  const dir = fixture({
    'README.md': '[ok](./GUIDE.html#intro) [bad](./GUIDE.html#nope)',
    'GUIDE.md': '## Intro\n',
  });
  const problems = checkMarkdown(path.join(dir, 'README.md'), dir);
  assert.deepEqual(problems, [{ link: './GUIDE.html#nope', reason: 'missing-anchor' }]);
  rmSync(dir, { recursive: true, force: true });
});

test('main: --summary keeps the exit code and caps the broken-link list', () => {
  const links = Array.from({ length: 12 }, (_, i) => `[gone${i}](nope${i}.md)`).join(' ');
  const dir = fixture({ 'README.md': `${links}\n` });
  try {
    const plain = spawnSync(process.execPath, [GATE], { cwd: dir, encoding: 'utf8' });
    const summary = spawnSync(process.execPath, [GATE, '--summary'], { cwd: dir, encoding: 'utf8' });
    assert.equal(plain.status, 1);
    assert.equal(summary.status, 1, 'a summary hides rows, never the failure');
    assert.match(summary.stdout, /11 more problem\(s\) hidden - run without --summary/);
    const count = (out) => out.split('\n').filter((line) => line.startsWith('BROKEN')).length;
    assert.equal(count(plain.stdout), 12);
    assert.equal(count(summary.stdout), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkMarkdown: malformed percent-encoding is reported, not thrown', () => {
  const dir = fixture({ 'README.md': '[bad](foo%zz.md)' });
  const problems = checkMarkdown(path.join(dir, 'README.md'), dir);
  assert.deepEqual(problems, [{ link: 'foo%zz.md', reason: 'malformed-link' }]);
  rmSync(dir, { recursive: true, force: true });
});

test('docs-links: the failing path also reports arming', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-links-arming-'));
  try {
    writeFileSync(path.join(dir, 'a.md'), '[gone](./missing.md)\n');
    const run = spawnSync(process.execPath, [GATE], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /\[arming\] \{"state":"armed","scanned":1\}/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
