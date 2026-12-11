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
import { claimsTouching, formatClaim, loadClaims } from './claims.mjs';
import { armingSummary, classifyGate } from './arming.mjs';
import { loadConfig } from './config.mjs';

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
  { name: 'chrome', script: 'check-chrome.mjs' },
  { name: 'baseline-growth', script: 'check-baseline-growth.mjs' },
];

const STATE_FILE = path.join('.anti-slop', 'gates.json');
const STAGED_CODE = /\.(ts|tsx|js|jsx|mjs|mts)$/;
const STAGED_EXCLUDE = /^scripts\/anti-slop\//;

/** Files the pre-commit hook checks: staged code, excluding the vendored kit. */
export function stagedFiles(root = process.cwd()) {
  const out = gitIn(root, ['diff', '--cached', '--name-only', '--diff-filter=ACMR']) ?? '';
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((rel) => STAGED_CODE.test(rel) && !STAGED_EXCLUDE.test(rel));
}

/**
 * The exact staged sequence the pre-commit hook runs. Blocking steps stop the
 * run; reports never fail it. It lives here, and the hook calls `--staged`, so
 * a manual run and the commit cannot drift apart.
 */
function runStaged(root, owner = null) {
  const files = stagedFiles(root);
  if (files.length === 0) {
    console.log('[gates] nothing staged outside scripts/anti-slop; skipping.');
    return 0;
  }
  // EXPERIMENTAL, advisory only: warn when another session's claim covers what
  // is staged. Never blocks; a claim is coordination, not a lock.
  const { claims, errors } = loadClaims(root);
  if (errors.length > 0) {
    console.error(`[warn] ignoring ${errors.length} unreadable claim file(s) under .anti-slop/claims.`);
  }
  for (const claim of claimsTouching(claims, files, owner)) console.log(formatClaim(claim));
  const steps = [
    { label: 'modularity check on staged files', script: 'check-modularity.mjs', args: files, blocking: true },
    { label: 'docs check on staged files', script: 'check-docs.mjs', args: files, blocking: true },
    { label: 'import-boundary report (non-blocking; cycles are tree-wide)', script: 'check-imports.mjs', args: ['--report-only', '--quiet'] },
    { label: 'surface gate (two entry points doing one job)', script: 'check-surfaces.mjs', args: ['--quiet'], blocking: true },
    { label: 'reuse trigger (advisory; new surfaces propose /reuse)', script: 'reuse-scope.mjs', args: ['--base', 'HEAD'] },
    { label: 'duplicate-code report (non-blocking; sensitivity from anti-slop.config.json)', script: 'check-duplicates.mjs', args: ['--threshold', '0', '--quiet'] },
  ];
  for (const step of steps) {
    console.log(`[anti-slop] ${step.label}...`);
    const result = spawnSync(process.execPath, [path.join(HERE, step.script), ...step.args], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ANTI_SLOP_ARMING: 'off' },
    });
    process.stdout.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
    if (step.blocking && result.status !== 0) return result.status || 1;
  }
  return 0;
}

/**
 * Repo-owned gates from `anti-slop.config.json` `gates.extra`:
 * `{ name, script, args?, hook? }`. `script` is repo-relative and runs with the
 * same node binary, so there is no shell quoting and no Windows path surprise.
 *
 * This is how a repo keeps a local check (a design contract, a generated-code
 * guard) inside the same batch as the kit gates without editing the vendored
 * runner, which `kit-files.json` would reset on the next upgrade.
 */
export function extraGates(root = process.cwd()) {
  const file = path.join(root, 'anti-slop.config.json');
  if (!existsSync(file)) return { gates: [], errors: [] };
  let config;
  try {
    config = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return { gates: [], errors: ['anti-slop.config.json is not valid JSON'] };
  }
  const list = config?.gates?.extra;
  if (list === undefined) return { gates: [], errors: [] };
  if (!Array.isArray(list)) return { gates: [], errors: ['gates.extra must be an array'] };

  const gates = [];
  const errors = [];
  for (const [index, entry] of list.entries()) {
    if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || typeof entry.script !== 'string') {
      errors.push(`gates.extra[${index}] needs a name and a script`);
      continue;
    }
    const abs = path.resolve(root, entry.script);
    const rel = path.relative(root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      errors.push(`gates.extra[${index}] (${entry.name}) points outside the repo: ${entry.script}`);
      continue;
    }
    if (!existsSync(abs)) {
      errors.push(`gates.extra[${index}] (${entry.name}) script not found: ${entry.script}`);
      continue;
    }
    gates.push({
      name: entry.name,
      script: entry.script.replace(/\\/g, '/'),
      abs,
      args: Array.isArray(entry.args) ? entry.args.map(String) : [],
      hook: entry.hook !== false,
      extra: true,
    });
  }
  return { gates, errors };
}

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
  for (const gate of extraGates(root).gates) {
    try {
      const stat = statSync(gate.abs);
      hash.update(`x:${gate.name}:${stat.size}:${stat.mtimeMs}\n`);
    } catch {
      hash.update(`x:${gate.name}:missing\n`);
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

/** Gate names whose skip the repo accepts, from config or the CLI flag. */
function allowSkips(args) {
  if (args.allowSkips) return null; // null = every skip is allowed
  try {
    const cfg = loadConfig() ?? {};
    return Array.isArray(cfg.gates?.allowSkips) ? cfg.gates.allowSkips : [];
  } catch {
    return [];
  }
}

/** Print the batch summary: armed, inert, report-only, skipped and unknown are
 * named, so "all gates passed" cannot hide a gate that judged nothing. */
function reportSummary({ arming, hash, started, args }) {
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const counts = { armed: [], inert: [], 'report-only': [], skipped: [], unknown: [] };
  for (const [name, state] of Object.entries(arming)) counts[state.state]?.push(name);
  const covered = Object.entries(arming)
    .filter(([, state]) => state.state !== 'skipped')
    .map(([name]) => name);
  if (args.json) {
    console.log(JSON.stringify({
      skipped: false,
      hook: Boolean(args.hook),
      hash,
      seconds: Number(seconds),
      gates: covered,
      arming,
    }));
    return;
  }
  const tree = hash === null ? 'no git' : `tree ${hash.slice(0, 8)}`;
  console.log(`[gates] ${armingSummary(counts)} in ${seconds}s (${tree}).`);
}

/** Run the selected gates and return the exit code. A tree that moved during the
 * run gets no verdict: a false red costs a turn, "cannot measure now" does not. */
function executeGates(selected, hash, required, args) {
  const started = Date.now();
  let failure = null;
  const arming = {};
  for (const gate of selected) {
    const result = spawnSync(process.execPath, [gate.abs, ...(gate.args ?? [])], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    const stdout = result.stdout ?? '';
    const stderr = result.stderr ?? '';
    // Exit 3 is the gate saying it declined to run, and only when it also says
    // [skip]: a gate that already used exit 3 for a failure keeps failing.
    if (result.status === 3 && /\[skip\]/i.test(stdout + stderr)) {
      arming[gate.name] = { state: 'skipped', reason: 'exit-3' };
      if (!args.json) console.log(`[skip] ${gate.name}: declined to run (exit 3)`);
      continue;
    }
    if (result.status !== 0) {
      failure = { gate, status: result.status || 1, stdout, stderr };
      break;
    }
    arming[gate.name] = classifyGate({ stdout, stderr, status: result.status });
    if (args.verbose) console.log(`[gates] ${gate.name} ok`);
  }

  const after = hash === null ? null : treeHash();
  if (hash !== null && after !== null && after !== hash) {
    if (failure) {
      process.stdout.write(failure.stdout);
      process.stderr.write(failure.stderr);
    }
    if (args.json) {
      console.log(JSON.stringify({
        treeChanged: true,
        before: hash,
        after,
        failedGate: failure?.gate.name ?? null,
      }));
    } else {
      const blamed = failure ? `; ${failure.gate.name} failed on the moving tree` : '';
      console.log(
        `[gates] tree changed during the run (${hash.slice(0, 8)} -> ${after.slice(0, 8)})${blamed}.\n` +
          '        No verdict recorded. Re-run on a settled tree (no editor mid-run,\n' +
          '        one commit per upgrade).',
      );
    }
    return 0;
  }

  if (failure) {
    // Print the failing gate in full: the summary line is for success only.
    process.stdout.write(failure.stdout);
    process.stderr.write(failure.stderr);
    console.error(`[gates] FAILED at ${failure.gate.name} (${failure.gate.script})`);
    return failure.status;
  }

  // A skip is not a pass: it is refused unless the repo allowlisted that gate.
  const skipped = Object.keys(arming).filter((name) => arming[name].state === 'skipped');
  const allowed = allowSkips(args);
  const refused = allowed === null ? [] : skipped.filter((name) => !allowed.includes(name));
  // A skipped gate is not covered: leaving it out of the state means the next
  // unchanged-tree run re-runs the batch instead of trusting a pass it never got.
  const covered = Object.keys(arming).filter((name) => !skipped.includes(name));
  if (refused.length === 0 && hash !== null && after === hash) writeState(hash, covered);
  reportSummary({ arming, hash, started, args });
  if (refused.length > 0) {
    console.error(
      `[x] ${refused.length} gate(s) declined to run and are not allowlisted: ${refused.join(', ')}\n` +
        '    Accept it deliberately with gates.allowSkips in anti-slop.config.json,\n' +
        '    or pass --allow-skips for a one-off run. A skip is not a pass.',
    );
    return 1;
  }
  return 0;
}

function main() {
  const { args } = gateArgs({
    argv: process.argv.slice(2),
    usage:
      'Usage: node run-gates.mjs [--force] [--verbose] [--list] [--json] [--hook] [--staged [--owner <id>]] [--allow-skips]\n' +
      'Runs every blocking gate in one command; skips when the tree is unchanged\n' +
      'since the last passing run. --staged runs exactly the pre-commit set on staged\n' +
      'files (and warns about live session claims, EXPERIMENTAL, never blocking), so a\n' +
      'session can verify what it is about to commit. Scan roots come from\n' +
      'anti-slop.config.json. A tree that changes during the run gets no verdict.',
    spec: { '--force': 'flag', '--verbose': 'flag', '--list': 'flag', '--json': 'flag', '--hook': 'flag', '--staged': 'flag', '--owner': 'string', '--allow-skips': 'flag' },
    defaults: {},
    allowPositionals: false,
  });

  const extras = extraGates();
  if (extras.errors.length > 0) {
    for (const error of extras.errors) console.error(`[x] ${error}`);
    console.error('    gates.extra entries must name a repo-relative script that exists.');
    process.exit(1);
  }
  const allGates = [
    ...GATES.map((gate) => ({ ...gate, abs: path.join(HERE, gate.script) })),
    ...extras.gates,
  ];
  const selected = args.hook ? allGates.filter((gate) => gate.hook !== false) : allGates;

  if (args.staged) {
    process.exit(runStaged(process.cwd(), args.owner || process.env.ANTI_SLOP_OWNER || null));
  }

  if (args.list) {
    if (args.json) {
      // The arming question, without running anything: what is in the batch.
      console.log(JSON.stringify(selected.map((gate) => ({
        name: gate.name, script: gate.script, hook: gate.hook !== false, extra: Boolean(gate.extra),
      }))));
      process.exit(0);
    }
    for (const gate of selected) {
      const source = gate.extra ? 'repo' : 'kit';
      const scope = gate.hook === false ? '\t(full run only)' : '';
      console.log(`${gate.name}\t${gate.script}\t(${source})${scope}`);
    }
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

  process.exit(executeGates(selected, hash, required, args));
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
