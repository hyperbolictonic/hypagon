/**
 * catalog-doc.mjs — shared `--check` and write-guard plumbing for the two
 * generated catalogs: docs/SURFACES.md (check-surfaces.mjs) and
 * docs/AFFORDANCES.md (check-affordances.mjs).
 *
 * The `@surface` / `@affordance` tags in source are the truth; each catalog is
 * a rendered view of them. A committed view that no longer matches the tags is
 * a lie, so `--check` fails and names the command to fix it; `--write` refuses
 * to replace a non-empty table with an empty one (a wrong `src` would otherwise
 * blank the file). Zero dependencies.
 */

import { existsSync, readFileSync } from 'node:fs';

/** Normalise line endings so a CRLF checkout is not "stale" (same rule as the index). */
export function sameCatalog(actual, expected) {
  const norm = (text) => String(text).replace(/\r\n/g, '\n').replace(/\n+$/, '\n');
  return norm(actual) === norm(expected);
}

/** Data rows in a rendered table: lines whose first cell is a backticked id. */
export function catalogRowCount(text) {
  return (String(text).match(/^\|\s*`/gm) ?? []).length;
}

function plural(unit, count) {
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

/**
 * Compare a committed catalog with freshly rendered text. Prints one verdict
 * and returns the exit code: 0 current; 1 stale, missing, or a scan that found
 * nothing where the file still has rows.
 */
export function checkCatalog({ target, label, expected, rows, unit, srcLabel, run }) {
  if (!existsSync(target)) {
    console.error(`[x] ${label} is missing: run \`${run} --write\` and commit it.`);
    return 1;
  }
  const actual = readFileSync(target, 'utf8');
  if (sameCatalog(actual, expected)) {
    console.log(`[ok] ${label} matches (${plural(unit, rows)}).`);
    return 0;
  }
  const onDisk = catalogRowCount(actual);
  if (rows === 0 && onDisk > 0) {
    console.error(
      `[x] ${label} has ${plural(unit, onDisk)} on disk but the scan found none under '${srcLabel}'.\n` +
        `    Check the configured src; if the removals are real: \`${run} --write --force\`.`,
    );
    return 1;
  }
  console.error(
    `[x] ${label} is stale: ${
      rows === onDisk
        ? `counts agree (${plural(unit, rows)}), so a capability, owner or summary changed`
        : `the tags say ${plural(unit, rows)}, the file has ${plural(unit, onDisk)}`
    }.\n    Run \`${run} --write\` and commit the result.`,
  );
  return 1;
}

/**
 * Refuse to replace a non-empty catalog with an empty table. Returns the exit
 * code: 0 when the write may proceed, 1 when it was refused.
 */
export function guardEmptyWrite({ target, rows, force, label, unit, srcLabel }) {
  if (rows > 0 || force || !existsSync(target)) return 0;
  const onDisk = catalogRowCount(readFileSync(target, 'utf8'));
  if (onDisk === 0) return 0;
  console.error(
    `[x] refusing to blank ${label}: the file has ${plural(unit, onDisk)} but the scan found none under '${srcLabel}'.\n` +
      '    Check the configured src; if the removals are real, pass --force.',
  );
  return 1;
}
