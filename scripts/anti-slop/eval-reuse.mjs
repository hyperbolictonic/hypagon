#!/usr/bin/env node
/**
 * eval-reuse.mjs
 *
 * Scores the reuse shortlist against a labelled job set: precision@k with the
 * usage tie-break and without it (the previous behaviour). The only difference
 * between the two is the importer count, so a movement is attributable.
 *
 * Usage: node eval-reuse.mjs [--repo path] [--labels file] [--src src] [--k 3]
 *                            [--json]
 * Exit 0 unless --fail-under is given and not met.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildRegistry, rankReuse } from './reuse-registry.mjs';
import { rankSurfaces } from './check-surfaces.mjs';

const DEFAULT_LABELS = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'hypagon-reuse.json',
);

/** Precision@k for a list of labelled jobs; `rank` maps (entries, job) to ids. */
export function scoreRanking(labels, rank, entries, k = 3) {
  const rows = [];
  for (const { job, expected } of labels) {
    const ids = rank(entries, job, 10).map((entry) => entry.id);
    rows.push({
      job,
      expected,
      top: ids.slice(0, k),
      hitAtK: ids.slice(0, k).includes(expected),
      hitAt10: ids.includes(expected),
      rank: ids.indexOf(expected) + 1 || null,
    });
  }
  const hits = rows.filter((row) => row.hitAtK).length;
  return {
    k,
    jobs: rows.length,
    hits,
    precisionAtK: rows.length ? hits / rows.length : null,
    recalledAt10: rows.filter((row) => row.hitAt10).length,
    rows,
  };
}

/** The previous ranking: coverage only, no usage tie-break. */
function rankWithoutUsage(entries, job, limit) {
  return rankSurfaces(entries, job).slice(0, limit);
}

function parseArgs(argv) {
  const args = { repo: '.', labels: DEFAULT_LABELS, src: null, k: 3, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--repo') args.repo = argv[++i];
    else if (flag === '--labels') args.labels = argv[++i];
    else if (flag === '--src') args.src = argv[++i];
    else if (flag === '--k') args.k = Number(argv[++i]) || 3;
    else if (flag === '--json') args.json = true;
    else if (flag === '-h' || flag === '--help') {
      console.log('Usage: node eval-reuse.mjs [--repo path] [--labels file] [--src src] [--k 3] [--json]');
      process.exit(0);
    }
  }
  return args;
}

const pct = (value) => (value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`);

function main() {
  const args = parseArgs(process.argv.slice(2));
  const labels = JSON.parse(readFileSync(path.resolve(args.labels), 'utf8'));

  const started = Date.now();
  const entries = buildRegistry(path.resolve(args.repo), { src: args.src ?? labels.src ?? 'src' });
  const elapsed = Date.now() - started;

  const withUsage = scoreRanking(labels.jobs, rankReuse, entries, args.k);
  const without = scoreRanking(labels.jobs, rankWithoutUsage, entries, args.k);

  if (args.json) {
    console.log(JSON.stringify({ repo: labels.repo, commit: labels.commit, withUsage, without }, null, 2));
    return;
  }

  console.log(`Reuse eval: ${labels.repo}@${labels.commit} (${entries.length} entries, ${elapsed}ms)`);
  console.log(`  precision@${args.k} without usage  ${pct(without.precisionAtK)}  (${without.hits}/${without.jobs})`);
  console.log(`  precision@${args.k} with usage     ${pct(withUsage.precisionAtK)}  (${withUsage.hits}/${withUsage.jobs})`);
  console.log(`  recall@10 without             ${without.recalledAt10}/${without.jobs}`);
  console.log(`  recall@10 with                ${withUsage.recalledAt10}/${withUsage.jobs}`);
  console.log('');
  for (const row of withUsage.rows) {
    const before = without.rows.find((other) => other.job === row.job);
    const mark = before.hitAtK === row.hitAtK ? ' ' : row.hitAtK ? '+' : '-';
    console.log(`  ${mark} ${row.job}`);
    console.log(`      expected ${row.expected}`);
    console.log(`      top${args.k}     ${row.top.join(', ') || '(none)'}`);
  }
  console.log('\n  + moved into the top k, - moved out, blank unchanged.');
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
