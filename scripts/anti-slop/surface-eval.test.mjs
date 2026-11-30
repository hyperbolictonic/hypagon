/**
 * Tests for the eval scorer: file-level precision/recall, unlabelled files kept
 * out of the precision denominator, and the CLI's --fail-under exit code.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { scoreCandidates, scoreGroups } from './eval-surfaces.mjs';

const GATE = fileURLToPath(new URL('./eval-surfaces.mjs', import.meta.url));

const labels = {
  surfaces: [{ file: 'ui/a.ts' }, { file: 'ui/b.ts' }, { file: 'ui/c.ts' }],
  nonSurfaces: [{ file: 'svc/x.ts' }],
};

test('scoreCandidates: precision uses labelled files, recall uses all surfaces', () => {
  const candidates = [
    { file: 'ui/a.ts' },
    { file: 'ui/a.ts' },
    { file: 'svc/x.ts' },
    { file: 'ui/unknown.ts' },
  ];
  const score = scoreCandidates(candidates, labels);
  assert.equal(score.shown.length, 3);
  assert.deepEqual(score.tp, ['ui/a.ts']);
  assert.deepEqual(score.fp, ['svc/x.ts']);
  assert.deepEqual(score.unlabelled, ['ui/unknown.ts']);
  assert.deepEqual(score.fn, ['ui/b.ts', 'ui/c.ts']);
  assert.equal(score.precision, 0.5);
  assert.equal(score.recall, 1 / 3);
  assert.equal(score.rows, 4);
});

test('scoreGroups: full coverage counts, partial counts, stray proposals count', () => {
  const items = ['g1', 'g2', 'g3', 'g4'].map((id) => ({ id, file: `${id}.ts` }));
  const labelled = {
    groups: [
      { capability: 'settings', files: ['g1.ts', 'g2.ts'] },
      { capability: 'collab', files: ['g3.ts', 'g4.ts'] },
    ],
  };
  const exact = scoreGroups([{ capability: 'settings', ids: ['g1', 'g2'] }], items, labelled);
  assert.equal(exact.full, 1);
  assert.equal(exact.partial, 0);
  assert.equal(exact.stray, 0);
  assert.deepEqual(exact.missed, ['collab']);

  const partial = scoreGroups([{ capability: 'collab', ids: ['g3'] }], items, labelled);
  assert.equal(partial.partial, 0, 'a single member is not a partial match');
  assert.equal(partial.missed.length, 2);

  const stray = scoreGroups([{ capability: 'other', ids: ['g1', 'g3'] }], items, labelled);
  assert.equal(stray.stray, 1);
});

test('scoreCandidates: no labelled candidate shown means precision is undefined', () => {
  const score = scoreCandidates([{ file: 'ui/unknown.ts' }], labels);
  assert.equal(score.precision, null);
  assert.equal(score.recall, 0);
});

test('CLI: prints the score and --fail-under fails when the number is short', () => {
  const root = fixture({
    'src/ui/a.ts': 'export function initA() {}\n',
    'labels.json': JSON.stringify({ repo: 'fixture', commit: 'x', src: 'src', ...labels }),
  });
  const ok = spawnSync(
    process.execPath,
    [GATE, '--repo', root, '--labels', path.join(root, 'labels.json'), '--fail-under', 'precision=10'],
    { cwd: root, encoding: 'utf8' },
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /precision/i);
  assert.match(ok.stdout, /recall/i);

  const short = spawnSync(
    process.execPath,
    [GATE, '--repo', root, '--labels', path.join(root, 'labels.json'), '--fail-under', 'recall=90'],
    { cwd: root, encoding: 'utf8' },
  );
  assert.equal(short.status, 1);
  assert.match(short.stderr, /recall/);
  rmSync(root, { recursive: true, force: true });
});

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-eval-'));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}
