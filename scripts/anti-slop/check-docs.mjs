#!/usr/bin/env node
/**
 * check-docs.mjs
 *
 * Documentation gate for shared exports. Fails (exit 1) when exported
 * declarations in the checked files lack a one-line `/** When to use ... *\/`
 * JSDoc above them. Keeps docs/COMPONENT_INDEX.md (generated from the same
 * JSDoc) a maintained, trustworthy inventory instead of a stale artifact.
 *
 * Zero dependencies.
 *
 * Usage:
 *   node scripts/anti-slop/check-docs.mjs [paths...] [--src src] [--report-only]
 *
 * With no path arguments it scans --src (default `src`). With path arguments
 * it checks exactly those files — used by git hooks to check only staged
 * files, so legacy undocumented code never blocks commits.
 */

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { extractExports } from './lib.mjs';
import { gateArgs, collectPathFiles, resolveScanTarget, applyIgnorePaths, toScanRelative, outputMode } from './cli.mjs';
import { loadConfig, scanExtensions } from './config.mjs';
import { baselineGate, validateBaselineArgs } from './baseline.mjs';
import { reportArming } from './arming.mjs';
import { capRows, printHidden } from './gate-report.mjs';

// Defaults < anti-slop.config.json < CLI flags.
const config = loadConfig();
const cfgDocs = config.docs ?? {};
const { args, positionals } = gateArgs({
  argv: process.argv.slice(2),
  usage: 'Usage: node check-docs.mjs [paths...] [--src src] [--report-only] [--baseline file] [--update-baseline [--dry-run] [--force]] [--summary] [--no-summary]\n' +
         'Config: anti-slop.config.json "docs" section (src, ignorePaths, ignoreExports).\n' +
         'With path arguments, checks exactly those files (git-hook staged mode).\n' +
         'With a baseline file (default anti-slop.baseline.json) the gate fails only on NEW undocumented exports.',
  spec: { '--src': 'string', '--report-only': 'flag', '--baseline': 'string', '--update-baseline': 'flag', '--dry-run': 'flag', '--force': 'flag', '--summary': 'flag', '--no-summary': 'flag' },
  defaults: { src: cfgDocs.src ?? 'src' },
  allowPositionals: true,
});
validateBaselineArgs(args);
// `--summary` changes rendering only: the scan, the exit code and the arming
// line are identical in both modes. A summary hides rows, never a failure.
const mode = outputMode(args, config);

// Framework-owned exports that are configuration, not shared surface.
// Defaulted on when a Next.js config is present (segment config exports).
const NEXTJS_EXPORTS = [
  'metadata', 'generateMetadata', 'viewport', 'generateViewport', 'dynamic',
  'revalidate', 'runtime', 'dynamicParams', 'fetchCache', 'maxDuration',
  'preferredRegion', 'generateStaticParams', 'generateImageMetadata',
];
const hasNextConfig = existsSync(path.join(process.cwd(), 'next.config.js')) ||
  existsSync(path.join(process.cwd(), 'next.config.mjs')) ||
  existsSync(path.join(process.cwd(), 'next.config.ts'));
const ignoreExports = Array.isArray(cfgDocs.ignoreExports)
  ? cfgDocs.ignoreExports
  : (hasNextConfig ? NEXTJS_EXPORTS : []);
const ignorePaths = Array.isArray(cfgDocs.ignorePaths) ? cfgDocs.ignorePaths : [];

const allFiles = toScanRelative(
  positionals.length > 0
    ? collectPathFiles(positionals, { extensions: scanExtensions(loadConfig()) })
    : resolveScanTarget(args.src, { extensions: scanExtensions(loadConfig()) }),
  args.src,
);
// ignorePaths applies in both modes (per-file/staged and whole-tree), so the
// hook never rejects files the config says to ignore.
const files = applyIgnorePaths(allFiles, ignorePaths, { label: 'docs.ignorePaths', src: args.src });

let missing = 0;
const detail = [];
const perFileDocs = {};
let filesWithExports = 0;
for (const file of files) {
  let exports;
  try {
    exports = extractExports(readFileSync(file.full, 'utf8'));
  } catch {
    continue;
  }
  if (exports.length > 0) filesWithExports++;
  // Default exports are entry points (route files, pages) consumed by the
  // framework, not shared surface; exempt them the way the index count does.
  const undocumented = exports.filter(
    (e) => !e.desc && !e.isDefault && !ignoreExports.includes(e.name),
  );
  if (undocumented.length === 0) continue;
  perFileDocs[file.rel] = undocumented.length;
  missing += undocumented.length;
  detail.push({ rel: file.rel, names: undocumented.map((e) => e.name) });
}

// Vacuous-green guard: this gate parses JS/TS export syntax. If a real
// codebase produced zero parsed exports, the gate is inert for that language
// (e.g. a Python/C++ preset) — say so instead of passing silently.
if (files.length > 0 && filesWithExports === 0) {
  console.error(
    `[warn] No exports found in ${files.length} file(s) — the docs gate parses JS/TS\n` +
    'export syntax and is likely INERT for this language. A green result here is\n' +
    'not architectural enforcement.'
  );
}

// The arming line is printed on every exit that judges the tree, including the
// two baseline exits below: a baseline-accepted run scanned and passed, so
// saying nothing would make the batch report a working gate as `unknown` (#93).
const arming = args.reportOnly
  ? { state: 'report-only', reason: 'flag', scanned: files.length }
  : { state: 'armed', scanned: files.length };

// --- baseline (ratchet) mode ---------------------------------------------------
const decision = baselineGate({
  args,
  section: 'docs',
  current: perFileDocs,
  unit: 'undocumented export(s)',
  fixLine: 'Fix: add the one-line "/** When to use ... */" JSDoc — it feeds the component index.',
});
if (decision === 'ok') {
  reportArming(arming);
  process.exit(0);
}
if (decision === 'fail') {
  reportArming(arming);
  process.exit(args.reportOnly ? 0 : 1);
}

if (files.length === 0 && positionals.length > 0) {
  console.log(
    `[note] ${positionals.length} path(s) given, but none are checkable - test files, ` +
    'generated files and ignorePaths are excluded. Nothing was enforced by this run.',
  );
}

if (missing === 0) {
  reportArming(arming);
console.log(`[ok] Docs check passed (${files.length} file(s), every export documented).`);
  process.exit(0);
}

if (missing > 0) {
  // Reported before the verdict: this path judges too (#102).
  reportArming(arming);
  console.log(`${missing} undocumented export(s) in ${detail.length} file(s):`);
}
if (mode === 'summary') {
  const { shown, hidden } = capRows(detail, mode);
  for (const d of shown) console.log(`  ${d.rel}: ${d.names.join(', ')}`);
  printHidden(hidden, 'file(s)');
} else {
  for (const d of detail.slice(0, 20)) console.log(`  ${d.rel}: ${d.names.join(', ')}`);
  if (detail.length > 20) console.log(`  ... and ${detail.length - 20} more file(s)`);
}

console.error(
  '\n[x] Docs check FAILED.\n' +
  '    Fix: add a one-line "/** When to use ... */" JSDoc above each export —\n' +
  '    this is what feeds docs/COMPONENT_INDEX.md, the inventory the\n' +
  '    reuse-before-create pre-flight depends on. Write it as the asker would:\n' +
  '    the job and its distinguishing behaviour, not a restatement of the name\n' +
  '    or the mechanism (see reuse-before-create section 5). Do NOT delete the\n' +
  '    check or leave the doc as a bare restatement of the name.'
);
process.exit(args.reportOnly ? 0 : 1);
