---
description: Upgrade the vendored anti-slop kit, then apply what the installer cannot
---

Target version: $ARGUMENTS (default: latest).

## 1. See where the repo is

```sh
node scripts/anti-slop/upgrade-check.mjs --json
```

It reports the installed version, the latest published version, whether the
hooks run the current gates, and whether `AGENTS.md` carries the before-you-build
protocol. If the script is missing, this is a pre-0.4.8 install: say so and go to
step 2.

## 2. Install the new kit

```sh
npx opencode-anti-slop@<version> --for default --hooks
```

- Pin the version; use `@latest` only when the user asked for it.
- Never pass `--no-reviewer` unless the user explicitly wants the reviewer off.
- If the installer prompts for a reviewer model and there is no TTY, it inherits
  the session model; do not block on it.
- `--hooks` installs the current pre-commit/pre-push gates.
- The installer also appends `anti-slop.local.json` and `.anti-slop/` to
  `.gitignore` when missing; existing lines are preserved. Report it as a change.
- The always-on prose mode is recorded in `scripts/anti-slop/kit-version.json`;
  a plain reinstall keeps it. Add `--context lean` (or `--context standard`) only
  when the user asks to change verbosity — it changes no gate.
- If the upgrade kept a local edit, it says so and writes `<file>.kit-new` beside
  it. Never resolve that silently: show the user the `.kit-new` path and merge.

## 3. Apply what the installer cannot

Re-run the check, then:

- **AGENTS.md** — if the protocol is missing, show the block from
  `UPGRADING.md` and ask before adding it. Never edit `AGENTS.md` silently.
- **Surface gate** — run `node scripts/anti-slop/check-surfaces.mjs`. If it
  fails on untagged legacy dialogs/views, propose
  `--update-baseline` **once**, with approval. Tag surfaces as they are touched;
  collisions are never baselined. If the repo's UI is `.ts`/JS/HTML rather than
  JSX, run `--candidates` first: it lists likely entry points from rendered
  markup, injected `window.<name>` entry points and screen-wiring `init*` exports,
  each with a reachability tier. `--classify` filters the rows outside the UI
  graph with a model (cached in `.anti-slop/`; tell the user to gitignore it;
  with no model the heuristic list prints unchanged).
- **Hooks** — if the check says pre-commit or pre-push is missing/outdated, run
  `node scripts/anti-slop/install-hooks.mjs`.
- **Config** — `reuse` and `surfaces` defaults work without edits. Only add or
  tune them if the user asks. Keys go in `anti-slop.local.json`, never the
  committed config.

## 4. Verify and report

```sh
node scripts/anti-slop/find-reuse.mjs --list     # 4th column = usage tier
node scripts/anti-slop/find-reuse.mjs --unused   # documented exports nothing imports
node scripts/anti-slop/reuse-scope.mjs --base HEAD
npm run gates        # or the repo's equivalent
```

From 0.5, `--list` appends a usage tier (`shared` / `local` / `unused`) as a
fourth tab-separated field. If the repo parses that output, tell the user to
ignore the extra field or switch to `--json`.

Report: version before/after, files changed, gates run, and anything still
manual (AGENTS.md not approved, surface baseline pending, missing key).

Never weaken a threshold or grow a baseline to make the upgrade pass.
