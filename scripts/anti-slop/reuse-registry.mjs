/**
 * reuse-registry.mjs
 *
 * The data half of the reuse finder: one registry over user-facing surfaces,
 * documented exports and installed dependencies, plus the lexical ranking and
 * the shortlist the semantic pass sends to a decision model.
 *
 * No network, no model, no CLI. Advisory only.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { walk, extractExports } from './lib.mjs';
import { collectSurfaces } from './surface-extract.mjs';
import { extractCssUtilities } from './css-utilities.mjs';
import { rankSurfaces } from './surface-rank.mjs';
import { loadAliases } from './check-imports.mjs';
import { buildUsage, usageFor } from './reuse-usage.mjs';

const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts'];
const KIND_WEIGHT = { surface: 0, class: 1, export: 2, dependency: 3 };

/** Project-defined CSS utilities and shared classes as registry entries. */
function cssUtilityEntries(srcDir) {
  const entries = [];
  for (const file of walk(srcDir, srcDir, { extensions: ['.css'] })) {
    for (const util of extractCssUtilities(readFileSync(file.full, 'utf8'), file.rel)) {
      entries.push({
        kind: 'class',
        id: `class:${file.rel}#${util.name}`,
        capability: util.name,
        name: util.name,
        summary: util.desc || `${util.kind} ${util.name}`,
        file: file.rel,
        line: util.line,
      });
    }
  }
  return entries;
}

/** Every registry entry: surfaces, documented exports and installed dependencies. */
export function buildRegistry(root, cfg = {}) {
  const entries = [];
  const srcDir = path.resolve(root, cfg.src ?? 'src');

  if (existsSync(srcDir)) {
    const { surfaces } = collectSurfaces(srcDir);
    const surfaceSites = new Set();
    for (const surface of surfaces) {
      surfaceSites.add(`${surface.file}:${surface.line}`);
      entries.push({
        kind: 'surface',
        id: `surface:${surface.capability}`,
        capability: surface.capability,
        name: surface.name,
        summary: surface.summary,
        file: surface.file,
        line: surface.line,
      });
    }

    for (const file of walk(srcDir, srcDir, { extensions: EXTENSIONS })) {
      const source = readFileSync(file.full, 'utf8');
      for (const exp of extractExports(source)) {
        if (!exp.desc || exp.kind === 'type' || exp.kind === 'default') continue;
        const line = source.slice(0, exp.index).split('\n').length;
        // A declared surface is its own entry; do not list the same component
        // twice and split the model's probability between two identical options.
        if (surfaceSites.has(`${file.rel}:${line}`)) continue;
        entries.push({
          kind: 'export',
          id: `export:${file.rel}#${exp.name}`,
          capability: exp.name,
          name: exp.name,
          summary: exp.desc,
          file: file.rel,
          line,
        });
      }
    }
    entries.push(...cssUtilityEntries(srcDir));
  }

  const pkgFile = path.resolve(root, 'package.json');
  if (existsSync(pkgFile)) {
    let pkg = {};
    try {
      pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
    } catch {
      pkg = {};
    }
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    for (const name of Object.keys(deps)) {
      entries.push({
        kind: 'dependency',
        id: `dependency:${name}`,
        capability: name.replace(/^@[^/]+\//, ''),
        name,
        summary: dependencySummary(root, name),
        file: 'package.json',
      });
    }
  }

  // Usage tier: an export imported by two or more modules is shared; one is
  // local; none is unused. Same pass for a surface's component.
  const usage = existsSync(srcDir)
    ? buildUsage(srcDir, { aliases: loadAliases(root) })
    : new Map();
  for (const entry of entries) {
    if ((entry.kind === 'export' || entry.kind === 'surface') && entry.file && entry.name) {
      Object.assign(entry, usageFor(usage, entry.file, entry.name));
    }
  }

  return entries.sort((a, b) => KIND_WEIGHT[a.kind] - KIND_WEIGHT[b.kind] || a.id.localeCompare(b.id));
}

/**
 * A warning naming the scanned root when the registry holds no SOURCE entry,
 * else null. Dependencies from package.json are always present, so a wrong
 * `reuse.src` leaves a registry that looks armed and answers "new" for every
 * job without having read any code (#103).
 */
export function noSourceWarning(registry, srcLabel) {
  if (registry.some((entry) => entry.kind !== 'dependency')) return null;
  const deps = registry.length;
  const only = deps > 0 ? ` (${deps} package.json dependenc${deps === 1 ? 'y' : 'ies'} only)` : '';
  return (
    `[warn] find-reuse scanned no source files under '${srcLabel}'${only}: ` +
    'every verdict is "new" for that reason alone. Set reuse.src or --src to your source root.'
  );
}

/** The installed package's own description, when node_modules is present. */
function dependencySummary(root, name) {
  const file = path.resolve(root, 'node_modules', name, 'package.json');
  if (!existsSync(file)) return `installed package ${name}`;
  try {
    return JSON.parse(readFileSync(file, 'utf8')).description || `installed package ${name}`;
  } catch {
    return `installed package ${name}`;
  }
}

/** Rank entries lexically; ties go to the more shared entry, then to order. */
export function rankReuse(entries, job, limit = 10) {
  const ranked = rankSurfaces(entries, job).map((entry, index) => ({ entry, index }));
  ranked.sort(
    (a, b) =>
      b.entry.coverage - a.entry.coverage ||
      (b.entry.importers ?? 0) - (a.entry.importers ?? 0) ||
      a.index - b.index,
  );
  return ranked.map(({ entry }) => entry).slice(0, limit);
}

/**
 * Candidates for the semantic pass. Every surface is included (lexically ranked
 * first, then the rest) because a zero-overlap paraphrase must still be visible
 * to the model; exports and dependencies fill the remaining slots.
 */
export function shortlist(entries, job, limit = 12, maxSurfaces = 40) {
  const ranked = rankSurfaces(entries, job);
  const rankedIds = new Set(ranked.map((e) => e.id));
  const surfaces = [
    ...ranked.filter((e) => e.kind === 'surface'),
    ...entries.filter((e) => e.kind === 'surface' && !rankedIds.has(e.id)),
  ].slice(0, maxSurfaces);
  const others = ranked.filter((e) => e.kind !== 'surface').slice(0, limit);
  return [...surfaces, ...others];
}
