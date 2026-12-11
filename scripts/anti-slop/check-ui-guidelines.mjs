#!/usr/bin/env node
/**
 * check-ui-guidelines.mjs
 *
 * Deterministic UI checks lifted from the mechanically-decidable subset of the
 * Vercel Web Interface Guidelines. Rules are our own checks, not vendored prose.
 *
 * Upstream: https://github.com/vercel-labs/web-interface-guidelines (MIT,
 * (c) 2025 Vercel Labs), pinned at commit 434b7f9; the agent-skills snapshot's
 * `command.md` is pinned at its recorded SHA-256 d246b026... in docs/UI-REVIEW.md.
 *
 * Every rule defaults to `warn`; set a rule to `error` (fail) or `off` in
 * anti-slop.config.json `uiGuidelines.rules`. Baseline support makes adoption
 * possible without a cleanup PR: --update-baseline records current error counts.
 *
 * Zero dependencies, offline. A JSX parser is deliberately not used: targeted
 * tag scanning plus string extraction covers v1, at the cost of some misses.
 *
 * Usage:
 *   node check-ui-guidelines.mjs [--src src] [--list] [--report-only]
 *   node check-ui-guidelines.mjs [--baseline file] [--update-baseline [--dry-run] [--force]]
 * Config: anti-slop.config.json "uiGuidelines" (src, rules).
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { walk } from './lib.mjs';
import { context, RULES } from './ui-rules.mjs';
import { applyIgnorePaths, gateArgs, outputMode } from './cli.mjs';
import { loadConfig } from './config.mjs';
import { baselineGate, validateBaselineArgs } from './baseline.mjs';
import { reportArming } from './arming.mjs';

const EXTENSIONS = ['.tsx', '.jsx', '.html', '.css'];

/** The rule table lives in ui-rules.mjs; re-exported so the gate stays the entry point. */
export { RULES };

/** Every finding in one source, with the rule id attached. */
export function detect(source, fileName = 'file.tsx', options = {}) {
  const known = new Set(RULES.map((rule) => rule.id));
  if (known.size !== RULES.length) throw new Error('duplicate rule id');
  const found = [];
  for (const rule of RULES) {
    for (const hit of rule.check({ ...context(source), options })) {
      found.push({ rule: rule.id, file: fileName, line: hit.line, message: hit.message });
    }
  }
  return found;
}

const SEVERITIES = new Set(['warn', 'error', 'off']);

/** Severity for one rule; anything unrecognised falls back to warn. */
export function ruleSeverity(rules, rule) {
  const value = rules?.[rule];
  return SEVERITIES.has(value) ? value : 'warn';
}

/**
 * Config problems a typo would otherwise hide: an unknown rule id (disabled
 * nothing, silently) and an unknown severity (behaved as warn while printing
 * the misspelling). Both are reported, neither throws.
 */
export function validateRules(rules = {}) {
  const known = new Set(RULES.map((rule) => rule.id));
  const unknownRules = [];
  const badSeverities = [];
  for (const [rule, severity] of Object.entries(rules ?? {})) {
    if (!known.has(rule)) unknownRules.push(rule);
    else if (!SEVERITIES.has(severity)) badSeverities.push(`${rule}=${JSON.stringify(severity)}`);
  }
  return { unknownRules, badSeverities };
}

/** Apply config severities; `off` rules are skipped, default is warn. */
export function applySeverity(findings, rules = {}) {
  return findings
    .map((finding) => ({ ...finding, severity: ruleSeverity(rules, finding.rule) }))
    .filter((finding) => finding.severity !== 'off');
}

/** All findings under a scan root, with severities applied. */
export function collectFindings(srcAbs, rules = {}, { ignorePaths = [], options = {} } = {}) {
  const walked = walk(srcAbs, srcAbs, { extensions: EXTENSIONS });
  // Same helper the other gates use, so the exemption is printed rather than
  // silent: "Ignoring N file(s) matching uiGuidelines.ignorePaths (...)".
  const files = applyIgnorePaths(walked, ignorePaths, {
    label: 'uiGuidelines.ignorePaths',
    src: srcAbs,
  });
  const findings = [];
  for (const file of files) {
    const source = readFileSync(file.full, 'utf8');
    findings.push(...applySeverity(detect(source, file.rel, options), rules));
  }
  return { findings, scanned: files.length };
}

/**
 * Vendor roots detected from a marker, never guessed from a folder name.
 *
 * A shadcn install ships `components.json` naming where its primitives live
 * (`aliases.ui`, e.g. `@/components/ui`). Those files are vendored: a missing
 * focus ring is fixed upstream, and a repo adopting the gate should not have to
 * rediscover that on day one. Derived from the project's own alias, so the
 * exemption follows its layout; a repo without the marker gets no exemption.
 */
export function vendorIgnorePaths(root) {
  const marker = path.join(root, 'components.json');
  if (!existsSync(marker)) return [];
  try {
    const config = JSON.parse(readFileSync(marker, 'utf8').replace(/^\uFEFF/, ''));
    const ui = config?.aliases?.ui;
    if (typeof ui !== 'string' || ui.trim() === '') return [];
    const aliased = ui.startsWith('@') || ui.startsWith('~');
    const tail = (aliased ? ui.slice(ui.indexOf('/') + 1) : ui).replace(/^\/+|\/+$/g, '');
    return tail ? [`**/${tail}/**`] : [];
  } catch {
    return [];
  }
}

/**
 * Config problems a typo would otherwise hide: an unknown rule id (which would
 * silently disable nothing) and an unknown severity (which would behave as warn
 * while printing the misspelling). Reported, never fatal.
 */
function reportConfigProblems(rules) {
  const { unknownRules, badSeverities } = validateRules(rules);
  if (unknownRules.length > 0) {
    console.error(
      `[warn] uiGuidelines.rules: unknown rule id(s): ${unknownRules.join(', ')} - ignored. ` +
        'Run with --list to see the ids.',
    );
  }
  if (badSeverities.length > 0) {
    console.error(
      `[warn] uiGuidelines.rules: severity must be "warn", "error" or "off": ${badSeverities.join(', ')} - treated as warn.`,
    );
  }
}

/**
 * Ignore globs: an explicit `ignorePaths` wins (`[]` means "no exemptions at
 * all"); otherwise a shadcn marker exempts its own primitives, announced once so
 * the exemption is never silent.
 */
function resolveIgnorePaths(cfg) {
  const configured = Array.isArray(cfg.ignorePaths) ? cfg.ignorePaths : null;
  if (configured !== null) return configured;
  const vendor = vendorIgnorePaths(process.cwd());
  if (vendor.length > 0) {
    console.log(
      `[note] components.json found: ignoring ${vendor.join(', ')} by default (vendored shadcn\n` +
        '       primitives - fixes belong upstream). Set uiGuidelines.ignorePaths to change it, or [] to disable.',
    );
  }
  return vendor;
}

/**
 * Where a long class list should go, from the project's own stack. The advice is
 * deliberate about *several* utilities by concern: one monolith utility just
 * moves the unmaintainable list into CSS and stops it composing.
 */
function styleAdvice(root) {
  let deps = {};
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8').replace(/^\uFEFF/, ''));
    deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  } catch {
    deps = {};
  }
  const tailwind = deps.tailwindcss ?? deps['@tailwindcss/vite'] ?? deps['@tailwindcss/postcss'];
  if (!tailwind) {
    return (
      'No Tailwind detected: extract each concern into a CSS module class or a component variant, ' +
      'then compose them (e.g. `className={`${layout} ${surface}`}`).'
    );
  }
  const major = Number(String(tailwind).replace(/^[^\d]*/, '').split('.')[0]);
  return major >= 4
    ? 'Tailwind 4 detected: one `@utility` per concern (layout, surface, type), then compose them in markup.'
    : 'Tailwind 3 detected: one `@layer components` class per concern (`@apply` inside), then compose them in markup.';
}

/**
 * One line per finding (full), or one row per rule with its count and first
 * occurrence (summary). The trailing totals always state how many rows were
 * hidden, so a summary can never read as "that is all of them".
 */
function reportFindings({ findings, errors, scanned, mode }) {
  if (mode === 'summary') {
    const rows = new Map();
    for (const finding of findings) {
      const row = rows.get(finding.rule) ?? { severity: finding.severity, count: 0, first: finding };
      row.count += 1;
      rows.set(finding.rule, row);
    }
    for (const [rule, row] of rows) {
      console.log(
        `  ${row.severity.padEnd(5)} ${rule.padEnd(22)} ${String(row.count).padStart(3)}  first ${row.first.file}:${row.first.line}`,
      );
    }
    const hidden = findings.length - rows.size;
    console.log(
      `\n${errors.length} error, ${findings.length - errors.length} warn in ${scanned} file(s).` +
        (hidden > 0 ? ` ${hidden} row(s) hidden; run without --summary for the full list.` : '') +
        (errors.length === 0 ? ' Warnings do not fail; set a rule to "error" to enforce it.' : ''),
    );
    return;
  }

  for (const finding of findings) {
    console.log(`  ${finding.severity.padEnd(5)} ${finding.rule}  ${finding.file}:${finding.line}  ${finding.message}`);
  }
  console.log(
    `\n${errors.length} error, ${findings.length - errors.length} warn in ${scanned} file(s).` +
      (errors.length === 0 ? ' Warnings do not fail; set a rule to "error" to enforce it.' : ''),
  );
}

/**
 * A scan that matched no UI file is inert, not a pass: it says what it looked
 * for and how to point the gate at the UI, then exits 0. Exiting nonzero would
 * make adoption red for a repo that simply has no UI, which is not a defect.
 */
function reportInertScan(src, args = {}) {
  reportArming({ state: 'inert', reason: 'no-ui', scanned: 0 });
  console.log(
    `[inert] no .tsx/.jsx/.html/.css file under '${src}' - the UI guidelines gate scanned nothing.\n` +
      '        Point "uiGuidelines.src" at the UI (e.g. "demo" or "src"), or record that this repo has no UI surface.',
  );
  // A snapshot of an inert scan is a legitimate shrink to zero, so let
  // --update-baseline clear a stale section instead of exiting before it.
  if (!args.updateBaseline) process.exit(0);
}

/**
 * Say when nothing can fail. Every rule defaults to warn, so with no `error`
 * rule this gate prints findings and always exits 0; a green run is not coverage.
 * `--report-only` is an explicit request, so it stays quiet there.
 */
function reportInertRules(args, rules, scanned = 0) {
  if (args.reportOnly) {
    reportArming({ state: 'report-only', reason: 'flag', scanned });
    return;
  }
  if (Object.values(rules).includes('error')) {
    reportArming({ state: 'armed', scanned });
    return;
  }
  console.log(
    '[note] no rule is set to "error": this gate is report-only and cannot fail.\n' +
      '       Promote one in anti-slop.config.json uiGuidelines.rules, e.g. { "<rule-id>": "error" }.',
  );
  reportArming({ state: 'report-only', reason: 'all-warn', scanned });
}

function main() {
  const config = loadConfig();
  const cfg = config.uiGuidelines ?? {};
  const { args } = gateArgs({
    argv: process.argv.slice(2),
    usage:
      'Usage: node check-ui-guidelines.mjs [--src src] [--list] [--report-only] [--summary]\n' +
      '       node check-ui-guidelines.mjs [--baseline file] [--update-baseline]\n' +
      'Config: anti-slop.config.json "uiGuidelines" (src, rules: { "ui.outline-none": "error" | "warn" | "off" }).\n' +
      'Rules default to warn; only `error` rules fail. Baseline makes adoption incremental.\n' +
      'Attribution: Vercel Web Interface Guidelines (MIT), pinned commit 434b7f9.',
    spec: {
      '--src': 'string',
      '--list': 'flag',
      '--report-only': 'flag',
      '--baseline': 'string',
      '--update-baseline': 'flag',
  '--dry-run': 'flag',
      '--summary': 'flag',
      '--no-summary': 'flag',
      '--force': 'flag',
    },
    defaults: { src: cfg.src ?? 'src' },
  });
  validateBaselineArgs(args);

  if (args.list) {
    for (const rule of RULES) console.log(`${rule.id}\t${rule.summary}`);
    process.exit(0);
  }

  const srcAbs = path.resolve(args.src), rootExists = existsSync(srcAbs);

  // output is a top-level key, not part of the uiGuidelines section.
  const mode = outputMode(args, config);
  const rules = cfg.rules && typeof cfg.rules === 'object' ? cfg.rules : {};
  const ignorePaths = resolveIgnorePaths(cfg);
  reportConfigProblems(rules);
  // A missing root is an empty scan; walking it would throw.
  const { findings, scanned } = rootExists
    ? collectFindings(srcAbs, rules, { ignorePaths, options: { bulkClassTokens: cfg.bulkClassTokens } })
    : { findings: [], scanned: 0 };

  // Inert is not a pass: say why. With --update-baseline the run continues so
  // the empty set is written (clearing a stale section) rather than skipped.
  if (scanned === 0) reportInertScan(args.src, args);
  else reportInertRules(args, rules, scanned);

  const errors = findings.filter((finding) => finding.severity === 'error');
  const byFile = errors.reduce((acc, f) => ({ ...acc, [f.file]: (acc[f.file] ?? 0) + 1 }), {});

  const decision = baselineGate({
    args,
    section: 'uiGuidelines',
    current: byFile,
    unit: 'error finding(s)',
    fixLine:
      'Fix: correct the finding, or set the rule to warn/off in uiGuidelines.rules if it is not a defect here.',
  });

  // A refused baseline write outranks an empty finding list: an inert run that
  // tried to absorb growth must still exit nonzero.
  if (decision === 'fail') process.exit(args.reportOnly ? 0 : 1);

  if (findings.length === 0) {
    console.log(`[ok] 0 UI guideline finding(s) in ${scanned} file(s).`);
    process.exit(0);
  }

  reportFindings({ findings, errors, scanned, mode });

  if (findings.some((finding) => finding.rule === 'ui.class-list-bulk')) {
    console.log(`\n  ${styleAdvice(process.cwd())}`);
  }

  if (decision === 'fail') process.exit(args.reportOnly ? 0 : 1);
  // No baseline yet: an `error` rule is enforced directly.
  if (decision === 'none' && errors.length > 0) process.exit(args.reportOnly ? 0 : 1);
  process.exit(0);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
