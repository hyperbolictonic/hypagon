---
description: Upgrade the vendored anti-slop kit in this repo, then apply what the installer cannot (AGENTS.md protocol, surface baseline, hooks, config). Use when a repo is on an older kit version.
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

## 3. Apply what the installer cannot

Re-run the check, then:

- **AGENTS.md** — if the protocol is missing, show the block from
  `UPGRADING.md` and ask before adding it. Never edit `AGENTS.md` silently.
- **Surface gate** — run `node scripts/anti-slop/check-surfaces.mjs`. If it
  fails on untagged legacy dialogs/views, propose
  `--update-baseline` **once**, with approval. Tag surfaces as they are touched;
  collisions are never baselined.
- **Hooks** — if the check says pre-commit or pre-push is missing/outdated, run
  `node scripts/anti-slop/install-hooks.mjs`.
- **Config** — `reuse` and `surfaces` defaults work without edits. Only add or
  tune them if the user asks. Keys go in `anti-slop.local.json`, never the
  committed config.

## 4. Verify and report

```sh
node scripts/anti-slop/find-reuse.mjs --list
node scripts/anti-slop/reuse-scope.mjs --base HEAD
npm run gates        # or the repo's equivalent
```

Report: version before/after, files changed, gates run, and anything still
manual (AGENTS.md not approved, surface baseline pending, missing key).

Never weaken a threshold or grow a baseline to make the upgrade pass.
