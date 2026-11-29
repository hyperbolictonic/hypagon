---
description: EXPERIMENTAL. Check whether an existing surface, export or dependency already does a job; runs find-reuse, then verifies the winner with the read-only reuse-guru. Spends a model call.
---

Job: $ARGUMENTS. If empty, ask for the job in **user terms** ("start a
conversation with agents"), not the component name ("NewChatDialog").

This spends a decision-model request and a subagent run. Do not run it on every
edit; `reuse.autonomy` (`ask` | `auto`) governs proposals from `reuse-scope`.

## 1. Get candidates

```sh
node scripts/anti-slop/find-reuse.mjs --json --semantic "<job>"
```

`--semantic` tries `reuse.decisionModels` in order (free first) and falls back to
lexical with a printed note. Continue with whatever it returns; never fail the
task because a model is unavailable.

## 2. Choose the guru model

Read `reuse.guruModels` from `anti-slop.config.json` (or `anti-slop.local.json`).
Default, in order:

1. `opencode/deepseek-v4.1-flash-free`
2. `opencode/glm-5.3-flash-free`
3. `opencode-go/claude-haiku-5-5`
4. the session default

That chain is **free → paid → session default**. Do not stop when the free
entries fail: a free model being unavailable is the normal case, and the paid
entry is the fallback. Only when every configured model fails does the launch
omit `model` and inherit the session default. Model availability must never block
the task.

## 3. Pass the guru what it needs

- the job, verbatim;
- the `advice` verdict from find-reuse;
- the top candidates: kind, id, name, summary, file:line;
- one line saying the candidates came from the decision model and may be wrong.

## 4. Report

Relay the guru's verdict unchanged.

- `REUSE` — name the entry, the file:line, and the extend path. Offer to make the
  change; do not make it in this command without the user's go-ahead.
- `NEW` — ask for the capability name; if the new thing is a dialog/view/pane/
  sheet, remind that it needs `@surface <capability> - <summary>`.
- `SUSPECTED` — say what could not be verified and what would confirm it.

Never turn a `SUSPECTED` into a recommendation, and never edit files here.
