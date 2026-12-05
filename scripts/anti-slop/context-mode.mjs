/**
 * context-mode.mjs
 *
 * The `--context` mode (#45): how much always-on prose an install carries.
 *
 * A mode changes verbosity, never enforcement: every gate runs, every rule keeps
 * its severity, every skill keeps its trigger. It is recorded in
 * `scripts/anti-slop/kit-version.json`, because it changes what is written to
 * disk (the `instructions` entries and the digest style) and a runtime flag
 * cannot unload an instruction file.
 *
 *   standard  the digest is registered as an instruction; every export name is
 *             listed. Teaching-oriented, the default for a first install.
 *   lean      the digest is not registered (read on demand when a job is
 *             genuinely new) and, when written, lists modules without their
 *             export names. Roughly half the always-on tokens.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Accepted values, most verbose first. */
export const CONTEXT_MODES = ['standard', 'lean'];

/** What an install gets when nothing is recorded or asked for. */
export const DEFAULT_CONTEXT_MODE = 'standard';

/** Where the mode is recorded, repo-relative. */
export const MARKER_REL = 'scripts/anti-slop/kit-version.json';

/** The digest instruction lean mode does not register. */
export const DIGEST_INSTRUCTION = 'docs/COMPONENT_INDEX.digest.md';

/** True when `value` is a mode this kit understands. */
export function isContextMode(value) {
  return CONTEXT_MODES.includes(value);
}

/** The recorded mode, or the default when the repo predates modes. */
export function readContextMode(root = process.cwd()) {
  try {
    const marker = JSON.parse(
      readFileSync(path.join(root, MARKER_REL), 'utf8').replace(/^\uFEFF/, ''),
    );
    return isContextMode(marker.context) ? marker.context : DEFAULT_CONTEXT_MODE;
  } catch {
    return DEFAULT_CONTEXT_MODE;
  }
}

/** Record the mode in the install marker, leaving the version (and anything else) alone. */
export function writeContextMode(root, mode) {
  const file = path.join(root, MARKER_REL);
  if (!existsSync(file)) return false;
  let marker = {};
  try {
    marker = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return false;
  }
  writeFileSync(file, `${JSON.stringify({ ...marker, context: mode }, null, 2)}\n`);
  return true;
}
