#!/usr/bin/env node
/**
 * check-surfaces.mjs
 *
 * Product-surface gate. Every dialog, view, pane and sheet is a user-facing
 * entry point, and two of them doing the same job is invisible to the other
 * gates: each file is small, the markup differs, and no token window repeats.
 * That is how "New session" and "New chat" can both exist while every other
 * gate stays green.
 *
 * Each surface declares `@surface <capability> - <summary>` in its JSDoc, where
 * the capability is a dotted slug such as `conversation.start`. A capability
 * owns exactly one surface, so a second entry point for the same job fails until
 * one of them is folded into the other. Shared building blocks (a confirm
 * dialog, a layout shell) declare `@primitive <reason>` instead.
 *
 * `--find "<job>"` ranks the catalog against a plain-language description, so
 * "does this already exist?" is one command instead of a grep with guessed
 * words. It is lexical and offline; a semantic pass can sit on top later.
 *
 * Zero dependencies. Only runs when executed directly.
 *
 * Usage: node check-surfaces.mjs [--src src] [--list] [--write]
 *        node check-surfaces.mjs --find "add a chat"
 * Config: anti-slop.config.json "surfaces" section (src, reportPath).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { walk } from './lib.mjs';
import { gateArgs } from './cli.mjs';
import { loadConfig } from './config.mjs';
import { baselineGate } from './baseline.mjs';

/** Exports that count as a surface. */
const SURFACE_SUFFIX = /(Dialog|View|Pane|Sheet)$/;
/** Declaration heads that can export a component. Kept line-based on purpose:
 * both forms start on one line, and a multi-line signature is still the same
 * declaration start when formatted normally. */
const DECL_RES = [
  /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class)\s+([A-Z]\w*)/,
  /^\s*export\s+const\s+([A-Z]\w*)\s*(?::[^=]+)?=/,
];
/** Extensions a surface can live in. .jsx matters: a JS React repo must not
 * read as "0 surfaces, all declared" while dialogs go unchecked. */
const SURFACE_EXT = ['.tsx', '.jsx'];
const SURFACE_RE = /@surface\s+([a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+)\s+-\s+(\S.*)/;
const PRIMITIVE_RE = /@primitive\s+(\S.*)/;

/** Strip a trailing comment terminator from a tag captured on a one-line JSDoc. */
function tagText(value) {
  return value?.replace(/\s*\*\/\s*$/, '').trim();
}

/** The JSDoc block directly above a declaration, if any. */
function docAbove(lines, index) {
  let cursor = index - 1;
  while (cursor >= 0 && lines[cursor].trim() === '') cursor -= 1;
  if (cursor < 0 || !lines[cursor].trim().endsWith('*/')) return '';
  const block = [];
  while (cursor >= 0) {
    block.unshift(lines[cursor]);
    if (lines[cursor].trim().startsWith('/**')) break;
    cursor -= 1;
  }
  return block.join('\n');
}

/** Every surface declaration in one file. */
export function extractSurfaces(source) {
  const lines = source.split(/\r?\n/);
  const found = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = DECL_RES.map((re) => re.exec(lines[index])).find(Boolean);
    if (!match) continue;
    const name = match[1];
    if (!SURFACE_SUFFIX.test(name)) continue;
    const doc = docAbove(lines, index);
    const surface = doc.match(SURFACE_RE);
    const primitive = doc.match(PRIMITIVE_RE);
    found.push({
      name,
      line: index + 1,
      capability: surface?.[1],
      summary: tagText(surface?.[2]),
      primitive: tagText(primitive?.[1]),
      hasDoc: Boolean(doc),
    });
  }
  return found;
}

/** Words too common to signal a capability. */
const STOPWORDS = new Set([
  'a', 'an', 'and', 'the', 'to', 'for', 'of', 'in', 'on', 'with', 'my', 'me', 'i',
  'is', 'it', 'be', 'that', 'this', 'can', 'should', 'would', 'add', 'new', 'create',
  'make', 'build', 'some', 'something', 'page', 'view', 'screen', 'dialog',
]);

/** Lowercase word tokens, minus stopwords. */
export function jobTokens(text) {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1 && !STOPWORDS.has(word));
}

/** Loose phrase form of a job description, for an exact-substring bonus. */
function jobPhrase(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Crude stemming: exact substring, or a shared prefix of 5+ characters. */
function matchesToken(text, token) {
  if (text.includes(token)) return true;
  if (token.length < 5) return false;
  for (const word of text.split(/[^a-z0-9]+/)) {
    if (word.length >= 5 && word.slice(0, 5) === token.slice(0, 5)) return true;
  }
  return false;
}

/**
 * Rank declared surfaces against a plain-language job description.
 *
 * This is the offline half of "does this already exist?": token overlap over the
 * capability, surface name, and summary, with rare tokens weighted above common
 * ones (so "agents" cannot outvote "chat" just because it appears everywhere).
 * It is deliberately simple and explainable: it ranks candidates for a human or
 * agent to inspect, and never claims a calibrated probability.
 */
export function rankSurfaces(surfaces, job) {
  const tokens = jobTokens(job);
  const phrase = jobPhrase(job);
  if (tokens.length === 0) return [];

  const docs = surfaces.map((entry) => ({
    entry,
    capability: entry.capability.replace(/\./g, ' '),
    name: entry.name.toLowerCase(),
    summary: entry.summary.toLowerCase(),
  }));

  // Rarity weight: a token in every surface says little; a token in one says a lot.
  const weights = new Map();
  for (const token of tokens) {
    const df = docs.filter(
      (doc) =>
        matchesToken(doc.capability, token) ||
        matchesToken(doc.name, token) ||
        matchesToken(doc.summary, token),
    ).length;
    weights.set(token, 1 / Math.max(df, 1));
  }
  const maxScore = tokens.reduce((sum, token) => sum + weights.get(token) * 3, 0);
  const maxCoverage = tokens.reduce((sum, token) => sum + weights.get(token), 0);

  return docs
    .map((doc) => {
      let score = 0;
      let covered = 0;
      for (const token of tokens) {
        const weight = weights.get(token);
        const inCapability = matchesToken(doc.capability, token);
        const inName = matchesToken(doc.name, token);
        const inSummary = matchesToken(doc.summary, token);
        if (inCapability) score += weight * 3;
        else if (inName) score += weight * 2;
        else if (inSummary) score += weight;
        if (inCapability || inName || inSummary) covered += weight;
      }
      const haystack = `${doc.capability} ${doc.name} ${doc.summary}`;
      const phraseBonus = phrase.length > 3 && haystack.includes(phrase) ? maxScore * 0.1 : 0;
      return {
        ...doc.entry,
        score: (score + phraseBonus) / maxScore,
        coverage: Math.min(covered / maxCoverage, 1),
      };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
}

/** Write the catalog markdown next to the component index. */
function writeCatalog(target, surfaces) {
  const lines = [
    '# Surfaces',
    '',
    '<!-- generated: node scripts/anti-slop/check-surfaces.mjs --write -->',
    '',
    'One row per user-facing entry point. A capability owns exactly one surface.',
    '',
    '| Capability | Surface | What it does |',
    '|---|---|---|',
    ...surfaces
      .sort((a, b) => a.capability.localeCompare(b.capability))
      .map(
        (entry) =>
          `| \`${entry.capability}\` | \`${entry.name}\` | ${entry.summary.replace(/\|/g, '\\|')} |`,
      ),
    '',
    'Find one before building one: `node scripts/anti-slop/check-surfaces.mjs --find "<job>"`.',
    '',
  ];
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, `${lines.join('\n')}\n`, 'utf8');
}

/**
 * Every declared surface, primitive and undeclared surface under `srcAbs`.
 * Exported so the digest footer counts exactly the set the gate enforces -
 * a second walk with its own extension list would drift.
 */
export function collectSurfaces(srcAbs) {
  const files = walk(srcAbs, srcAbs, { extensions: SURFACE_EXT });
  const surfaces = [];
  const primitives = [];
  const missing = [];
  for (const file of files) {
    for (const entry of extractSurfaces(readFileSync(file.full, 'utf8'))) {
      const record = { ...entry, file: file.rel };
      if (entry.primitive) {
        primitives.push(record);
        continue;
      }
      if (!entry.capability || !entry.summary) {
        missing.push(record);
        continue;
      }
      surfaces.push(record);
    }
  }
  return { surfaces, primitives, missing };
}

/** Print the ranked catalog for a job description. */
function emitFind(surfaces, missing, job) {
  const ranked = rankSurfaces(surfaces, job).slice(0, 5);
  if (ranked.length === 0) {
    console.log(`No existing surface matches "${job}".`);
    console.log(
      'That is the signal the job is genuinely new: name the surface you will add and\n' +
      'why no catalogued capability already covers it.',
    );
    return;
  }
  console.log(`Closest existing surfaces for "${job}":\n`);
  for (const entry of ranked) {
    console.log(
      `  ${(entry.coverage * 100).toFixed(0).padStart(3)}% of the job  ${entry.capability}`,
    );
    console.log(`        ${entry.name} - ${entry.summary}`);
    console.log(`        ${entry.file}:${entry.line}`);
  }
  console.log('\nReuse or extend the top match before creating a new surface.');
  if (missing.length > 0) {
    console.log(`(${missing.length} surface(s) are untagged and were not ranked.)`);
  }
}

/** Capability -> first surface that claimed it. */
function findCollisions(surfaces) {
  const seen = new Map();
  const duplicates = [];
  for (const entry of surfaces) {
    if (seen.has(entry.capability)) duplicates.push([seen.get(entry.capability), entry]);
    else seen.set(entry.capability, entry);
  }
  return duplicates;
}

/** Print both classes of failure with the fix each one needs. */
function reportFailures(missing, duplicates) {
  if (missing.length > 0) {
    console.log(`${missing.length} surface(s) without a declaration:\n`);
    for (const entry of missing) {
      console.log(`  ${entry.file}:${entry.line}  ${entry.name}`);
    }
    console.log(
      '\n  Add `@surface <capability> - <summary>` to the JSDoc, or `@primitive <reason>`\n' +
      '  for a shared building block. See the reuse-before-create skill.',
    );
  }
  if (duplicates.length > 0) {
    console.log(`\n${duplicates.length} capability collision(s):\n`);
    for (const [first, second] of duplicates) {
      console.log(`  ${first.capability}`);
      console.log(`    ${first.file}:${first.line}  ${first.name}`);
      console.log(`    ${second.file}:${second.line}  ${second.name}`);
    }
    console.log(
      '\n  Two surfaces do the same job. Fold one into the other, or give them\n' +
      '  different capabilities if they genuinely differ. Do not rename to dodge this.',
    );
  }
}

/** Per-file count of untagged surfaces, the shape the ratchet compares. */
function missingByFile(missing) {
  const counts = {};
  for (const entry of missing) counts[entry.file] = (counts[entry.file] ?? 0) + 1;
  return counts;
}

/** Grandfather legacy untagged surfaces; a collision is never baselined. */
function ratchet(missing, args) {
  const decision = baselineGate({
    args,
    section: 'surfaces',
    current: missingByFile(missing),
    unit: 'untagged surface(s)',
    fixLine:
      'Fix: add `@surface <capability> - <summary>`, or `@primitive <reason>` for a shared block.',
  });
  if (decision === 'ok') return 0;
  if (decision === 'fail') return args.reportOnly ? 0 : 1;
  return null;
}

function main() {
  const cfg = loadConfig().surfaces ?? {};
  const { args } = gateArgs({
    argv: process.argv.slice(2),
    usage:
      'Usage: node check-surfaces.mjs [--src src] [--list] [--write] [--report-only]\n' +
      '       node check-surfaces.mjs [--baseline file] [--update-baseline]\n' +
      '       node check-surfaces.mjs --find "add a chat"\n' +
      'Config: anti-slop.config.json "surfaces" section (src, reportPath).\n' +
      'Every Dialog/View/Pane/Sheet needs `@surface <capability> - <summary>`, or `@primitive <reason>`.\n' +
      'One surface per capability: a second entry point for the same job fails.\n' +
      'With a baseline (default anti-slop.baseline.json) the gate fails only on NEW untagged surfaces,\n' +
      'so enabling it on an existing repo does not require tagging everything first.\n' +
      '--find ranks existing surfaces against a job description (offline, lexical).',
    spec: {
      '--src': 'string',
      '--list': 'flag',
      '--write': 'flag',
      '--find': 'string',
      '--report-only': 'flag',
      '--baseline': 'string',
      '--update-baseline': 'flag',
    },
    defaults: { src: cfg.src ?? 'src' },
  });

  const srcAbs = path.resolve(args.src);
  if (!existsSync(srcAbs)) {
    console.log(`[ok] No sources under ${args.src} - the surface gate is INERT.`);
    process.exit(0);
  }

  const { surfaces, missing } = collectSurfaces(srcAbs);

  if (args.find) {
    emitFind(surfaces, missing, args.find);
    process.exit(0);
  }

  if (args.list) {
    for (const entry of [...surfaces].sort((a, b) => a.capability.localeCompare(b.capability))) {
      console.log(`${entry.capability}\t${entry.name}\t${entry.summary}`);
    }
    if (missing.length > 0) {
      console.log(`(${missing.length} surface(s) still need a declaration.)`);
    }
    process.exit(0);
  }

  if (args.write) {
    const target = cfg.reportPath ?? 'docs/SURFACES.md';
    writeCatalog(path.resolve(target), surfaces);
    console.log(`Wrote ${target} (${surfaces.length} surface(s)).`);
    process.exit(0);
  }

  // A collision is a design error in a surface that is already declared. It is
  // never accepted by a baseline: baselines grandfather missing declarations,
  // not two entry points doing the same job.
  const duplicates = findCollisions(surfaces);
  if (duplicates.length > 0) {
    reportFailures([], duplicates);
    process.exit(args.reportOnly ? 0 : 1);
  }

  if (missing.length === 0) {
    console.log(`[ok] ${surfaces.length} surface(s), one per capability, all declared.`);
    process.exit(0);
  }

  const decision = ratchet(missing, args);
  if (decision !== null) process.exit(decision);

  reportFailures(missing, []);
  process.exit(args.reportOnly ? 0 : 1);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
