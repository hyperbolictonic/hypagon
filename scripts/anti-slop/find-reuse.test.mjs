/**
 * Tests for the reuse finder: registry build (surfaces, exports, dependencies,
 * no duplicate entries), lexical ranking, decision parsing, advice bands and
 * the semantic fallback when no OpenCode CLI is reachable.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { advise, indexedCandidates, lexicalVerdict } from './find-reuse.mjs';
import { buildRegistry, rankReuse, shortlist } from './reuse-registry.mjs';
import {
  askDecision,
  cachedDecision,
  decisionKey,
  askOpencode,
  buildDecisionBody,
  buildHttpBody,
  loadReuseConfig,
  parseDecision,
} from './reuse-decision.mjs';

const GATE = fileURLToPath(new URL('./find-reuse.mjs', import.meta.url));

/** Fixture repo with one surface, one plain export and one dependency. */
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-reuse-'));
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(
    path.join(root, 'src', 'dialogs.tsx'),
    [
      '/**',
      ' * Pick agents and open a conversation.',
      ' * @surface conversation.start - Pick agents and open a conversation; inviting extras makes it a chat.',
      ' */',
      'export function NewSessionDialog() { return null }',
      '',
    ].join('\n'),
  );
  writeFileSync(
    path.join(root, 'src', 'format.ts'),
    '/** Format a date for display in the user locale. */\nexport function formatDate(value) { return value; }\n',
  );
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'fixture', dependencies: { zod: '^3.0.0' } }),
  );
  return root;
}

test('CLI: --also answers several jobs in one invocation', () => {
  const root = fixture();
  try {
    const run = spawnSync(
      process.execPath,
      [GATE, '--src', 'src', 'start a conversation', '--also', 'format a date'],
      { cwd: root, encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    const headers = run.stdout.match(/Reuse check for "[^"]+"/g) ?? [];
    assert.deepEqual(headers, [
      'Reuse check for "start a conversation"',
      'Reuse check for "format a date"',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: --json with --also returns an array of results, not the last job', () => {
  const root = fixture();
  try {
    const run = spawnSync(
      process.execPath,
      [GATE, '--src', 'src', '--json', 'start a conversation', '--also', 'format a date'],
      { cwd: root, encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.ok(Array.isArray(parsed));
    assert.deepEqual(parsed.map((entry) => entry.job), ['start a conversation', 'format a date']);
    assert.ok(parsed.every((entry) => Array.isArray(entry.candidates)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: --list --brief is a module list that costs a fraction of the full dump', () => {
  const root = fixture();
  try {
    const brief = spawnSync(process.execPath, [GATE, '--src', 'src', '--list', '--brief'], {
      cwd: root, encoding: 'utf8',
    });
    const full = spawnSync(process.execPath, [GATE, '--src', 'src', '--list'], {
      cwd: root, encoding: 'utf8',
    });
    assert.equal(brief.status, 0, brief.stderr);
    assert.match(brief.stdout, /^dialogs\.tsx\t\d+$/m, 'one row per module, with its count');
    assert.match(brief.stdout, /module\(s\)/);
    assert.doesNotMatch(brief.stdout, /Pick agents and open a conversation/, 'brief has no summaries');
    assert.ok(
      brief.stdout.length < full.stdout.length / 2,
      `brief (${brief.stdout.length}) should be far smaller than full (${full.stdout.length})`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildRegistry: project CSS utilities are reuse candidates, described by their comment', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-css-'));
  try {
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(
      path.join(root, 'src', 'main.css'),
      [
        '@import "tailwindcss";',
        '',
        '/** Fill a pane edge to edge without letting content overflow. */',
        '@utility pane-fill {',
        '  flex: 1;',
        '  min-height: 0;',
        '}',
        '',
        '@layer components {',
        '  /* Card chrome shared by every panel. */',
        '  .panel-card { @apply rounded-lg border p-4; }',
        '}',
        '',
      ].join('\n'),
    );
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture' }));

    const registry = buildRegistry(root, { src: 'src' });
    const classes = registry.filter((entry) => entry.kind === 'class');
    assert.deepEqual(classes.map((entry) => entry.name).sort(), ['pane-fill', 'panel-card']);
    const pane = classes.find((entry) => entry.name === 'pane-fill');
    assert.equal(pane.id, 'class:main.css#pane-fill');
    assert.equal(pane.summary, 'Fill a pane edge to edge without letting content overflow.');
    assert.equal(pane.file, 'main.css');

    // A job phrased in the comment's language ranks the utility.
    assert.equal(rankReuse(registry, 'fill a pane edge to edge')[0].name, 'pane-fill');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildRegistry: surfaces, exports and dependencies; the surface is not listed twice', () => {
  const root = fixture();
  try {
    const entries = buildRegistry(root, { src: 'src' });
    const ids = entries.map((e) => e.id);
    assert.ok(ids.includes('surface:conversation.start'));
    assert.ok(ids.includes('export:format.ts#formatDate'));
    assert.ok(ids.includes('dependency:zod'));
    assert.equal(
      ids.filter((id) => id.includes('NewSessionDialog')).length,
      0,
      'a declared surface must not also appear as an export',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rankReuse: the described job picks the matching entry', () => {
  const root = fixture();
  try {
    const ranked = rankReuse(buildRegistry(root, { src: 'src' }), 'start a chat with an agent');
    assert.equal(ranked[0].id, 'surface:conversation.start');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('shortlist: every surface survives a zero-overlap paraphrase', () => {
  const entries = [
    ...Array.from({ length: 20 }, (_, i) => ({
      kind: 'export',
      id: `export:f${i}.ts#helper${i}`,
      capability: `helper${i}`,
      name: `helper${i}`,
      summary: 'A helper that matches the job words exactly.',
    })),
    {
      kind: 'surface',
      id: 'surface:session.rename',
      capability: 'session.rename',
      name: 'SessionRenameDialog',
      summary: 'Rename a session.',
    },
  ];
  const chosen = shortlist(entries, 'change the title of an old chat');
  assert.ok(
    chosen.some((e) => e.id === 'surface:session.rename'),
    'the model cannot pick a surface that the lexical shortlist dropped',
  );
});

test('buildDecisionBody: candidates plus an explicit none, on the opencode provider', () => {
  const body = buildDecisionBody('do a thing', [
    { id: 'surface:a', kind: 'surface', name: 'ADialog', summary: 'A thing.' },
  ], 'jev-1.14');
  assert.equal(body.model.providerID, 'opencode');
  assert.equal(body.model.id, 'jev-1.14');
  const values = body.questions[0].choices.map((c) => c.value);
  assert.deepEqual(values, ['surface:a', 'none_of_these']);
});

test('parseDecision: choice, probabilities and cost', () => {
  const parsed = parseDecision({
    answers: [
      {
        type: 'choice',
        name: 'match',
        choice: 'surface:a',
        confidence: 0.8,
        probabilities: [
          { value: 'surface:a', probability: 0.8 },
          { value: 'none_of_these', probability: 0.2 },
        ],
      },
    ],
    cost: 0.00001,
  });
  assert.equal(parsed.chosen, 'surface:a');
  assert.equal(parsed.probability, 0.8);
  assert.equal(parsed.cost, 0.00001);
});

test('parseDecision: the direct endpoint shape (answers object, probability map)', () => {
  const parsed = parseDecision({
    model: 'jev-1.14',
    answers: {
      match: {
        type: 'choice',
        choice: 'surface:a',
        confidence: 0.7,
        probabilities: { 'surface:a': 0.7, none_of_these: 0.3 },
      },
    },
  });
  assert.equal(parsed.model, 'jev-1.14');
  assert.equal(parsed.chosen, 'surface:a');
  assert.equal(parsed.probability, 0.7);
});

test('buildHttpBody: direct endpoint uses the TypeSafe criteria map', () => {
  const body = buildHttpBody('do a thing', [
    { id: 'surface:a', kind: 'surface', name: 'ADialog', summary: 'A thing.' },
  ], 'jev-1.14');
  assert.equal(body.model, 'jev-1.14');
  assert.ok(body.questions.match.criteria['surface:a']);
  assert.ok(body.questions.match.criteria.none_of_these);
});

test('askDecision: falls through free -> paid when the first model fails', async () => {
  const seen = [];
  const cli = (body) => {
    seen.push(body.model.id);
    if (body.model.id === 'jev-1.13-free') throw new Error('rate limited');
    return {
      model: 'jev-1.14',
      answers: [{ type: 'choice', name: 'match', choice: 'surface:a', confidence: 0.9, probabilities: [{ value: 'surface:a', probability: 0.9 }] }],
    };
  };
  const decision = await askDecision(
    'job',
    [{ id: 'surface:a', kind: 'surface', name: 'A', summary: 'a' }],
    { decisionModels: ['jev-1.13-free', 'jev-1.14'] },
    { runner: { cmd: 'x', prefix: [] }, key: '', cli },
  );
  assert.deepEqual(seen, ['jev-1.13-free', 'jev-1.14']);
  assert.equal(decision.model, 'jev-1.14');
});

test('askDecision: direct endpoint is the fallback when no CLI exists', async () => {
  let bodySeen = null;
  const http = async (body) => {
    bodySeen = body;
    return { model: 'jev-1.14', answers: { match: { type: 'choice', choice: 'surface:a', confidence: 0.8, probabilities: { 'surface:a': 0.8 } } } };
  };
  const decision = await askDecision(
    'job',
    [{ id: 'surface:a', kind: 'surface', name: 'A', summary: 'a' }],
    { decisionModels: ['jev-1.14'], endpoint: 'https://example.test', apiKeyEnv: 'NOPE' },
    { runner: null, key: 'k', http },
  );
  assert.equal(decision.chosen, 'surface:a');
  assert.equal(bodySeen.questions.match.type, 'choice');
});

test('askDecision: with no CLI and no key, the error points at the session, not at buying a key', async () => {
  await assert.rejects(
    askDecision('job', [{ id: 's:a', kind: 'surface', name: 'A', summary: 'a' }], {}, {
      runner: null,
      key: '',
    }),
    (err) => /opencode auth login/.test(err.message) && /no API key is needed when signed in/.test(err.message),
  );
});

test('loadReuseConfig: the local file overrides only the reuse section', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-reuse-cfg-'));
  const original = process.cwd();
  try {
    writeFileSync(path.join(root, 'anti-slop.config.json'), JSON.stringify({ reuse: { src: 'app', candidates: 9 } }));
    writeFileSync(path.join(root, 'anti-slop.local.json'), JSON.stringify({ reuse: { apiKey: 'k', decisionModels: ['free'] } }));
    process.chdir(root);
    const cfg = loadReuseConfig();
    assert.equal(cfg.src, 'app');
    assert.equal(cfg.candidates, 9);
    assert.equal(cfg.apiKey, 'k');
    assert.deepEqual(cfg.decisionModels, ['free']);
  } finally {
    process.chdir(original);
    rmSync(root, { recursive: true, force: true });
  }
});

test('advise: none, confident, ambiguous and weak choices map to different advice', () => {
  const candidates = [{ id: 'surface:a', name: 'ADialog', file: 'a.tsx', line: 1 }];
  assert.equal(advise({ chosen: 'none_of_these', probability: 1 }, candidates).verdict, 'new');
  assert.equal(advise({ chosen: 'surface:a', probability: 0.9 }, candidates).verdict, 'reuse');
  assert.equal(advise({ chosen: 'surface:a', probability: 0.5 }, candidates).verdict, 'ambiguous');
  assert.equal(advise({ chosen: 'surface:a', probability: 0.2 }, candidates).verdict, 'new');
  assert.equal(advise({ chosen: 'surface:b', probability: 0.9 }, candidates).verdict, 'new');
});

test('advise: an empty registry is not evidence that the job is new', () => {
  // The kit repo itself hit this: find-reuse built an empty registry (its code
  // is under scripts/, not src/) and answered "new - no listed entry does this
  // job", which reads as "nothing like this exists".
  const verdict = advise({ chosen: 'none_of_these', probability: 1 }, [], 'scripts/anti-slop');
  assert.equal(verdict.verdict, 'new');
  assert.match(verdict.reason, /registry is empty/);
  assert.match(verdict.reason, /scripts\/anti-slop/);
  assert.doesNotMatch(verdict.reason, /no listed entry does this job/);
});

test('askOpencode: a missing runner is a clear error, not a crash', () => {
  assert.throws(
    () => askOpencode(buildDecisionBody('x', [], 'jev-1.14'), { runner: null }),
    /opencode CLI not found/,
  );
});

test('CLI: --semantic falls back to lexical when no OpenCode is reachable', () => {
  const root = fixture();
  try {
    const env = { ...process.env, PATH: '', Path: '', OPENCODE_BIN: '' };
    const run = spawnSync(process.execPath, [GATE, '--semantic', 'start a chat'], {
      cwd: root,
      encoding: 'utf8',
      env,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /semantic unavailable|semantic pass skipped/);
    assert.match(run.stdout, /surface:conversation\.start/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('indexedCandidates: enabled false returns before any fetch and reports disabled', async () => {
  let fetches = 0;
  const outcome = await indexedCandidates('start a chat', [], { embedding: { enabled: false } }, {
    deps: {
      key: 'k',
      fetch: () => {
        fetches += 1;
        throw new Error('enabled:false must not fetch');
      },
    },
  });
  assert.equal(fetches, 0);
  assert.equal(outcome.candidates, null);
  assert.equal(outcome.reason, 'disabled');
});

test('indexedCandidates: every model failing becomes a reason class, never a throw', async () => {
  const entries = [{ id: 'surface:a', name: 'ADialog', summary: 'A thing.' }];
  const outcome = await indexedCandidates(
    'a thing',
    entries,
    { embedding: { enabled: true, models: ['only-model'] } },
    { deps: { key: 'k', fetch: async () => { throw new Error('ECONNREFUSED'); } } },
  );
  assert.equal(outcome.candidates, null);
  assert.equal(outcome.reason, 'all models failed');
});

test('CLI: --semantic with embeddings unavailable keeps the lexical answer and warns once', () => {
  const root = fixture();
  try {
    writeFileSync(
      path.join(root, 'anti-slop.config.json'),
      JSON.stringify({
        reuse: {
          embedding: {
            enabled: true,
            useSession: false,
            apiKeyEnv: 'ANTISLOP_TEST_MISSING_KEY',
          },
        },
      }),
    );
    const env = {
      ...process.env,
      PATH: '',
      Path: '',
      OPENCODE_BIN: '',
      ANTISLOP_TEST_MISSING_KEY: '',
    };
    const run = spawnSync(process.execPath, [GATE, '--semantic', 'start a chat'], {
      cwd: root,
      encoding: 'utf8',
      env,
    });
    assert.equal(run.status, 0, run.stderr);
    const warnings = run.stderr.split(/\r?\n/).filter((line) => line.startsWith('[warn] embeddings'));
    assert.equal(warnings.length, 1, run.stderr);
    assert.match(warnings[0], /no key/);
    assert.match(run.stdout, /surface:conversation\.start/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('decisionKey: stable for identical input, changes with job, text or model', () => {
  const candidates = [{ id: 'export:a#X', kind: 'export', name: 'X', summary: 'does x' }];
  const base = decisionKey('do x', candidates, {}, ['m1']);
  assert.equal(decisionKey('do x', candidates, {}, ['m1']), base);
  assert.notEqual(decisionKey('do y', candidates, {}, ['m1']), base);
  assert.notEqual(decisionKey('do x', candidates, {}, ['m2']), base);
  assert.notEqual(
    decisionKey('do x', [{ ...candidates[0], summary: 'changed' }], {}, ['m1']),
    base,
  );
});

test('cachedDecision: the second ask is served from disk; --fresh bypasses it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-decisions-'));
  const candidates = [{ id: 'export:a#X', kind: 'export', name: 'X', summary: 'does x' }];
  let calls = 0;
  const ask = async () => {
    calls += 1;
    return { model: 'test', chosen: candidates[0].id, probability: 0.9, probabilities: { [candidates[0].id]: 0.9 } };
  };
  try {
    const first = await cachedDecision('do x', candidates, {}, { ask, cacheDir: dir });
    const second = await cachedDecision('do x', candidates, {}, { ask, cacheDir: dir });
    assert.equal(calls, 1, 'second call does not ask the model');
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.equal(second.chosen, candidates[0].id);

    const fresh = await cachedDecision('do x', candidates, {}, { ask, cacheDir: dir, fresh: true });
    assert.equal(calls, 2, '--fresh always asks');
    assert.equal(fresh.cached, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('lexicalVerdict: strong-and-clear is reuse, a close race is ambiguous, no overlap is new', () => {
  assert.equal(lexicalVerdict([]).verdict, 'new', 'an empty registry cannot hide a match');
  assert.equal(
    lexicalVerdict([{ id: 'a', coverage: 1 }, { id: 'b', coverage: 0.2 }]).verdict,
    'reuse',
    'a strong lead needs no network',
  );
  assert.equal(
    lexicalVerdict([{ id: 'a', coverage: 0.8 }, { id: 'b', coverage: 0.7 }]).verdict,
    'ambiguous',
    'a close race is not decisive',
  );
  const weak = lexicalVerdict([{ id: 'a', coverage: 0.1 }]);
  assert.equal(weak.verdict, 'ambiguous', 'weak overlap may be a paraphrase, never a confident new');
  assert.equal(weak.weak, true);
});

test('CLI: --preflight answers a strong lexical job without a model call', () => {
  const root = fixture();
  try {
    const run = spawnSync(
      process.execPath,
      [GATE, '--preflight', '--json', 'pick agents and open a conversation'],
      { cwd: root, encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.verdict, 'reuse');
    assert.equal(result.tier, 'lexical', 'a decisive lexical hit must not spend a decision-model call');
    assert.equal(result.best.id, 'surface:conversation.start');
    assert.ok(result.best.file.endsWith('dialogs.tsx'));
    assert.ok(Array.isArray(result.also), 'also is always an array');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI: --preflight calls a genuinely unseen job new, still free', () => {
  const root = fixture();
  try {
    const run = spawnSync(
      process.execPath,
      [GATE, '--preflight', '--json', 'quantum flux capacitor'],
      { cwd: root, encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.verdict, 'new');
    assert.equal(result.tier, 'lexical');
    assert.equal(result.best, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('CLI: a missing src root warns instead of answering "new" from dependencies alone (#103)', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-nosrc-warn-'));
  try {
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ dependencies: { zod: '^3.0.0' } }));
    const run = spawnSync(process.execPath, [GATE, '--preflight', '--json', 'quantum flux capacitor'], { cwd: root, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /scanned no source files under 'src'/);
    assert.match(run.stderr, /1 package\.json dependency only/);
    assert.match(run.stderr, /reuse\.src or --src/);
    assert.equal(JSON.parse(run.stdout).registry.sources, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildRegistry: a missing src root still returns dependencies, not a crash', () => {
  // Next-style repos keep UI in app/ and may leave reuse.src at its default.
  // The registry must answer from package.json instead of scandir-throwing.
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-nosrc-'));
  try {
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ dependencies: { zod: '^3.0.0' } }));
    const entries = buildRegistry(root);
    assert.ok(entries.some((entry) => entry.kind === 'dependency' && entry.id === 'dependency:zod'));
    assert.equal(entries.some((entry) => entry.kind === 'surface'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});