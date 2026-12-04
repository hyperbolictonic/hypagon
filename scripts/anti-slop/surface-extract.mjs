/**
 * surface-extract.mjs
 *
 * Source -> surface records. The parsing half of the surface gate, split from
 * `check-surfaces.mjs` so the CLI stays a composition root and the scan can be
 * reused by the component index, reuse registry and reuse scope without
 * pulling in CLI flags or config loading.
 *
 * Zero dependencies. Only tag scanning; no JSX parser (deliberate).
 */

import { readFileSync } from 'node:fs';

import { walk } from './lib.mjs';
import { scanDeclarations } from './surface-scan.mjs';

/** Exports that count as a surface in JSX files. */
const SURFACE_SUFFIX = /(Dialog|View|Pane|Sheet)$/;
/** Extensions a surface can live in. `.jsx` matters: a JS React repo must not
 * read as "0 surfaces, all declared" while dialogs go unchecked. The non-JSX
 * script extensions are scanned for explicit tags only (see below). */
const SURFACE_EXT = ['.tsx', '.jsx', '.ts', '.js', '.mjs', '.cjs'];
const JSX_EXT = /\.(tsx|jsx)$/i;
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

/**
 * Every surface declaration in one file. An explicit `@surface`/`@primitive`
 * tag counts in any scanned extension; suffix detection is JSX-only, because a
 * `.ts` helper named `...View` is not necessarily a UI entry point.
 */
export function extractSurfaces(source, options = {}) {
  const lines = source.split(/\r?\n/);
  const jsx = !options.fileName || JSX_EXT.test(options.fileName);
  const found = [];
  for (const decl of scanDeclarations(source)) {
    const doc = docAbove(lines, decl.line - 1);
    const surface = doc.match(SURFACE_RE);
    const primitive = doc.match(PRIMITIVE_RE);
    const tagged = Boolean(surface || primitive);
    if (!tagged && !(jsx && SURFACE_SUFFIX.test(decl.name))) continue;
    found.push({
      name: decl.name,
      line: decl.line,
      capability: surface?.[1],
      summary: tagText(surface?.[2]),
      primitive: tagText(primitive?.[1]),
      hasDoc: Boolean(doc),
    });
  }
  return found;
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
    for (const entry of extractSurfaces(readFileSync(file.full, 'utf8'), { fileName: file.rel })) {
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
  return { surfaces, primitives, missing, scanned: files.length };
}
