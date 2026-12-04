/**
 * Tests for the narrow model filter: response parsing (valid and unquoted),
 * evidence verification, cache reuse and the graceful fallback when no model
 * answers. No network: the chat call is injected.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  CLASSIFY_MODELS,
  ageOf,
  buildClassifyHttpBody,
  buildClassifyItems,
  classifyCandidates,
  parseDecisions,
  parseHttpDecisions,
  verifyDecisions,
} from './surface-classify.mjs';

const EXCERPT = 'export function hilBannerScript(request) {\n  const container = document.createElement("div");\n  container.id = "__kuang_hil_banner";\n}';

const items = [
  { id: 's1', file: 'main/hil/banner.ts', name: 'hilBannerScript', excerpt: EXCERPT, hash: 'h1' },
  { id: 's2', file: 'main/research/fetch.ts', name: 'CitationFetcher', excerpt: EXCERPT, hash: 'h2' },
];

test('parseDecisions: quoted JSON lines and unquoted model output both parse', () => {
  const quoted = '[{"id":"s1","surface":"yes","why":"banner","evidence":"container.id"}]';
  assert.deepEqual(parseDecisions(quoted).map((d) => d.id), ['s1']);

  const loose = '[{id:"s1",surface:yes,why:"banner",evidence:"container.id"}]';
  const [decision] = parseDecisions(loose);
  assert.equal(decision.id, 's1');
  assert.equal(decision.surface, 'yes');
});

test('verifyDecisions: a row without a verbatim quote is rejected', () => {
  const decisions = [
    { id: 's1', surface: 'yes', why: 'banner', evidence: 'container.id' },
    { id: 's2', surface: 'no', why: 'service', evidence: 'not in the excerpt' },
  ];
  const { byFile, rejected } = verifyDecisions(decisions, items);
  assert.ok(byFile.has('main/hil/banner.ts'));
  assert.equal(rejected.length, 1);
  assert.ok(!byFile.has('main/research/fetch.ts'));
});

test('buildClassifyItems: only system rows, one per file, with an excerpt', () => {
  const root = fixture({
    'src/main/hil/banner.ts': EXCERPT,
    'src/renderer/deck/hud.ts': 'export function initHud() {}',
  });
  const candidates = [
    { file: 'main/hil/banner.ts', name: 'hilBannerScript', reach: 'system', line: 1 },
    { file: 'main/hil/banner.ts', name: 'other', reach: 'system', line: 1 },
    { file: 'renderer/deck/hud.ts', name: 'initHud', reach: 'ui', line: 1 },
  ];
  const built = buildClassifyItems(candidates, path.join(root, 'src'));
  assert.equal(built.length, 1);
  assert.equal(built[0].file, 'main/hil/banner.ts');
  assert.match(built[0].excerpt, /hil_banner/);
  rmSync(root, { recursive: true, force: true });
});

test('classifyCandidates: drops the service, keeps the injected banner, caches', async () => {
  const root = fixture({
    'src/main/hil/banner.ts': EXCERPT,
    'src/main/research/fetch.ts': EXCERPT,
    'src/renderer/deck/hud.ts': 'export function initHud() {}',
  });
  const srcAbs = path.join(root, 'src');
  const candidates = [
    { file: 'main/hil/banner.ts', name: 'hilBannerScript', reach: 'system', line: 1 },
    { file: 'main/research/fetch.ts', name: 'CitationFetcher', reach: 'system', line: 1 },
    { file: 'renderer/deck/hud.ts', name: 'initHud', reach: 'ui', line: 1 },
  ];
  let calls = 0;
  const askChat = () => {
    calls += 1;
    return [
      { id: 's1', surface: 'yes', job: 'approve a hand-off from a page', why: 'injected banner', evidence: 'container.id' },
      { id: 's2', surface: 'no', job: 'fetch a page for citation work', why: 'service', evidence: 'document.createElement' },
    ]
      .map((d) => JSON.stringify(d))
      .join('\n');
  };

  const first = await classifyCandidates(candidates, {
    srcAbs,
    deps: { askChat, models: ['fake/model'], runner: null },
  });
  assert.equal(first.mode, 'model');
  assert.deepEqual(
    first.candidates.map((c) => c.file).sort(),
    ['main/hil/banner.ts', 'renderer/deck/hud.ts'],
  );
  assert.equal(calls, 1);

  const kept = first.candidates.find((c) => c.file === 'main/hil/banner.ts');
  assert.equal(kept.job, 'approve a hand-off from a page', 'job is carried to the grouping pass');

  const cache = JSON.parse(readFileSync(path.join(root, '.anti-slop', 'candidates.json'), 'utf8'));
  assert.equal(cache.entries['main/research/fetch.ts::CitationFetcher'].surface, 'no');
  assert.equal(cache.entries['main/research/fetch.ts::CitationFetcher'].job, 'fetch a page for citation work');
  const entry = cache.entries['main/research/fetch.ts::CitationFetcher'];
  assert.equal(entry.model, 'fake/model', 'the cache records which model decided');
  assert.equal(entry.paid, false);
  assert.match(entry.createdAt, /^\d{4}-\d{2}-\d{2}T/);

  const second = await classifyCandidates(candidates, {
    srcAbs,
    deps: { askChat, models: ['fake/model'], runner: null },
  });
  assert.equal(second.mode, 'cache');
  assert.equal(calls, 1, 'a cached run must not call the model again');
  assert.match(second.note, /fake\/model/, 'the cache note names the model');
  assert.match(second.note, /ago/);

  const refreshed = await classifyCandidates(candidates, {
    srcAbs,
    deps: { askChat, models: ['fake/model'], runner: null },
    refresh: true,
  });
  assert.equal(refreshed.mode, 'model', '--refresh ignores the cache');
  assert.equal(calls, 2);
  rmSync(root, { recursive: true, force: true });
});

test('classifyCandidates: only `unclear` is escalated to the next model', async () => {
  const root = fixture({
    'src/main/hil/banner.ts': EXCERPT,
    'src/main/research/fetch.ts': EXCERPT,
  });
  const candidates = [
    { file: 'main/hil/banner.ts', name: 'hilBannerScript', reach: 'system', line: 1 },
    { file: 'main/research/fetch.ts', name: 'CitationFetcher', reach: 'system', line: 1 },
  ];
  const seen = [];
  const askChat = (_prompt, _file, model) => {
    seen.push(model);
    if (model === 'first/model') {
      return [
        { id: 's1', surface: 'yes', job: 'approve a hand-off', why: 'banner', evidence: 'container.id' },
        { id: 's2', surface: 'unclear', job: 'fetch a page', why: 'not sure', evidence: 'document.createElement' },
      ]
        .map((d) => JSON.stringify(d))
        .join('\n');
    }
    return JSON.stringify({
      id: 's2',
      surface: 'no',
      job: 'fetch a page for citation work',
      why: 'service',
      evidence: 'document.createElement',
    });
  };
  const result = await classifyCandidates(candidates, {
    srcAbs: path.join(root, 'src'),
    deps: { askChat, models: ['first/model', 'second/model'], runner: null },
  });
  assert.deepEqual(seen, ['first/model', 'second/model'], 'the second model sees only the unclear row');
  assert.equal(result.decisions.get('main/research/fetch.ts').surface, 'no');
  rmSync(root, { recursive: true, force: true });
});

test('chain: free models, then the paid fallback, then the session model', () => {
  assert.match(CLASSIFY_MODELS[0], /-free$/);
  assert.match(CLASSIFY_MODELS[1], /-free$/);
  assert.match(CLASSIFY_MODELS[2], /^opencode-go\//, 'the third step is the paid fallback');
  assert.equal(CLASSIFY_MODELS.at(-1), 'session');
});

test('ageOf: minutes, hours and days', () => {
  const now = Date.parse('2026-01-02T00:00:00Z');
  assert.equal(ageOf('2026-01-02T00:00:00Z', now), '0m');
  assert.equal(ageOf('2026-01-01T23:30:00Z', now), '30m');
  assert.equal(ageOf('2026-01-01T22:00:00Z', now), '2h');
  assert.equal(ageOf('2025-12-30T00:00:00Z', now), '3d');
  assert.equal(ageOf('not a date', now), 'unknown');
});

test('buildClassifyHttpBody/parseHttpDecisions: the direct endpoint keeps a probability', () => {
  const body = buildClassifyHttpBody([{ id: 's1', file: 'a.ts', name: 'x', excerpt: 'code' }], 'jev-1.13-free');
  assert.equal(body.temperature, 0, 'the endpoint request pins temperature 0');
  assert.equal(body.questions.s1.type, 'choice');
  assert.ok(body.questions.s1.criteria.no);

  const decisions = parseHttpDecisions({
    answers: [
      { name: 's1', type: 'choice', choice: 'no', probabilities: [{ value: 'no', probability: 0.91 }] },
    ],
  });
  assert.equal(decisions[0].surface, 'no');
  assert.equal(decisions[0].probability, 0.91);
});

test('classifyCandidates: no CLI and a key uses the direct endpoint', async () => {
  const root = fixture({ 'src/main/research/fetch.ts': EXCERPT });
  const candidates = [{ file: 'main/research/fetch.ts', name: 'CitationFetcher', reach: 'system', line: 1 }];
  const result = await classifyCandidates(candidates, {
    srcAbs: path.join(root, 'src'),
    deps: {
      runner: null,
      key: 'test-key',
      models: ['jev-1.13-free'],
      http: async () => ({
        answers: [{ name: 's1', type: 'choice', choice: 'no', probabilities: [{ value: 'no', probability: 0.9 }] }],
      }),
    },
  });
  assert.equal(result.mode, 'model');
  assert.deepEqual(result.candidates, []);
  assert.equal(result.decisions.get('main/research/fetch.ts').verified, false);
  rmSync(root, { recursive: true, force: true });
});

test('classifyCandidates: no model leaves the heuristic list unchanged', async () => {
  const root = fixture({ 'src/main/hil/banner.ts': EXCERPT });
  const candidates = [{ file: 'main/hil/banner.ts', name: 'hilBannerScript', reach: 'system', line: 1 }];
  const result = await classifyCandidates(candidates, {
    srcAbs: path.join(root, 'src'),
    deps: {
      askChat: () => {
        throw new Error('model unavailable');
      },
      models: ['fake/model'],
      runner: null,
      key: '',
    },
  });
  assert.equal(result.mode, 'heuristic');
  assert.equal(result.candidates.length, 1);
  assert.match(result.note, /unavailable/);
  rmSync(root, { recursive: true, force: true });
});

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-classify-'));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}
