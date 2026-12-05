#!/usr/bin/env node
/**
 * eval-reuse.mjs
 *
 * CLI for the reuse eval: parse arguments, run the requested arms per labelled
 * repo, print the per-repo detail and the combined table. Scoring lives in
 * reuse-scoring.mjs and the retrieval strategies in reuse-arms.mjs.
 *
 * One repo's 10 jobs cannot separate a tie from a win, so the combined figure
 * across repos is the one that matters; `--suite` prints it.
 *
 * Usage: node eval-reuse.mjs [--repo path] [--labels file] [--src src] [--k 3]
 *                            [--json] [--semantic] [--embeddings]
 *                            [--hybrid [--hybrid-sizes 10,20,50]]
 *                            [--embedding-text summary|code|both]
 *        node eval-reuse.mjs --suite eval-suite.json [same arms]
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { measureArms, EMBEDDING_TEXT_MODES } from './reuse-arms.mjs';
import { combineScores } from './reuse-scoring.mjs';

const DEFAULT_LABELS = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'hypagon-reuse.json',
);

/** Read a suite file: `{ "repos": [{ "path", "labels", "name"? }] }`, with
 * `labels` resolved relative to the suite file so one file works from anywhere. */
function loadSuite(file) {
  const suitePath = path.resolve(file);
  const data = JSON.parse(readFileSync(suitePath, 'utf8'));
  const repos = Array.isArray(data) ? data : data.repos;
  if (!Array.isArray(repos) || repos.length === 0) {
    throw new Error(`${file}: expected { "repos": [ { "path": "...", "labels": "..." } ] }`);
  }
  return repos.map((entry) => {
    if (!entry.path || !entry.labels) {
      throw new Error(`${file}: every entry needs "path" and "labels"`);
    }
    const labelsPath = path.isAbsolute(entry.labels)
      ? entry.labels
      : path.resolve(path.dirname(suitePath), entry.labels);
    return {
      name: entry.name,
      repoPath: entry.path,
      fixture: JSON.parse(readFileSync(labelsPath, 'utf8')),
    };
  });
}

function parseArgs(argv) {
  const args = {
    repo: '.',
    labels: DEFAULT_LABELS,
    suite: null,
    src: null,
    k: 3,
    json: false,
    semantic: false,
    semanticUnion: false,
    embeddings: false,
    hybrid: false,
    hybridSizes: [],
    embeddingText: 'summary',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--repo') args.repo = argv[++i];
    else if (flag === '--labels') args.labels = argv[++i];
    else if (flag === '--suite') args.suite = argv[++i];
    else if (flag === '--src') args.src = argv[++i];
    else if (flag === '--k') args.k = Number(argv[++i]) || 3;
    else if (flag === '--json') args.json = true;
    else if (flag === '--semantic') args.semantic = true;
    else if (flag === '--semantic-union') {
      args.semantic = true;
      args.semanticUnion = true;
    }
    else if (flag === '--embeddings') args.embeddings = true;
    else if (flag === '--hybrid') args.hybrid = true;
    else if (flag === '--embedding-text') {
      const value = argv[++i];
      if (!EMBEDDING_TEXT_MODES.includes(value)) {
        console.error(`[error] --embedding-text must be one of ${EMBEDDING_TEXT_MODES.join(', ')}`);
        process.exit(2);
      }
      args.embeddingText = value;
    } else if (flag === '--hybrid-sizes') {
      args.hybrid = true;
      args.hybridSizes = argv[++i]
        .split(',')
        .map(Number)
        .filter((size) => Number.isInteger(size) && size > 0);
    } else if (flag === '-h' || flag === '--help') {
      console.log('Usage: node eval-reuse.mjs [--repo path] [--labels file] [--src src] [--k 3] [--json] [--semantic] [--embeddings] [--hybrid [--hybrid-sizes 10,20,50]] [--embedding-text summary|code|both]');
      console.log('       node eval-reuse.mjs --suite eval-suite.json [same arms]');
      console.log('  --semantic: decision model picks among the top-10 candidates (one model call per job)');
      console.log('  --semantic-union: decision model picks among the union of lexical and embedding top-10 (implies --embeddings)');
      console.log('  --embeddings: cosine over embedded entries and jobs (one batched pass + one call per job)');
      console.log('  --hybrid: embeddings choose a pool, lexical + usage order it (default pools 10,20,50)');
      console.log('  --embedding-text: what an entry is embedded as - purpose prose (default), source excerpt, or both');
      console.log('  --suite: several labelled repos in one run, with a combined table across them');
      process.exit(0);
    }
  }
  return args;
}

const pct = (value) => (value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`);

/** Human name for an arm key, including the hybrid pool sizes. */
function armTitle(arm) {
  if (arm === 'without') return 'lexical, no usage';
  if (arm === 'withUsage') return 'lexical + usage';
  if (arm === 'semantic') return 'semantic';
  if (arm === 'semantic@union') return 'semantic (union)';
  if (arm === 'semantic-indexed') return 'semantic (indexed)';
  if (arm === 'embeddings') return 'embeddings';
  const hybrid = /^hybrid@(\d+)$/.exec(arm);
  if (hybrid) return `hybrid (pool ${hybrid[1]})`;
  return arm;
}

/** The model name(s) an arm used, when it used one. */
function armModel(score) {
  if (score.models?.length) return `  [${score.models.join(', ')}]`;
  if (score.model) return `  [${score.model}]`;
  return '';
}

function printRepo(result, k) {
  const { scores } = result;
  console.log(
    `Reuse eval: ${result.repo}@${result.commit} (${result.entries} entries, ${result.elapsed}ms)`,
  );
  for (const [arm, score] of Object.entries(scores)) {
    const cached = score.cached ? ' [cached]' : '';
    console.log(
      `  precision@${k} ${armTitle(arm).padEnd(20)} ${pct(score.precisionAtK)}  (${score.hits}/${score.jobs})${armModel(score)}${cached}`,
    );
    console.log(`  recall@10 ${''.padEnd(22)} ${score.recalledAt10}/${score.jobs}`);
  }
  console.log('');
  for (const row of scores.withUsage.rows) {
    const before = scores.without.rows.find((other) => other.job === row.job);
    const mark = before.hitAtK === row.hitAtK ? ' ' : row.hitAtK ? '+' : '-';
    console.log(`  ${mark} ${row.job}`);
    console.log(`      expected ${row.expected}`);
    console.log(`      top${k}     ${row.top.join(', ') || '(none)'}`);
  }
  console.log('\n  + moved into the top k, - moved out, blank unchanged.');
}

function printCombined(results, combined, k) {
  const jobs = results.reduce((total, result) => total + result.scores.withUsage.jobs, 0);
  console.log(`\nCombined: ${results.map((result) => result.name).join(' + ')} (${jobs} jobs)`);
  for (const [arm, score] of Object.entries(combined)) {
    if (score.skipped) {
      console.log(`  ${armTitle(arm).padEnd(20)} not comparable: not run on ${score.missing.join(', ')}`);
      continue;
    }
    const precision = `${pct(score.precisionAtK)} (${score.hits}/${score.jobs})`;
    console.log(
      `  ${armTitle(arm).padEnd(20)} precision@${k} ${precision.padEnd(16)}` +
        `   recall@10 ${score.recalledAt10}/${score.jobs} (${pct(score.recalledAt10 / score.jobs)})`,
    );
  }
}

/** Run every labelled repo in the suite file, then the combined table. */
async function runSuite(args, hybridSizes) {
  let repos;
  try {
    repos = loadSuite(args.suite);
  } catch (err) {
    console.error(`[error] ${err.message}`);
    console.error('See eval-suite.example.json: copy it to eval-suite.json and set each path.');
    process.exit(2);
  }
  const results = [];
  for (const { repoPath, fixture, name } of repos) {
    results.push(
      await measureArms({
        repoPath,
        fixture,
        name,
        k: args.k,
        semantic: args.semantic,
        semanticUnion: args.semanticUnion,
        embeddings: args.embeddings,
        hybridSizes,
        embeddingText: args.embeddingText,
      }),
    );
  }
  const combined = combineScores(results);
  if (args.json) {
    console.log(JSON.stringify({ repos: results, combined }, null, 2));
    return;
  }
  results.forEach((result) => printRepo(result, args.k));
  printCombined(results, combined, args.k);
}

/** Run one repo from --repo/--labels, preserving the long-standing JSON shape. */
async function runSingle(args, hybridSizes) {
  const labels = JSON.parse(readFileSync(path.resolve(args.labels), 'utf8'));
  const result = await measureArms({
    repoPath: args.repo,
    fixture: args.src ? { ...labels, src: args.src } : labels,
    k: args.k,
    semantic: args.semantic,
    semanticUnion: args.semanticUnion,
    embeddings: args.embeddings,
    hybridSizes,
    embeddingText: args.embeddingText,
  });
  const { without, withUsage, semantic, embeddings } = result.scores;
  const semanticUnionArm = result.scores['semantic@union'] ?? null;
  const semanticIndexed = result.scores['semantic-indexed'] ?? null;
  const hybrid = Object.fromEntries(
    Object.entries(result.scores).filter(([arm]) => arm.startsWith('hybrid@')),
  );

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          repo: labels.repo,
          commit: labels.commit,
          unresolved: result.unresolved,
          withUsage,
          without,
          semantic,
          semanticUnion: semanticUnionArm,
          embeddings,
          semanticIndexed,
          hybrid,
        },
        null,
        2,
      ),
    );
    return;
  }

  printRepo(result, args.k);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const hybridSizes = args.hybrid ? (args.hybridSizes.length > 0 ? args.hybridSizes : [10, 20, 50]) : [];
  if (args.suite) return runSuite(args, hybridSizes);
  return runSingle(args, hybridSizes);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
