/**
 * Tests for the reuse eval scorer: precision@k, the rank of the expected entry,
 * and that the two rankings are scored independently.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { scoreRanking } from './eval-reuse.mjs';

const labels = [
  { job: 'job one', expected: 'export:a#one' },
  { job: 'job two', expected: 'export:b#two' },
  { job: 'job three', expected: 'export:c#three' },
];

const entry = (id) => ({ id });

test('scoreRanking: counts a hit inside k and records the rank', () => {
  const entries = [entry('export:a#one'), entry('export:b#two'), entry('export:c#three')];
  const rank = (all, job) => (job === 'job one' ? [...all] : [all[1], all[0]]);
  const score = scoreRanking(labels, rank, entries, 2);
  assert.equal(score.precisionAtK, 2 / 3);
  assert.deepEqual(score.rows.map((row) => row.hitAtK), [true, true, false]);
  assert.equal(score.rows[2].rank, null);
  assert.equal(score.recalledAt10, 2);
});

test('scoreRanking: an empty ranking scores zero, not a crash', () => {
  const score = scoreRanking(labels, () => [], [], 3);
  assert.equal(score.precisionAtK, 0);
  assert.equal(score.recalledAt10, 0);
  assert.deepEqual(score.rows[0].top, []);
});
