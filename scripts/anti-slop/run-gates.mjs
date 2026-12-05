#!/usr/bin/env node
/**
 * run-gates.mjs
 *
 * One batched entry point for the blocking gates. Each gate was a separate
 * command, so an agent running them one at a time paid a full-context turn per
 * gate - the dominant cost in real use, and 58% of those runs saw an unchanged
 * tree. This runs the same gates in one process, prints one line on success,
 * and is a no-op when the working tree has not changed since the last pass.
 *
 * Gates read their scan root from anti-slop.config.json, so a repo tunes one
 * file instead of editing commands or hooks.
 *
 * Usage: node run-gates.mjs [--force] [--verbose] [--list] [--json]
 * Exit 0 when every gate passes, or when the tree is unchanged since a pass.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { gateArgs } from './cli.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The blocking gates, in the order they run. Args are empty on purpose: the
 * per-gate `src` lives in anti-slop.config.json. */
export const GATES = [
  // Full-tree docs/modularity are NOT hook gates: they run on staged files at
  // pre-commit, where legacy violations elsewhere cannot block a push.
  { name: 'modularity', script: 'check-modularity.mjs', hook: false },
  { name: 'imports', script: 'check-imports.mjs' },
  { name: 'docs', script: 'check-docs.mjs', hook: false },
  { name: 'duplicates', script: 'check-duplicates.mjs' },
  { name: 'encoding', script: 'check-encoding.mjs' },
  { name: 'docs-links', script: 'check-docs-links.mjs' },
  { name: 'class-literals', script: 'check-class-literals.mjs' },
  { name: 'surfaces', script: 'check-surfaces.mjs' },
  { name: 'affordances', script: 'check-affordances.mjs' },
  { name: 'ui-guidelines', script: 'check-ui-guidelines.mjs' },
];

const STATE_FILE = path.join('.anti-slop', 'gates.json');

const gitIn = (root, args) => {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return result.error ? null : result.stdout ?? '';
};

/**
 * A fingerprint of what the gates would read: HEAD, the status/diff of tracked
 * files, the names+size+mtime of untracked files, the config, the kit version
 * and the gate scripts themselves. If it matches the last passing run, a rerun
 * cannot produce a different result.
 */
export function treeHash(root = process.cwd()) {
  const headResult = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  // No git, or no commit yet: there is no trustworthy fingerprint. Never let a
  // stale state file turn into a permanent skip.
  if (headResult.error || headResult.status !== 0) return null;
  const head = headResult.stdout ?? '';
  const hash = createHash('sha256');
  hash.update(head);
  // Status includes untracked dirs; the state dir must not invalidate the hash
  // even when an older install did not gitignore it.
  const status = (gitIn(root, ['status', '--porcelain=v1']) ?? '')
    .split('\n')
    .filter((line) => !/(^|\s)\.anti-slop(\/|$)/.test(line))
    .join('\n');
  hash.update(status);
  hash.update(gitIn(root, ['diff', 'HEAD']) ?? '');
  for (const rel of (gitIn(root, ['ls-files', '--others', '--exclude-standard']) ?? '').split('\n').filter(Boolean)) {
    // The state file itself must not invalidate the fingerprint (it is normally
    // gitignored; belt and braces for older installs).
    if (rel === '.anti-slop' || rel.startsWith('.anti-slop/')) continue;
    try {
      const stat = statSync(path.join(root, rel));
      hash.update(`u:${rel}:${stat.size}:${stat.mtimeMs}\n`);
    } catch {
      hash.update(`u:${rel}:missing\n`);
    }
  }
  for (const rel of ['anti-slop.config.json', 'scripts/anti-slop/kit-version.json']) {
    const full = path.join(root, rel);
    if (existsSync(full)) hash.update(`c:${rel}:${readFileSync(full, 'utf8')}\n`);
  }
  for (const gate of GATES) {
    const full = path.join(HERE, gate.script);
    try {
      const stat = statSync(full);
      hash.update(`g:${gate.script}:${stat.size}:${stat.mtimeMs}\n`);
    } catch {
      hash.update(`g:${gate.script}:missing\n`);
    }
  }
  return hash.digest('hex');
}

/** Skip only when the tree matches a previous pass AND that pass ran every
 * requested gate. A hook-subset pass must never satisfy a full run. `--force`
 * always runs. */
export function gatesDecision(state, hash, force = false, required = []) {
  if (force) return { skip: false, reason: 'forced' };
  if (!state || state.passed !== true) return { skip: false, reason: 'no prior pass' };
  if (state.hash !== hash) return { skip: false, reason: 'tree changed' };
  const covered = new Set(Array.isArray(state.gates) ? state.gates : []);
  const missing = required.filter((name) => !covered.has(name));
  if (missing.length > 0) return { skip: false, reason: `not covered by the last pass: ${missing.join(', ')}` };
  return { skip: true, reason: 'unchanged since last pass' };
}

function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeState(hash, gates) {
  try {
    mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify({ hash, gates, passed: true, at: new Date().toISOString() }));
  } catch {
    /* a read-only checkout still gets a correct answer, just no skip next time */
  }
}

function main() {
  const { args } = gateArgs({
    argv: process.argv.slice(2),
    usage:
      'Usage: node run-gates.mjs [--force] [--verbose] [--list] [--json] [--hook]\n' +
      'Runs every blocking gate in one command; skips when the tree is unchanged\n' +
      'since the last passing run. Scan roots come from anti-slop.config.json.',
    spec: { '--force': 'flag', '--verbose': 'flag', '--list': 'flag', '--json': 'flag', '--hook': 'flag' },
    defaults: {},
    allowPositionals: false,
  });

  const selected = args.hook ? GATES.filter((gate) => gate.hook !== false) : GATES;

  if (args.list) {
    for (const gate of selected) console.log(`${gate.name}\t${gate.script}${gate.hook === false ? '\t(full run only)' : ''}`);
    process.exit(0);
  }

  const hash = treeHash();
  const required = selected.map((gate) => gate.name);
  if (hash === null) {
    console.error('[warn] git is unavailable; running every gate and not recording a skip state.');
  }
  const decision = hash === null
    ? { skip: false, reason: 'no git' }
    : gatesDecision(readState(), hash, Boolean(args.force), required);

  if (decision.skip) {
    if (args.json) console.log(JSON.stringify({ skipped: true, hook: Boolean(args.hook), hash, gates: selected.map((g) => g.name) }));
    else console.log(`[gates] unchanged since last pass (tree ${hash.slice(0, 8)}); skipping. --force reruns.`);
    process.exit(0);
  }

  const started = Date.now();
  for (const gate of selected) {
    const script = path.join(HERE, gate.script);
    const result = spawnSync(process.execPath, [script], { cwd: process.cwd(), encoding: 'utf8' });
    if (result.status !== 0) {
      // Print the failing gate in full: the summary line is for success only.
      process.stdout.write(result.stdout ?? '');
      process.stderr.write(result.stderr ?? '');
      console.error(`[gates] FAILED at ${gate.name} (${gate.script})`);
      process.exit(result.status || 1);
    }
    if (args.verbose) console.log(`[gates] ${gate.name} ok`);
  }

  if (hash !== null) writeState(hash, required);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (args.json) {
    console.log(JSON.stringify({ skipped: false, hook: Boolean(args.hook), hash, seconds: Number(seconds), gates: selected.map((g) => g.name) }));
  } else {
    console.log(`[gates] ${selected.length} gates passed in ${seconds}s (tree ${hash.slice(0, 8)}).`);
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
