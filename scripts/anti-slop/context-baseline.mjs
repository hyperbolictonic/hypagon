/**
 * context-baseline.mjs — read a generated context block and say what moved.
 *
 * `measure-context.mjs` writes `docs/CONTEXT.md` and CI fails when it is stale.
 * "Stale" alone sends the reader hunting for a change they may not have made,
 * so the recorded totals are parsed back and diffed against the current tree:
 * a group delta says whether to look at AGENTS.md or at a skill description.
 *
 * The block is generated, so a parse failure means it was edited by hand.
 * Zero dependencies.
 */

/** The groups a block records, in the order `renderBlock` writes them. */
export const CONTEXT_GROUPS = ['instructions', 'skills', 'commands', 'agents'];

/**
 * The totals recorded in a generated block, or null when they cannot be read.
 * Only the group rows and the total row are read; the header is ignored.
 */
export function parseContextBlock(block = '') {
  const totals = {};
  let total = null;
  for (const line of String(block).split(/\r?\n/)) {
    const cells = line.split('|').map((cell) => cell.trim());
    if (cells.length < 4) continue;
    const name = cells[1].replace(/\*/g, '');
    const value = Number(cells[2].replace(/\*/g, ''));
    if (!Number.isFinite(value) || !name) continue;
    if (name === 'total') total = value;
    else if (CONTEXT_GROUPS.includes(name)) totals[name] = value;
  }
  return total === null ? null : { ...totals, total };
}

/**
 * What moved between the recorded block and this tree, largest change first.
 * Empty when they agree. Group-level only: the block records no per-file
 * history, so this says which group to look in, not which line.
 */
export function contextDrift(recorded, report) {
  if (!recorded) return [];
  const rows = [];
  for (const group of CONTEXT_GROUPS) {
    const before = recorded[group] ?? 0;
    const after = report.groups[group]?.tokens ?? 0;
    if (before !== after) rows.push({ label: group, before, after, delta: after - before });
  }
  if (recorded.total !== report.total) {
    rows.push({
      label: 'total',
      before: recorded.total,
      after: report.total,
      delta: report.total - recorded.total,
    });
  }
  return rows.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
}

/** One line per moved group, in the shape the stale-baseline error prints. */
export function formatDrift(rows) {
  return rows
    .map((row) => {
      const sign = row.delta > 0 ? '+' : '';
      const before = String(row.before).padStart(5);
      const after = String(row.after).padStart(5);
      return `    ${row.label.padEnd(12)} ${before} -> ${after}  (${sign}${row.delta})`;
    })
    .join('\n');
}
