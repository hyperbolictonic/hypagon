# Gate arming and canaries

- Kit: `0.7.14`, context `lean`
- Date: 2026-12-11

Each gate below was canaried in a throwaway detached worktree: introduce the
violation, run the gate, record the non-zero exit, then revert. Canaries never
update a baseline, lower a threshold or add an ignore. Nothing from a canary
reaches the branch.

## Batch

```
[gates] 12 gates: 9 armed (modularity, imports, docs, duplicates, encoding, docs-links, surfaces, affordances, baseline-growth), 2 inert (class-literals, chrome), 1 report-only (ui-guidelines), 0 skipped, 0 unknown in 6.1s (tree 74e7ebae).
```

## Inert and report-only

- `class-literals` — `inert`, reason `no-jsx-files`: there are no `.tsx` files
  under `src/`, so the JSX literal scan has nothing to judge.
- `chrome` — `inert`, reason `no-contract`: no chrome contract is configured.
- `ui-guidelines` — `report-only`, reason `all-warn`: every rule is at `warn`,
  so findings cannot fail the gate. One pre-existing finding remains:
  `ui.reduced-motion` at `renderer/index.css:125`.

## Docs arming fix

`check-docs` used to exit before printing `[arming]` whenever a baseline
existed, so `run-gates` counted `docs` as `unknown` even though the scan ran.
Commit `ca00ef9` reports `armed` (or `report-only`) before both baseline exits.
Upstream: `opencode-anti-slop#93`.

## Canaries

| Gate | Violation | Command | Observed |
|---|---|---|---|
| `modularity` | new `src/canary-modularity.ts` with an 81-line function | `node scripts/anti-slop/check-modularity.mjs` | exit 1; clean run `[arming] {"state":"armed","scanned":439}` |
| `imports` | `src/shared/_canary_import.ts` imports `src/main/index.js` | `node scripts/anti-slop/check-imports.mjs` | exit 1 (`Layer violation`); clean run `[arming] {"state":"armed","scanned":733}` |
| `docs` | new `src/canary-docs.ts` with an undocumented `export const` | `node scripts/anti-slop/check-docs.mjs` | exit 1; `[arming] {"state":"armed","scanned":440}` |
| `duplicates` | identical 62-line body in `src/canary-dup-a.ts` and `src/canary-dup-b.ts` | `node scripts/anti-slop/check-duplicates.mjs` | exit 1; `[arming] {"state":"armed","scanned":441}` |
| `encoding` | UTF-8 BOM at the start of a new `canary-encoding.txt` | `node scripts/anti-slop/check-encoding.mjs` | exit 1; clean run `[arming] {"state":"armed","scanned":1015}` |
| `docs-links` | `docs/canary-links.md` links to a missing relative target | `node scripts/anti-slop/check-docs-links.mjs` | exit 1; clean run `[arming] {"state":"armed","scanned":111}` |
| `surfaces` | two files declare `@surface canary.duplicate-surface - canary duplicate surface` | `node scripts/anti-slop/check-surfaces.mjs` | exit 1; clean run `[arming] {"state":"armed","scanned":439}` |
| `affordances` | a second `@affordance deck.orb-drag - drag the orb to dock it` owner | `node scripts/anti-slop/check-affordances.mjs` | exit 1; clean run `[arming] {"state":"armed","scanned":439}` |
| `baseline-growth` | add `canary-grown.ts: 1` to `duplicates.files` in `anti-slop.baseline.json` | `node scripts/anti-slop/check-baseline-growth.mjs` | exit 1 (`duplicates: 171 -> 172`); clean run `[arming] {"state":"armed","scanned":2}` |

Only `docs`, `duplicates` and `surfaces` print `[arming]` before their failure
exit; the other gates exit before the line, so their arming state is recorded
from the clean run. The canary is the non-zero exit; the clean run proves the
gate was armed, not inert. Upstream: `opencode-anti-slop#102`.

`baseline-growth` did not need a canary commit here: detached `HEAD~1` still
carries the committed baseline, so the working-tree growth was compared against
that base (`80052ded`).

### `imports.deny` scan root

The gate documents `from`/`forbid` as repo-relative globs, but it builds graph
keys relative to the scan root. With the starter `imports.src: "src"` the
configured `src/shared/**` -> `src/main/**` rule never matched, so the five
layer rules were inert while the gate reported `armed` for cycles.

`anti-slop.config.json` now sets `imports.src: "."` so the documented
repo-relative rules match. The canary above runs with the default command and
fails as expected. Upstream: `opencode-anti-slop#101`.

## Kit issues filed during this upgrade

| Issue | Finding |
|---|---|
| `opencode-anti-slop#93` | `check-docs` printed no `[arming]` when a baseline existed; patched locally until upstream lands |
| `opencode-anti-slop#100` | CRLF checkouts make unchanged kit files look locally edited (false `.kit-new`, stale hook) |
| `opencode-anti-slop#101` | `imports.deny` compared repo-relative globs against scan-relative paths |
| `opencode-anti-slop#102` | six gates print no `[arming]` line on the failure path |

## Doctor

```
[upgrade] installed 0.7.14, latest 0.7.14
[ok] up to date: kit, hooks and AGENTS.md protocol are current.

[doctor]
  kit      123 file(s), 0 missing
  hooks    pre-commit v2; pre-push v1
  ci       anti-slop.yml runs the gates
  format   no formatter configured (nothing to drift)
  reuse    unknown (no scripts.reuse), 691 registry entries
  [ok] no install-level defect
```
