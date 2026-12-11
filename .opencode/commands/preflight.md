---
description: Check whether a new surface already exists before writing a spec or code (free first, model only on ambiguity)
---

Job: $ARGUMENTS. If empty, ask for the job in **user terms** ("start a
conversation with agents"), not a component name ("NewChatDialog").

Use this **once, when committing to a new surface or capability** — before the
spec or design brief. Not before every edit, and not for a refactor or a style
change inside an existing component: that is an extend, and `reuse-before-create`
already answers it.

## 1. The cheap pass

```sh
node scripts/anti-slop/find-reuse.mjs --preflight --json "<job>"
```

- `tier: lexical` — no model was called. This is the common case.
- `tier: decision` or `embeddings+decision` — the free pass was ambiguous, so one
  small decision-model call settled it. The default model is never used.
- Always exit 0. `verdict` is `reuse`, `ambiguous` or `new`; `best` is the leading
  entry (null for `new`); `also` is up to two alternatives.

## 2. Act on the verdict

- **`reuse`** — read `best.file` before believing it. If it produces the same
  user outcome, extend it and record `@reuse verdict=reuse best=<id>` in the spec
  header. Do not create a new surface.
- **`ambiguous`** — launch the `reuse-guru` subagent with the job, `best` and
  `also`, and one line saying the candidates came from the ranker and may be
  wrong. Relay its `REUSE` / `NEW` / `SUSPECTED` unchanged.
- **`new`** — name the capability and record `@reuse verdict=new` in the spec
  header. If it is a dialog/view/pane/sheet, it also needs
  `@surface <capability> - <summary>`.

## 3. What you return

One block, not the candidate table:

```
REUSE <id> at <file:line> — extend <prop/variant/slot/route>
also: <id> at <file> (weaker: <one clause>)
```

or `NEW — <capability>` or `SUSPECTED — <what would confirm it>`.

Do not edit files here. Do not re-run the same job in the same session: the
decision is cached by job and candidate set.
