#!/usr/bin/env node
/**
 * measure-context.mjs
 *
 * What the kit costs in context before the first user message: the instruction
 * files the harness always loads, plus the name+description surfaces of skills,
 * commands and agents. Bodies are excluded on purpose — they load only when
 * invoked, which is the whole point of the skill format.
 *
 * Advisory, not a gate: prints a table and exits 0. `--max-tokens N` turns it
 * into a budget check for CI. Zero dependencies, offline, deterministic.
 *
 * Tokens are estimated as chars / 4, which is within ~10-15% of a real tokenizer
 * for prose. The estimate is for comparing versions of the kit, not for billing.
 *
 * Usage: node scripts/anti-slop/measure-context.mjs [--json] [--max-tokens N] [--root dir]
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { gateArgs } from './cli.mjs';
import { DIGEST_INSTRUCTION, isContextMode, MARKER_REL, readContextMode } from './context-mode.mjs';
import { contextDrift, formatDrift, parseContextBlock } from './context-baseline.mjs';

/** Token estimate for prose: chars / 4, rounded up. */
export function estimateTokens(text) {
  return Math.ceil(text.length / 4);
}

/** Frontmatter fields the harness shows: name and description, nothing else. */
export function parseFrontmatter(text) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!block) return {};
  const fields = {};
  for (const line of block[1].split(/\r?\n/)) {
    const kv = /^([a-zA-Z_-]+):\s*(.*)$/.exec(line);
    if (kv) fields[kv[1]] = kv[2].trim();
  }
  return fields;
}

/**
 * Instruction files the harness loads: opencode.json's list plus AGENTS.md.
 * Lean mode measures what a lean install actually loads, so the digest entry is
 * excluded even when this repo still has it registered — the number has to match
 * the mode being compared, not the file on disk.
 */
function instructionFiles(root, mode = 'standard') {
  const files = [];
  const configFile = path.join(root, 'opencode.json');
  if (existsSync(configFile)) {
    try {
      const config = JSON.parse(readFileSync(configFile, 'utf8').replace(/^\uFEFF/, ''));
      for (const entry of config.instructions ?? []) {
        if (typeof entry === 'string') files.push(entry);
      }
    } catch {
      // An unparsable config is the harness's problem to report, not this tool's.
    }
  }
  // AGENTS.md is auto-discovered, so it costs context even when not listed.
  files.push('AGENTS.md');
  // Standard mode is what a standard install loads, even when this repo is the
  // lean one: otherwise `--compare` on a lean repo compares lean with itself.
  if (mode !== 'lean') files.push(DIGEST_INSTRUCTION);
  const seen = new Set();
  return files
    .map((file) => file.replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter((file) => {
      if (seen.has(file)) return false;
      seen.add(file);
      if (mode === 'lean' && file === DIGEST_INSTRUCTION) return false;
      return existsSync(path.join(root, file));
    });
}

/** `{ dir, group, suffix }` pairs whose frontmatter the harness surfaces. */
const SURFACE_SOURCES = [
  { dir: '.opencode/skills', group: 'skills', suffix: 'SKILL.md' },
  { dir: '.opencode/commands', group: 'commands', suffix: null },
  { dir: '.opencode/agents', group: 'agents', suffix: null },
];

/** Name+description rows for skills, commands and agents under `root`. */
function surfaceEntries(root) {
  const rows = [];
  for (const source of SURFACE_SOURCES) {
    const dir = path.join(root, source.dir);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (source.suffix && !entry.isDirectory()) continue;
      if (!source.suffix && !entry.isFile()) continue;
      if (!source.suffix && !entry.name.endsWith('.md')) continue;
      const file = source.suffix
        ? path.join(dir, entry.name, source.suffix)
        : path.join(dir, entry.name);
      if (!existsSync(file)) continue;
      const fields = parseFrontmatter(readFileSync(file, 'utf8'));
      const id = source.suffix ? entry.name : entry.name.replace(/\.md$/, '');
      const shown = `${id}: ${fields.description ?? ''}`;
      rows.push({ group: source.group, label: id, chars: shown.length, tokens: estimateTokens(shown) });
    }
  }
  return rows;
}

/**
 * Everything the harness loads by default, grouped and totalled.
 * Deterministic: instruction files in config order, then AGENTS.md, then
 * surfaces by directory and name.
 */
export function collectContext(root = process.cwd(), mode = 'standard') {
  const entries = [];
  for (const file of instructionFiles(root, mode)) {
    // Normalise line endings: chars is the unit, and a CRLF checkout would
    // otherwise measure differently from an LF one (Windows vs CI), making a
    // committed baseline impossible to match on both.
    const text = readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
    entries.push({ group: 'instructions', label: file, chars: text.length, tokens: estimateTokens(text) });
  }
  entries.push(...surfaceEntries(root));

  const groups = {};
  for (const entry of entries) {
    const found = groups[entry.group] ?? { chars: 0, tokens: 0, count: 0 };
    found.chars += entry.chars;
    found.tokens += entry.tokens;
    found.count += 1;
    groups[entry.group] = found;
  }
  const total = ['instructions', 'skills', 'commands', 'agents'].reduce(
    (sum, group) => sum + (groups[group]?.tokens ?? 0),
    0,
  );
  return { root: path.resolve(root), mode, entries, groups, total };
}

const BLOCK_START = '<!-- context:begin';
const BLOCK_END = 'context:end -->';
const GROUP_ORDER = ['instructions', 'skills', 'commands', 'agents'];

/** The generated markdown block, markers included. */
export function renderBlock(report) {
  const rows = GROUP_ORDER.map(
    (group) => `| ${group} | ${report.groups[group]?.tokens ?? 0} | ${report.groups[group]?.count ?? 0} |`,
  );
  return [
    `${BLOCK_START} (generated by \`npm run context:write\`; do not edit by hand) -->`,
    '| Group | ≈ tokens | Entries |',
    '|---|---:|---:|',
    ...rows,
    `| **total** | **${report.total}** | |`,
    BLOCK_END,
  ].join('\n');
}

/** The block currently in `file`, or null when the markers are absent.
 * Line endings are normalised for comparison: the same block checked out as
 * LF (CI) and CRLF (Windows) must be judged equal. */
function blockIn(file) {
  const raw = readFileSync(file, 'utf8');
  const crlf = raw.includes('\r\n');
  const text = crlf ? raw.replace(/\r\n/g, '\n') : raw;
  const start = text.indexOf(BLOCK_START);
  const end = text.indexOf(BLOCK_END);
  if (start === -1 || end === -1 || end < start) return null;
  return {
    crlf,
    text,
    start,
    end: end + BLOCK_END.length,
    block: text.slice(start, end + BLOCK_END.length),
  };
}

/** Rewrite the generated block in `file`, leaving the prose around it alone. */
export function writeContextBlock(file, report) {
  const found = blockIn(file);
  if (!found) throw new Error(`${file} has no context:begin … context:end block to update`);
  const next = `${found.text.slice(0, found.start)}${renderBlock(report)}${found.text.slice(found.end)}`;
  writeFileSync(file, found.crlf ? next.replace(/\n/g, '\r\n') : next);
  return next !== found.text;
}

/** True when the block in `file` already matches `report` (the CI check). */
export function blockMatches(file, report) {
  const found = blockIn(file);
  if (!found) throw new Error(`${file} has no context:begin … context:end block to update`);
  return found.block === renderBlock(report);
}


/** The report as text lines; `--json` callers use collectContext directly. */
function formatReport({ entries, groups, total, mode = 'standard' }) {
  const lines = [`Always-on context — ${mode} mode (chars/4 estimate)`, ''];
  for (const entry of entries) {
    lines.push(`  ${entry.group.padEnd(12)} ${String(entry.tokens).padStart(5)} tok  ${entry.label}`);
  }
  lines.push('');
  for (const group of ['instructions', 'skills', 'commands', 'agents']) {
    const found = groups[group];
    if (!found) continue;
    lines.push(`  ${group.padEnd(12)} ${String(found.tokens).padStart(5)} tok  (${found.count})`);
  }
  lines.push(`  ${'total'.padEnd(12)} ${String(total).padStart(5)} tok`);
  lines.push('');
  lines.push('  Bodies are not counted: skill/command/agent text loads only when invoked.');
  return lines.join('\n');
}

/**
 * Whether `opencode.json` registers the digest, or `null` when there is no
 * readable config. The null matters: a repo without the file has not contradicted
 * anything, and guessing there would be the same false positive as #88/#89.
 */
function digestRegistered(root) {
  const file = path.join(root, 'opencode.json');
  if (!existsSync(file)) return null;
  try {
    const config = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const entries = Array.isArray(config.instructions) ? config.instructions : [];
    return entries.some(
      (entry) =>
        typeof entry === 'string' &&
        entry.replace(/\\/g, '/').replace(/^\.\//, '') === DIGEST_INSTRUCTION,
    );
  } catch {
    return null;
  }
}

/**
 * Print both modes and return the exit code.
 *
 * Lean owns exactly one lever: it stops loading the digest. Everything else in
 * the always-on set — the repo's own AGENTS.md, and the skill/command/agent
 * metadata — is a floor the installer never changes. So the half-the-default
 * target is only meaningful where it is reachable: a repo whose floor is already
 * above half can never get there, and failing it forever trains people to ignore
 * the check (#89). The check fails when what is recorded and what is loaded
 * disagree, or when the target is reachable and missed.
 */
function compareModes(root) {
  const standard = collectContext(root, 'standard');
  const lean = collectContext(root, 'lean');
  const ratio = standard.total === 0 ? 0 : lean.total / standard.total;
  const digestTokens = standard.entries.find(
    (entry) => entry.label === DIGEST_INSTRUCTION,
  )?.tokens ?? 0;
  const floor = standard.total - digestTokens;
  const target = Math.floor(standard.total / 2);

  console.log(`standard  ${String(standard.total).padStart(5)} tok`);
  console.log(`lean      ${String(lean.total).padStart(5)} tok  (${Math.round(ratio * 100)}% of standard)`);
  console.log(
    `digest    ${String(digestTokens).padStart(5)} tok  (the only part lean removes; ` +
      `floor ${floor} tok = AGENTS.md + metadata)`,
  );

  // The invariant that can actually fail. `collectContext` filters by the mode it
  // is asked for, so comparing the two totals can never notice a mode that was
  // flipped by hand: lean recorded, digest still registered, or the reverse.
  if (existsSync(path.join(root, MARKER_REL))) {
    const recorded = readContextMode(root);
    const registered = digestRegistered(root);
    if (registered !== null && registered !== (recorded === 'standard')) {
      console.error(
        `[x] mode drift: kit-version.json records "${recorded}", but opencode.json ` +
          `${registered ? 'still registers' : 'does not register'} ${DIGEST_INSTRUCTION}.\n` +
          `    A ${recorded} install ${recorded === 'standard' ? 'registers' : 'does not register'} it.\n` +
          '    Fix: re-install in the recorded mode, or record the mode you actually run\n' +
          '    (--context on install; the marker is scripts/anti-slop/kit-version.json).',
      );
      return 1;
    }
  }
  if (ratio <= 0.5) {
    console.log('[ok] lean is at or under half the default always-on context.');
    return 0;
  }
  if (!existsSync(path.join(root, MARKER_REL))) {
    console.log(
      '[note] no kit marker: lean cannot be installed here (this is the kit source, or an\n' +
        '      un-installed repo), so the half-the-default target does not apply.',
    );
    return 0;
  }
  if (floor > target) {
    console.log(
      `[note] target unreachable here: lean can remove ${digestTokens} tok and no more,\n` +
        `      leaving a ${floor} tok floor above the ${target} tok half-target. That floor is\n` +
        '      this repo\'s own AGENTS.md and metadata, which the installer does not change.',
    );
    return 0;
  }
  console.error('[x] lean is over half the default always-on context.');
  return 1;
}

/**
 * `--check`: fail when the recorded block disagrees, naming what moved. A bare
 * "stale" sends the reader hunting for a change they may not have made; a group
 * delta says whether to look at AGENTS.md or at a skill description.
 */
function checkContextBaseline(file, report, label = file) {
  if (blockMatches(file, report)) {
    console.log(`[ok] ${label} matches (${report.total} tokens).`);
    return 0;
  }
  const found = blockIn(file);
  const drift = contextDrift(found ? parseContextBlock(found.block) : null, report);
  console.error(
    `[x] ${label} is stale: its context baseline does not match this tree.\n` +
      (drift.length ? `${formatDrift(drift)}\n` : '') +
      '    Run `npm run context:write` and commit the result.',
  );
  return 1;
}

function main() {
  const { args } = gateArgs({
    argv: process.argv.slice(2),
    usage:
      'Usage: node measure-context.mjs [--json] [--max-tokens N] [--root dir] [--context standard|lean]\n' +
      '       node measure-context.mjs --compare  (both modes; fails on mode drift, or a reachable target missed)\n' +
      '       node measure-context.mjs --write docs/CONTEXT.md  (refresh the baseline block)\n' +
      '       node measure-context.mjs --check docs/CONTEXT.md  (CI: a stale block fails)\n' +
      'Measures the always-on context: instruction files plus skill/command/agent\n' +
      'name+description surfaces. Advisory; --max-tokens makes it a budget check.\n' +
      '--compare is the #45 acceptance check: it reports the digest saving and the floor,\n' +
      'fails when the recorded mode and opencode.json disagree, and otherwise only where\n' +
      'the half-target is reachable and missed.',
    spec: {
      '--json': 'flag',
      '--max-tokens': 'number',
      '--root': 'string',
      '--write': 'string',
      '--check': 'string',
      '--context': 'string',
      '--compare': 'flag',
    },
    defaults: { root: process.cwd(), json: false },
  });

  const mode = args.context ?? 'standard';
  if (!isContextMode(mode)) {
    console.error(`--context must be one of: standard, lean`);
    process.exit(1);
  }

  if (args.compare) process.exit(compareModes(args.root));

  const report = collectContext(args.root, mode);

  if (args.write) {
    const changed = writeContextBlock(path.resolve(args.write), report);
    console.log(changed ? `[ok] updated ${args.write}` : `[ok] ${args.write} already current`);
    process.exit(0);
  }
  if (args.check) {
    process.exit(checkContextBaseline(path.resolve(args.check), report, args.check));
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report));
  }

  if (args.maxTokens !== undefined && report.total > args.maxTokens) {
    console.error(
      `\n[x] Always-on context is ${report.total} tokens, over the --max-tokens budget of ${args.maxTokens}.`,
    );
    process.exit(1);
  }
  process.exit(0);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
