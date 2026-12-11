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
<!-- anti-slop:protocol v1 — keep this line; upgrade-check looks for it -->
- Before creating any new component, hook, or utility: load the `reuse-before-create` skill.
- When building/refactoring React UI: load `react-composition-patterns`.
- When touching state/effects/memo/context: load `react-state-and-effects`.
- Before marking any coding task complete: run the `verify-clean-code` checklist.
- A cited blocker is a claim: reproduce it before acting (`verify-claims`) — no
  `--no-verify`, no weakened gate, no fix for an unverified "bug".
- Before adding a file, export or dependency: state the job in user terms and run
  `node scripts/anti-slop/find-reuse.mjs "<job>"`; extend a match or say why it is new.
- Before writing a spec for a new surface/capability: run
  `find-reuse.mjs --preflight "<job>"` and record `@reuse verdict=… best=…` in the
  spec header. Weak overlap is `ambiguous`, never a confident `new`.
  Every new dialog/view/pane/sheet also needs `@surface <capability> - <summary>`.
  A component that implements a drag, split, tab strip, modal or menu owns it with
  `@affordance <capability> - <summary>`; if an owner already exists, reuse it.
- When adding or extending a feature: load `feature-architecture`; keep it additive
  (one slice + one registration) and reversible, with characterisation tests for any
  changed behaviour.
- Verification is once per change set: `node scripts/anti-slop/run-gates.mjs` before
  committing (or `npm run gates` where defined), not after every edit. It is a no-op
  on an unchanged tree, and one batched command rather than ten.
- After installing or upgrading the kit: load `anti-slop-setup` and canary the
  gates before trusting a green run; finish with
  `node scripts/anti-slop/upgrade-check.mjs --doctor`.
- Run it on a settled tree: a gate run that overlaps an editor gets no verdict
  ("tree changed during the run"), not a red. Commit a kit upgrade as one commit
  before the next upgrade; uncommitted kit files read as local edits.

## Cost: where work runs
The session's whole context is re-sent on every turn, so a mechanical turn in a long
chat is expensive whatever it returns.
- Cost order: (1) the model's cached-read price, (2) context per request, (3) gate
  runs and output flags. Cached read varies ~4.5x between models while input and
  output are close; everything in (3) is third-order. Choose the model and trim the
  context before optimising a gate.
- Delegate only when it is cheaper. Price a turn from the usage export
  (GET /console/api/v2/usage/export?range=30d, sum cost_usd / tokens), not from list
  prices: a measured 330k turn is ~$0.003, while a fresh subagent's 20k cold start is
  ~$0.0024 — a whole warm turn by itself. Break-even is ~2.2 turns at 330k, more in a
  smaller context. Below that, do it here.
- Model choice is the cached-read price, not the input price: one model can bill 4.5x
  another purely on cached read while input and output are close.
- Exception: bulk reads and greps. Their output sits in this context and is re-read
  on every later turn; a subagent's reads die with it. Delegate those, and cap what
  it may read.
- Caches expire in 5 minutes (a 1-hour tier exists). A turn after an idle gap re-bills
  the cached prefix at input price — at 330k about $0.04, roughly 13x a normal turn.
  A fresh subagent or chat is cold by definition, and one that runs past that window
  can cost more than it saves: keep working here while it runs.
- Keep decisions, design, judging a subagent's result and anything needing this
  conversation here. If the brief needs this conversation, it is not mechanical; if
  the report must be long, cap it ("failures only, under 20 lines").
- <!-- anti-slop:roles v1 --> Read-only is a role: reviewer, plan-reviewer and
  triage agents deny edits. The session doing the work keeps them — a
  read-only coordinator turns a one-line edit into brief + run + review,
  which loses at one-turn jobs. The kit's test for this only covers the
  kit's own agents; nothing enforces it in your repo.
