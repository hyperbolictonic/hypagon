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
 * `--candidates` is the adoption aid for non-JSX UIs: it lists probable entry
 * points from rendered markup and `<dialog>` elements (see surface-candidates),
 * so a `.ts`/HTML renderer can be tagged instead of reading as "0 surfaces".
 *
 * Zero dependencies. Only runs when executed directly.
 *
 * Usage: node check-surfaces.mjs [--src src] [--list] [--write] [--candidates]
 *        node check-surfaces.mjs --find "add a chat"
 * Config: anti-slop.config.json "surfaces" section (src, reportPath).
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { gateArgs, outputMode } from './cli.mjs';
import { loadConfig } from './config.mjs';
import { baselineGate, validateBaselineArgs } from './baseline.mjs';
import { capRows, printHidden } from './gate-report.mjs';
import { collectSurfaces } from './surface-extract.mjs';
import { rankSurfaces } from './surface-rank.mjs';
import { collectCandidates, printCandidates } from './surface-candidates.mjs';
import { classifyCandidates } from './surface-classify.mjs';
import { printGroups, suggestGroups } from './surface-groups.mjs';
import { loadReuseConfig } from './reuse-decision.mjs';
import { reportArming } from './arming.mjs';
import { checkCatalog, guardEmptyWrite } from './catalog-doc.mjs';

// The parsing and ranking live in their own modules, but downstream scripts
// (and this kit's reuse registry) import them from the gate entry point, so the
// names stay reachable here.
export { collectSurfaces, extractSurfaces } from './surface-extract.mjs';
export { jobTokens, rankSurfaces } from './surface-rank.mjs';

/** The catalog markdown next to the component index, as a string. */
function renderCatalog(surfaces) {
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
  return `${lines.join('\n')}\n`;
}

/** Write the catalog markdown next to the component index. */
function writeCatalog(target, surfaces) {
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, renderCatalog(surfaces), 'utf8');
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
function reportFailures(missing, duplicates, mode = 'full') {
  if (missing.length > 0) {
    console.log(`${missing.length} surface(s) without a declaration:\n`);
    if (mode === 'summary') {
      const { shown, hidden } = capRows(missing, mode);
      for (const entry of shown) console.log(`  ${entry.file}:${entry.line}  ${entry.name}`);
      printHidden(hidden, 'surface(s)');
    } else {
      for (const entry of missing) {
        console.log(`  ${entry.file}:${entry.line}  ${entry.name}`);
      }
    }
    console.log(
      '\n  Add `@surface <capability> - <summary>` to the JSDoc, or `@primitive <reason>`\n' +
      '  for a shared building block. See the reuse-before-create skill.',
    );
  }
  if (duplicates.length > 0) {
    console.log(`\n${duplicates.length} capability collision(s):\n`);
    if (mode === 'summary') {
      const rows = duplicates.map(
        ([first, second]) =>
          `  ${first.capability}: ${first.file}:${first.line}, ${second.file}:${second.line}`,
      );
      const { shown, hidden } = capRows(rows, mode);
      for (const row of shown) console.log(row);
      printHidden(hidden, 'collision(s)');
    } else {
      for (const [first, second] of duplicates) {
        console.log(`  ${first.capability}`);
        console.log(`    ${first.file}:${first.line}  ${first.name}`);
        console.log(`    ${second.file}:${second.line}  ${second.name}`);
      }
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

const USAGE =
  'Usage: node check-surfaces.mjs [--src src] [--list] [--write [--force]] [--check] [--report-only] [--quiet] [--summary] [--no-summary]\n' +
  '       node check-surfaces.mjs [--baseline file] [--update-baseline [--dry-run] [--force]]\n' +
  '       node check-surfaces.mjs --find "add a chat"\n' +
  '       node check-surfaces.mjs --candidates\n' +
  'Config: anti-slop.config.json "surfaces" section (src, reportPath).\n' +
  'Every Dialog/View/Pane/Sheet needs `@surface <capability> - <summary>`, or `@primitive <reason>`.\n' +
  'Any export tagged @surface counts in .tsx/.jsx/.ts/.js/.mjs/.cjs; suffix detection is JSX-only.\n' +
  'One surface per capability: a second entry point for the same job fails.\n' +
  'With a baseline (default anti-slop.baseline.json) the gate fails only on NEW untagged surfaces,\n' +
  'so enabling it on an existing repo does not require tagging everything first.\n' +
  '--find ranks existing surfaces against a job description (offline, lexical).\n' +
  '--candidates (advisory) lists likely entry points from rendered markup and dialogue\n' +
  'elements, for .ts/.js/HTML UIs that have no *Dialog export to detect.\n' +
  '--all includes already-tagged surfaces and primitives (audit them); by default they\n' +
  'are hidden and the count is printed.\n' +
  '--classify adds the model filter for candidates outside the UI import graph\n' +
  '(cached; --refresh ignores the cache and re-asks).\n' +
  '--same-job adds capability proposals, printing the rule that produced each group.';

/** Parse the CLI flags, with the configured scan root as the default. */
function parseArgs(cfg) {
  const { args } = gateArgs({
    argv: process.argv.slice(2),
    usage: USAGE,
    spec: {
      '--src': 'string',
      '--list': 'flag',
      '--write': 'flag',
      '--check': 'flag',
      '--find': 'string',
      '--report-only': 'flag',
      '--quiet': 'flag',
      '--candidates': 'flag',
      '--classify': 'flag',
      '--same-job': 'flag',
      '--all': 'flag',
      '--refresh': 'flag',
      '--baseline': 'string',
      '--update-baseline': 'flag',
  '--dry-run': 'flag',
  '--force': 'flag',
      '--summary': 'flag',
      '--no-summary': 'flag',
    },
    defaults: { src: cfg.src ?? 'src' },
  });
  validateBaselineArgs(args);
  return args;
}

/** `--list`: one tab-separated row per declared surface, plus what is missing. */
function reportList(surfaces, missing, scanned) {
  for (const entry of [...surfaces].sort((a, b) => a.capability.localeCompare(b.capability))) {
    console.log(`${entry.capability}\t${entry.name}\t${entry.summary}`);
  }
  if (surfaces.length === 0) {
    console.log(
      `(no declared surfaces in ${scanned} file(s); tag exports with @surface <capability> - <summary>, ` +
        'or use @primitive for shared blocks.)',
    );
  }
  if (missing.length > 0) {
    console.log(`(${missing.length} surface(s) still need a declaration.)`);
  }
}

/** A green run over zero surfaces is only trustworthy for a JSX repo. */
function reportNoSurfaces(scanned, quiet = false) {
  reportArming({ state: 'inert', reason: 'no-surfaces', scanned });
  console.log(`[ok] 0 surface(s) found in ${scanned} file(s).`);
  // The JSX-only explanation is useful once, not on every hook run.
  if (!quiet) {
    console.log(
      '[inert] no .tsx/.jsx component names matched a surface suffix. If this repo builds\n' +
        '    UI from .ts files or HTML strings, tag each entry point with\n' +
        '    `@surface <capability> - <summary>`; suffix detection is JSX-only.\n' +
        '    Run with --candidates to list likely entry points from the code itself.',
    );
  }
}

/** `--candidates`: list probable entry points, minus the ones already declared.
 * `--all` audits the tagged ones too; `--classify` filters non-UI rows;
 * `--same-job` adds capability proposals. */
async function reportCandidates(surfaces, primitives, srcAbs, options) {
  const { candidates, scanned } = collectCandidates(srcAbs);
  const declared = new Set([...surfaces, ...primitives].map((entry) => `${entry.file}:${entry.name}`));
  const isTagged = (entry) => declared.has(`${entry.file}:${entry.name}`);
  const tagged = candidates.filter(isTagged);
  const visible = candidates.filter((entry) => !isTagged(entry));
  const shown = options.all ? candidates : visible;
  const files = new Set(shown.map((entry) => entry.file)).size;
  const heading = options.all
    ? `Surface candidates: all ${shown.length} row(s) across ${files} file(s) in ${scanned} scanned (tagged included).\n` +
      'Advisory: the gate reads only @surface/@primitive tags.\n'
    : `Surface candidates: ${shown.length} row(s) across ${files} file(s) in ${scanned} scanned; ` +
      `${tagged.length} tagged surface(s)/primitive(s) hidden (--all audits them).\n` +
      'Advisory: the gate reads only @surface/@primitive tags.\n';
  const cfg = loadReuseConfig();
  let output = shown;
  let note;
  if (options.classify) {
    const result = await classifyCandidates(shown, { srcAbs, cfg, refresh: options.refresh });
    output = result.candidates;
    note = result.note;
  }
  printCandidates(output, scanned, note, heading);
  if (options.groups) {
    if (!options.all) {
      console.log('(--same-job sees the remaining candidates only; --all includes the tagged surfaces)');
    }
    printGroups(await suggestGroups(output, { srcAbs, cfg }));
  }
}

/** `--check` / `--write`: verify or regenerate the catalog. Returns an exit code,
 * or null when neither flag is set. `--write` refuses to blank a non-empty
 * catalog from an inert scan unless `--force` is passed. */
function catalogMode(args, cfg, surfaces, scanned) {
  const target = cfg.reportPath ?? 'docs/SURFACES.md';
  if (args.check) {
    reportArming({ state: 'armed', scanned });
    return checkCatalog({
      target: path.resolve(target),
      label: target,
      expected: renderCatalog(surfaces),
      rows: surfaces.length,
      unit: 'surface',
      srcLabel: args.src,
      run: 'node scripts/anti-slop/check-surfaces.mjs',
    });
  }
  if (!args.write) return null;
  const refuse = guardEmptyWrite({
    target: path.resolve(target),
    rows: surfaces.length,
    force: Boolean(args.force),
    label: target,
    unit: 'surface',
    srcLabel: args.src,
  });
  if (refuse) return 1;
  writeCatalog(path.resolve(target), surfaces);
  console.log(`Wrote ${target} (${surfaces.length} surface(s)).`);
  return 0;
}

async function main() {
  const config = loadConfig();
  const cfg = config.surfaces ?? {};
  const args = parseArgs(cfg);
  // `--summary` changes rendering only: same scan, same exit code, same arming.
  const mode = outputMode(args, config);

  const srcAbs = path.resolve(args.src);
  if (!existsSync(srcAbs)) {
    reportArming({ state: 'inert', reason: 'no-sources', scanned: 0 });
    console.log(`[inert] no sources under ${args.src} - the surface gate cannot fail here.`);
    process.exit(0);
  }

  const { surfaces, primitives, missing, scanned } = collectSurfaces(srcAbs);

  if (args.find) {
    emitFind(surfaces, missing, args.find);
    process.exit(0);
  }
  if (args.list) {
    reportList(surfaces, missing, scanned);
    process.exit(0);
  }
  if (args.candidates || args.classify || args.sameJob || args.all) {
    await reportCandidates(surfaces, primitives, srcAbs, {
      classify: args.classify,
      groups: args.sameJob,
      all: args.all,
      refresh: args.refresh,
    });
    process.exit(0);
  }
  const docExit = catalogMode(args, cfg, surfaces, scanned);
  if (docExit !== null) process.exit(docExit);

  // A collision is a design error in a surface that is already declared. It is
  // never accepted by a baseline: baselines grandfather missing declarations,
  // not two entry points doing the same job.
  const duplicates = findCollisions(surfaces);
  if (duplicates.length > 0) {
    reportArming({ state: 'armed', scanned });
    reportFailures([], duplicates, mode);
    process.exit(args.reportOnly ? 0 : 1);
  }

  if (surfaces.length === 0 && missing.length === 0) {
    reportNoSurfaces(scanned, Boolean(args.quiet));
    process.exit(0);
  }
  reportArming({ state: 'armed', scanned });
  if (missing.length === 0) {
    console.log(`[ok] ${surfaces.length} surface(s), one per capability, all declared.`);
    process.exit(0);
  }

  const decision = ratchet(missing, args);
  if (decision !== null) process.exit(decision);

  reportFailures(missing, [], mode);
  process.exit(args.reportOnly ? 0 : 1);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) await main();
