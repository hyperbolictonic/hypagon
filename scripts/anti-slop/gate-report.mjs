/**
 * gate-report.mjs — shared `--summary` rendering for list-printing gates.
 *
 * `--summary` changes rendering only. It never changes what a gate scans, the
 * severities it applies, its exit code, or the arming line it prints. Every
 * gate keeps calling reportArming() exactly as before, in both modes. A summary
 * may hide sibling rows, never a failure: a gate that fails still exits 1.
 *
 * Counts are always printed in both modes; only the detail rows are capped, and
 * a hidden tail names how many were withheld so a summary never reads as the
 * whole list.
 *
 * Zero dependencies. Used by the gates that print a list of findings. The gates
 * that already had their own summary (duplicates, ui-guidelines) keep it.
 */

/** The phrase every hidden tail ends with; one definition, so it cannot drift. */
export const HIDDEN_HINT = 'run without --summary to see them';

/**
 * Cap a row list for `summary` mode. `full` always returns every row and hides
 * none, so the caller's full-mode rendering stays byte-identical.
 */
export function capRows(rows, mode, limit = 10) {
  if (mode !== 'summary') return { shown: rows, hidden: 0 };
  const shown = rows.slice(0, limit);
  return { shown, hidden: rows.length - shown.length };
}

/** One line saying how many rows a summary hid; prints nothing when none were. */
export function printHidden(hidden, unit = 'finding(s)') {
  if (!hidden) return;
  console.log(`  ${hidden} more ${unit} hidden - ${HIDDEN_HINT}`);
}

/**
 * Rows deduped by key, first occurrence kept, order preserved. For gates that
 * group by rule or file, a summary can show one row per group instead of ten
 * rows from the same file.
 */
export function firstPerKey(rows, keyOf) {
  const seen = new Set();
  const kept = [];
  for (const row of rows) {
    const key = keyOf(row);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(row);
  }
  return kept;
}
