/**
 * Tests for the shared `--summary` rendering helpers.
 *
 * The contract these encode: `full` mode is untouched (every row, no hidden
 * tail), `summary` caps the list and always says how many rows it withheld.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { HIDDEN_HINT, capRows, firstPerKey, printHidden } from './gate-report.mjs';

/** Capture what a helper prints, one entry per console.log call. */
function capture(fn) {
  const original = console.log;
  const lines = [];
  console.log = (...args) => lines.push(args.join(' '));
  try {
    fn();
  } finally {
    console.log = original;
  }
  return lines;
}

const rows = Array.from({ length: 13 }, (_, i) => `row ${i}`);

test('capRows: full mode returns every row and hides none', () => {
  assert.deepEqual(capRows(rows, 'full'), { shown: rows, hidden: 0 });
});

test('capRows: summary caps at 10 by default and counts the rest', () => {
  const { shown, hidden } = capRows(rows, 'summary');
  assert.equal(shown.length, 10);
  assert.deepEqual(shown, rows.slice(0, 10));
  assert.equal(hidden, 3);
});

test('capRows: an explicit limit is honoured, and a short list hides nothing', () => {
  assert.deepEqual(capRows(rows, 'summary', 2), { shown: rows.slice(0, 2), hidden: 11 });
  assert.deepEqual(capRows(['a', 'b'], 'summary'), { shown: ['a', 'b'], hidden: 0 });
  assert.deepEqual(capRows([], 'summary'), { shown: [], hidden: 0 });
});

test('printHidden: prints nothing when no rows were hidden', () => {
  assert.deepEqual(capture(() => printHidden(0)), []);
});

test('printHidden: the tail is exact, with the default and a custom unit', () => {
  assert.deepEqual(capture(() => printHidden(2)), [
    `  2 more finding(s) hidden - ${HIDDEN_HINT}`,
  ]);
  assert.deepEqual(capture(() => printHidden(3, 'file(s)')), [
    '  3 more file(s) hidden - run without --summary to see them',
  ]);
  assert.equal(HIDDEN_HINT, 'run without --summary to see them');
});

test('firstPerKey: dedupes by key, keeps the first occurrence and the order', () => {
  const entries = [
    { rule: 'a', line: 1 },
    { rule: 'b', line: 2 },
    { rule: 'a', line: 3 },
    { rule: 'c', line: 4 },
    { rule: 'b', line: 5 },
  ];
  assert.deepEqual(
    firstPerKey(entries, (entry) => entry.rule),
    [
      { rule: 'a', line: 1 },
      { rule: 'b', line: 2 },
      { rule: 'c', line: 4 },
    ],
  );
  assert.deepEqual(firstPerKey([], (entry) => entry.rule), []);
});
