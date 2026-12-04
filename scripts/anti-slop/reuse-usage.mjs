/**
 * reuse-usage.mjs
 *
 * "Is this export actually shared?" — counts the importing modules for each
 * documented export and whether the imported binding is used in the importer's
 * body, not just imported. A binding that is imported and never referenced is a
 * re-export or dead wiring; a binding imported by two or more modules is shared.
 *
 * Relative and path-aliased specifiers (resolved with the same probe as the
 * import gate), including named re-exports so a barrel counts as an importer.
 * No network, no model, no dependency.
 */

import { readFileSync } from 'node:fs';

import { stripComments, walk } from './lib.mjs';
import { resolveSpecifier } from './check-imports.mjs';

const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts'];

const NAMED = /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+['"]([^'"]+)['"]/g;
const DEFAULT = /import\s+(?:type\s+)?([A-Za-z_$][\w$]*)\s*(?:,\s*\{[^}]*\})?\s+from\s+['"]([^'"]+)['"]/g;
const NAMESPACE = /import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]/g;
const REEXPORT = /export\s+(?:type\s+)?\{([^}]*)\}\s+from\s+['"]([^'"]+)['"]/g;

/** Named bindings from one import clause: `a, b as c, type D` -> a, c (D skipped). */
function namedBindings(clause) {
  return clause
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part && !/^type\s+/.test(part))
    .map((part) => {
      const as = part.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      return as ? { imported: as[1], local: as[2] } : { imported: part, local: part };
    })
    .filter((entry) => /^[A-Za-z_$][\w$]*$/.test(entry.imported));
}

/** Import clauses in one source: [{ spec, names: [{ imported, local }] }]. */
export function parseImports(source) {
  const text = stripComments(source);
  const found = [];
  for (const match of text.matchAll(NAMED)) {
    if (/^import\s+type\s+\{/.test(match[0])) continue;
    found.push({ spec: match[2], names: namedBindings(match[1]), statement: match[0] });
  }
  for (const match of text.matchAll(DEFAULT)) {
    found.push({ spec: match[2], names: [{ imported: 'default', local: match[1] }], statement: match[0] });
  }
  for (const match of text.matchAll(NAMESPACE)) {
    found.push({ spec: match[2], names: [{ imported: '*', local: match[1] }], statement: match[0] });
  }
  return found;
}

/**
 * Named re-exports in one source: `export { a, b as c } from './x'`. A barrel
 * is an importer even though it never names the binding in its own body, and
 * skipping these made every barrel-consumed export look unused.
 */
export function parseReExports(source) {
  const text = stripComments(source);
  const found = [];
  for (const match of text.matchAll(REEXPORT)) {
    if (/^export\s+type\s+\{/.test(match[0])) continue;
    found.push({ spec: match[2], names: namedBindings(match[1]) });
  }
  return found;
}

/** Whether a local binding is referenced outside its own import clause. */
export function isWired(source, statement, local) {
  const body = stripComments(source).split(statement).join(' ');
  return new RegExp(`\\b${local.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(body);
}

/**
 * Usage per `file#export`: `{ importers, wired }` where both are sets of
 * importer paths. Keys use the export's declared name, so `default` is its own.
 * `aliases` resolves path aliases (`@/foo`) the same way the import gate does.
 */
export function buildUsage(srcAbs, { aliases = [] } = {}) {
  const files = walk(srcAbs, srcAbs, { extensions: EXTENSIONS });
  const usage = new Map();
  const record = (key) => {
    const found = usage.get(key) ?? { importers: new Set(), wired: new Set() };
    usage.set(key, found);
    return found;
  };
  for (const file of files) {
    const source = readFileSync(file.full, 'utf8');
    for (const imported of parseImports(source)) {
      const target = resolveSpecifier(file.full, imported.spec, srcAbs, aliases);
      if (!target) continue;
      for (const name of imported.names) {
        const entry = record(`${target}#${name.imported}`);
        entry.importers.add(file.rel);
        if (isWired(source, imported.statement, name.local)) entry.wired.add(file.rel);
      }
    }
    for (const reexport of parseReExports(source)) {
      const target = resolveSpecifier(file.full, reexport.spec, srcAbs, aliases);
      if (!target) continue;
      for (const name of reexport.names) {
        // A re-export is wiring by definition: the barrel's body is the export.
        const entry = record(`${target}#${name.imported}`);
        entry.importers.add(file.rel);
        entry.wired.add(file.rel);
      }
    }
  }
  return usage;
}

/** Usage for one entry: shared (2+ importers), local (1), unused (0). */
export function usageFor(usage, file, name) {
  const record = usage.get(`${file}#${name}`);
  const importers = record ? record.importers.size : 0;
  const wired = record ? record.wired.size : 0;
  return {
    importers,
    wired,
    tier: importers >= 2 ? 'shared' : importers === 1 ? 'local' : 'unused',
  };
}
