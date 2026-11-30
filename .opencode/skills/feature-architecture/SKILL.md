---
name: Feature Architecture
description: Keeps new features additive, isolated and low-regression-risk — feature slices, one composition root, narrow contracts, expand/contract changes, temporary flags and characterisation tests. Trigger when adding or extending a feature, when a change touches several feature folders, or when reviewing a feature diff for regression risk.
---

# Feature Architecture

A feature should be **additive**: a new slice, one registration, tests. Low
regression risk comes from isolation and pinned behaviour, not from more
abstraction. A change that edits five unrelated modules to add one feature is
the defect this prevents.

## The change budget

- **New feature:** one new slice/folder, one registration at the composition
  root, tests. That is the whole diff.
- **More than two files outside the feature** (excluding the composition root,
  shared contracts and tests): stop and find the missing seam. Editing another
  feature's internals is not extension.
- **Changing existing behaviour:** characterisation test first, then the change.
  "It typechecks" is not evidence; a passing test that would fail on the old
  code is.

## A feature slice

- Owns its UI, state, domain rules and adapters. It may import shared/core, never
  another feature's internals.
- Exposes **one public contract**: an entry point (route, mount, command) and a
  small interface — not its whole folder.
- Cross-feature communication goes through that contract or a domain event.
  A global event bus is not a substitute for a boundary.
- Registers **as data** at the composition root: route tables, command lists,
  settings tabs, tool panels. One wiring place, not edits scattered through
  unrelated features.

## Features vs variants

| Change | Shape | Avoid |
|---|---|---|
| New job | New slice + registration | Editing existing features to special-case it |
| Same job, different implementation | One seam: registry/strategy, data entry + test | A fourth `if (kind === …)` in the domain |
| Second variant | Tolerate, name the axis | Abstracting on the first hint |
| Third variant | Extract the seam | One `BaseManager` for two providers |

Rule of Three still applies. Extendability is one axis of variation with a small
contract, not a framework.

## Low regression risk

- **Additive first.** Add the new path beside the old one; switch in exactly one
  place. Then delete the old path in the same change or a dated follow-up.
- **Expand → migrate → contract** for data or API shapes: add the new shape,
  dual-read/write, migrate, remove the old one. Never a destructive migration in
  the same step as the feature.
- **Flags are temporary.** One switch point, an owner, and a removal condition.
  A flag that outlives the rollout is dead code with a kill switch.
- **Contracts stay compatible.** New optional fields, additive routes/events;
  deprecate before removing. A breaking signature change is its own change.
- **Tests at the seam.** One contract test per adapter/fake, one integration at
  the composition root. Do not rewrite existing assertions to fit the feature —
  a test weakened to pass is a regression hiding.
- **Rollback is one line.** Revert the registration or flip the flag; data
  migrations stay reversible until the contract step.

## Review checklist — reject if any answer is "no"

1. What is the feature's entry point and public contract?
2. Which files outside the feature changed, and why was each necessary?
3. If existing behaviour changed, where is the characterisation evidence?
4. What would the *next* feature touch — one registration and tests, or five files?
5. Is the flag/old path removed, or is there a dated plan to remove it?
6. Do the tests pin behaviour at the seam without weakening existing assertions?

## Anti-patterns

- Adding a feature by editing every feature folder's switch or menu.
- A global event bus as the only integration between features.
- Copying an existing feature and varying it (see `reuse-before-create`).
- A plugin framework for two features; an interface with one implementation and
  no second consumer.
- A permanent feature flag or a dual implementation nobody removes.
- A shared contract changed in place with no deprecation path.
