/**
 * arming.mjs — how a gate says whether it could fail.
 *
 * A gate's exit code says pass or fail. It does not say whether the gate looked
 * at anything: a scan over zero files passes just as quietly as a real one. The
 * arming line is that missing fact, and it is a contract rather than a text
 * convention so the batch summary does not have to grep prose.
 *
 *   armed        scanned something it can judge; a defect would fail
 *   inert        nothing it can judge: no JSX, no contract, no baseline, no files
 *   report-only  scanned, but no rule can fail (every rule at warn)
 *   skipped      declined to run (missing dependency, no service)
 *   unknown      said nothing — never counted as armed
 *
 * Zero dependencies. A gate prints one line; run-gates reads the last one.
 */

export const ARMING_STATES = ['armed', 'inert', 'report-only', 'skipped', 'unknown'];

const PREFIX = '[arming] ';

/**
 * Print the one line the batch reads. `reason` is a short slug for an inert or
 * report-only gate (`no-jsx`, `no-contract`, `no-baseline`, `no-ui`, `all-warn`);
 * `scanned` is how many files the gate actually judged, when it knows.
 */
export function reportArming({ state, reason = '', scanned = null } = {}) {
  if (!ARMING_STATES.includes(state)) throw new Error(`unknown arming state: ${state}`);
  const payload = { state };
  if (reason) payload.reason = reason;
  if (typeof scanned === 'number') payload.scanned = scanned;
  // A hook prints gate output verbatim; the line is for the batch, not the human.
  if (process.env.ANTI_SLOP_ARMING === 'off') return;
  console.log(PREFIX + JSON.stringify(payload));
}

/**
 * The last arming line in a gate's output, or null. Only the last one counts:
 * a gate that reports, continues, and reports again should be judged by its
 * final answer. Anything malformed is ignored, not guessed at.
 */
export function parseArming(stdout = '') {
  let found = null;
  for (const line of String(stdout).split(/\r?\n/)) {
    const at = line.indexOf(PREFIX);
    if (at === -1) continue;
    try {
      const parsed = JSON.parse(line.slice(at + PREFIX.length).trim());
      if (parsed && ARMING_STATES.includes(parsed.state)) found = parsed;
    } catch {
      /* malformed line: ignored, so the gate reads as unknown */
    }
  }
  return found;
}

/**
 * Classify one finished gate. The arming line is authoritative; a gate that
 * predates the contract is read from the `[inert]` text it already prints; a
 * silent gate is `unknown`, never `armed`.
 */
export function classifyGate({ stdout = '', stderr = '', status = 0 } = {}) {
  const arming = parseArming(stdout);
  if (arming) return arming;
  if (status === 3) return { state: 'skipped', reason: 'exit-3' };
  if (/\[inert\]/i.test(String(stdout))) return { state: 'inert', reason: 'legacy-inert-text' };
  if (/report-only and cannot fail/i.test(String(stderr) + String(stdout))) {
    return { state: 'report-only', reason: 'legacy-report-only-text' };
  }
  return { state: 'unknown', reason: 'no-arming-line' };
}

/** `12 gates: 8 armed, 4 inert (a, b), 0 report-only, 0 skipped, 0 unknown` */
export function armingSummary(counts = {}) {
  const total = Object.values(counts).reduce((sum, n) => sum + (n?.length ?? 0), 0);
  const named = (state) => {
    const list = counts[state] ?? [];
    return list.length ? `${list.length} ${state} (${list.join(', ')})` : `0 ${state}`;
  };
  return `${total} gates: ${['armed', 'inert', 'report-only', 'skipped', 'unknown'].map(named).join(', ')}`;
}
