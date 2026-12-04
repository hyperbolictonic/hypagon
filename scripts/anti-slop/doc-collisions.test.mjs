/**
 * Tests for the summary-collision advisory: token selection, IDF weighting, and
 * that only same-file near-duplicates are reported (not shared vocabulary).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { findCollisions, overlapScore, summaryTokens, tokenWeights } from './doc-collisions.mjs';

test('summaryTokens: drops stopwords, short words and duplicates', () => {
  assert.deepEqual(summaryTokens('The session is opened with the session store.'), [
    'session',
    'opened',
    'store',
  ]);
  assert.deepEqual(summaryTokens(''), []);
});

test('tokenWeights: a token in every summary carries no weight', () => {
  const weights = tokenWeights([['session', 'open'], ['session', 'close'], ['session', 'move']]);
  assert.equal(weights.get('session'), 0);
  assert.ok(weights.get('open') > weights.get('session'));
});

test('overlapScore: distinctive overlap scores above shared filler', () => {
  const weights = tokenWeights([
    ['session', 'open'],
    ['session', 'close'],
    ['session', 'stealth', 'headers'],
    ['session', 'stealth', 'handler'],
  ]);
  const distinctive = overlapScore(['stealth', 'headers'], ['stealth', 'handler'], weights);
  const filler = overlapScore(['session', 'open'], ['session', 'close'], weights);
  assert.ok(distinctive.score > filler.score);
  assert.deepEqual(distinctive.shared, ['stealth']);
});

const entry = (file, name, summary) => ({ kind: 'export', file, name, summary, id: `export:${file}#${name}` });

test('findCollisions: flags same-file entries that say the same thing', () => {
  const entries = [
    entry('main/browser/stealth.ts', 'stealthHeaders', 'Build the browser client-hint headers for a request.'),
    entry('main/browser/stealth.ts', 'applyStealthHeaders', 'Build the browser client-hint headers and attach them to a request.'),
    entry('main/browser/stealth.ts', 'applyHostProfile', 'Install the host profile with its user agent and headers.'),
  ];
  const pairs = findCollisions(entries);
  assert.equal(pairs.length, 1);
  assert.deepEqual([pairs[0].a, pairs[0].b], ['stealthHeaders', 'applyStealthHeaders']);
  assert.ok(pairs[0].shared.includes('headers') || pairs[0].shared.includes('client'));
});

test('findCollisions: shared common words alone are not a collision', () => {
  const entries = [
    entry('a.ts', 'openSession', 'Open the session view.'),
    entry('a.ts', 'closeSession', 'Close the session view.'),
  ];
  assert.deepEqual(findCollisions(entries), []);
});

test('findCollisions: entries in different files are not compared', () => {
  const summary = 'Build the browser client-hint headers for a request.';
  const entries = [entry('a.ts', 'stealthHeaders', summary), entry('b.ts', 'applyStealthHeaders', summary)];
  assert.deepEqual(findCollisions(entries), []);
});

test('findCollisions: dependencies and CSS utilities are ignored', () => {
  const shared = 'Build the browser client-hint headers for a request.';
  const entries = [
    { kind: 'dependency', file: 'package.json', name: 'a', summary: shared, id: 'dependency:a' },
    { kind: 'dependency', file: 'package.json', name: 'b', summary: shared, id: 'dependency:b' },
    { kind: 'class', file: 'a.css', name: 'x', summary: shared, id: 'class:a.css#x' },
  ];
  assert.deepEqual(findCollisions(entries), []);
});
