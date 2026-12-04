#!/usr/bin/env node
/**
 * install-hooks.mjs — wire the anti-slop gates into git hooks of a repo.
 *
 *   pre-commit : checks ONLY staged JS/TS files with check-modularity
 *                (blocking) + reports duplicates (non-blocking). Fast, and
 *                never blocked by legacy code.
 *   pre-push   : full duplicates + imports + encoding + docs-link gates
 *                (blocking) + lint/typecheck/test via `npm run <script>
 *                --if-present`.
 *
 * Run from the target repo root:  node scripts/anti-slop/install-hooks.mjs [--force]
 * Existing hooks are never overwritten without --force.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const force = process.argv.includes('--force');
const preCommitOnly = process.argv.includes('--pre-commit-only');
if (process.argv.includes('-h') || process.argv.includes('--help')) {
  console.log('Usage: node scripts/anti-slop/install-hooks.mjs [--force] [--pre-commit-only]');
  console.log('  --pre-commit-only: skip the pre-push gate. Use when legacy duplication or');
  console.log('  size violations exist repo-wide — pre-push would block every push until');
  console.log('  the cleanup lands. Install the full pair once the gates pass.');
  process.exit(0);
}

const cwd = process.cwd();
const gitDir = existsSync(path.join(cwd, '.git')) ? path.join(cwd, '.git') : null;

if (!gitDir) {
  console.error('No .git directory here. Run from the root of a git repository.');
  process.exit(1);
}

const hooksDir = path.join(gitDir, 'hooks');
mkdirSync(hooksDir, { recursive: true });

const PRE_COMMIT = `#!/bin/sh
# anti-slop pre-commit gate (installed by scripts/anti-slop/install-hooks.mjs)
staged=$(git diff --cached --name-only --diff-filter=ACMR | grep -E '\\.(ts|tsx|js|jsx|mjs|mts)$' | grep -v '^scripts/anti-slop/')
[ -z "$staged" ] && exit 0

echo "[anti-slop] modularity check on staged files..."
# shellcheck disable=SC2086
node scripts/anti-slop/check-modularity.mjs $staged || exit 1

echo "[anti-slop] docs check on staged files..."
# shellcheck disable=SC2086
node scripts/anti-slop/check-docs.mjs $staged || exit 1

echo "[anti-slop] import-boundary report (non-blocking; cycles are tree-wide)..."
node scripts/anti-slop/check-imports.mjs --report-only || true

echo "[anti-slop] surface gate (two entry points doing one job)..."
node scripts/anti-slop/check-surfaces.mjs || exit 1

echo "[anti-slop] reuse trigger (advisory; new surfaces propose /reuse)..."
node scripts/anti-slop/reuse-scope.mjs --base HEAD || true

echo "[anti-slop] duplicate-code report (non-blocking; sensitivity from anti-slop.config.json):"
node scripts/anti-slop/check-duplicates.mjs --threshold 0 --summary || true

exit 0
`;

const PRE_PUSH = `#!/bin/sh
# anti-slop pre-push gate (installed by scripts/anti-slop/install-hooks.mjs)
echo "[anti-slop] duplicate-code gate..."
node scripts/anti-slop/check-duplicates.mjs || exit 1

echo "[anti-slop] import-boundary gate..."
node scripts/anti-slop/check-imports.mjs || exit 1

echo "[anti-slop] encoding gate (mojibake / BOM / corrupt markers)..."
node scripts/anti-slop/check-encoding.mjs || exit 1

echo "[anti-slop] docs link gate (broken links, anchors, local-disk references)..."
node scripts/anti-slop/check-docs-links.mjs || exit 1

echo "[anti-slop] class-literal drift gate (re-spelled layout skeletons)..."
node scripts/anti-slop/check-class-literals.mjs || exit 1

echo "[anti-slop] surface gate (two entry points doing one job)..."
node scripts/anti-slop/check-surfaces.mjs || exit 1

echo "[anti-slop] project checks (lint/typecheck/test; skips are printed, not hidden)..."
node scripts/anti-slop/run-project-checks.mjs || exit 1

# Advisory only: print a review nudge when review-scope says this change is big
# or touches a risk path, and stay silent otherwise. Never blocks the push.
review_note=$(node scripts/anti-slop/review-scope.mjs 2>/dev/null || true)
case "$review_note" in
  *"[review] needed"*)
    printf '%s\n' "$review_note"
    echo "[anti-slop] nudge: run /review (read-only) before pushing - it costs tokens, so it is your call."
    ;;
esac

exit 0
`;

/** The marker every hook this kit writes carries. */
const SIGNATURE = 'installed by scripts/anti-slop/install-hooks.mjs';

/** True when an existing hook was written by this kit, so it is ours to refresh. */
function isKitHook(dest) {
  try {
    return readFileSync(dest, 'utf8').includes(SIGNATURE);
  } catch {
    return false;
  }
}

const writeHook = (name, body) => {
  const dest = path.join(hooksDir, name);
  if (existsSync(dest) && !force) {
    if (!isKitHook(dest)) {
      console.error(`[skip] ${name} already exists and was not written by the kit (use --force to overwrite)`);
      return;
    }
    // Kit-owned: an upgrade must reach it, or a repo keeps a hook missing the
    // gates added since it was installed. Refresh, and say so.
    console.log(`[refresh] ${name} (kit-owned hook)`);
  }
  writeFileSync(dest, body, { mode: 0o755 });
  console.log(`[ok] wrote ${path.relative(cwd, dest)}`);
};

writeHook('pre-commit', PRE_COMMIT);
if (preCommitOnly) {
  console.log('[skip] pre-push (--pre-commit-only)');
} else {
  writeHook('pre-push', PRE_PUSH);
}

console.log(`
Notes:
- Hooks require core.hooksPath to be unset (default). Verify: git config core.hooksPath
- Pre-commit only checks staged files, so pre-existing violations elsewhere do not block.
- To bypass once in an emergency: git commit --no-verify (use sparingly; it defeats the gate).
`);
