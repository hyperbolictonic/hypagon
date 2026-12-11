/**
 * Tests for the arming contract: one line says whether a gate could fail.
 *
 * The batch summary depends on this being honest. The interesting cases are the
 * ones where a gate says nothing (unknown, never armed) and where an older gate
 * predates the contract (its `[inert]` text is still believed).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ARMING_STATES,
  armingSummary,
  classifyGate,
  parseArming,
  reportArming,
} from './arming.mjs';

/** Capture what reportArming prints, and prove it prints exactly one line. */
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

test('arming: every state prints one parseable line', () => {
  for (const state of ARMING_STATES) {
    const lines = capture(() => reportArming({ state, reason: 'why', scanned: 3 }));
    assert.equal(lines.length, 1, `${state} must print exactly one line`);
    assert.deepEqual(parseArming(lines[0]), { state, reason: 'why', scanned: 3 });
  }
});

test('arming: reason and scanned are optional', () => {
  const [line] = capture(() => reportArming({ state: 'armed' }));
  assert.deepEqual(parseArming(line), { state: 'armed' });
});

test('arming: an unknown state is a programming error, not a silent line', () => {
  assert.throws(() => reportArming({ state: 'fine' }), /unknown arming state/);
});

test('arming: parseArming reads the last line and ignores a malformed one', () => {
  const stdout = [
    '[arming] {"state":"inert","reason":"no-jsx"}',
    'some gate output',
    '[arming] {"state":"armed","scanned":9}',
    '[arming] {not json',
  ].join('\n');
  assert.deepEqual(parseArming(stdout), { state: 'armed', scanned: 9 });
  assert.equal(parseArming('[arming] {"state":"invented"}'), null);
  assert.equal(parseArming(''), null);
});

test('arming: a silent gate is unknown, never armed', () => {
  assert.equal(classifyGate({ stdout: '', stderr: '', status: 0 }).state, 'unknown');
  assert.equal(classifyGate({ stdout: '[ok] all good', status: 0 }).state, 'unknown');
});

test('arming: legacy gates are read from the text they already print', () => {
  assert.equal(classifyGate({ stdout: '[inert] no JSX sources', status: 0 }).state, 'inert');
  assert.equal(
    classifyGate({ stdout: '[note] this gate is report-only and cannot fail.', status: 0 }).state,
    'report-only',
  );
});

test('arming: exit 3 is a skip, and the arming line wins over every fallback', () => {
  assert.equal(classifyGate({ status: 3 }).state, 'skipped');
  assert.equal(
    classifyGate({ stdout: '[arming] {"state":"armed","scanned":4}', status: 3 }).state,
    'armed',
    'the contract is authoritative, not the exit code',
  );
});

test('arming: ANTI_SLOP_ARMING=off silences the line without changing the parse', () => {
  const previous = process.env.ANTI_SLOP_ARMING;
  process.env.ANTI_SLOP_ARMING = 'off';
  try {
    assert.deepEqual(capture(() => reportArming({ state: 'armed', scanned: 1 })), []);
  } finally {
    if (previous === undefined) delete process.env.ANTI_SLOP_ARMING;
    else process.env.ANTI_SLOP_ARMING = previous;
  }
});

test('arming: the summary names every state and counts them', () => {
  const line = armingSummary({
    armed: ['docs', 'imports'],
    inert: ['chrome'],
    'report-only': ['ui-guidelines'],
    skipped: [],
    unknown: ['extra'],
  });
  assert.equal(
    line,
    '5 gates: 2 armed (docs, imports), 1 inert (chrome), 1 report-only (ui-guidelines), 0 skipped, 1 unknown (extra)',
  );
  assert.equal(
    armingSummary({ armed: [], inert: [], 'report-only': [], skipped: [], unknown: [] }),
    '0 gates: 0 armed, 0 inert, 0 report-only, 0 skipped, 0 unknown',
  );
});
