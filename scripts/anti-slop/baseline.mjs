/**
 * baseline.mjs — the ratchet: gates fail only on violations NEWER than the
 * committed `anti-slop.baseline.json` snapshot, so adopting a repo with legacy
 * debt does not require a big-bang cleanup. Counts must only go down; growing
 * a file's count beyond its baseline (or introducing a new file with debt) is
 * a failure. Shrinking is always allowed, with a hint to re-snapshot.
 *
 * Zero dependencies (Node >= 18, ESM). Used by check-duplicates (per-file
 * duplicated-line counts), check-modularity (per-file/per-kind violation
 * counts), check-docs (per-file undocumented-export counts), and
 * check-imports (cycle identity sets — deny-rule violations are never
 * baselined, since rules are declared deliberately).
 */

import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Default baseline path: gates auto-ratchet when this file exists at the repo root. */
export const BASELINE_FILE = 'anti-slop.baseline.json';
const BASELINE_COMMENT =
  'Ratchet baseline: gates fail only on violations newer than this snapshot. ' +
  'Shrink it after cleanup with <gate> --update-baseline; do not grow it to absorb new debt.';

/** Parse a JSON file, tolerating a UTF-8 BOM. PowerShell 5.1 `Set-Content
 * -Encoding utf8` and several editors write one; without this, a baseline
 * written that way silently reads as absent (ratchet disabled) and a later
 * --update-baseline replaces every other gate's section. */
function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

/** Load a baseline snapshot; null when the file is absent, warn+null when unparsable. */
export function loadBaseline(file = BASELINE_FILE) {
  const abs = path.resolve(file);
  if (!existsSync(abs)) return null;
  try {
    return readJson(abs);
  } catch (err) {
    console.error(`[warn] Could not parse baseline ${file} (${err.message}); running without baseline.`);
    return null;
  }
}

/** Write a baseline snapshot with sorted keys so diffs stay stable. Merges with
 * an existing file per top-level section, so each gate's --update-baseline
 * only refreshes its own section instead of clobbering the others. */
export function saveBaseline(file, snapshot) {
  const abs = path.resolve(file);
  let existing = {};
  if (existsSync(abs)) {
    try {
      existing = readJson(abs) ?? {};
    } catch {
      existing = {}; // unparsable baseline gets replaced wholesale
    }
  }
  const merged = sortDeep({ ...existing, ...sortDeep(snapshot), _comment: BASELINE_COMMENT });
  const out = `${JSON.stringify(merged, null, 2)}\n`;
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, out);
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, sortDeep(v)]),
    );
  }
  return value;
}

/** Compare per-file counts against a baseline { rel: count }. New = file unseen or count grew. */
export function compareCounts(current, baselineFiles) {
  const base = baselineFiles ?? {};
  const newDebt = [];
  const improved = [];
  for (const [rel, count] of Object.entries(current)) {
    const accepted = base[rel];
    if (accepted === undefined) {
      if (count > 0) newDebt.push({ rel, count, accepted: 0 });
      continue;
    }
    if (count > accepted) newDebt.push({ rel, count, accepted });
    else if (count < accepted) improved.push({ rel, count, accepted });
  }
  return { newDebt, improved };
}

/** Compare per-file/per-kind counts against a baseline { rel: { kind: count } }. */
export function compareKindCounts(current, baselineFiles) {
  const base = baselineFiles ?? {};
  const newDebt = [];
  const improved = [];
  for (const [rel, kinds] of Object.entries(current)) {
    const accepted = base[rel] ?? {};
    for (const [kind, count] of Object.entries(kinds)) {
      if (count > (accepted[kind] ?? 0)) newDebt.push({ rel, kind, count, accepted: accepted[kind] ?? 0 });
      else if (count < (accepted[kind] ?? 0)) improved.push({ rel, kind, count, accepted: accepted[kind] ?? 0 });
    }
  }
  return { newDebt, improved };
}

/** Compare an identity set (e.g. cycle keys) against a baseline array. */
export function compareSets(current, baselineItems) {
  const base = new Set(baselineItems ?? []);
  const added = current.filter((k) => !base.has(k));
  const removed = (baselineItems ?? []).filter((k) => !current.includes(k));
  return { added, removed };
}

/**
 * Total units a baseline section records. A section is `{ files: {...}, ... }`
 * where a file's value is a count, a `{ kind: count }` map, or a list of
 * identities (cycles): numbers sum, objects sum their kinds, arrays count
 * entries. Anything else counts as zero rather than throwing on a hand-edited
 * baseline.
 */
export function baselineTotals(baseline = {}) {
  const totals = {};
  for (const [section, data] of Object.entries(baseline ?? {})) {
    if (section === '_comment') continue;
    const files = data?.files ?? {};
    totals[section] = Object.values(files).reduce((sum, value) => {
      if (Array.isArray(value)) return sum + value.length;
      if (value && typeof value === 'object') {
        return sum + Object.values(value).reduce((n, count) => n + (Number(count) || 0), 0);
      }
      return sum + (Number(value) || 0);
    }, 0);
  }
  return totals;
}

/**
 * Compare two committed baseline snapshots. This is the PR invariant the
 * ratchet needs: `baselineGate` refuses to *write* a larger baseline unless
 * `--force`, but a hand edit or a forced update still lands, and nothing
 * compares the result against the merge base. Growth here means accepted debt
 * increased, which is exactly what the baseline is supposed to prevent.
 */
export function baselineDelta(base, current) {
  const before = baselineTotals(base);
  const after = baselineTotals(current);
  const sections = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .sort()
    .map((section) => ({ section, before: before[section] ?? 0, after: after[section] ?? 0 }))
    .filter((entry) => entry.before !== 0 || entry.after !== 0);
  const grew = sections.filter((entry) => entry.after > entry.before);
  return { sections, grew };
}

/** Total of a per-file map: numbers, or per-kind objects when kindCounts. */
function sectionTotal(files, kindCounts) {
  return Object.values(files ?? {}).reduce(
    (n, v) => n + (kindCounts ? Object.values(v ?? {}).reduce((a, b) => a + b, 0) : v),
    0,
  );
}

/** One warning when the snapshot's config differs from the current config: the
 * per-file delta is then not comparable, even though the totals look comparable.
 * Only the fields the current version stamps are compared, so a baseline from an
 * older version carrying a policy knob (e.g. threshold) does not warn forever. */
function reportConfigDrift(section, previous, extra) {
  if (!previous?.config || !extra?.config) return;
  const keys = Object.keys(extra.config).sort();
  const before = Object.fromEntries(keys.map((key) => [key, previous.config[key]]));
  const after = Object.fromEntries(keys.map((key) => [key, extra.config[key]]));
  if (JSON.stringify(before) === JSON.stringify(after)) return;
  console.error(
    `[warn] ${section} baseline config was ${JSON.stringify(before)}; current is ${JSON.stringify(after)}.\n` +
      '       The delta is not comparable; re-snapshot deliberately.',
  );
}

/** `--dry-run` body: the same three outcomes as the real run, writing nothing. */
function printPlan({ section, target, previous, current, total, oldTotal, unit, kindCounts, moved, refused }) {
  if (oldTotal === null) {
    console.log(
      `[plan] ${section}: no baseline section at ${target}; would record ${total} ${unit} ` +
        `across ${Object.keys(current).length} file(s).`,
    );
  } else {
    const verb = total > oldTotal ? 'grows' : total < oldTotal ? 'shrinks' : 'unchanged';
    console.log(`[plan] ${section}: ${oldTotal} -> ${total} ${unit} (${verb})`);
    const { newDebt, improved } = kindCounts
      ? compareKindCounts(current, previous.files)
      : compareCounts(current, previous.files);
    const relocation = total === oldTotal && moved ? '; the file set moved' : '';
    console.log(
      `[plan] ${improved.length} file(s) would improve, ${newDebt.length} would grow or appear${relocation}.`,
    );
  }
  console.log(
    `[plan] dry run: nothing written. ` +
      (refused ? 'This run would be refused; fix the growth first.' : 'Re-run without --dry-run to write it.'),
  );
}

/** Refuse a stray --dry-run: it reads as report mode and someone will script it. */
export function validateBaselineArgs(args) {
  if (args.dryRun && !args.updateBaseline) {
    console.error('[x] --dry-run only applies to --update-baseline: it reports what a snapshot would write.');
    process.exit(2);
  }
}

/** Refuse a non-default baseline target unless `--force`: a standalone snapshot
 * holds one section, and copying it over the repo baseline drops the others.
 * Compares resolved absolute paths, case-insensitively on win32. */
export function guardBaselinePath({ args, section }) {
  const target = path.resolve(args.baseline ?? BASELINE_FILE);
  const repoBaseline = path.resolve(BASELINE_FILE);
  const sameFile =
    process.platform === 'win32'
      ? target.toLowerCase() === repoBaseline.toLowerCase()
      : target === repoBaseline;
  if (!sameFile && !args.force) {
    console.error(
      `[x] refusing to write a single-section baseline to ${target}\n` +
        `    A snapshot holds only "${section}"; copying it over the repo baseline\n` +
        `    (${repoBaseline}) drops the sections it does not contain.\n` +
        '    Run without --baseline to merge into the repo baseline, or pass --force\n' +
        '    for a deliberate standalone snapshot.',
    );
    return 'fail';
  }
  if (!sameFile) {
    console.error(
      `[warn] writing a standalone snapshot to ${target} (--force); it holds only "${section}".\n` +
        `       Do not copy it over ${repoBaseline}.`,
    );
  }
  return 'ok';
}

/** The `--update-baseline` branch: path guard, growth guard, dry-run, write. */
function updateBaseline({ args, section, current, kindCounts, extra, unit }) {
  if (guardBaselinePath({ args, section }) === 'fail') return 'fail';
  const file = args.baseline ?? BASELINE_FILE;
  const target = path.resolve(file);

  const total = sectionTotal(current, kindCounts);
  const previous = loadBaseline(file)?.[section];
  let refused = false;
  let oldTotal = null;
  let moved = false;

  if (previous?.files) {
    oldTotal = sectionTotal(previous.files, kindCounts);
    moved = Object.keys(previous.files).sort().join('\n') !== Object.keys(current).sort().join('\n');
    if (total > oldTotal) {
      if (!args.force) {
        console.error(
          `[x] Refusing to update the baseline: ${section} would grow ${oldTotal} -> ${total} ${unit}.\n` +
            '    The baseline records accepted debt; it must not absorb new debt.\n' +
            '    Fix the new debt first. To accept it deliberately, re-run with --force.',
        );
        refused = true;
      } else {
        console.error(`[warn] baseline grows ${oldTotal} -> ${total} ${unit} (--force accepted).`);
      }
    } else if (total === oldTotal && moved) {
      console.error(
        `[warn] ${section} total unchanged (${total} ${unit}) but the files changed - ` +
          'this looks like relocated debt (A -> B). The debt still exists; fix the move, not the baseline.',
      );
    }
  }
  reportConfigDrift(section, previous, extra);

  if (args.dryRun) {
    printPlan({ section, target, previous, current, total, oldTotal, unit, kindCounts, moved, refused });
    return refused ? 'fail' : 'ok';
  }
  if (refused) return 'fail';

  saveBaseline(file, { [section]: { files: current, ...extra } });
  console.log(`[ok] Baseline written to ${file} (${total} ${unit} across ${Object.keys(current).length} file(s)).`);
  console.log('    Commit it. The gate now fails only on NEW debt; shrink the baseline as you clean up.');
  return 'ok';
}

/**
 * Shared ratchet flow for count-based gates (duplicates/docs/modularity).
 *
 * - `--update-baseline`: writes `{ [section]: { files: current, ...extra } }`
 *   and returns 'ok' (exit 0 in the gate). It refuses to grow the total
 *   (`total` may only fall or stay level) unless `--force` is passed, and warns
 *   when the total is unchanged but the file set moved - that is relocated
 *   debt, not a cleanup. The write target must be the repo baseline unless
 *   `--force`: a standalone snapshot holds one section, and copying it over the
 *   baseline drops the others. `--dry-run` (only with this flag) prints the
 *   same decision and writes nothing; `extra.config` is compared on read and
 *   warns when the scan shape changed.
 * - baseline file exists: fails only on NEW debt (unseen file or grown count)
 *   and returns 'fail'; otherwise 'ok' with an --update-baseline hint when
 *   files improved.
 * - no baseline: returns 'none' so the gate falls through to its own gate logic.
 *
 * `kindCounts` compares `{ rel: { kind: count } }` instead of `{ rel: count }`.
 */
export function baselineGate({ args, section, current, kindCounts = false, extra = {}, unit, showKind = false, fixLine }) {
  if (args.dryRun && !args.updateBaseline) {
    console.error('[x] --dry-run only applies to --update-baseline: it reports what a snapshot would write.');
    process.exit(2);
  }
  if (args.updateBaseline) return updateBaseline({ args, section, current, kindCounts, extra, unit });
  const baseline = loadBaseline(args.baseline);
  if (!baseline?.[section]) return 'none';
  reportConfigDrift(section, baseline[section], extra);
  const { newDebt, improved } = kindCounts
    ? compareKindCounts(current, baseline[section].files)
    : compareCounts(current, baseline[section].files);
  if (newDebt.length === 0) {
    console.log(`[ok] ${section} check passed within baseline (0 new${improved.length > 0 ? ' — review with --dry-run, then --update-baseline to lock in the cleanup' : ''}).`);
    return 'ok';
  }
  console.error(`[x] NEW ${unit} beyond baseline (${newDebt.length} file(s)):`);
  for (const d of newDebt.slice(0, 20)) {
    console.error(showKind
      ? `    ${d.rel}: [${d.kind}] count ${d.count} (accepted: ${d.accepted})`
      : `    ${d.rel}: ${d.count} ${unit} (accepted: ${d.accepted})`);
  }
  console.error(
    `    ${fixLine}\n` +
    '    The baseline records accepted debt — do NOT update it to absorb new debt.'
  );
  return 'fail';
}
