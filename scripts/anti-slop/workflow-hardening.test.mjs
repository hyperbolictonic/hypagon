/**
 * Guards this repo's own supply-chain posture: every remote action pinned to a
 * 40-character commit SHA, no `pull_request_target` on fork code, and an
 * explicit least-privilege `permissions:` block per workflow. A consumer's
 * workflows are their business, so the suite skips outside the kit repo.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]$/, '');
const WORKFLOWS = path.join(ROOT, '.github', 'workflows');
const KIT_REPO = existsSync(path.join(ROOT, 'install.mjs'));
const skip = KIT_REPO ? false : 'not the kit repository (installed copy)';

const workflowFiles =
  KIT_REPO && existsSync(WORKFLOWS)
    ? readdirSync(WORKFLOWS)
        .filter((file) => /\.ya?ml$/.test(file))
        .sort()
    : [];

test('workflows: actions are pinned to commit SHAs', { skip }, () => {
  assert.ok(workflowFiles.length > 0, 'no workflows found to check');
  const unpinned = [];
  for (const file of workflowFiles) {
    const text = readFileSync(path.join(WORKFLOWS, file), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const match = line.trim().match(/^-?\s*uses:\s*(\S+)/);
      if (!match) continue;
      const uses = match[1];
      if (uses.startsWith('./') || uses.startsWith('docker://')) continue;
      if (!/@[0-9a-f]{40}$/.test(uses)) unpinned.push(`${file}: ${uses}`);
    }
  }
  assert.deepEqual(unpinned, []);
});

test('workflows: no pull_request_target, and every file declares permissions', { skip }, () => {
  const problems = [];
  for (const file of workflowFiles) {
    const text = readFileSync(path.join(WORKFLOWS, file), 'utf8');
    if (/\bpull_request_target\b/.test(text)) {
      problems.push(`${file}: uses pull_request_target, which gives fork code a write token`);
    }
    if (!/^permissions:/m.test(text)) {
      problems.push(`${file}: no top-level permissions block`);
    }
    if (!/^\s+contents:\s*read\b/m.test(text)) {
      problems.push(`${file}: does not grant contents: read`);
    }
  }
  assert.deepEqual(problems, []);
});
