#!/usr/bin/env node
/**
 * upgrade-check.mjs
 *
 * Read-only upgrade advisor. Compares the installed kit marker with the latest
 * published version and checks the parts an installer cannot update by itself:
 * the AGENTS.md protocol, the hooks, and the optional reuse config.
 *
 * Never writes, never installs. Exit 0.
 *
 * Usage: node upgrade-check.mjs [--offline] [--json]
 */

import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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
  if (!hooks?.preCommit) actions.push('node scripts/anti-slop/install-hooks.mjs');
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

function read(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const offline = argv.includes('--offline');

  const marker = path.resolve(MARKER);
  const installed = existsSync(marker) ? JSON.parse(read(marker) || '{}').version ?? null : null;
  const latest = latestVersion(offline);
  const agents = read(path.resolve('AGENTS.md'));
  const preCommit = read(path.resolve('.git', 'hooks', 'pre-commit'));
  const prePush = read(path.resolve('.git', 'hooks', 'pre-push'));

  const state = upgradeState({
    installed,
    latest,
    agentsProtocol: /find-reuse/i.test(agents) && /before creating anything/i.test(agents),
    hooks: {
      preCommit: /reuse-scope/.test(preCommit) && /check-surfaces/.test(preCommit),
      prePush: /check-surfaces/.test(prePush),
    },
  });

  if (json) {
    console.log(JSON.stringify({ installed, latest, ...state }, null, 2));
    process.exit(0);
  }

  console.log(`[upgrade] installed ${installed ?? 'unknown'}, latest ${latest ?? 'unknown (offline)'}`);
  if (state.reasons.length === 0) {
    console.log('[ok] up to date: kit, hooks and AGENTS.md protocol are current.');
  } else {
    for (const reason of state.reasons) console.log(`  - ${reason}`);
    console.log('\nNext:');
    for (const action of state.actions) console.log(`  ${action}`);
  }
  console.log('\nFull checklist: UPGRADING.md');
  process.exit(0);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
