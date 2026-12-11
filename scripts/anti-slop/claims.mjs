#!/usr/bin/env node
/**
 * claims.mjs
 *
 * EXPERIMENTAL. The read side of the session claim protocol. A claim is advisory
 * coordination between sessions sharing a checkout: `{ owner, paths[], note,
 * expiresAt }`, stored one file per owner under `.anti-slop/claims/`.
 *
 * The kit never writes, prunes or deletes a claim, and a claim never changes an
 * exit code. The writer belongs to whatever can see sessions (Agent_ in the
 * reference setup); this module exists so the hook and any other harness read
 * one format instead of inventing two. The schema is v1 and may change while the
 * protocol is experimental; readers ignore unknown fields.
 *
 * `.anti-slop/` is gitignored and excluded from the gate tree hash, so claim
 * writes cannot turn a gate run into "tree changed".
 *
 * Usage: node claims.mjs [--list] [--check <path> ...] [--json] [--owner <id>]
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { matchesAnyGlob } from './cli.mjs';

/** Directory holding one claim file per owner, repo-relative. */
export const CLAIMS_DIR = path.join('.anti-slop', 'claims');

/** The only schema this reader understands. */
export const CLAIMS_VERSION = 1;

/** Slash-normalised, `./`-stripped, trailing-slash-free path. */
export function normaliseClaimPath(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

const GLOB_CHARS = /[*?[\]{}]/;

/** True when a claimed path covers a file: an exact file, a directory, or a glob. */
export function claimMatchesPath(claimPath, filePath) {
  const claim = normaliseClaimPath(claimPath);
  const file = normaliseClaimPath(filePath);
  if (!claim || !file) return false;
  if (GLOB_CHARS.test(claim)) return matchesAnyGlob(file, [claim]);
  return file === claim || file.startsWith(`${claim}/`);
}

/**
 * Live claims under `root`. Expired entries are skipped silently (a crashed
 * session is normal, not an error); malformed files are reported once and
 * ignored. Never throws.
 */
export function loadClaims(root = process.cwd(), now = Date.now()) {
  const dir = path.join(root, CLAIMS_DIR);
  if (!existsSync(dir)) return { claims: [], errors: [] };
  const claims = [];
  const errors = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const rel = `${CLAIMS_DIR}/${entry.name}`.replace(/\\/g, '/');
    let doc;
    try {
      doc = JSON.parse(readFileSync(path.join(dir, entry.name), 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      errors.push(`${rel}: not valid JSON`);
      continue;
    }
    if (doc?.version !== CLAIMS_VERSION) {
      errors.push(`${rel}: version must be ${CLAIMS_VERSION}`);
      continue;
    }
    if (typeof doc.owner !== 'string' || doc.owner.trim() === '') {
      errors.push(`${rel}: owner is missing`);
      continue;
    }
    if (!Array.isArray(doc.claims)) {
      errors.push(`${rel}: claims must be an array`);
      continue;
    }
    for (const [index, claim] of doc.claims.entries()) {
      const paths = Array.isArray(claim?.paths)
        ? claim.paths.filter((value) => typeof value === 'string' && value.trim() !== '')
        : [];
      const expires = Date.parse(claim?.expiresAt);
      if (paths.length === 0) {
        errors.push(`${rel}: claims[${index}] has no paths`);
        continue;
      }
      if (!Number.isFinite(expires)) {
        errors.push(`${rel}: claims[${index}].expiresAt is not a date`);
        continue;
      }
      if (expires <= now) continue;
      claims.push({
        owner: doc.owner.trim(),
        handle: typeof doc.handle === 'string' && doc.handle.trim() ? doc.handle.trim() : doc.owner.trim(),
        paths: paths.map(normaliseClaimPath),
        note: typeof claim.note === 'string' ? claim.note : '',
        expiresAt: new Date(expires).toISOString(),
        file: rel,
      });
    }
  }
  claims.sort((a, b) => a.owner.localeCompare(b.owner));
  return { claims, errors };
}

/**
 * Claims that cover at least one of `files`. `owner` is the caller's own id;
 * its claims are skipped, because a session warning about itself is noise.
 */
export function claimsTouching(claims, files, owner = null) {
  const touching = [];
  for (const claim of claims) {
    if (owner && claim.owner === owner) continue;
    const hits = files.filter((file) => claim.paths.some((claimPath) => claimMatchesPath(claimPath, file)));
    if (hits.length > 0) touching.push({ ...claim, files: hits });
  }
  return touching;
}

/** One advisory line: who is working where, and what overlaps. */
export function formatClaim(claim, now = Date.now()) {
  const minutes = Math.max(0, Math.round((Date.parse(claim.expiresAt) - now) / 60_000));
  const overlaps = claim.files.slice(0, 3).join(', ');
  const more = claim.files.length > 3 ? ` (+${claim.files.length - 3})` : '';
  return (
    `[claim] ${claim.handle} is editing ${claim.paths.join(', ')} ` +
    `(expires in ${minutes}m); overlaps ${overlaps}${more}`
  );
}

function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const checkIndex = argv.indexOf('--check');
  const ownerIndex = argv.indexOf('--owner');
  const owner = ownerIndex === -1 ? null : argv[ownerIndex + 1] ?? null;
  const { claims, errors } = loadClaims(process.cwd());

  if (!json) {
    for (const error of errors) console.error(`[warn] ignoring claim file: ${error}`);
  }

  if (checkIndex !== -1) {
    const files = [];
    for (let index = checkIndex + 1; index < argv.length; index += 1) {
      if (argv[index].startsWith('--')) break;
      files.push(argv[index]);
    }
    const touching = claimsTouching(claims, files, owner);
    if (json) {
      console.log(JSON.stringify({ claims, touching }, null, 2));
      process.exit(0);
    }
    for (const claim of touching) console.log(formatClaim(claim));
    process.exit(0);
  }

  if (json) {
    console.log(JSON.stringify({ claims }, null, 2));
    process.exit(0);
  }
  if (claims.length === 0) {
    console.log('[ok] no live claims.');
    process.exit(0);
  }
  for (const claim of claims) {
    const note = claim.note ? ` — ${claim.note}` : '';
    console.log(
      `${claim.handle} (${claim.owner}): ${claim.paths.join(', ')}${note} ` +
        `[expires ${claim.expiresAt}]`,
    );
  }
  process.exit(0);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
