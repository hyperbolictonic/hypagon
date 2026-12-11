/**
 * Guards the role split: every agent the kit ships is a *reader* — plan review,
 * code review, triage, reuse verification. The coordinating session keeps edit
 * rights, because a read-only coordinator turns a one-line edit into
 * brief + run + review and loses at N = 1 (see AGENTS.md "Where work runs").
 *
 * Kit-only: an adopter may legitimately ship a writable builder agent, and this
 * suite must not police their agents. It checks the kit's own payload.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const KIT = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]$/, '');
const KIT_REPO = existsSync(path.join(KIT, 'install.mjs'));
const kitTest = (name, fn) =>
  test(name, { skip: KIT_REPO ? false : 'not the kit repository (no install.mjs)' }, fn);

const agentsDir = path.join(KIT, '.opencode', 'agents');
const agents = existsSync(agentsDir)
  ? readdirSync(agentsDir).filter((file) => file.endsWith('.md')).sort()
  : [];

const read = (file) => readFileSync(path.join(agentsDir, file), 'utf8');

kitTest('shipped agents are subagents, never primary', () => {
  assert.ok(agents.length > 0, 'the kit ships at least one agent');
  for (const file of agents) {
    assert.match(read(file), /^mode:\s*subagent$/m, `${file} must be a subagent`);
  }
});

kitTest('shipped agents deny edits: read-only is the role, not a preference', () => {
  for (const file of agents) {
    const text = read(file);
    assert.match(
      text,
      /action:\s*edit[\s\S]{0,80}?effect:\s*deny/,
      `${file} can edit files; reviewers answer with a verdict, never a patch`,
    );
    assert.match(
      text,
      /action:\s*shell[\s\S]{0,80}?effect:\s*deny/,
      `${file} has an unrestricted shell, which is edit access by another route`,
    );
  }
});

kitTest('the on-call reviewer is opt-in: installed only when asked for', () => {
  // An expensive reviewer nobody asked for is a bill, not a feature. The default
  // install must not carry it; --goat-reviewer pins the model and installs it.
  const tmp = mkdtempSync(path.join(tmpdir(), 'antislop-goat-'));
  const run = (args) => spawnSync(process.execPath, [path.join(KIT, 'install.mjs'), tmp, ...args], { encoding: 'utf8' });
  try {
    const plain = run(['--no-reviewer', '--no-goat-reviewer']);
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(
      existsSync(path.join(tmp, '.opencode', 'agents', 'goat-code-reviewer.md')),
      false,
      'a default install must not ship the on-call reviewer',
    );

    const asked = run(['--no-reviewer', '--goat-reviewer', 'opencode/gpt-6.2-astra']);
    assert.equal(asked.status, 0, asked.stderr);
    const file = path.join(tmp, '.opencode', 'agents', 'goat-code-reviewer.md');
    assert.equal(existsSync(file), true, 'the flag must install it');
    assert.match(readFileSync(file, 'utf8'), /^model: opencode\/gpt-6\.2-astra$/m);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

kitTest('shipped agents are dormant: installed, but they cost nothing until invoked', () => {
  for (const file of agents) {
    const text = read(file);
    assert.match(text, /^description:/m, `${file} needs a description so it can be picked`);
    assert.doesNotMatch(
      text,
      /^mode:\s*primary$/m,
      `${file} must not replace the coordinating session`,
    );
  }
});
