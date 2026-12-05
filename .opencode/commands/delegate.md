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
- it is fewer turns than the break-even. A normal turn here costs about 0.34x
  its nominal token count (only part of the prefix is served from cache; the
  list cache-read price of 0.02-0.1x is a floor, not what you pay). A fresh
  subagent's first turn pays ~1.2x for its whole prefix. With a ~20k subagent
  that is ~1.4 turns at 200k, ~2 at 100k, ~3.5 at 50k. Below that, the brief
  costs more than the work it moves: do it here.
- **the wait would idle this session past the 5-minute cache TTL.** This is the
  loss the turn count misses: a subagent that runs for minutes leaves this prefix
  unused until it returns, and the next turn here rewrites it at ~1.25x instead
  of ~0.34x. At 200k that is roughly $0.02 extra — more than a three-turn
  delegation saves. Delegate only if the job should finish inside the TTL, or if
  you will keep working here while it runs.

Bulk reads are the exception on both counts: their output would live in this
context and be re-read every later turn, so delegate them even for a single pass.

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

Do not poll it or wait on it. Continue with work here that does not touch the
same files — that also keeps this cache warm, which is often worth more than the
delegation itself.

Ending your turn is the one move with a hidden bill: the session sits idle until
the subagent returns and the user speaks again, so the next turn here re-writes
the whole prefix. Do it when there is genuinely nothing else, but do not launch a
long delegation and call that a saving.

## 4. Judge the result here

Re-read the diff or run the acceptance check yourself; a subagent's "done" is a
claim, not evidence (see `verify-claims`). If the result missed, fix the brief
before re-running — a second run of a vague brief fails the same way.
