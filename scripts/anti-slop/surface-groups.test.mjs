/**
 * Tests for grouping: job extraction, union over decision choices, the batched
 * job writer, and cache reuse. The decision model is injected, so no network.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  buildGroupItems,
  buildSameScreenHttpBody,
  ensureJobs,
  parseJobs,
  purposeAbove,
  suggestGroups,
} from './surface-groups.mjs';

const SOURCE = [
  '/**',
  ' * Wire the dialog.',
  ' * When to use: the HUD boot - wire the settings dialog.',
  ' */',
  'export function initSettingsModal() {}',
].join('\n');

test('purposeAbove: prefers the "When to use" line, strips the doc markers', () => {
  assert.equal(
    purposeAbove(SOURCE.split('\n'), 5),
    'When to use: the HUD boot - wire the settings dialog.',
  );
});

test('buildSameScreenHttpBody: the same-screen question pins temperature 0', () => {
  const body = buildSameScreenHttpBody('open settings (a.ts)', [{ id: 'g1', name: 'x', summary: 'open settings' }], 'jev-1.13-free');
  assert.equal(body.temperature, 0);
  assert.equal(body.questions.match.type, 'choice');
  assert.ok(body.questions.match.criteria.none_of_these);
});

test('parseJobs: strict array and loose per-line objects both parse', () => {
  assert.deepEqual(parseJobs('[{"id":"g1","job":"open settings"}]'), [{ id: 'g1', job: 'open settings' }]);
  assert.deepEqual(parseJobs('[{id:"g1",job:"open settings"}]'), [{ id: 'g1', job: 'open settings' }]);
});

test('ensureJobs: fills missing jobs from the model, falls back to the doc line', async () => {
  const items = [
    { id: 'g1', file: 'a.ts', name: 'initA', purpose: 'When to use: wire A.', job: '' },
    { id: 'g2', file: 'b.ts', name: 'initB', purpose: 'When to use: wire B.', job: 'already here' },
    { id: 'g3', file: 'c.ts', name: 'initC', purpose: 'When to use: wire C.', job: '' },
  ];
  const filled = await ensureJobs(
    items.map((item) => ({ ...item })),
    {
      deps: {
        askChat: () => '[{"id":"g1","job":"open A"}]',
        models: ['fake/model'],
        tmpDir: tmpdir(),
      },
    },
  );
  assert.equal(filled[0].job, 'open A');
  assert.equal(filled[0].jobFrom, 'model');
  assert.equal(filled[1].job, 'already here');
  assert.equal(filled[2].job, 'When to use: wire C.');
  assert.equal(filled[2].jobFrom, 'doc');
});

test('suggestGroups: decision model merges two, caches, and never throws', async () => {
  const root = fixture({ 'src/a.ts': SOURCE, 'src/b.ts': SOURCE, 'src/c.ts': SOURCE });
  const srcAbs = path.join(root, 'src');
  const candidates = [
    { file: 'a.ts', name: 'initA', line: 5, job: 'open the settings dialog' },
    { file: 'b.ts', name: 'initB', line: 5, job: 'open the settings dialog' },
    { file: 'c.ts', name: 'initC', line: 5, job: 'fetch a page for citation work' },
  ];
  let calls = 0;
  const askDecision = (job, earlier) => {
    calls += 1;
    const base = job.split(' (')[0];
    const match = earlier.find((entry) => entry.summary.includes(base));
    return match ? { chosen: match.id, probability: 0.9 } : { chosen: 'none_of_these', probability: 0.8 };
  };

  const first = await suggestGroups(candidates, {
    srcAbs,
    deps: { askDecision, cache: null },
  });
  assert.equal(first.mode, 'model');
  assert.equal(first.groups.length, 1);
  assert.deepEqual(first.groups[0].ids, ['g1', 'g2']);
  assert.equal(calls, 2, 'one decision per item after the first');

  const second = await suggestGroups(candidates, {
    srcAbs,
    deps: { askDecision },
  });
  assert.equal(second.mode, 'cache');
  assert.equal(calls, 2, 'a cached grouping must not call the model again');

  const none = await suggestGroups(candidates, {
    srcAbs,
    deps: {
      askDecision: () => {
        throw new Error('decision unavailable');
      },
      cache: null,
    },
  });
  assert.deepEqual(none.groups, []);
  assert.equal(none.mode, 'none');
  assert.match(none.note, /decision unavailable/);
  rmSync(root, { recursive: true, force: true });
});

test('buildGroupItems: one item per file, carrying a classified job', () => {
  const root = fixture({ 'src/a.ts': SOURCE, 'src/b.ts': SOURCE });
  const items = buildGroupItems(
    [
      { file: 'a.ts', name: 'initA', line: 5, job: 'open settings' },
      { file: 'a.ts', name: 'other', line: 5 },
      { file: 'b.ts', name: 'initB', line: 5 },
    ],
    path.join(root, 'src'),
  );
  assert.deepEqual(items.map((item) => item.file), ['a.ts', 'b.ts']);
  assert.equal(items[0].job, 'open settings');
  assert.equal(items[1].job, '', 'a missing job is filled later, not guessed here');
  rmSync(root, { recursive: true, force: true });
});

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-groups-'));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}
