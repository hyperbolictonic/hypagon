#!/usr/bin/env node
/**
 * reuse-scope.mjs
 *
 * Deterministic trigger for the reuse check. Free and offline: it looks at the
 * diff for the moments where "does this already exist?" matters - a new
 * surface file, a newly declared @surface capability, or a renamed surface -
 * and proposes the closest existing entries from the registry.
 *
 * It never blocks and never calls a model. `--semantic` belongs to find-reuse,
 * and the spend is a separate, consented step (/reuse).
 *
 * Usage: node reuse-scope.mjs [--base <ref>] [--json]
 * Config: anti-slop.config.json "reuse" (enabled, autonomy, src).
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadConfig } from './config.mjs';
import { extractSurfaces } from './surface-extract.mjs';
import { SIGNATURES, newSignatures } from './check-affordances.mjs';
import { resolveBase } from './review-scope.mjs';
import { buildRegistry, rankReuse } from './reuse-registry.mjs';

const SURFACE_FILE_RE = /(?:Dialog|View|Pane|Sheet)\.[jt]sx$/;

/** True when a path names a user-facing surface file. */
export function isSurfacePath(rel) {
  return SURFACE_FILE_RE.test(rel);
}

function git(args) {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  return r.status === 0 ? r.stdout : '';
}

/** Changed paths with their status: [{ status, old, path }]. */
export function nameStatus(base) {
  return git(['diff', '--name-status', '--find-renames', base])
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [status, ...paths] = line.split('\t');
      if (status[0] === 'R' || status[0] === 'C') {
        return { status: status[0], old: paths[0], path: paths[1] };
      }
      return { status: status[0], path: paths[0] };
    });
}

/** Every @surface capability in a source string. */
export function capabilitiesIn(source) {
  return extractSurfaces(source).filter((entry) => entry.capability && !entry.primitive);
}

/** Capabilities declared now but not in the base version of the file. */
export function newCapabilities(baseSource, currentSource) {
  const before = new Set(capabilitiesIn(baseSource).map((entry) => entry.capability));
  return capabilitiesIn(currentSource).filter((entry) => !before.has(entry.capability));
}

/** Pure decision: which reuse reasons the change produces. */
export function scopeDecision({ statuses, newCaps, newSigs = [] }, cfg = {}) {
  const reasons = [];
  const renamed = new Set(
    statuses
      .filter((c) => c.old && (isSurfacePath(c.old) || isSurfacePath(c.path)))
      .map((c) => c.path),
  );
  for (const change of statuses) {
    if (change.status === 'A' && isSurfacePath(change.path) && !renamed.has(change.path)) {
      reasons.push({
        kind: 'surface-file',
        text: `new surface file ${change.path}`,
        path: change.path,
      });
    }
    if (change.old && isSurfacePath(change.old)) {
      reasons.push({
        kind: 'surface-rename',
        text: `surface renamed ${change.old} -> ${change.path}`,
        path: change.path,
      });
    }
  }
  for (const cap of newCaps) {
    reasons.push({
      kind: 'capability',
      text: `new capability ${cap.capability} (${cap.name})`,
      capability: cap.capability,
      name: cap.name,
      summary: cap.summary,
    });
  }
  for (const change of newSigs) {
    for (const kind of change.kinds) {
      const signature = SIGNATURES.find((entry) => entry.kind === kind);
      reasons.push({
        kind: 'affordance',
        text: `new ${kind} interaction in ${change.path}`,
        path: change.path,
        summary: signature?.summary ?? kind,
      });
    }
  }

  const onlyDocsOrTests = statuses.length > 0 && statuses.every((c) =>
    /\.(md|mdx|txt|rst)$/i.test(c.path) || /(^|\/)(__tests__|__mocks__)\//.test(c.path) || /\.(test|spec|stories)\.[mc]?[jt]sx?$/.test(c.path),
  );
  if (onlyDocsOrTests && reasons.length === 0) {
    return { needed: false, reasons: ['docs/tests only'] };
  }
  return { needed: reasons.length > 0, reasons };
}

/** Read a path at the base revision (empty when it did not exist). */
function atBase(base, rel) {
  return git(['show', `${base}:${rel}`]);
}

/** "NewChatDialog" -> "New Chat Dialog" for a filename-only job. */
function humanize(name) {
  return name.replace(/\.[^.]+$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
}

/** Closest registry entries for one proposed surface, excluding itself. */
function proposals(registry, reason, changedPaths) {
  const file = reason.path ? path.basename(reason.path) : '';
  const job = reason.summary || humanize(reason.name ?? file);
  const candidates = rankReuse(registry, job, 3).filter(
    (entry) => !(reason.name && entry.name === reason.name) && !changedPaths.has(entry.file),
  );
  return { job, candidates };
}

/** Changed files plus the capabilities they newly declare. */
function collectChanges(base) {
  const statuses = nameStatus(base).filter((c) => c.status === 'A' || c.status === 'R' || c.status === 'M');
  // `git diff` ignores untracked files; a new dialog is usually untracked when
  // the agent asks, so include them explicitly.
  const seen = new Set(statuses.map((c) => c.path));
  for (const rel of git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)) {
    if (!seen.has(rel)) statuses.push({ status: 'A', path: rel });
  }

  const newCaps = [];
  const newSigs = [];
  for (const change of statuses) {
    if (!/\.[jt]sx?$/.test(change.path)) continue;
    const source = readWorking(change.path) || git(['show', `:${change.path}`]);
    const baseSource = atBase(base, change.path);
    const added = newCapabilities(baseSource, source);
    // A rename did not add its capabilities; they already existed in the old path.
    const oldCaps = new Set(
      change.old ? capabilitiesIn(atBase(base, change.old)).map((cap) => cap.capability) : [],
    );
    for (const cap of added) {
      if (!oldCaps.has(cap.capability)) newCaps.push(cap);
    }
    // A new or extended component that starts implementing a gesture is the
    // moment to ask whether an affordance already owns it.
    if (change.status !== 'R') {
      const kinds = newSignatures(baseSource, source);
      if (kinds.length > 0) newSigs.push({ path: change.path, kinds });
    }
  }

  return { statuses, newCaps, newSigs, changedPaths: new Set(statuses.map((c) => c.path)) };
}

/** Print the closest existing entries for each reason. */
function printSuggestions(suggested) {
  for (const item of suggested) {
    console.log(`\n  for "${item.job}":`);
    if (item.candidates.length === 0) {
      console.log('    nothing in the registry resembles it - name the new capability and why.');
      continue;
    }
    for (const entry of item.candidates) {
      console.log(`    ${entry.kind} ${entry.id} - ${entry.summary}`);
      console.log(`      ${entry.file}${entry.line ? `:${entry.line}` : ''}`);
    }
    console.log('    Extend the closest entry, or run /reuse to verify with the decision model.');
  }
}

function main() {
  const config = loadConfig();
  const cfg = config.reuse ?? {};
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const baseFlag = argv.indexOf('--base');
  const explicitBase = baseFlag === -1 ? null : argv[baseFlag + 1];

  const base = resolveBase(explicitBase);

  if (cfg.enabled === false) {
    console.log(`[reuse] disabled - reuse.enabled is false (base ${base.slice(0, 8)})`);
    process.exit(0);
  }

  const { statuses, newCaps, newSigs, changedPaths } = collectChanges(base);

  const decision = scopeDecision({ statuses, newCaps, newSigs }, cfg);
  const registry = buildRegistry(process.cwd(), {
    src: cfg.src ?? config.surfaces?.src ?? 'src',
  });
  const suggested = decision.reasons.map((reason) => ({
    reason: reason.text,
    ...proposals(registry, reason, changedPaths),
  }));

  if (json) {
    console.log(JSON.stringify({ base, ...decision, suggestions: suggested, autonomy: cfg.autonomy ?? 'ask' }, null, 2));
    process.exit(0);
  }

  if (!decision.needed) {
    console.log(`[reuse] skip - no new surface, capability or rename against ${base.slice(0, 8)}`);
    for (const reason of decision.reasons) console.log(`    ${reason.text ?? reason}`);
    process.exit(0);
  }

  console.log(`[reuse] needed - ${decision.reasons.length} reason(s) against ${base.slice(0, 8)}`);
  for (const reason of decision.reasons) console.log(`    ${reason.text ?? reason}`);

  printSuggestions(suggested);

  const autonomy = cfg.autonomy === 'auto' ? 'auto' : 'ask';
  console.log(
    autonomy === 'auto'
      ? '  Mode: auto - run /reuse at the agreed cadence without asking again; stop on a duplicate.'
      : '  Mode: ask - propose /reuse once; the semantic call costs a model request.',
  );
  process.exit(0);
}

/** Read a changed file from disk when it is not in the index. */
function readWorking(rel) {
  try {
    return readFileSync(rel, 'utf8');
  } catch {
    return '';
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
