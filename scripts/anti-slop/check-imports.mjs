#!/usr/bin/env node
/**
 * check-imports.mjs
 *
 * Import-boundary gate: detects circular dependencies (default, blocking)
 * and configurable layer violations (`imports.deny` in anti-slop.config.json).
 * Catches the architecture drift that size budgets cannot: a cycle between
 * modules is two responsibilities fused, and a `from`/`forbid` rule encodes
 * the ports-and-adapters direction the modular-architecture skill teaches.
 *
 * Zero dependencies. Resolves relative specifiers plus the project's own path
 * aliases (`tsconfig*.json` paths, or `imports.aliases` in the config); package
 * specifiers are ignored. Candidates probe extensions and /index files.
 *
 * Usage:
 *   node scripts/anti-slop/check-imports.mjs [--src src] [--report-only]
 *
 * Config:
 *   "imports": { "src": "src", "deny": [{ "from": "src/app/**", "forbid": "src/collections/**" }] }
 *   `from`/`forbid` are globs matched against repo-relative paths ('/' separators).
 */

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripComments } from './lib.mjs';
import {
  gateArgs, resolveScanTarget, matchesAnyGlob, outputMode,
} from './cli.mjs';
import { loadConfig, scanExtensions } from './config.mjs';
import { loadBaseline, saveBaseline, compareSets, guardBaselinePath, validateBaselineArgs, BASELINE_FILE } from './baseline.mjs';
import { reportArming } from './arming.mjs';
import { capRows, printHidden } from './gate-report.mjs';

// --- parsing ------------------------------------------------------------------

const IMPORT_RE =
  /(?:import|export)\s+(?:[\w*{}\s,]*?\sfrom\s+)?['"]([^'"]+)['"]|(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g;

const PROBE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts'];

/** Strip comments and trailing commas so a tsconfig reads as JSON. */
function parseJsonc(text) {
  const withoutComments = text.replace(
    /\\"|"(?:\\"|[^"])*"|(\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g,
    (match, comment) => (comment ? '' : match),
  );
  try {
    return JSON.parse(withoutComments.replace(/,\s*([}\]])/g, '$1'));
  } catch {
    return null;
  }
}

/** `tsconfig.json` and its siblings at the repo root, not the ones it extends. */
function tsconfigFiles(root) {
  try {
    return readdirSync(root)
      .filter((name) => /^tsconfig(\..+)?\.json$/.test(name))
      .sort()
      .map((name) => path.join(root, name));
  } catch {
    return [];
  }
}

/** A paths map (`{ "@/*": ["src/*"] }`) as absolute targets, still holding `*`. */
function absoluteTargets(paths, baseUrl) {
  const out = [];
  for (const [pattern, targets] of Object.entries(paths ?? {})) {
    if (typeof pattern !== 'string' || !Array.isArray(targets)) continue;
    const resolved = targets
      .filter((target) => typeof target === 'string')
      .map((target) => path.resolve(baseUrl, target));
    if (resolved.length > 0) out.push({ pattern, targets: resolved });
  }
  return out;
}

/**
 * Path aliases the project itself declares, most specific first. Reads every
 * `tsconfig*.json` at `root` (the host project splits node and web configs) and
 * merges `configured`, a `paths`-style map relative to `root`. Only the
 * single-`*` form is supported, which is what every real project uses.
 */
export function loadAliases(root, configured = null) {
  const merged = new Map();
  const add = (paths, baseUrl) => {
    for (const { pattern, targets } of absoluteTargets(paths, baseUrl)) {
      const seen = merged.get(pattern) ?? new Set();
      for (const target of targets) seen.add(target);
      merged.set(pattern, seen);
    }
  };
  for (const file of tsconfigFiles(root)) {
    const json = parseJsonc(readFileSync(file, 'utf8'));
    const opts = json?.compilerOptions;
    if (!opts?.paths) continue;
    add(opts.paths, path.resolve(path.dirname(file), opts.baseUrl ?? '.'));
  }
  if (configured) add(configured, root);

  const longestPrefixFirst = (pattern) => {
    const star = pattern.indexOf('*');
    return star === -1 ? pattern.length : star;
  };
  return [...merged.entries()]
    .map(([pattern, targets]) => ({ pattern, targets: [...targets] }))
    .sort((a, b) => longestPrefixFirst(b.pattern) - longestPrefixFirst(a.pattern));
}

/** Absolute paths an alias specifier may point at, before extension probing.
 * The first matching pattern wins (like TypeScript); its targets are tried in
 * order, so a declared fallback target still resolves.
 */
function aliasBases(spec, aliases) {
  for (const { pattern, targets } of aliases) {
    const star = pattern.indexOf('*');
    if (star === -1) {
      if (spec === pattern) return targets;
      continue;
    }
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (!spec.startsWith(prefix) || !spec.endsWith(suffix)) continue;
    const middle = spec.slice(prefix.length, spec.length - suffix.length);
    return targets.map((target) => {
      const targetStar = target.indexOf('*');
      return targetStar === -1
        ? target
        : target.slice(0, targetStar) + middle + target.slice(targetStar + 1);
    });
  }
  return [];
}

/** Probe extensions and /index files for a path with no extension guarantee. */
function probe(base) {
  const hasExt = PROBE_EXTS.includes(path.extname(base).toLowerCase());
  const stem = hasExt ? base.slice(0, base.length - path.extname(base).length) : base;
  const candidates = [
    ...(hasExt ? [base] : []),
    ...PROBE_EXTS.map((e) => stem + e),
    ...PROBE_EXTS.map((e) => path.join(stem, 'index' + e)),
  ];
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

/** Resolve an import specifier to a file inside `root`; null for packages/misses.
 * A relative specifier is resolved against the importer; anything else is tried
 * against the project's path aliases. A specifier written with one extension
 * (e.g. './c.js' for a c.ts file, the TS convention) is re-probed with all of them.
 */
export function resolveSpecifier(fromFull, spec, root, aliases = []) {
  const bases = spec.startsWith('.')
    ? [path.resolve(path.dirname(fromFull), spec)]
    : aliasBases(spec, aliases);
  for (const base of bases) {
    const found = probe(base);
    if (found) return path.relative(root, found).split(path.sep).join('/');
  }
  return null;
}

/**
 * Extract import specifiers, skipping statements that begin inside string
 * literals — a code example embedded in a string is not an import edge.
 */
function parseImports(source) {
  const ranges = stringRanges(source);
  const specs = [];
  for (const m of source.matchAll(IMPORT_RE)) {
    const idx = m.index ?? 0;
    if (ranges.some(([s, e]) => idx >= s && idx <= e)) continue;
    const spec = m[1] ?? m[2];
    if (spec) specs.push(spec);
  }
  return specs;
}

/** [start, end] index ranges of string literals (end = closing quote index). */
function stringRanges(src) {
  const ranges = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      const start = i;
      const q = c;
      i++;
      while (i < src.length && src[i] !== q) {
        if (src[i] === '\\') i++;
        i++;
      }
      ranges.push([start, i]);
      i++; // closing quote
    } else {
      i++;
    }
  }
  return ranges;
}

/** Build the internal import graph: relFile -> Set<relFile> (relative and aliased imports). */
export function buildImportGraph(files, root, aliases = []) {
  const graph = new Map();
  for (const file of files) {
    const source = stripComments(readFileSync(file.full, 'utf8'));
    const edges = graph.get(file.rel) ?? new Set();
    for (const spec of parseImports(source)) {
      const resolved = resolveSpecifier(file.full, spec, root, aliases);
      if (resolved && resolved !== file.rel) edges.add(resolved);
    }
    graph.set(file.rel, edges);
  }
  return graph;
}

/**
 * Find circular dependencies. Returns each cycle once, as a chain
 * [a, b, ..., a] rotated so the lexicographically smallest node is first.
 */
export function findCycles(graph) {
  const cycles = new Map(); // key -> chain
  const state = new Map(); // rel -> 'visiting' | 'done'
  const stack = [];

  function dfs(node) {
    state.set(node, 'visiting');
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const s = state.get(next);
      if (s === 'visiting') {
        const at = stack.indexOf(next);
        const chain = stack.slice(at).concat(next);
        const key = [...chain.slice(0, -1)].sort().join('~');
        if (!cycles.has(key)) cycles.set(key, chain);
      } else if (!s) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 'done');
  }

  for (const node of graph.keys()) {
    if (!state.get(node)) dfs(node);
  }
  return [...cycles.values()];
}

// --- CLI (only when run directly; exported functions are unit-testable) --------

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

/** Evaluate cycles + deny rules against the graph, printing findings.
 * Returns the violation count. Deny-rule violations are never baselined:
 * rules are declared deliberately, so violating one is new debt by definition.
 */
function evaluateBoundaries(graph, cycles, deny, baseline, mode = 'full', scanRoot = '') {
  let violations = 0;
  const cycleKeys = cycles.map((chain) => [...chain.slice(0, -1)].sort().join('~'));
  // Rendering only: rows are collected in order, then printed through the
  // summary cap. The violation count and exit code are computed exactly as in
  // full mode; a summary hides sibling rows, never the failure.
  const rows = []; // { heading } | { text }

  if (cycles.length > 0) {
    if (baseline?.imports) {
      const { added } = compareSets(cycleKeys, baseline.imports.cycles);
      if (added.length === 0) {
        console.log(`[ok] No NEW cycles (${cycles.length} baselined cycle(s) remain; ${graph.size} files).`);
      } else {
        rows.push({ heading: `NEW circular dependencies (${added.length}):` });
        for (const key of added.slice(0, 20)) {
          const chain = cycles.find((c) => [...c.slice(0, -1)].sort().join('~') === key);
          rows.push({ text: `  ${chain ? chain.join(' -> ') : key}` });
        }
        violations += added.length;
      }
    } else {
      rows.push({ heading: `Circular dependencies (${cycles.length}):` });
      for (const chain of cycles.slice(0, 20)) {
        rows.push({ text: `  ${chain.join(' -> ')}` });
        violations++;
      }
    }
  }

  for (const rule of deny) {
    if (!rule?.from || !rule?.forbid) {
      console.error(`[warn] ignoring malformed imports.deny rule: ${JSON.stringify(rule)}`);
      continue;
    }
    for (const [from, edges] of graph) {
      // Graph keys are scan-relative (`shared/x.ts`); deny rules are documented
      // repo-relative (`src/shared/**`). Matching only one of them made every
      // starter rule inert under the default `imports.src` (#101), so test both.
      const repoFrom = scanRoot ? `${scanRoot}/${from}` : from;
      if (!matchesAnyGlob(from, [rule.from]) && !matchesAnyGlob(repoFrom, [rule.from])) continue;
      for (const to of edges) {
        const repoTo = scanRoot ? `${scanRoot}/${to}` : to;
        if (matchesAnyGlob(to, [rule.forbid]) || matchesAnyGlob(repoTo, [rule.forbid])) {
          rows.push({ text: `Layer violation: ${repoFrom} imports ${repoTo} (deny: from '${rule.from}' forbid '${rule.forbid}')` });
          violations++;
        }
      }
    }
  }

  const { shown, hidden } = capRows(rows.filter((row) => !row.heading), mode);
  const keep = new Set(shown);
  for (const row of rows) {
    if (row.heading) console.log(row.heading);
    else if (keep.has(row)) console.log(row.text);
  }
  printHidden(hidden, 'violation(s)');
  return violations;
}

/** The green line, in the three shapes the gate has always printed. */
function reportClean(size, denyCount, quiet) {
  if (quiet) {
    console.log(`[ok] imports: no cycles (${size} files${denyCount ? `, ${denyCount} rule(s)` : ''})`);
    return;
  }
  if (denyCount === 0) {
    console.log(
      `[ok] No cycles (${size} files). Cycles-only gate: no imports.deny rules ` +
      'configured — declare some (see README "Tuning per repo") to enforce layer direction.',
    );
    return;
  }
  console.log(`[ok] Import-boundary check passed (${size} files, no cycles, ${denyCount} layer rule(s)).`);
}

/**
 * Vacuous-green guard: this gate parses JS/TS import syntax. A real codebase
 * with zero internal import edges means the gate is inert for that language
 * (e.g. a C++/#include preset), so say so instead of passing silently.
 */
function warnIfNoEdges(graph) {
  let totalEdges = 0;
  for (const edges of graph.values()) totalEdges += edges.size;
  if (graph.size > 0 && totalEdges === 0) {
    console.error(
      `[warn] No internal imports found in ${graph.size} file(s) — the import gate\n` +
      'parses JS/TS import syntax and is likely INERT for this language. A green\n' +
      'result here is not architectural enforcement.',
    );
  }
}

function main() {
  const config = loadConfig();
  const cfgImports = config.imports ?? {};
  const { args } = gateArgs({
    argv: process.argv.slice(2),
    usage: 'Usage: node check-imports.mjs [--src src] [--report-only] [--baseline file] [--update-baseline] [--summary] [--no-summary]\n' +
      'Config: anti-slop.config.json "imports" section (src, deny: [{from, forbid}], aliases).\n' +
      'Path aliases come from tsconfig*.json paths, or imports.aliases ({ "@/*": ["src/*"] }).\n' +
      'With a baseline file (default anti-slop.baseline.json) the gate fails only on NEW cycles.',
    spec: { '--src': 'string', '--report-only': 'flag', '--quiet': 'flag', '--baseline': 'string', '--update-baseline': 'flag', '--dry-run': 'flag', '--force': 'flag', '--summary': 'flag', '--no-summary': 'flag' },
    defaults: { src: cfgImports.src ?? 'src' },
  });
  validateBaselineArgs(args);
  // `--summary` changes rendering only: same graph, same exit code, same arming.
  const mode = outputMode(args, config);

  const src = path.resolve(args.src);
  if (!existsSync(src) || !statSync(src).isDirectory()) {
    console.error(`Source directory not found: ${src}`);
    process.exit(1);
  }
  const files = resolveScanTarget(args.src, { extensions: scanExtensions(config) });
  const aliases = loadAliases(process.cwd(), cfgImports.aliases);
  const graph = buildImportGraph(files, src, aliases);
  const deny = Array.isArray(cfgImports.deny) ? cfgImports.deny : [];

  // Vacuous-green guard: this gate parses JS/TS import syntax.
  warnIfNoEdges(graph);

  const cycles = findCycles(graph);
  const cycleKeys = cycles.map((chain) => [...chain.slice(0, -1)].sort().join('~'));

  if (args.updateBaseline) {
    if (guardBaselinePath({ args, section: 'imports' }) === 'fail') process.exit(1);
    const file = args.baseline ?? BASELINE_FILE;
    if (args.dryRun) {
      console.log(`[plan] imports: would record ${cycleKeys.length} cycle(s).`);
      console.log('[plan] dry run: nothing written. Re-run without --dry-run to write it.');
      process.exit(0);
    }
    saveBaseline(file, { imports: { cycles: [...cycleKeys].sort() } });
    console.log(`[ok] Baseline written to ${file} (${cycleKeys.length} cycle(s)).`);
    console.log('    Commit it. The gate now fails only on NEW cycles; shrink the baseline as you break them.');
    process.exit(0);
  }

  const baseline = loadBaseline(args.baseline);
  const scanRoot = path.relative(process.cwd(), src).split(path.sep).join('/');
  const violations = evaluateBoundaries(graph, cycles, deny, baseline, mode, scanRoot);

  // Reported before the verdict: a failing run scanned too (#102).
  reportArming({ state: 'armed', scanned: graph.size });

  if (violations === 0) {
    reportClean(graph.size, deny.length, Boolean(args.quiet));
    process.exit(0);
  }

  console.error(
    `\n[x] Import-boundary check FAILED (${violations} violation(s)).\n` +
    '    Fix: break the cycle by extracting the shared part into a module both can import\n' +
    '    (see the modular-architecture skill). Do NOT create a re-export shim that keeps the cycle.'
  );
  process.exit(args.reportOnly ? 0 : 1);
}

if (isMain) main();
