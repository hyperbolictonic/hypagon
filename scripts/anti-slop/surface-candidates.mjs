/**
 * surface-candidates.mjs
 *
 * Advisory discovery of likely user-facing entry points for repos whose UI is
 * not JSX. A `.ts` renderer that returns HTML strings has no `*Dialog` export
 * for the surface gate to recognise, so the first adoption pass cannot start
 * from a name suffix. It starts from what the code does:
 *
 *   high  markup  — an export whose body writes a layout element (`<section`,
 *                   `<main`, `<dialog` in a string/template) or sets innerHTML /
 *                   insertAdjacentHTML. This is what actually renders UI.
 *   high  dialog  — an `.html` file with a real `<dialog>`, `role="dialog"` or
 *                   `aria-modal="true"`.
 *   low   name    — an export named `...Dialog|View|Pane|Sheet|Screen|Modal` in
 *                   a non-JSX file. A guess, printed last.
 *
 * Nothing here gates. The output is a list an author reviews, then tags the real
 * entry points with `@surface <capability> - <summary>` so the gate can enforce
 * one surface per capability.
 *
 * Zero dependencies.
 */

import { readFileSync } from 'node:fs';

import { stripComments, walk } from './lib.mjs';
import { scanDeclarations } from './surface-scan.mjs';
import { reachability, tierFor } from './surface-reach.mjs';

/** Extensions worth scanning. JSX is excluded: the gate's suffix detection
 * already covers it, and raw JSX markup would match the markup signal. */
export const CANDIDATE_EXT = ['.ts', '.js', '.mjs', '.cjs', '.html'];

/** Layout elements only — a stray `<span>` or `<a>` is not a screen. */
const MARKUP_RE = /<(?:div|section|dialog|form|main|nav|aside|header|footer|article)(?=[\s>/])/i;
const HTML_API_RE = /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/;
const DIALOG_HTML_RE = /<dialog\b|role\s*=\s*["']dialog["']|aria-modal\s*=\s*["']true["']/i;
const NAME_HINT_RE = /(Dialog|View|Pane|Sheet|Screen|Modal)$/;
/** A page-side entry point published by an injected script, not an export. */
const INJECTED_RE = /\b(?:window|globalThis)\.([A-Za-z_$][\w$]*)\s*=\s*(?:function\b|\(|async\b|[\w$]+\s*=>)/g;
/** A module that wires a screen without emitting markup itself. Only trusted
 * when the file is UI-reachable: `initUpdater` in the main process is not a
 * surface, `initSidebar` in the renderer is. `wire*` is excluded on purpose —
 * wiring helpers connect another surface's controls, they do not own it. */
const BOOTSTRAP_NAME_RE = /^(?:init|boot|mount|setup)[A-Z][\w$]*$/;

/** First line matching a pattern, 1-based, or null. */
function lineOfMatch(lines, re) {
  const index = lines.findIndex((line) => re.test(line));
  return index === -1 ? null : index + 1;
}

/**
 * Candidates in one file. `declarations` comes from `scanDeclarations`, so the
 * body of an export runs from its own line to the next declaration.
 */
export function findCandidates(source, declarations, fileName = '') {
  const lines = source.split(/\r?\n/);
  if (/\.html?$/i.test(fileName)) {
    const line = lineOfMatch(lines, DIALOG_HTML_RE);
    return line === null
      ? []
      : [{ file: fileName, line, name: '<dialog>', signal: 'dialog', confidence: 'high' }];
  }
  if (/\.(tsx|jsx)$/i.test(fileName)) return [];

  const found = [];
  declarations.forEach((decl, index) => {
    const end = declarations[index + 1]?.line ?? lines.length + 1;
    const body = stripComments(lines.slice(decl.line - 1, end - 1).join('\n'));

    for (const match of body.matchAll(INJECTED_RE)) {
      found.push({
        file: fileName,
        line: decl.line,
        name: `window.${match[1]}`,
        signal: 'injected',
        confidence: 'high',
        owner: decl.name,
      });
    }
    if (MARKUP_RE.test(body) || HTML_API_RE.test(body)) {
      found.push({ file: fileName, line: decl.line, name: decl.name, signal: 'markup', confidence: 'high' });
    } else if (NAME_HINT_RE.test(decl.name)) {
      found.push({ file: fileName, line: decl.line, name: decl.name, signal: 'name', confidence: 'low' });
    }
  });
  return found;
}

/** Every candidate under a scan root, with the number of files read and the
 * reachability tier for each entry. One row per file+name: a module wired by the
 * shell and also named `...Modal` is reported once, at bootstrap strength. */
export function collectCandidates(srcAbs) {
  const files = walk(srcAbs, srcAbs, { extensions: CANDIDATE_EXT });
  const reach = reachability(srcAbs);
  const byKey = new Map();
  for (const file of files) {
    const source = readFileSync(file.full, 'utf8');
    const tier = tierFor(file.rel, reach);
    const rows = findCandidates(source, scanDeclarations(source), file.rel);
    if (tier === 'ui') {
      for (const decl of scanDeclarations(source)) {
        if (!BOOTSTRAP_NAME_RE.test(decl.name)) continue;
        rows.push({
          file: file.rel,
          line: decl.line,
          name: decl.name,
          signal: 'bootstrap',
          confidence: 'high',
        });
      }
    }
    for (const entry of rows) {
      const key = `${entry.file}:${entry.name}`;
      const existing = byKey.get(key);
      if (!existing || strength(entry) > strength(existing)) byKey.set(key, { ...entry, reach: tier });
    }
  }
  return { candidates: [...byKey.values()], scanned: files.length, roots: reach.roots };
}

/** Ranking used to keep the strongest signal for a file+name pair. */
function strength(entry) {
  const signal = { injected: 4, markup: 3, dialog: 3, bootstrap: 2, name: 1 }[entry.signal] ?? 0;
  return signal * 10 + (entry.confidence === 'high' ? 1 : 0);
}

/** Print the candidate list; high confidence, then shell-reachable, then path. */
export function printCandidates(candidates, scanned, note, heading) {
  if (candidates.length === 0) {
    console.log(`(no surface candidates in ${scanned} file(s); nothing looks user-facing.)`);
    if (note) console.log(`(${note})`);
    return;
  }
  const rank = { high: 0, low: 1 };
  const reachRank = { ui: 0, system: 1, unreached: 2 };
  const sorted = [...candidates].sort(
    (a, b) =>
      rank[a.confidence] - rank[b.confidence] ||
      (reachRank[a.reach] ?? 3) - (reachRank[b.reach] ?? 3) ||
      a.file.localeCompare(b.file) ||
      a.line - b.line,
  );
  console.log(
    heading ??
      `Surface candidates in ${scanned} file(s) — advisory. The gate reads only @surface/@primitive tags:\n`,
  );
  for (const entry of sorted) {
    console.log(
      `  ${entry.file}:${entry.line}  ${entry.name.padEnd(28)} ${entry.signal.padEnd(8)} ` +
        `${entry.confidence.padEnd(4)} ${entry.reach ?? '?'}`,
    );
  }
  console.log(
    '\nTag the real entry points with `@surface <capability> - <summary>`; shared blocks\n' +
      'take `@primitive <reason>`. `markup`/`injected`/`dialog` come from what the code\n' +
      'renders or publishes; `name` is a guess. `ui` reach = imported by a UI entry point,\n' +
      '`system` = only by a non-UI root, `unreached` = neither.',
  );
  if (note) console.log(`\n(${note})`);
}
