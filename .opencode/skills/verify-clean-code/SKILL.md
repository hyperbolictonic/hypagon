---
name: Verify Clean Code
description: Deterministic verification at commit time — one batched gates pass plus lint, typecheck and tests. Load once per change set, immediately before committing; an unchanged tree is a no-op.
---

# Verify Clean Code

A change is not ready when the code works; it is ready when the checks pass.
Run this once per change set, immediately before committing — not after every
edit. One command runs every blocking gate:

```sh
node scripts/anti-slop/run-gates.mjs   # `npm run gates` where the repo defines it
```

It is a no-op when the working tree has not changed since the last passing run,
so repeating it costs one short command, not another full verification. Use
`--force` only when you changed a gate or its config.

## 1. Standard verification (in this order)

1. **Typecheck** — e.g. `tsc --noEmit` (or the repo's `typecheck` script).
2. **Lint** — the repo's `lint` script. Fix violations you introduced; do not
   disable rules or add `eslint-disable` comments to pass.
3. **Targeted tests** — run only tests covering the files you changed first;
   the full suite only if the change is cross-cutting.

## 2. Duplicate-code check

The batch above covers this. Run the single gate only to debug a failure it reported:

```sh
node scripts/anti-slop/check-duplicates.mjs
```

It tokenizes the source tree and fails when copy-paste duplication exceeds the
threshold (defaults tuned for typical repos; adjust in the target repo if it
has legacy duplication). If it flags your new code: extract into the existing
shared module (see reuse-before-create) rather than adjusting the threshold.
Never weaken the check to make it pass. Repos with a committed
`anti-slop.baseline.json` instead fail only on duplication newer than the
baseline — do not update the baseline to absorb your new debt. If the total is
unchanged after your change, you relocated debt rather than removing it: the
clone still exists, now harder to find. Fix the structure. The gate enforces
this: `--update-baseline` refuses to grow the total and warns when the file set
moves at an unchanged total; `--force` exists for a deliberate owner decision,
not as a convenience.

## 3. Modularity check

The batch above covers this. Run the single gate only to debug a failure it reported:

```sh
node scripts/anti-slop/check-modularity.mjs
```

Flags files over ~500 lines, functions over ~80, and classes with > ~10
public methods. The files you touched must pass. If the repo has pre-existing
violations elsewhere, report them — do not drive-by-fix unrelated files.
With a committed baseline, the gate fails only on violations beyond it.

## 4. Import-boundary check

```sh
node scripts/anti-slop/check-imports.mjs
```

Fails on circular dependencies and on any `imports.deny` layer rules the repo
has declared. A cycle means two responsibilities are fused — extract the shared
part into a module both can import; never fix a cycle with a re-export shim.

## 5. Documentation of shared exports

Every shared component, hook, util, service, or type you added or changed must
carry a one-line JSDoc above the export:

```ts
/** Renders the standard 2-column page shell; use for any new listing/settings page. */
export function TwoColumnLayout({ sidebar, children }: TwoColumnLayoutProps) {
```

This is mechanically enforced: `node scripts/anti-slop/check-docs.mjs` fails on
undocumented exports (the pre-commit hook runs it on staged files). Rerun
`node scripts/anti-slop/generate-component-index.mjs` after adding or removing
shared exports, and confirm the new entries show their description (not `-`) in
`docs/COMPONENT_INDEX.md`.

## 6. Testing discipline

The gates run the repo's tests; they cannot judge test quality. Apply these
rules to every test you write or touch:

- **Assert behavior, not implementation.** If a test breaks when you refactor
  without changing behavior, it is testing internals — rewrite it against the
  public surface.
- **Watch a new test fail once.** Run it against the unfixed code (or
  deliberately break the assertion) before trusting it. A test that has never
  failed may verify nothing.
- **Never weaken an existing assertion to make a test pass.** If the
  assertion is genuinely wrong, change the code or delete the test — and say
  which you did and why in the task report.
- **Reuse the repo's test factories and fixtures.** Tests follow the same
  reuse-before-create rules as production code: a second hand-copied test
  setup is extraction time, not a third copy.
- **One behavior per test; table-driven cases over near-identical copies.**
- **Do not write tests to hit a coverage number.** A hollow test that
  executes code without verifying anything is worse than the gap it hides.

If the repo enables `duplicates.includeTests` in `anti-slop.config.json`,
the duplicate gate watches test files too — the same Rule of Two applies
inside suites.

## 7. If the task was a refactor, review what you may have missed

Gates catch duplication that exists; they cannot catch load-bearing logic left
in the wrong layer or a skeleton built twice with different fillings. When the
task extracted components, merged duplicated flows, or moved rules between
files, run the `abstraction-review` skill before reporting, and include its
"Second-order opportunities" list in the report.

If the task de-slopped **existing** code, also apply the `deslopping`
redistribution test and include the band map in the report: a split whose
membership came from the old file's comments or line order is slop
redistribution, even when every gate is green.

## 8. Propose an independent review

`node scripts/anti-slop/review-scope.mjs` decides whether review is warranted —
size (≥5 files / ≥200 lines), renames, or a risk path — and prints
`[review] needed` with reasons, or `[review] skip`. It is deterministic and
free. Then:

- **`review.enabled: false`** — the repo already has a review system of its own.
  Do not run `/review`, do not propose it, and skip the cadence question in
  `/deslop` autopilot. Say so once in the report and carry on; the gates are
  unaffected.
- **`review.autonomy: "ask"` (default)** — propose `/review` once, with the
  reasons, and wait. Do not run it unprompted; review costs tokens.
- **`review.autonomy: "auto"`** — follow the cadence agreed for the batch (see
  `/deslop` autopilot) and run `/review` without asking again.

**Consent is per batch, not per event.** In a long session or an autopilot
de-slop, never stop at every band to ask; agree a cadence once, then follow it.
If the user declines review entirely, note it in the report and continue.

The reviewer looks for genuine flaws, not for something to say: a clean
`accept` with no findings is a valid result. Report it as-is — do not re-run the
review hoping for a different verdict, and do not ask it to "look harder".

## 9. Check for a second wheel

After the gates, run `node scripts/anti-slop/reuse-scope.mjs --base <base>`. It is
free and offline: it flags a new surface file, a newly declared `@surface`, or a
renamed surface, and prints the closest existing entries. If it says
`[reuse] needed`, propose `/reuse` once (or run it at the agreed autopilot
cadence). Never add a second entry point for one job: extend the closest match or
say why it is not the same job.

## 10. If the task added a feature

Name the entry point, the public contract, and the one registration point. List
every file changed outside the feature and why. If existing behaviour changed,
cite the characterisation test that pins it. Additive and reversible is the bar;
a flag needs a removal condition. See `feature-architecture`.

## 11. Verify a claim before acting on it

A cited blocker — a kit bug, a failing hook, a reviewer's "major" — is a claim,
not a constraint. Reproduce it first: `gh issue view` for an issue number, run
the hook/test for a failure, `file:line` plus a reproduction for a code finding.
If it cannot be reproduced, mark it **suspected** and do not bypass a hook,
weaken a threshold or fix a defect nobody has shown exists. See `verify-claims`.

## 12. Report

End the task with a short summary: checks run, results, files touched, and any
pre-existing issues you noticed but did not fix (report, don't drive-by-fix).

### Flaws in the anti-slop system itself

These rules are meant to be enforced, not trusted. If the **anti-slop system**
is wrong — a rule misleads you, a gate reports a false positive or misses a real
one, the installer crashes, a preset is wrong or inert, or the docs contradict
the behaviour — the report belongs in the anti-slop system's own issue queue:

**<https://github.com/hyperbolictonic/opencode-anti-slop/issues>**

That is the kit's tracker, **not the project's tracker** and not this repo's
issues. It is for flaws in the system (skills, commands, agents, gates,
installer, presets, docs) — never for the project's own debt: a duplicated
component, an oversized file, or disagreement with a threshold the user chose
belongs in the task report or the user's own tracker.

**Filing is a human decision, not an agent action:**

1. **Draft, don't file.** Write the issue (title + body) and show it to the
   user. Wait for an explicit "file it". A general "sounds good", silence, or
   your own judgement is not approval.
2. **Never include** their source, data, file paths, logs, env values or
   secrets. Reduce it to a minimal generic fixture.
3. **Search first** for an existing issue with the same symptom; comment on it
   rather than duplicating.
4. **If they decline,** record the finding in the task report and move on.
