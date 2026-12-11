#!/usr/bin/env node
/**
 * config.mjs — per-repo configuration for the anti-slop gates.
 *
 * Reads `anti-slop.config.json` from the repo root, validates it loudly (a
 * typo or a rejected tuning key must never silently disable a gate), and
 * exposes the scan-extension set a preset may retarget every gate with.
 *
 * Split from cli.mjs so that per-repo configuration and CLI plumbing are
 * separate responsibilities: config owns the file format, loud validation and
 * defaults; cli.mjs owns flags, gate bootstrap and path resolution.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The scan extension set for a gate run: `config.scan.extensions` (a preset
 * may write it) when present and valid, otherwise the default JS/TS set.
 */
export function scanExtensions(config) {
  const exts = config?.scan?.extensions;
  if (exts === undefined) return null;
  if (
    Array.isArray(exts) && exts.length > 0 &&
    exts.every((x) => typeof x === 'string' && /^\.[A-Za-z0-9]+$/.test(x))
  ) return exts;
  console.error('[warn] scan.extensions must be a non-empty array of dot-extensions (e.g. [".py"]); using defaults.');
  return null;
}

const KNOWN_SECTIONS = new Set(['duplicates', 'modularity', 'docs', 'imports', 'classLiterals', 'encoding', 'review', 'scan', 'surfaces', 'affordances', 'uiGuidelines', 'chrome', 'reuse', 'gates', 'output', '$schema', '_comment']);

/** Keys each section accepts. Anything else is a typo or an attempt to tune
 * the gate away; either way it must not be ignored silently. */
const KNOWN_SECTION_KEYS = {
  duplicates: new Set(['src', 'minTokens', 'threshold', 'maxDuplicatedLines', 'ignore', 'includeTests']),
  modularity: new Set(['src', 'maxFileLines', 'maxFunctionLines', 'maxClassMethods', 'maxExportsPerFile', 'softFactor', 'maxExceptions', 'ignorePaths']),
  docs: new Set(['src', 'ignorePaths', 'ignoreExports']),
  imports: new Set(['src', 'deny', 'aliases']),
  classLiterals: new Set(['src', 'minOccurrences', 'allow']),
  review: new Set(['enabled', 'maxFiles', 'maxLines', 'riskPaths', 'autonomy']),
  encoding: new Set(['ignorePaths']),
  scan: new Set(['extensions']),
  surfaces: new Set(['src', 'reportPath']),
  affordances: new Set(['src', 'reportPath', 'allow']),
  uiGuidelines: new Set(['src', 'rules', 'ignorePaths', 'bulkClassTokens']),
  chrome: new Set(['src', 'primitive', 'roles', 'require', 'ignore', 'rules', 'shellStructure']),
  reuse: new Set(['src', 'candidates', 'decisionModels', 'guruModels', 'endpoint', 'apiKeyEnv', 'apiKey', 'enabled', 'autonomy', 'embedding']),
  gates: new Set(['extra', 'allowSkips']),
};

/** Keys `reuse.embedding` accepts; `model` is the back-compatible singular
 * alias of `models`, so an existing one-model config keeps working. */
const EMBEDDING_KEYS = new Set([
  'enabled', 'models', 'model', 'endpoint', 'apiKey', 'apiKeyEnv', 'dim', 'batch', 'useSession',
]);

/** Defaults for `reuse.embedding`: off unless a repo opts in. Endpoint and
 * model defaults belong to the embeddings client, not to config validation. */
export const EMBEDDING_CONFIG_DEFAULTS = { enabled: false, useSession: true, batch: 64 };

/** Resolve `reuse.embedding`: `enabled` defaults to false, and `models` prefers
 * the ordered list over the back-compatible singular `model`. Other keys pass
 * through untouched. */
export function embeddingOptions(reuse = {}) {
  const raw = reuse?.embedding;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...EMBEDDING_CONFIG_DEFAULTS };
  }
  const models = Array.isArray(raw.models) && raw.models.length
    ? [...raw.models]
    : typeof raw.model === 'string' && raw.model ? [raw.model] : [];
  return { ...EMBEDDING_CONFIG_DEFAULTS, ...raw, enabled: raw.enabled === true, models };
}

/** Per-file budget overrides are rejected by design — a monolith needs
 * decomposition, not an exemption. Named explicitly because a generic
 * "unknown key" warning still reads as though the override were supported. */
/** `gates.allowSkips`: gate names whose exit-3 skip is accepted. */
function validateGates(gates, warns) {
  if (gates === undefined) return;
  if (!gates || typeof gates !== 'object' || Array.isArray(gates)) { warns.push('gates must be an object'); return; }
  const allow = gates.allowSkips;
  if (allow !== undefined && (!Array.isArray(allow) || !allow.every((x) => typeof x === 'string' && x))) {
    warns.push('gates.allowSkips must be an array of gate names');
  }
}

const REJECTED_KEYS = new Set(['fileLineOverrides', 'perFileOverrides', 'overrides']);

/** Nested validation for `reuse.embedding`: unknown keys and wrong types warn,
 * so a typo cannot silently disable the opt-in index. */
function validateEmbedding(embedding, warns) {
  if (embedding === undefined) return;
  if (!embedding || typeof embedding !== 'object' || Array.isArray(embedding)) {
    warns.push('reuse.embedding must be an object');
    return;
  }
  for (const key of Object.keys(embedding)) {
    if (!EMBEDDING_KEYS.has(key)) warns.push(`unknown key "reuse.embedding.${key}" (ignored)`);
  }
  for (const key of ['enabled', 'useSession']) {
    if (embedding[key] !== undefined && typeof embedding[key] !== 'boolean') {
      warns.push(`reuse.embedding.${key} must be a boolean`);
    }
  }
  if (
    embedding.models !== undefined &&
    (!Array.isArray(embedding.models) || !embedding.models.every((m) => typeof m === 'string' && m))
  ) {
    warns.push('reuse.embedding.models must be an array of model ids');
  }
  for (const key of ['model', 'endpoint', 'apiKey', 'apiKeyEnv']) {
    if (embedding[key] !== undefined && typeof embedding[key] !== 'string') {
      warns.push(`reuse.embedding.${key} must be a string`);
    }
  }
  for (const key of ['dim', 'batch']) {
    if (embedding[key] !== undefined && (!Number.isInteger(embedding[key]) || embedding[key] <= 0)) {
      warns.push(`reuse.embedding.${key} must be a positive integer`);
    }
  }
}

/** Type and enum checks per key: a wrong type warns instead of silently
 * falling back - the section-level counterpart to the unknown-key pass. */
function validateKeyTypes(parsed, warns) {
  const num = (section, key) => {
    const v = parsed[section]?.[key];
    if (v !== undefined && (typeof v !== 'number' || Number.isNaN(v))) warns.push(`${section}.${key} must be a number`);
  };
  const arr = (section, key) => {
    const v = parsed[section]?.[key];
    if (v !== undefined && !Array.isArray(v)) warns.push(`${section}.${key} must be an array of globs/names`);
  };
  const bool = (section, key) => {
    const v = parsed[section]?.[key];
    if (v !== undefined && typeof v !== 'boolean') warns.push(`${section}.${key} must be a boolean`);
  };
  const output = parsed.output;
  if (output !== undefined && output !== 'full' && output !== 'summary') {
    warns.push('output must be "full" or "summary"');
  }
  num('duplicates', 'minTokens');
  num('duplicates', 'threshold');
  num('duplicates', 'maxDuplicatedLines');
  arr('duplicates', 'ignore');
  bool('duplicates', 'includeTests');
  num('modularity', 'maxFileLines');
  num('modularity', 'maxFunctionLines');
  num('modularity', 'maxClassMethods');
  num('modularity', 'maxExportsPerFile');
  num('modularity', 'maxExceptions');
  num('modularity', 'softFactor');
  const soft = parsed.modularity?.softFactor;
  if (typeof soft === 'number' && (soft <= 0 || soft > 1)) {
    warns.push('modularity.softFactor must be > 0 and <= 1 (a fraction of the hard cap)');
  }
  arr('modularity', 'ignorePaths');
  arr('docs', 'ignorePaths');
  arr('uiGuidelines', 'ignorePaths');
  num('uiGuidelines', 'bulkClassTokens');
  arr('docs', 'ignoreExports');
  arr('encoding', 'ignorePaths');
  num('classLiterals', 'minOccurrences');
  arr('classLiterals', 'allow');
  bool('review', 'enabled');
  num('review', 'maxFiles');
  num('review', 'maxLines');
  arr('review', 'riskPaths');
  num('reuse', 'candidates');
  arr('reuse', 'decisionModels');
  arr('reuse', 'guruModels');
  bool('reuse', 'enabled');
  validateEmbedding(parsed.reuse?.embedding, warns);
  validateGates(parsed.gates, warns);
  const reuseAutonomy = parsed.reuse?.autonomy;
  if (reuseAutonomy !== undefined && !['ask', 'auto'].includes(reuseAutonomy)) {
    warns.push('reuse.autonomy must be "ask" or "auto"');
  }
  const autonomy = parsed.review?.autonomy;
  if (autonomy !== undefined && !['ask', 'auto'].includes(autonomy)) {
    warns.push('review.autonomy must be "ask" or "auto"');
  }
  arr('scan', 'extensions');
  if (parsed.imports?.deny !== undefined && !Array.isArray(parsed.imports.deny)) {
    warns.push('imports.deny must be an array of { from, forbid } rules');
  }
}

/** Light validation: unknown keys and wrong types warn instead of silently
 * disabling the tuning (a typo like "duplicate" would otherwise run the gates
 * on defaults with no signal why). */
function validateConfig(parsed) {
  const warns = [];
  for (const key of Object.keys(parsed)) {
    if (!KNOWN_SECTIONS.has(key)) warns.push(`unknown key "${key}" (ignored)`);
  }
  for (const [section, known] of Object.entries(KNOWN_SECTION_KEYS)) {
    const body = parsed[section];
    if (!body || typeof body !== 'object' || Array.isArray(body)) continue;
    for (const key of Object.keys(body)) {
      if (known.has(key)) continue;
      if (REJECTED_KEYS.has(key)) {
        warns.push(
          `${section}.${key} is not supported and is IGNORED - per-file budget overrides are ` +
          'rejected by design, so the limit still applies to every file. Decompose the file by ' +
          'responsibility instead (see the modular-architecture skill)',
        );
      } else {
        warns.push(`unknown key "${section}.${key}" (ignored)`);
      }
    }
  }
  validateKeyTypes(parsed, warns);
  if (warns.length > 0) {
    console.error(`[warn] anti-slop.config.json: ${warns.join('; ')}.`);
  }
}

/**
 * Reads `anti-slop.config.json` from process.cwd() (repo root), returning the
 * parsed object or {} when absent (warn+{} when unparsable).
 * Scripts merge: defaults < config file < CLI flags.
 *
 * Shape:
 * {
 *   "duplicates": { "src": "src", "minTokens": 50, "threshold": 3,
 *                   "ignore": ["collections/**"] },
 *   "modularity": { "src": "src", "maxFileLines": 300, "maxFunctionLines": 80,
 *                   "maxClassMethods": 10 },
 *   "docs":       { "src": "src", "ignorePaths": ["app/(payload)/**"],
 *                   "ignoreExports": ["metadata", "dynamic"] },
 *   "imports":    { "src": "src", "deny": [{ "from": "src/domain/**",
 *                   "forbid": "src/infra/**" }] }
 * }
 *
 * `ignore` (duplicates) and `ignorePaths` (docs/modularity) exclude files
 * whose repetition is shape, not logic.
 */
export function loadConfig() {
  const file = path.join(process.cwd(), 'anti-slop.config.json');
  if (!existsSync(file)) return {};
  // A BOM is invisible but makes JSON.parse reject the whole file, which would
  // silently fall back to defaults - so every `"error"` rule stops enforcing.
  // PowerShell 5.1 `Set-Content -Encoding utf8` and several editors write one.
  const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error(`[warn] Could not parse anti-slop.config.json (${err.message}); using defaults.`);
    return {};
  }
  if (!parsed || typeof parsed !== 'object') {
    console.error('[warn] anti-slop.config.json is not an object; using defaults.');
    return {};
  }
  validateConfig(parsed);
  return parsed;
}
