---
description: Read-only plan review before coding; returns blockers and acceptance gaps
---

Review this plan before any code is written: $ARGUMENTS

If no plan is given, use the open issue or the plan in this conversation.

## 1. Where it runs

This is a judgement task with a capped report, so it is worth a subagent only
when it has to read a lot. Decide with the numbers, not by habit:

- **Delegate** to the `plan-reviewer` agent when the plan touches 3+ files, adds
  a config key or schema entry, or changes installer/gate semantics — those need
  the real files checked, and those reads should die with the reviewer.
- **Do it here** when it is one or two files you have already read. A warm turn
  here is ~0.1x its nominal size; a fresh subagent pays ~1.25x for its prefix, so
  a two-file sanity check in main is the cheaper and better-informed review.

State which you chose and why in one line before continuing.

## 2. Gather, do not dump

- The issue body (`gh issue view <n>`) or the plan text.
- The files the plan names — not the repository. Give the reviewer a cap:
  "read at most these N files".
- The constraints it must satisfy: `AGENTS.md`, the gate scripts the change
  touches, the schema or config it adds a key to.

## 3. Ask for the contract, not an essay

The reviewer returns: `VERDICT: ready | needs-work`, then BLOCKERS, MISSING
PREREQUISITES, SEQUENCING, ACCEPTANCE GAPS — at most 15 lines, every item with
evidence. A clean plan with `ready` and no blockers is a good result; do not
ask again for a second opinion.

## 4. Close the loop

- Turn each BLOCKER and ACCEPTANCE GAP into a checklist item for this change.
- Put that checklist in the PR body. That is what makes the review pay: a plan
  with no checklist and a change with no blockers is indistinguishable from a
  review that never ran.
- Re-run the review only if the plan changed shape (scope, sequencing, a new
  config surface) — not after every edit.

If the review finds nothing and you disagree, say why in one line and proceed.
The reviewer is an independent check, not an authority.
