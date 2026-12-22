# Gate arming and canaries

- Kit: `0.7.16`, context `lean`
- Date: 2026-12-22

Each gate below was canaried in a throwaway worktree: introduce the
violation, run the gate, record the non-zero exit, then revert. Canaries never
update a baseline, lower a threshold or add an ignore. Nothing from a canary
reaches the branch.

## Batch

```
[gates] 14 gates: 11 armed (modularity, imports, docs, duplicates, encoding, docs-links, surfaces, affordances, baseline-growth, surfaces-doc, affordances-doc), 2 inert (class-literals, chrome), 1 report-only (ui-guidelines), 0 skipped, 0 unknown
```

The two catalog gates (`surfaces-doc`, `affordances-doc`) are repo-owned
`gates.extra` entries added in 0.7.16; they run the kit's
`check-surfaces.mjs --check` and `check-affordances.mjs --check`.

## Inert and report-only

- `class-literals` — `inert`, reason `no-jsx-files`: there are no `.tsx` files
  under `src/`, so the JSX literal scan has nothing to judge.
- `chrome` — `inert`, reason `no-contract`: no chrome contract is configured.
- `ui-guidelines` — `report-only`, reason `all-warn`: every rule is at `warn`,
  so findings cannot fail the gate. One pre-existing finding remains:
  `ui.reduced-motion` at `renderer/index.css:125`.

## Canaries

| Gate | Violation | Command | Observed |
|---|---|---|---|
| `modularity` | new `src/_canary_modularity.ts` with an 82-line function | `node scripts/anti-slop/check-modularity.mjs` | exit 1; clean run `[arming] {"state":"armed","scanned":439}` |
| `imports` | `src/shared/_canary_import.ts` imports `src/main/index.js` | `node scripts/anti-slop/check-imports.mjs` | exit 1 (`Layer violation: src/shared/_canary_import.ts imports src/main/index.ts`); clean run `[arming] {"state":"armed","scanned":439}` |
| `docs` | new `src/_canary_docs.ts` with an undocumented `export const` | `node scripts/anti-slop/check-docs.mjs` | exit 1; clean baseline run `[arming] {"state":"armed","scanned":439}` |
| `duplicates` | identical 62-line body in `src/_canary_dup_a.ts` and `src/_canary_dup_b.ts` | `node scripts/anti-slop/check-duplicates.mjs` | exit 1; clean run `[arming] {"state":"armed","scanned":439}` |
| `encoding` | UTF-8 BOM at the start of a new `src/_canary_enc.txt` | `node scripts/anti-slop/check-encoding.mjs` | exit 1 with `[arming] {"state":"armed","scanned":1019}` on the failing run; clean run `[arming] {"state":"armed","scanned":1018}` |
| `docs-links` | `docs/_canary_links.md` links to a missing relative target | `node scripts/anti-slop/check-docs-links.mjs` | exit 1; clean run `[arming] {"state":"armed","scanned":112}` |
| `surfaces` | two files declare `@surface canary.dup-surface - canary duplicate surface` | `node scripts/anti-slop/check-surfaces.mjs` | exit 1; clean run `[arming] {"state":"armed","scanned":439}` |
| `affordances` | a second `@affordance canary.dup-owner - canary duplicate affordance` owner | `node scripts/anti-slop/check-affordances.mjs` | exit 1; clean run `[arming] {"state":"armed","scanned":439}` |
| `baseline-growth` | add `canary-grown.ts: 1` to `duplicates.files` in `anti-slop.baseline.json` | `node scripts/anti-slop/check-baseline-growth.mjs` | exit 1 (`duplicates: 171 -> 172`); clean run `[arming] {"state":"armed","scanned":2}` |
| `surfaces-doc` | edit a summary in the committed `docs/SURFACES.md` | `node scripts/anti-slop/check-surfaces.mjs --check` | exit 1 (`docs/SURFACES.md is stale: counts agree (31 surfaces)`); clean `[ok] ... matches (31 surfaces)` |
| `affordances-doc` | add a fake owner row to `docs/AFFORDANCES.md` | `node scripts/anti-slop/check-affordances.mjs --check` | exit 1 (`docs/AFFORDANCES.md is stale: counts agree (3 owners)`); clean `[ok] ... matches (3 owners)` |

Every gate above printed `[arming]` on its **failing** run as well as its clean
one: 0.7.15 moves the line before the verdict on every path that judges, so no
armed gate is left `unknown` at the moment the result matters
(`opencode-anti-slop#93`, `#94`, `#96`, `#98`, `#102`). The inert and
report-only gates state their reason instead (`no-jsx-files`, `no-contract`,
`flag`).

`baseline-growth` did not need a canary commit here: detached `HEAD~1` still
carries the committed baseline, so the working-tree growth was compared against
that base (`120843a2`).

## `imports.deny` scan root

0.7.15 keys the import graph repo-relative, so the documented `src/shared/**` ->
`src/main/**` rules match with the starter `imports.src: "src"`. (0.7.14 keyed
it scan-relative, which made all five layer rules inert; `imports.src: "."` was
a local workaround.) `anti-slop.config.json` is back to `"src"`.

Canary with the default config:

```
$ cat src/shared/_canary_import.ts
import '../main/index.js';
export const canary = 1;
$ node scripts/anti-slop/check-imports.mjs
Layer violation: src/shared/_canary_import.ts imports src/main/index.ts (deny: from 'src/shared/**' forbid 'src/main/**')
[arming] {"state":"armed","scanned":440}
[x] Import-boundary check FAILED (1 violation(s)).                      exit 1
$ rm src/shared/_canary_import.ts && node scripts/anti-slop/check-imports.mjs
[arming] {"state":"armed","scanned":439}
[ok] Import-boundary check passed (439 files, no cycles, 5 layer rule(s)).   exit 0
```

Upstream: `opencode-anti-slop#101`.

## Kit issues filed during this upgrade

| Issue | Finding | Status |
|---|---|---|
| `opencode-anti-slop#93` | `check-docs` printed no `[arming]` when a baseline existed | fixed in 0.7.15 |
| `opencode-anti-slop#94` | baseline mode made `modularity` and `docs` unarmable | fixed in 0.7.15 |
| `opencode-anti-slop#95` | release notes named a `upgrade` subcommand that never existed | fixed in 0.7.15 |
| `opencode-anti-slop#96` | `check-class-literals` printed no `[arming]` on the findings path | fixed in 0.7.15 |
| `opencode-anti-slop#98` | `generate-component-index --check` emitted no `[arming]` | fixed in 0.7.15 |
| `opencode-anti-slop#99` | line-ending-only differences read as local edits (canonical line-ending issue) | fixed in 0.7.15 |
| `opencode-anti-slop#100` | CRLF checkout left false `.kit-new` copies and a stale hook | fixed in 0.7.15 |
| `opencode-anti-slop#101` | `imports.deny` compared repo-relative globs against scan-relative paths | fixed in 0.7.15 |
| `opencode-anti-slop#102` | six gates printed no `[arming]` line on the failure path | fixed in 0.7.15 |

Both local workarounds are retired: the `check-docs` patch from `ca00ef9` is
superseded by the kit file (adopted from `.kit-new`, which is deleted), and
`imports.src` is `"src"` again. `kit-files.json` records a normalised hash
(CRLF folded to LF), so all 124 recorded files match the working tree.

## Doctor

```
[upgrade] installed 0.7.15, latest 0.7.15
[ok] up to date: kit, hooks and AGENTS.md protocol are current.

[doctor]
  kit      124 file(s), 0 missing
  hooks    pre-commit v2; pre-push v1
  ci       anti-slop.yml runs the gates
  format   no formatter configured (nothing to drift)
  reuse    unknown (no scripts.reuse), 691 registry entries
  [ok] no install-level defect
```
