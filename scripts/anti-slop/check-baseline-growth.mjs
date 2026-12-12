#!/usr/bin/env node
/**
 * check-baseline-growth.mjs
 *
 * Fails when the committed `anti-slop.baseline.json` records MORE accepted
 * debt than it did at the base revision. `baselineGate` refuses to write a
 * larger baseline unless `--force`, but nothing compared a committed (or
 * forcibly rewritten) file against the branch point, so a PR could grow the
 * ledger and every gate would stay green.
 *
 * Base resolution: `--base <rev>`, else the merge base with the upstream
 * branch, else `HEAD~1`. A shallow clone or a missing base blob is reported and
 * passes: a check that fails because history is unavailable is the false
 * positive class the kit already fixed twice.
 *
 * Usage: node check-baseline-growth.mjs [--base <rev>] [--baseline <file>]
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { baselineDelta, BASELINE_FILE, loadBaseline } from './baseline.mjs';
import { reportArming } from './arming.mjs';

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: node check-baseline-growth.mjs [--base <rev>] [--baseline <file>]');
  console.log('Fails when anti-slop.baseline.json grew versus the base revision.');
  process.exit(0);
}

/** Run git, returning trimmed stdout or null on any failure. */
function git(args) {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) return null;
  return (result.stdout ?? '').trim();
}

/** The revision to compare against: explicit, upstream merge base, then parent. */
function resolveBase(explicit) {
  if (explicit) return explicit;
  const upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (upstream) {
    const mergeBase = git(['merge-base', 'HEAD', upstream]);
    if (mergeBase) return mergeBase;
  }
  return git(['rev-parse', '--verify', '--quiet', 'HEAD~1']);
}

function flag(name) {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

const file = flag('--baseline') ?? BASELINE_FILE;
const current = loadBaseline(file);
if (!current) {
  reportArming({ state: 'inert', reason: 'no-baseline', scanned: 0 });
  console.log(`[inert] no ${file}; there is no ratchet to grow.`);
  process.exit(0);
}

const base = resolveBase(flag('--base'));
if (!base) {
  reportArming({ state: 'inert', reason: 'no-base', scanned: 0 });
  console.log('[inert] baseline-growth: no parent or upstream revision; cannot compare.');
  process.exit(0);
}

const rel = path.relative(process.cwd(), path.resolve(file)).replace(/\\/g, '/');
const baseText = git(['show', `${base}:${rel}`]);
if (baseText === null) {
  reportArming({ state: 'inert', reason: 'not-in-base', scanned: 0 });
  console.log(`[note] ${file} did not exist at ${base.slice(0, 8)} (first snapshot, or a shallow clone); nothing to compare.`);
  process.exit(0);
}

let baseBaseline;
try {
  baseBaseline = JSON.parse(baseText.replace(/^\uFEFF/, ''));
} catch {
  reportArming({ state: 'inert', reason: 'unparsable-base', scanned: 0 });
  console.log(`[note] ${file} at ${base.slice(0, 8)} is unparsable; skipping the growth check.`);
  process.exit(0);
}

const { sections, grew } = baselineDelta(baseBaseline, current);
const totalBefore = sections.reduce((n, entry) => n + entry.before, 0);
const totalAfter = sections.reduce((n, entry) => n + entry.after, 0);

// The baseline records accepted debt; it must not grow. Reported before the
// verdict so a failing run still says it scanned (#102).
reportArming({ state: 'armed', scanned: sections.length });
if (grew.length === 0) {
  const unchanged = sections.filter((entry) => entry.before === entry.after).length;
  console.log(
    `[ok] baseline did not grow (${totalAfter} unit${totalAfter === 1 ? '' : 's'}` +
      ` across ${sections.length} section${sections.length === 1 ? '' : 's'}` +
      `${unchanged === sections.length ? '; unchanged' : ''}).`,
  );
  process.exit(0);
}

console.error(`[x] ${file} grew ${totalBefore} -> ${totalAfter} accepted unit(s) versus ${base.slice(0, 8)}:`);
for (const entry of grew) {
  console.error(`    ${entry.section}: ${entry.before} -> ${entry.after}`);
}
console.error(
  '    The baseline records accepted debt; it must not grow. Fix the new debt, or\n' +
    '    shrink another section in the same change. A deliberate acceptance needs\n' +
    '    --force on the gate that owns that section, and belongs in review.',
);
process.exit(1);
