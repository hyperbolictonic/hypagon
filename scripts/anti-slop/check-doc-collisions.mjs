#!/usr/bin/env node
/**
 * check-doc-collisions.mjs
 *
 * Advisory report: pairs of surfaces/exports in the same file whose JSDoc
 * summaries are near-duplicates once common words are discounted. Those pairs
 * are the ones a reader cannot choose between and the retriever cannot rank,
 * so the fix is to say what differs - not to write longer prose.
 *
 * Never fails by default. `--fail-over N` turns it into a CI gate when a repo
 * wants one.
 *
 * Usage: node scripts/anti-slop/check-doc-collisions.mjs [--src src] [--threshold 0.6]
 *                                                       [--fail-over N] [--src src]
 */

import { buildRegistry } from './reuse-registry.mjs';
import { findCollisions } from './doc-collisions.mjs';
import { gateArgs } from './cli.mjs';

const { args } = gateArgs({
  argv: process.argv.slice(2),
  usage:
    'Usage: node check-doc-collisions.mjs [--src src] [--threshold 0.6] [--fail-over N]\n' +
    'Advisory: lists same-file entries whose summaries share their distinctive words.\n' +
    'Fix by naming the behaviour that separates them, not by writing more prose.',
  spec: { '--src': 'string', '--threshold': 'number', '--fail-over': 'number' },
  defaults: { src: 'src', threshold: 0.6, failOver: null },
  allowPositionals: false,
});

const entries = buildRegistry(process.cwd(), { src: args.src });
const pairs = findCollisions(entries, { threshold: args.threshold });

if (pairs.length === 0) {
  console.log(`[ok] No near-duplicate summaries among ${entries.length} registry entries.`);
  process.exit(0);
}

console.log(
  `${pairs.length} near-duplicate summary pair(s) - the summaries share their distinctive words, so only the names separate them:`,
);
let currentFile = null;
for (const pair of pairs) {
  if (pair.file !== currentFile) {
    currentFile = pair.file;
    console.log(`\n  ${pair.file}`);
  }
  console.log(
    `    ${pair.a}  vs  ${pair.b}   (overlap ${(pair.score * 100).toFixed(0)}%, shared: ${pair.shared.join(', ')})`,
  );
}
console.log(
  '\n[advise] Say what differs. If the name already carries it (MAX vs MIN, agent vs model),\n' +
    '         state it in the summary too: a job asks for "the maximum", not MAX_VIEWPORT_DIMENSION.\n' +
    '         For a primitive that is its contract; for a feature its purpose. Do not add\n' +
    '         words every entry shares - that moves the collision rather than fixing it.\n' +
    '         This checks summary overlap only: two differently vague summaries (build vs send)\n' +
    '         will not appear here, so read the pair with that in mind.',
);

if (args.failOver !== null && pairs.length > args.failOver) {
  console.error(`[x] ${pairs.length} collision(s) exceed --fail-over ${args.failOver}.`);
  process.exit(1);
}
process.exit(0);
