/**
 * Tests for the reuse eval scorer: precision@k, the rank of the expected entry,
 * and that the two rankings are scored independently.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { acceptedIds, combineScores, unresolvedLabels, scoreRanking } from './reuse-scoring.mjs';
import { hybridOrdering, measureArms, unionPool } from './reuse-arms.mjs';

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

test('scoreRanking: an array expected hits on any accepted id', () => {
  // A surface and the export it folds are both right answers to the same job.
  const setLabels = [{ job: 'open settings', expected: ['surface:settings.open', 'export:x#initSettings'] }];
  const entries = [entry('export:x#initSettings'), entry('other')];
  const score = scoreRanking(setLabels, () => entries, entries, 1);
  assert.equal(score.hits, 1);
  assert.equal(score.rows[0].rank, 1);
});

test('unresolvedLabels: a label whose ids the registry never emits is reported', () => {
  const entries = [entry('surface:settings.open'), entry('export:a#one')];
  const unresolved = unresolvedLabels(
    [
      { job: 'resolves', expected: 'surface:settings.open' },
      { job: 'folded export', expected: 'export:settings#initSettingsModal' },
      { job: 'one of two resolves', expected: ['export:settings#initSettingsModal', 'export:a#one'] },
    ],
    entries,
  );
  assert.deepEqual(unresolved, ['folded export']);
});

test('acceptedIds: expected plus also, in either shape', () => {
  assert.deepEqual(acceptedIds({ expected: 'a' }), ['a']);
  assert.deepEqual(acceptedIds({ expected: 'a', also: ['b', 'c'] }), ['a', 'b', 'c']);
  assert.deepEqual(acceptedIds({ expected: ['a', 'b'] }), ['a', 'b']);
});

test('scoreRanking: an "also" id counts as a hit for that job', () => {
  const setLabels = [{ job: 'quote a reply', expected: 'QuoteButton', also: ['TurnDiff'] }];
  const entries = [entry('TurnDiff'), entry('QuoteButton')];
  const score = scoreRanking(setLabels, () => entries, entries, 1);
  assert.equal(score.hits, 1, 'the alternate at rank 1 is acceptable');
});

const scoreOf = (hits, jobs, recalledAt10 = hits) => ({ hits, jobs, recalledAt10, precisionAtK: hits / jobs });

test('combineScores: weights repos by jobs, not by repo count', () => {
  // 1/2 in one repo and 3/4 in another is 4/6 overall, not the mean of 50% and 75%.
  const combined = combineScores([
    { name: 'small', scores: { withUsage: scoreOf(1, 2, 2) } },
    { name: 'large', scores: { withUsage: scoreOf(3, 4, 4) } },
  ]);
  assert.equal(combined.withUsage.hits, 4);
  assert.equal(combined.withUsage.jobs, 6);
  assert.equal(combined.withUsage.precisionAtK, 4 / 6);
  assert.equal(combined.withUsage.recalledAt10, 6);
});

test('combineScores: an arm missing from one repo is not comparable, not dropped', () => {
  const combined = combineScores([
    { name: 'has-all', scores: { withUsage: scoreOf(1, 2), semantic: scoreOf(1, 2) } },
    { name: 'no-model', scores: { withUsage: scoreOf(2, 2) } },
  ]);
  assert.equal(combined.withUsage.hits, 3, 'the comparable arm still merges');
  assert.equal(combined.semantic.skipped, true);
  assert.deepEqual(combined.semantic.missing, ['no-model']);
  assert.equal(combined.semantic.hits, undefined, 'no partial total is reported');
});

test('hybridOrdering: lexical order inside the pool, zero-overlap tail kept', () => {
  const pool = [
    { id: 'export:x#unrelated', capability: 'unrelated', name: 'unrelated', summary: 'nothing to do with it' },
    { id: 'surface:settings.open', capability: 'settings.open', name: 'settingsModal', summary: 'Open the settings dialog.' },
    { id: 'export:y#other', capability: 'other', name: 'other', summary: 'also unrelated' },
  ];
  const ordered = hybridOrdering(pool, 'open the settings dialog');
  assert.equal(ordered.length, 3, 'no retrieved candidate is dropped');
  assert.equal(ordered[0].id, 'surface:settings.open');
  assert.deepEqual(
    ordered.slice(1).map((entry) => entry.id),
    ['export:x#unrelated', 'export:y#other'],
    'zero-overlap entries keep their incoming (cosine) order',
  );
});

test('scoreRanking: an arm returning its whole corpus is capped at the top 10', () => {
  // Embeddings return every entry; before the cap, recall@10 counted a hit
  // anywhere in that list, which read as 100% recall.
  const deep = Array.from({ length: 12 }, (_, index) => entry(`export:x#${index}`));
  const score = scoreRanking([{ job: 'deep', expected: 'export:x#11' }], () => deep, deep, 3);
  assert.equal(score.recalledAt10, 0, 'rank 11 is outside the measured top 10');
  assert.equal(score.rows[0].rank, null);
  assert.equal(score.rows[0].hitAtK, false);
});

test('unionPool: dedupes, keeps lexical first, caps each side', () => {
  const entry = (id) => ({ id });
  const lexical = [entry('a'), entry('b'), entry('c')];
  const embedded = [entry('c'), entry('d'), entry('a')];
  const merged = unionPool(lexical, embedded, 3);
  assert.deepEqual(merged.map((e) => e.id), ['a', 'b', 'c', 'd']);
  const capped = unionPool([entry('a'), entry('b')], [entry('c'), entry('d')], 1);
  assert.deepEqual(capped.map((e) => e.id), ['a', 'c']);
});

/** Deterministic 2-dim vector: the concepts a job or entry mentions. */
function vectorFor(text) {
  const lower = String(text).toLowerCase();
  return [lower.includes('chat') || lower.includes('conversation') ? 1 : 0, lower.includes('date') ? 1 : 0];
}

/** Fake embeddings endpoint that records every call; no network. */
function recordingFetch(calls) {
  return async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.model);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: body.input.map((text, index) => ({ index, embedding: vectorFor(text) })),
      }),
    };
  };
}

test('measureArms: the semantic-indexed row is produced and a repeat run is cached', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-eval-'));
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'antislop-eval-cache-'));
  try {
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(
      path.join(root, 'src', 'dialogs.tsx'),
      [
        '/**',
        ' * Start a conversation with an agent.',
        ' * @surface conversation.start - Start a conversation with an agent.',
        ' */',
        'export function NewSessionDialog() { return null }',
        '',
      ].join('\n'),
    );
    writeFileSync(
      path.join(root, 'src', 'format.ts'),
      '/** Format a date for display. */\nexport function formatDate(value) { return value; }\n',
    );
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture' }));

    const fixture = {
      repo: 'fixture',
      commit: 'test',
      src: 'src',
      jobs: [{ job: 'start a chat', expected: 'surface:conversation.start' }],
    };
    const calls = [];
    const deps = { key: 'k', fetch: recordingFetch(calls) };
    const options = { repoPath: root, fixture, k: 1, embeddings: true, deps, cacheDir };

    const first = await measureArms(options);
    const indexed = first.scores['semantic-indexed'];
    assert.ok(indexed, 'the indexed row is produced');
    assert.equal(indexed.jobs, 1);
    assert.equal(indexed.cached, false);
    assert.equal(indexed.hits, 1);
    const callsAfterFirst = calls.length;

    const second = await measureArms(options);
    assert.equal(second.scores['semantic-indexed'].cached, true, 'the repeat run reads the corpus cache');
    assert.equal(
      calls.length - callsAfterFirst,
      fixture.jobs.length,
      'the repeat run embeds jobs only, not the corpus',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
