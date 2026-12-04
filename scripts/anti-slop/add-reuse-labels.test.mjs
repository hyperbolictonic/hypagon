/**
 * Tests for the label ingester: block parsing, name-to-id resolution, and the
 * refusals that keep a bad row out of a fixture.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { mergeLabels, parseLabelBlocks, resolveLabel } from './add-reuse-labels.mjs';

const entries = [
  { id: 'export:src/a.ts#Alpha' },
  { id: 'export:src/a.ts#Beta' },
  { id: 'surface:panel.explorer' },
];

test('parseLabelBlocks: reads JOB/PRIMARY/ALSO and skips incomplete blocks', () => {
  const rows = parseLabelBlocks(`
JOB: show the explorer
PRIMARY: src/a.ts:Alpha
ALSO: surface:panel.explorer, src/a.ts:Beta

JOB: missing primary

JOB: second
PRIMARY: src/a.ts:Beta
`);
  assert.deepEqual(rows, [
    { job: 'show the explorer', primary: 'src/a.ts:Alpha', also: ['surface:panel.explorer', 'src/a.ts:Beta'] },
    { job: 'second', primary: 'src/a.ts:Beta', also: [] },
  ]);
});

test('resolveLabel: path:Symbol becomes export:path#Symbol, surfaces stay', () => {
  const resolved = resolveLabel({ job: 'j', primary: 'src/a.ts:Alpha', also: ['surface:panel.explorer'] }, entries);
  assert.equal(resolved.expected, 'export:src/a.ts#Alpha');
  assert.deepEqual(resolved.also, ['surface:panel.explorer']);
  assert.deepEqual(resolved.problems, []);
});

test('resolveLabel: an id the registry does not emit is a problem, not a label', () => {
  const resolved = resolveLabel({ job: 'j', primary: 'src/a.ts#Gamma', also: [] }, entries);
  assert.equal(resolved.problems.length, 1);
  assert.match(resolved.problems[0], /no registry entry/);
});

test('mergeLabels: stamps the batch, keeps alternates, refuses duplicates', () => {
  const fixture = {
    repo: 'demo',
    jobs: [{ job: 'show the explorer', expected: 'surface:panel.explorer' }],
  };
  const rows = [
    { job: 'show the explorer', primary: 'surface:panel.explorer', also: [] },
    { job: 'open alpha', primary: 'src/a.ts:Alpha', also: ['src/a.ts:Beta'] },
  ];
  const merged = mergeLabels(fixture, rows, { batch: 4, entries });
  assert.equal(merged.added.length, 1);
  assert.deepEqual(merged.added[0], {
    job: 'open alpha',
    expected: 'export:src/a.ts#Alpha',
    also: ['export:src/a.ts#Beta'],
    batch: 4,
  });
  assert.equal(merged.fixture.jobs.length, 2);
  assert.ok(merged.problems.some((problem) => problem.startsWith('duplicate job')));
});
