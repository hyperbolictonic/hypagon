/**
 * surface-reach.mjs
 *
 * Marks each surface candidate as reachable from a UI composition root, only
 * from a system root, or from neither. Reachability is not a verdict on its
 * own — `renderTabs` and `initSettingsModal` are both reachable from the deck —
 * but the tier separates chrome from services and gives the classifier a
 * cheap prior instead of asking it to grade every helper in the tree.
 *
 * Roots, in order of trust:
 *   - an HTML file and the `<script src>` it loads;
 *   - a package entry (`main`/`module`/`browser`) that resolves into the scan;
 *   - a file named index/main/app/bootstrap/entry.
 * A root is UI when it lives under a renderer/ui/views/pages/screens path or
 * touches the DOM; otherwise it is a system root.
 *
 * Zero dependencies. Reuses the import graph from check-imports.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { walk } from './lib.mjs';
import { buildImportGraph } from './check-imports.mjs';

const ENTRY_NAME = /(^|\/)(index|main|app|bootstrap|entry|preload)\.[cm]?[jt]sx?$/i;
const UI_PATH = /(^|\/)(renderer|ui|views|pages|screens|components|windows?)\//i;
const DOM_API =
  /\b(?:document\.[a-zA-Z]|createElement|innerHTML|querySelector|addEventListener|requestAnimationFrame|getElementById)\b/;
const HTML_SCRIPT_RE = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;

/** Source files under the scan root, as walk entries. */
function sourceFiles(srcAbs) {
  return walk(srcAbs, srcAbs, { extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'] });
}

/** Repo-relative path -> scan-relative path, or null when outside the scan. */
function insideScan(rel, srcAbs) {
  const normalised = rel.split(path.sep).join('/');
  const prefix = path.relative(path.dirname(srcAbs), srcAbs).split(path.sep).join('/');
  if (prefix === '') return normalised;
  return normalised.startsWith(`${prefix}/`) ? normalised.slice(prefix.length + 1) : null;
}

/** HTML entry points and the scripts they load. */
function htmlRoots(srcAbs) {
  const roots = [];
  const repoRoot = path.dirname(srcAbs);
  const names = ['index.html', 'main.html', 'app.html'];
  for (const name of names) {
    const full = path.join(repoRoot, name);
    if (!existsSync(full)) continue;
    const source = readFileSync(full, 'utf8');
    for (const match of source.matchAll(HTML_SCRIPT_RE)) {
      const target = path.resolve(repoRoot, match[1].replace(/^[/.]*/, './'));
      if (!existsSync(target)) continue;
      const rel = insideScan(path.relative(repoRoot, target), srcAbs);
      if (rel) roots.push(rel);
    }
  }
  return roots;
}

/** Package entry fields that resolve to a file inside the scan. */
function packageRoots(srcAbs) {
  const repoRoot = path.dirname(srcAbs);
  const pkgFile = path.join(repoRoot, 'package.json');
  if (!existsSync(pkgFile)) return [];
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
  } catch {
    return [];
  }
  const entries = [pkg.main, pkg.module, pkg.browser].filter((v) => typeof v === 'string');
  return entries
    .map((entry) => path.resolve(repoRoot, entry))
    .filter((full) => existsSync(full))
    .map((full) => insideScan(path.relative(repoRoot, full), srcAbs))
    .filter(Boolean);
}

/**
 * UI and system roots. `files` are the scan entries, so a name heuristic only
 * ever selects a file that is actually part of the tree.
 */
export function findRoots(srcAbs, files) {
  const ui = new Set(htmlRoots(srcAbs));
  const system = new Set();
  for (const rel of packageRoots(srcAbs)) system.add(rel);

  for (const file of files) {
    if (!ENTRY_NAME.test(file.rel)) continue;
    const source = readFileSync(file.full, 'utf8');
    if (UI_PATH.test(file.rel) || DOM_API.test(source)) ui.add(file.rel);
    else system.add(file.rel);
  }
  // A UI root is never also a system root: the renderer's entry importing a
  // shared helper must not make that helper "system" by accident.
  for (const rel of ui) system.delete(rel);
  return { ui: [...ui].sort(), system: [...system].sort() };
}

/** Breadth-first reachable set from a list of roots over the import graph. */
function reachableFrom(roots, graph) {
  const seen = new Set(roots);
  const queue = [...roots];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const next of graph.get(current) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

/**
 * Reach sets for the scan root. `ui` is reachable from a UI root, `system` from
 * any root; a file in neither is dead or entry-only test/support code.
 */
export function reachability(srcAbs, files = sourceFiles(srcAbs)) {
  const roots = findRoots(srcAbs, files);
  const graph = buildImportGraph(files, srcAbs);
  const ui = reachableFrom(roots.ui, graph);
  const all = reachableFrom([...roots.ui, ...roots.system], graph);
  return { roots, ui, all };
}

/** Candidate tier: ui, system (reachable, but not from a UI root), unreached. */
export function tierFor(relFile, reach) {
  if (reach.ui.has(relFile)) return 'ui';
  if (reach.all.has(relFile)) return 'system';
  return 'unreached';
}
