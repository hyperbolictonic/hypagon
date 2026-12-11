#!/usr/bin/env node
/**
 * upgrade-check.mjs
 *
 * Read-only upgrade advisor. Compares the installed kit marker with the latest
 * published version and checks the parts an installer cannot update by itself:
 * the AGENTS.md protocol, the hooks, and the optional reuse config.
 *
 * `--doctor` adds the install-level half of "is this install armed?" that a gate
 * batch cannot see: a formatter rewriting vendored files, a workflow that never
 * invokes the gates, semantic reuse configured without a credential, a generated
 * artifact with no gate. Advisory by default; `--strict` makes a defect exit 1.
 *
 * Never writes a gate verdict and never installs. Exit 0, except `--strict`.
 *
 * Usage: node upgrade-check.mjs [--offline] [--json] [--doctor] [--strict]
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { extraGates } from './run-gates.mjs';
import { buildRegistry } from './reuse-registry.mjs';
import { opencodeSessionKey, EMBEDDING_DEFAULTS } from './embeddings.mjs';

const MARKER = path.join('scripts', 'anti-slop', 'kit-version.json');

/** Numeric semver comparison; pre-release tags are ignored. */
export function compareVersions(a, b) {
  const parts = (v) => String(v).replace(/^v/, '').split('-')[0].split('.').map((n) => Number(n) || 0);
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    if (l !== r) return l < r ? -1 : 1;
  }
  return 0;
}

/** The marker every generated hook carries. Bump the version in both templates
 * when the hook shape changes, so detection does not have to learn the new gates. */
export const HOOKS_MARKER = /#\s*anti-slop:hooks\b/i;

/** The marker the paste block carries. Stable on purpose: detection must not
 * depend on the prose inside the block, which changes (#88 and #89 were both a
 * check that encoded a shape and then met a different one). */
export const AGENTS_MARKER = /<!--\s*anti-slop:protocol\b/i;

/**
 * True when AGENTS.md carries the kit's protocol block.
 *
 * Three signals, newest first: the explicit marker (current), the block heading
 * (installs from before the marker), then the phrase pair those blocks always
 * contained (older still). The marker is what the installer now writes; the other
 * two keep existing repos from being told their block is missing.
 */
export function hasAgentsProtocol(text) {
  if (!text) return false;
  if (AGENTS_MARKER.test(text)) return true;
  if (/^##\s+Anti-slop skills\b/im.test(text)) return true;
  return /find-reuse/i.test(text) && /before creating anything/i.test(text);
}

/** Pure upgrade state from the facts the caller gathered. */
export function upgradeState({ installed, latest, agentsProtocol, hooks }) {
  const behind = !installed || (latest ? compareVersions(installed, latest) < 0 : false);
  const reasons = [];
  if (!installed) reasons.push('no kit-version.json (pre-0.4.8 or a manual install)');
  else if (behind) reasons.push(`installed ${installed}, latest ${latest}`);
  if (!agentsProtocol) reasons.push('AGENTS.md has no before-you-build protocol');
  if (!hooks?.preCommit) reasons.push('pre-commit hook does not run the reuse trigger');
  if (!hooks?.prePush) reasons.push('pre-push hook is missing or outdated');
  return { behind, reasons, actions: actionsFor({ behind, agentsProtocol, hooks }) };
}

function actionsFor({ behind, agentsProtocol, hooks }) {
  const actions = [];
  if (behind) actions.push('npx opencode-anti-slop@latest --for default --hooks');
  if (!hooks?.preCommit || !hooks?.prePush) actions.push('node scripts/anti-slop/install-hooks.mjs');
  if (!agentsProtocol) actions.push('add the "Before creating anything" block to AGENTS.md (see UPGRADING.md)');
  return actions;
}

/** Latest published version, or null when offline / npm fails. */
export function latestVersion(offline) {
  if (offline) return null;
  const r = spawnSync('npm', ['view', 'opencode-anti-slop', 'version'], {
    encoding: 'utf8',
    timeout: 20000,
    shell: true,
  });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

/** Where the last npm answer is kept, repo-relative and gitignored. */
const CACHE_FILE = path.join('.anti-slop', 'upgrade-check.json');
const CACHE_TTL_MS = 60 * 60 * 1000;

/**
 * `latestVersion` behind an hour of memory. The check is advisory and mostly run
 * to answer "am I behind?", so a second run inside the hour should not shell out
 * to npm or change its answer. `--fresh` bypasses it; a stale or unreadable cache
 * is ignored rather than repaired.
 */
export function cachedLatest({
  offline = false,
  fresh = false,
  now = Date.now(),
  cacheFile = CACHE_FILE,
  fetchLatest = latestVersion,
} = {}) {
  if (offline) return null;
  if (!fresh) {
    try {
      const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
      if (cached && typeof cached.latest === 'string' && now - Number(cached.at) < CACHE_TTL_MS) {
        return cached.latest;
      }
    } catch {
      /* no usable cache: ask npm */
    }
  }
  const latest = fetchLatest(false);
  if (latest) {
    try {
      mkdirSync(path.dirname(cacheFile), { recursive: true });
      writeFileSync(cacheFile, JSON.stringify({ at: now, latest }));
    } catch {
      /* read-only checkout: the answer still stands */
    }
  }
  return latest;
}

function read(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** Gitignore-style path matching, enough for the patterns .prettierignore uses. */
export function isIgnoredPath(rel, patterns) {
  const file = rel.replace(/\\/g, '/');

  for (const raw of patterns) {
    const pattern = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!pattern || pattern.startsWith('#')) continue;

    const glob = pattern
      .replace(/[.+^${}()|[\]]/g, '\\$&')
      .replace(/\*\*\//g, '(?:.*/)?')
      .replace(/\*\*/g, '.*')
      .replace(/\*/g, '[^/]*');

    if (pattern.includes('/')) {
      if (new RegExp(`^${glob}(?:/|$)`).test(file)) return true;
    } else if (new RegExp(`(?:^|/)${glob}(?:/|$)`).test(file)) {
      return true;
    }
  }
  return false;
}

/**
 * Kit-owned files a formatter would rewrite, from the installed manifest. A
 * formatter that reformats vendored files makes the next upgrade treat them as
 * local edits; `exists` is injected so the check is testable.
 */
export function formatterDrift({ files, patterns, exists = () => true }) {
  return files.filter((rel) => exists(rel) && !isIgnoredPath(rel, patterns));
}

/**
 * Pure install-level doctor state: the half of "is this install armed?" that a
 * gate batch cannot see. Facts come from `doctorFacts`; this only judges them.
 */
export function doctorState({ kit, formatted, formatter, hooks, workflows, reuse, artifacts }) {
  const defects = [];
  const warnings = [];

  // Without the manifest there is nothing to compare against: "0 files" must
  // not read as "0 missing", and an empty filter must not read as "all clean".
  if (!kit.manifest) {
    warnings.push(
      'no kit-files.json: kit file presence and formatter drift were not checked (manual install?)',
    );
  }
  if (kit.missing.length > 0) {
    defects.push(
      `${kit.missing.length} kit file(s) missing: ${kit.missing.slice(0, 3).join(', ')} (reinstall the kit)`,
    );
  }
  for (const rel of formatted) {
    // Certain only when the formatter's scope is the whole tree; a config with
    // files/include/overrides may not touch this file at all.
    const line = `the repo formatter rewrites kit-owned ${rel}; add it to .prettierignore`;
    if (formatter?.scoped) warnings.push(`${line} (unverified: the formatter is scoped)`);
    else defects.push(line);
  }
  const gated = workflows.filter((workflow) => workflow.gates);
  if (gated.length === 0) {
    defects.push('no workflow runs the gates; CI cannot catch what the hooks miss');
  }
  for (const workflow of gated.filter((w) => w.conditional)) {
    warnings.push(`${workflow.name} runs the gates behind an if: false guard; verify the job executes`);
  }
  if (reuse.configured && reuse.semantic === 'no') {
    defects.push('semantic reuse is configured but the reuse script does not pass --semantic');
  }
  if (reuse.entries === 0) {
    warnings.push(
      `the reuse registry is empty: nothing under '${reuse.src}' - every find-reuse verdict is "new" for that reason`,
    );
  }
  if (reuse.configured && reuse.semantic === 'unknown') {
    warnings.push(
      `could not tell whether reuse passes --semantic (${reuse.semanticReason}); semantic runs may be lexical`,
    );
  }
  for (const artifact of artifacts) {
    if (artifact.exists && !artifact.gated) {
      defects.push(`${artifact.name} is generated but no gate or workflow checks it`);
    }
  }

  // Environment, not repo state: a CI checkout has no hooks and no session.
  if (!hooks.preCommit || !hooks.prePush) {
    warnings.push('hooks are not installed in this checkout: node scripts/anti-slop/install-hooks.mjs');
  }
  if (reuse.configured && !reuse.credential) {
    warnings.push(
      'semantic reuse has no embedding credential: run `opencode auth login`, set OPENCODE_API_KEY, or reuse.embedding.apiKey in anti-slop.local.json',
    );
  }
  return { defects, warnings };
}

/** Parse a JSON file, tolerating the BOM a Windows editor may leave. */
function readJson(file) {
  try {
    return JSON.parse(read(file).replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

/** The `anti-slop:hooks vN` marker a generated hook carries, or null. */
function hookVersion(text) {
  if (!HOOKS_MARKER.test(text)) return null;
  const match = text.match(/anti-slop:hooks\s+(v\d+)/i);
  return match ? match[1] : 'unversioned';
}

/** The first embedding credential the client would use, or null. Never returns the value. */
function credentialSource(embedding) {
  if (typeof embedding.apiKey === 'string' && embedding.apiKey.length > 0) return 'anti-slop.local.json';
  const envName = embedding.apiKeyEnv ?? EMBEDDING_DEFAULTS.apiKeyEnv;
  if (envName && process.env[envName]) return 'env';
  return opencodeSessionKey() ? 'opencode session' : null;
}

/**
 * Whether the reuse script passes --semantic. Tri-state on purpose: the
 * invocation may live in another script, so a missing flag in `scripts.reuse`
 * is not proof that the semantic pass never runs. Only `no` is a defect.
 */
function reuseSemantic(script) {
  if (typeof script !== 'string' || script.trim().length === 0) {
    return { state: 'unknown', reason: 'no scripts.reuse' };
  }
  if (/--semantic/.test(script)) return { state: 'yes', reason: '' };
  if (/find-reuse/.test(script)) return { state: 'no', reason: '' };
  return { state: 'unknown', reason: 'scripts.reuse does not invoke find-reuse' };
}

/** Workflows that invoke the gates, and whether one checks the component index. */
function workflowFacts(root) {
  const dir = path.join(root, '.github', 'workflows');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => {
      // Comments are not commands: a commented-out step must not read as a
      // workflow that runs the gates.
      const text = read(path.join(dir, name))
        .split(/\r?\n/)
        .filter((line) => !/^\s*#/.test(line))
        .join('\n');
      return {
        name,
        conditional: /^\s*if:\s*(\$\{\{\s*)?false\b/m.test(text),
        gates: /run-gates\.mjs|(?:npm|pnpm|yarn)\s+(?:run\s+)?gates/.test(text),
        componentIndex: /generate-component-index\.mjs[^\n]*--check/.test(text),
        installs: /npm ci|npm install|pnpm install|yarn install/.test(text),
      };
    });
}

/** Gather the install-level facts the doctor judges; never writes. */
export function doctorFacts(root = process.cwd()) {
  const at = (rel) => path.join(root, rel);
  const manifest = readJson(at(path.join('scripts', 'anti-slop', 'kit-files.json')));
  const files = manifest && typeof manifest.files === 'object' ? Object.keys(manifest.files) : [];
  const hasManifest = Boolean(manifest && typeof manifest.files === 'object');
  const config = readJson(at('anti-slop.config.json')) ?? {};
  const local = readJson(at('anti-slop.local.json')) ?? {};
  const embedding = { ...(config.reuse?.embedding ?? {}), ...(local.reuse?.embedding ?? {}) };
  const workflows = workflowFacts(root);
  // The reuse registry is built from reuse.src (default "src"). A wrong or
  // absent directory yields zero entries, and every verdict is then "new" -
  // the tool answering "nothing like this exists" over nothing scanned.
  const reuseSrc = config.reuse?.src ?? 'src';
  const reuseEntries = existsSync(at(reuseSrc)) ? buildRegistry(root, { src: reuseSrc }).length : 0;
  const indexGate = extraGates(root).gates.find((gate) =>
    /generate-component-index\.mjs/.test(gate.script),
  );
  const pkg = readJson(at('package.json')) ?? {};
  const semantic = reuseSemantic(pkg.scripts?.reuse ?? '');
  // Without a formatter there is no drift: reporting every kit file as
  // "would be rewritten" made a fresh install fail --strict over nothing.
  const formatter = ['prettier.config.js', 'prettier.config.mjs', 'prettier.config.cjs',
    'prettier.config.ts', '.prettierrc', '.prettierrc.json', '.prettierrc.yml', '.prettierrc.yaml',
    '.prettierrc.js', '.prettierrc.cjs', '.prettierrc.mjs', '.prettierrc.toml', '.prettierignore']
    .some((name) => existsSync(at(name))) ||
    Boolean(pkg.prettier) ||
    /prettier/.test(String(pkg.scripts?.format ?? ''));
  // A formatter with files/include/overrides only touches part of the tree; its
  // scope is then unprovable here, so drift is a warning rather than a defect.
  const formatterConfig = ['prettier.config.json', '.prettierrc', '.prettierrc.json']
    .map((name) => readJson(at(name)))
    .find((value) => value && typeof value === 'object');
  const formatterScoped = Boolean(formatterConfig &&
    (formatterConfig.files || formatterConfig.include || formatterConfig.overrides));

  return {
    kit: { manifest: hasManifest, total: files.length, missing: files.filter((rel) => !existsSync(at(rel))) },
    formatter: { configured: formatter, scoped: formatterScoped },
    formatted: formatter
      ? formatterDrift({
          files,
          patterns: read(at('.prettierignore')).split(/\r?\n/),
          exists: (rel) => existsSync(at(rel)),
        })
      : [],
    hooks: {
      preCommit: hookVersion(read(at(path.join('.git', 'hooks', 'pre-commit')))),
      prePush: hookVersion(read(at(path.join('.git', 'hooks', 'pre-push')))),
    },
    workflows,
    reuse: {
      configured:
        Boolean(embedding.enabled) || (config.reuse?.decisionModels ?? []).length > 0,
      semantic: semantic.state,
      semanticReason: semantic.reason,
      credential: credentialSource(embedding),
      src: reuseSrc,
      entries: reuseEntries,
    },
    artifacts: [
      {
        name: 'docs/COMPONENT_INDEX.md',
        exists: existsSync(at('docs/COMPONENT_INDEX.md')),
        gated:
          Boolean(indexGate?.args?.includes('--check')) ||
          workflows.some((workflow) => workflow.componentIndex),
      },
    ],
  };
}

/** Print the doctor section; `strict` only changes the defect marker and exit. */
function printDoctor(facts, verdict, strict) {
  console.log('\n[doctor]');
  console.log(
    `  kit      ${
      facts.kit.manifest
        ? `${facts.kit.total} file(s), ${facts.kit.missing.length} missing`
        : 'unchecked (no kit-files.json)'
    }`,
  );
  console.log(
    `  hooks    pre-commit ${facts.hooks.preCommit ?? 'missing'}; pre-push ${facts.hooks.prePush ?? 'missing'}`,
  );
  const gated = facts.workflows.filter((workflow) => workflow.gates);
  console.log(`  ci       ${gated.length > 0 ? `${gated.map((w) => `${w.name} runs the gates${w.conditional ? ' (conditional)' : ''}`).join(', ')}` : 'no workflow runs the gates'}`);
  console.log(
    `  format   ${
      !facts.kit.manifest
        ? 'unchecked (no kit-files.json)'
        : !(facts.formatter?.configured ?? true)
          ? 'no formatter configured (nothing to drift)'
          : facts.formatted.length > 0
            ? `${facts.formatted.length} kit file(s) the formatter would rewrite`
            : 'every kit-owned file is out of the formatter path'
    }`,
  );
  const semanticLabel =
    facts.reuse.semantic === 'yes'
      ? 'semantic'
      : facts.reuse.semantic === 'no'
        ? 'lexical (script lacks --semantic)'
        : `unknown (${facts.reuse.semanticReason})`;
  console.log(
    `  reuse    ${semanticLabel}, ${facts.reuse.entries ?? 0} registry entr${(facts.reuse.entries ?? 0) === 1 ? 'y' : 'ies'}${
      facts.reuse.configured ? `, credential: ${facts.reuse.credential ?? 'none'}` : ''
    }`,
  );

  for (const warning of verdict.warnings) console.log(`  [!] ${warning}`);
  for (const defect of verdict.defects) console.log(`  [${strict ? 'x' : '!'}] ${defect}`);

  if (verdict.defects.length === 0) console.log('  [ok] no install-level defect');
  else if (!strict) {
    console.log(`  [!] ${verdict.defects.length} defect(s); advisory (use --strict to fail)`);
  }
}

function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const offline = argv.includes('--offline');
  const fresh = argv.includes('--fresh');
  const doctor = argv.includes('--doctor');
  const strict = argv.includes('--strict');

  const marker = path.resolve(MARKER);
  const installed = existsSync(marker) ? JSON.parse(read(marker) || '{}').version ?? null : null;
  const latest = cachedLatest({ offline, fresh });
  const agents = read(path.resolve('AGENTS.md'));
  const preCommit = read(path.resolve('.git', 'hooks', 'pre-commit'));
  const prePush = read(path.resolve('.git', 'hooks', 'pre-push'));

  const state = upgradeState({
    installed,
    latest,
    agentsProtocol: hasAgentsProtocol(agents),
    hooks: {
      preCommit:
        HOOKS_MARKER.test(preCommit) || (/reuse-scope/.test(preCommit) && /check-surfaces/.test(preCommit)),
      // Two shapes are current: the batched runner (0.7.1+) and the enumerated
      // gates older installs still have. Checking only for `check-surfaces` made
      // every 0.7.2 adopter look outdated forever (#88).
      prePush:
        HOOKS_MARKER.test(prePush) || /run-gates\.mjs/.test(prePush) || /check-surfaces/.test(prePush),
    },
  });

  const facts = doctor ? doctorFacts() : null;
  const verdict = facts ? doctorState(facts) : null;

  if (json) {
    const out = { installed, latest, ...state };
    if (facts) out.doctor = { ...facts, ...verdict };
    console.log(JSON.stringify(out, null, 2));
    process.exit(strict && verdict?.defects.length ? 1 : 0);
  }

  console.log(`[upgrade] installed ${installed ?? 'unknown'}, latest ${latest ?? 'unknown (offline)'}`);
  if (state.reasons.length === 0) {
    console.log('[ok] up to date: kit, hooks and AGENTS.md protocol are current.');
  } else {
    for (const reason of state.reasons) console.log(`  - ${reason}`);
    console.log('\nNext:');
    for (const action of state.actions) console.log(`  ${action}`);
  }
  if (facts) printDoctor(facts, verdict, strict);
  else console.log('\nInstall-level audit: node scripts/anti-slop/upgrade-check.mjs --doctor');
  console.log('\nFull checklist: UPGRADING.md');
  process.exit(strict && verdict?.defects.length ? 1 : 0);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
