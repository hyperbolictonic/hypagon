#!/usr/bin/env node
/**
 * add-reuse-labels.mjs
 *
 * Append a batch of labelled reuse-eval jobs to a fixture, resolving symbol
 * names against the live registry first. Four batches were added with one-off
 * scripts; a bad id silently became a label the registry cannot emit, which the
 * scorer then counted as a retrieval miss. This validates before writing.
 *
 * Row format (one block per job, blank line between):
 *   JOB: change the agents or models in a chat after it has started
 *   PRIMARY: renderer/src/components/shell/chat-participant-picker.tsx:ChatParticipantPicker
 *   ALSO: surface:session.configure, renderer/src/lib/x.ts:helper
 *
 * Usage: node add-reuse-labels.mjs --fixture path --repo path --file rows.txt
 *                                  [--batch 4] [--src src] [--dry-run]
 * Exit 1 when any row cannot be resolved or duplicates an existing job.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { buildRegistry } from './reuse-registry.mjs';
import { unresolvedLabels } from './reuse-scoring.mjs';
import { gateArgs } from './cli.mjs';

/** Parse JOB/PRIMARY/ALSO blocks into rows; other lines and blocks are ignored. */
export function parseLabelBlocks(text) {
  const blocks = String(text ?? '')
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean);
  const rows = [];
  for (const block of blocks) {
    const field = (name) => {
      const match = block.match(new RegExp(`^${name}:\\s*(.+)$`, 'im'));
      return match ? match[1].trim() : '';
    };
    const job = field('JOB');
    const primary = field('PRIMARY');
    if (!job || !primary) continue;
    const also = field('ALSO')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    rows.push({ job, primary, also });
  }
  return rows;
}

/** Resolve one row's names to registry ids. `surface:x` stays; `path:Name`
 * becomes `export:path#Name`. Returns the problems instead of throwing so the
 * caller can report every bad row in one pass. */
export function resolveLabel(row, entries) {
  const ids = new Set(entries.map((entry) => entry.id));
  const toId = (name) => {
    if (name.startsWith('surface:') || name.startsWith('class:') || name.startsWith('dependency:')) {
      return name;
    }
    if (name.startsWith('export:')) return name;
    const separator = name.lastIndexOf(':');
    if (separator === -1) return name;
    return `export:${name.slice(0, separator)}#${name.slice(separator + 1)}`;
  };
  const primary = toId(row.primary);
  const also = row.also.map(toId);
  const missing = [primary, ...also].filter((id) => !ids.has(id));
  return {
    job: row.job,
    expected: primary,
    also,
    problems: missing.map((id) => `${row.job}: no registry entry ${id}`),
  };
}

/** Merge rows into a fixture, refusing duplicates and unresolved ids. The batch
 * number is stamped on every added job so later analysis can split held-out
 * sets without guessing. */
export function mergeLabels(fixture, rows, { batch, entries }) {
  const normalise = (job) => job.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const existing = new Map(fixture.jobs.map((job) => [normalise(job.job), job.job]));
  const problems = [];
  const added = [];
  for (const row of rows) {
    const resolved = resolveLabel(row, entries);
    problems.push(...resolved.problems);
    const duplicate = existing.get(normalise(row.job));
    if (duplicate) problems.push(`duplicate job: ${row.job}`);
    if (resolved.problems.length > 0 || duplicate) continue;
    added.push(
      resolved.also.length > 0
        ? { job: row.job, expected: resolved.expected, also: resolved.also, batch }
        : { job: row.job, expected: resolved.expected, batch },
    );
  }
  return {
    fixture: { ...fixture, jobs: [...fixture.jobs, ...added] },
    added,
    problems,
  };
}

function main() {
const { args } = gateArgs({
  argv: process.argv.slice(2),
  usage:
    'Usage: node add-reuse-labels.mjs --fixture path --repo path --file rows.txt\n' +
    '                                  [--batch 4] [--src src] [--dry-run]\n' +
    'Rows: JOB / PRIMARY / ALSO blocks; PRIMARY is path:Symbol or surface:capability.\n' +
    'Refuses unresolved ids and duplicate jobs; --dry-run reports without writing.',
  spec: {
    '--fixture': 'string',
    '--repo': 'string',
    '--file': 'string',
    '--batch': 'number',
    '--src': 'string',
    '--dry-run': 'flag',
  },
  defaults: { src: 'src', batch: 2 },
  allowPositionals: false,
});

if (!args.fixture || !args.repo || !args.file) {
  console.error('Give --fixture, --repo and --file (row blocks). See --help.');
  process.exit(2);
}

const fixture = JSON.parse(readFileSync(args.fixture, 'utf8'));
const entries = buildRegistry(args.repo, { src: fixture.src ?? args.src });
const rows = parseLabelBlocks(readFileSync(args.file, 'utf8'));

if (rows.length === 0) {
  console.error(`[error] no JOB/PRIMARY rows found in ${args.file}`);
  process.exit(2);
}

const merged = mergeLabels(fixture, rows, { batch: args.batch, entries });
if (merged.problems.length > 0) {
  console.error(`${merged.problems.length} problem(s); nothing written:`);
  for (const problem of merged.problems) console.error(`  ${problem}`);
  process.exit(1);
}

const unresolved = unresolvedLabels(merged.fixture.jobs, entries);
if (unresolved.length > 0) {
  console.error(`[error] fixture would contain ${unresolved.length} unresolved label(s): ${unresolved.join(' | ')}`);
  process.exit(1);
}

const counts = (batch) => merged.fixture.jobs.filter((job) => (job.batch ?? 1) === batch).length;
const batches = [...new Set(merged.fixture.jobs.map((job) => job.batch ?? 1))].sort((a, b) => a - b);

if (args.dryRun) {
  console.log(`[dry-run] would add ${merged.added.length}/${rows.length} job(s) as batch ${args.batch}.`);
} else {
  writeFileSync(args.fixture, `${JSON.stringify(merged.fixture, null, 2)}\n`);
  console.log(`added ${merged.added.length}/${rows.length} job(s) as batch ${args.batch} to ${args.fixture}.`);
}
console.log(`batches: ${batches.map((batch) => `${batch}=${counts(batch)}`).join('  ')}`);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
