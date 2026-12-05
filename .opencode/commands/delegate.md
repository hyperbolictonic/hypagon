---
description: Turn a task into a capped subagent brief and delegate it
---

Delegate this: $ARGUMENTS

Work through the steps in order. Do not launch anything until step 3.

## 1. Decide whether it is mechanical

A task is mechanical when a stranger could do it from the brief alone: a repo
path, an acceptance check, an output format. Gate and test runs, bulk reads and
greps, multi-file mechanical edits, failure triage and screenshot capture all
qualify.

Keep it here instead when any of these is true:

- the answer needs this conversation (a brief that has to quote the chat is a
  refusal signal, not a hard brief);
- the result is a judgement — design, a review verdict, "does this look right";
- it is a single command. A brief plus a subagent costs more than one turn in
  this context unless the main context is more than ~1.7x the subagent's.

If it is not mechanical, say so in one line and do the work here. That is a
successful outcome of this command, not a failure.

## 2. Write the brief

- The repo path, and the files to read before starting.
- The exact acceptance check: command, expected exit code or assertion.
- What not to do: no commits, no pushes, no unrelated reformatting, no editing
  the files this session is still working in.
- The report contract: "failures only, under N lines". Whatever comes back lands
  in this context and is re-sent on every later turn, so a long report costs
  more than the delegation saves.

## 3. Launch it

- `general` for work that edits or runs commands.
- `explore` for a bounded lookup or scan (cheap, free model).
- a read-only reviewer for a verdict, never for edits.

Do not poll it or wait on it. Continue with work that does not touch the same
files, and end your turn when there is nothing non-overlapping left.

## 4. Judge the result here

Re-read the diff or run the acceptance check yourself; a subagent's "done" is a
claim, not evidence (see `verify-claims`). If the result missed, fix the brief
before re-running — a second run of a vague brief fails the same way.
