# Agent rules

## Never publish a local disk path

Do not write a path from your machine into any file in this repository. This includes documentation,
comments, examples, tests, JSON configs and commit messages. The repository is public.

**Forbidden examples:**

- `[drive]:\Users\<name>\...` or `[drive]:/Users/<name>/...`
- `/Users/<name>/...` or `/home/<name>/...`
- `file:///<drive>/Users/<name>/...`
- any path that contains a personal workspace folder (for example, `Documents/<workspace>/...`)
- a hard-coded checkout path in a script or an MCP config

**Use instead:**

- `<repo>` or `<path-to-repo>` in prose
- relative links (`./docs/BUILDING.md`, `../electron-builder.json`)
- `<userData>`, `%APPDATA%`, `~/`, `$HOME` for per-user locations
- `process.cwd()`, `app.getAppPath()`, `app.getPath('userData')` in code
- environment variables such as `KUANG_MCP_SERVER` or `KUANG_REPO`

Absolute paths are resolved at runtime. They are never stored in the repository.

**Why:** a path reveals a username, a folder layout, and sometimes a real email address. It cannot be
removed from a public Git history by editing the current file.

**Check:** `npm run check:no-local-paths` scans every tracked text file. CI runs the same check on every
push and pull request. Do not weaken the patterns to make a file pass; replace the path.

**Fix:** `npm run fix:local-paths` rewrites obvious leaks in Markdown (home prefixes, the workspace folder,
`file:///` URLs). Review the diff; it does not rewrite Git history.

## Other house rules

- `stdout` in the MCP server is JSON-RPC only. Logs go to `data/logs/mcp-server.log`.
- Settings are written over IPC only. Do not add an HTTP route that changes settings.
- For new transport, session, tunnel, auth or child-process code, apply the NASA/JPL review skill in `.agents/skills/NASACodeReview`. Treat Blocker findings as merge blockers; legacy findings are warnings unless the change makes them worse.
- If a review or implementation finds a real problem unrelated to the current task, file it in the GitHub issue queue instead of fixing it on a tangent. Search for an existing issue first; link the issue from the final summary. Related findings — ones the change introduces, worsens, or needs to complete safely — stay in the current task. Only fix an unrelated finding immediately when it is a security or lifecycle problem that the current change would worsen or that blocks safe verification.
- Run `npx tsc --noEmit` and `npm run test:mcp:contract` before you commit.
- Commit with the git hooks enabled. The anti-slop `pre-commit` hook runs the modularity and docs
  gates on the staged files (and reports imports/duplicates); `pre-push` runs the duplicates and
  import gates plus the project typecheck. Do not use `--no-verify`: both hooks pass on this repo,
  and a hook failure is a real finding to fix or file, not something to bypass.
- Do not act on an unverified blocker. If a claim names a GitHub issue, reproduce it with
  `gh issue view <n>`; if it names a failing hook, dependency or test, run it. A cited blocker that
  cannot be reproduced is a hallucination, not a constraint: say so, drop it, and never let it
  justify bypassing a gate. The retracted "kit bug #28" was exactly that — issue #28 does not exist
  in this repository's tracker, no code references it, and both hooks pass.
- Do not commit build output, runtime data or installer binaries. See `.gitignore`.

## Before creating anything
State the job in user terms — not the component name — and run:
`node scripts/anti-slop/find-reuse.mjs "<job>"`
- reuse / ambiguous → read the candidate; extend it or say why it is not the same job.
- new → name the capability and why nothing covers it.
- New dialog/view/pane/sheet also needs `@surface <capability> - <summary>`.
After the gates: `node scripts/anti-slop/reuse-scope.mjs --base <base>`.

## Anti-slop skills

- Before creating any new component, hook, utility, service or module: load the
  `reuse-before-create` skill and check `docs/COMPONENT_INDEX.md`.
- When working on Node/backend services, shared libraries or splitting a large file: load
  `modular-architecture`.
- After moving shared logic or extracting components: load `abstraction-review`.
- Before marking any coding task complete: run the `verify-clean-code` checklist and
  `npm run anti-slop:check`.
- When building/refactoring React UI: load `react-composition-patterns`.
- When touching state/effects/memo/context: load `react-state-and-effects`.
- A cited blocker is a claim: reproduce it before acting (`verify-claims`) — no
  `--no-verify`, no weakened gate, no fix for an unverified "bug".
- A component that implements a drag, split, tab strip, modal or menu owns it with
  `@affordance <capability> - <summary>`; if an owner already exists, reuse it.
- When adding or extending a feature: load `feature-architecture`; keep it additive
  (one slice + one registration) and reversible, with characterisation tests for any
  changed behaviour.
- Verification is once per change set: `node scripts/anti-slop/run-gates.mjs` before
  committing (or `npm run anti-slop:check`), not after every edit. It is a no-op on an
  unchanged tree, and one batched command rather than ten.

## Cost: where work runs

The session's whole context is re-sent on every turn, so a mechanical turn in a long
chat is expensive whatever it returns.

- Delegate bounded mechanical work to a fresh subagent — gate/test runs, bulk reads
  and greps, multi-file mechanical edits, failure triage — when the main context is
  more than ~1.7x the subagent's. State the repo path, the acceptance check and
  "report only X".
- The break-even is measured in turns, not size: a turn here costs ~0.34x its nominal
  tokens and a fresh subagent's first turn ~1.2x, so delegate only what needs more than
  roughly 1.4 turns at 200k, ~2 at 100k, ~3.5 at 50k. Bulk reads are the exception:
  their output would be re-read on every later turn, so delegate them even for one pass.
- Do not idle this session past the 5-minute cache TTL waiting on a subagent: the next
  turn here then rewrites the prefix at ~1.25x instead of ~0.34x. Delegate only jobs
  that finish inside the window, or keep working here while it runs.
- Read-only is a role: reviewer, plan-reviewer and triage agents deny edits. The
  session doing the work keeps them — a read-only coordinator turns a one-line edit
  into brief + run + review, which loses at one-turn jobs.
- Keep decisions, design, judging a subagent's result and anything needing this
  conversation in the main session.
- If the brief needs the conversation to make sense, it is not mechanical. If the
  report must be long, cap it ("failures only, under 20 lines") — whatever it returns
  is re-sent on every later turn.
