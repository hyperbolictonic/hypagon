/**
 * Release guard: everything the installer loads at runtime must be in the
 * published tarball. `files` in package.json is an allowlist, and a missing
 * entry fails only after publish — v0.1.7 through v0.1.12 shipped without
 * `presets/`, so `npx opencode-anti-slop` died on
 * `import './presets/resolve.mjs'` for every consumer while every local test
 * passed.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]$/, '');

// Kit-only suite: an installed copy has scripts/ but not the installer or
// presets. Skip rather than fail, so a consumer running the shipped tests does
// not read a layout assumption as a broken install.
const KIT_REPO = existsSync(path.join(ROOT, 'install.mjs'));
const kitTest = (name, fn) =>
  test(name, { skip: KIT_REPO ? false : 'not the kit repository (no install.mjs)' }, fn);

const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

/** Paths install.mjs (and the presets it resolves) must find after install. */
const RUNTIME_FILES = [
  'install.mjs',
  'install-kit-files.mjs',
  'presets/resolve.mjs',
  'presets/default/manifest.json',
  'templates/anti-slop-ci.yml',
  '.opencode/skills/modular-architecture/SKILL.md',
  '.opencode/commands/deslop.md',
  '.opencode/agents/code-reviewer.md',
  '.opencode/agents/reuse-guru.md',
  'scripts/anti-slop/config.mjs',
  'install-gitignore.mjs',
  'install-manual.mjs',
];

/** True when a `files` entry ships the given repo-relative path. */
function shipped(rel) {
  return (pkg.files ?? []).some((entry) => {
    const norm = entry.replace(/\\/g, '/').replace(/\/$/, '');
    return rel === norm || rel.startsWith(`${norm}/`);
  });
}

/**
 * Relative import specifiers from a file. Bare specifiers (`node:fs`, packages)
 * are excluded: only local modules can be missing from the published tarball.
 */
function localImports(file) {
  const text = readFileSync(file, 'utf8');
  return [...text.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.[^'"]+)['"]/g)]
    .map((match) => match[1]);
}

kitTest('package files: every module reachable from install.mjs is shipped', () => {
  // The hand-written RUNTIME_FILES list above only catches a file somebody
  // remembered to add. v0.1.7-v0.1.12 shipped without presets/ because nobody
  // did; a new root module (install-kit-files.mjs) would repeat it. Walk the
  // import graph instead, so the check is derived from the code.
  const seen = new Set();
  const walk = (abs) => {
    if (seen.has(abs)) return;
    seen.add(abs);
    const rel = path.relative(ROOT, abs).split(path.sep).join('/');
    assert.ok(existsSync(abs), `${rel} is imported but does not exist`);
    assert.ok(shipped(rel), `${rel} is imported by the installer but not in package.json "files"`);
    for (const spec of localImports(abs)) {
      walk(path.resolve(path.dirname(abs), spec));
    }
  };

  walk(path.join(ROOT, 'install.mjs'));
  assert.ok(seen.size > 3, `the import walk should reach the installer's modules, got ${seen.size}`);
  const rels = [...seen].map((abs) => path.relative(ROOT, abs).split(path.sep).join('/'));
  assert.ok(rels.some((rel) => rel.startsWith('presets/')), 'presets are part of the graph');
  assert.ok(rels.some((rel) => rel.startsWith('scripts/anti-slop/')), 'the kit scripts are part of the graph');
});

kitTest('package files: every runtime dependency of the installer is shipped', () => {
  for (const rel of RUNTIME_FILES) {
    assert.ok(existsSync(path.join(ROOT, rel)), `${rel} does not exist`);
    assert.ok(shipped(rel), `${rel} exists but is NOT in package.json "files" — npx install would crash`);
  }
});

kitTest('package files: the installer itself and the bin are shipped', () => {
  const binTargets = typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin ?? {});
  assert.ok(binTargets.includes('install.mjs'), 'bin must point at install.mjs');
  for (const target of binTargets) assert.ok(shipped(target), `bin target ${target} is not shipped`);
});

kitTest('installer: --help exits 0 (a missing import must not reach users)', () => {
  const run = spawnSync(process.execPath, [path.join(ROOT, 'install.mjs'), '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Usage: npx/);
  assert.match(run.stdout, /available: default/);
});

kitTest('starter config: the file budget matches the schema default and the default preset', () => {  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-starter-'));
  try {
    const run = spawnSync(
      process.execPath,
      [path.join(ROOT, 'install.mjs'), '.', '--for', 'default'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(run.status, 0, run.stderr);

    const starter = JSON.parse(readFileSync(path.join(dir, 'anti-slop.config.json'), 'utf8'));
    const schema = JSON.parse(readFileSync(path.join(ROOT, 'anti-slop.schema.json'), 'utf8'));
    const manifest = JSON.parse(readFileSync(path.join(ROOT, 'presets/default/manifest.json'), 'utf8'));

    const budget = starter.modularity.maxFileLines;
    assert.equal(budget, schema.properties.modularity.properties.maxFileLines.default,
      'starter config disagrees with the schema default');
    assert.equal(budget, manifest.config.modularity.maxFileLines,
      'starter config disagrees with the default preset');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Install into a fresh (or prepared) temp dir; returns the dir. */
function installInto(prepare = () => {}, args = ['.', '--for', 'default']) {
  const dir = mkdtempSync(path.join(tmpdir(), 'antislop-install-'));
  prepare(dir);
  const run = spawnSync(process.execPath, [path.join(ROOT, 'install.mjs'), ...args], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  return dir;
}

kitTest('installer: the component index is registered as an always-loaded instruction', () => {
  const dir = installInto();
  try {
    const config = JSON.parse(readFileSync(path.join(dir, 'opencode.json'), 'utf8'));
    assert.ok(
      config.instructions.includes('docs/COMPONENT_INDEX.digest.md'),
      'the bounded digest must be loaded into every session, not the unbounded index',
    );
    const createRule = (config.permissions ?? []).find((p) => p.resource === 'gh issue create*');
    assert.ok(createRule, 'filing an issue must be gated on human approval');
    assert.equal(createRule.effect, 'ask');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('installer: an existing opencode.json is merged, not overwritten', () => {
  const dir = installInto((d) => {
    writeFileSync(
      path.join(d, 'opencode.json'),
      JSON.stringify({ $schema: 'https://opencode.ai/config.json', instructions: ['AGENTS.md'], theme: 'x' }),
    );
  });
  try {
    const config = JSON.parse(readFileSync(path.join(dir, 'opencode.json'), 'utf8'));
    assert.deepEqual(config.instructions, ['AGENTS.md', 'docs/COMPONENT_INDEX.digest.md']);
    assert.equal(config.theme, 'x', 'unrelated keys must survive');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('installer: an unparsable opencode.json is left alone', () => {
  const dir = installInto((d) => {
    writeFileSync(path.join(d, 'opencode.json'), '{ not json');
  });
  try {
    assert.equal(readFileSync(path.join(dir, 'opencode.json'), 'utf8'), '{ not json');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('installer: the reviewer agent is installed by default, dormant, and skippable', () => {
  const dir = installInto();
  try {
    const file = path.join(dir, '.opencode', 'agents', 'code-reviewer.md');
    assert.ok(existsSync(file), 'reviewer agent must be installed');
    assert.match(readFileSync(file, 'utf8'), /^mode: subagent$/m);
    const config = JSON.parse(readFileSync(path.join(dir, 'anti-slop.config.json'), 'utf8'));
    assert.equal(config.review.enabled, true, 'the switch must be visible in the starter config');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const skipped = installInto(() => {}, ['.', '--for', 'default', '--no-reviewer']);
  try {
    assert.equal(existsSync(path.join(skipped, '.opencode', 'agents', 'code-reviewer.md')), false);
    const config = JSON.parse(readFileSync(path.join(skipped, 'anti-slop.config.json'), 'utf8'));
    assert.equal(config.review.enabled, false, '--no-reviewer must disable review-scope, not just the files');
  } finally {
    rmSync(skipped, { recursive: true, force: true });
  }
});

kitTest('installer: an existing config is never rewritten, but the switch is named', () => {
  const dir = installInto((d) => {
    writeFileSync(
      path.join(d, 'anti-slop.config.json'),
      JSON.stringify({ modularity: { maxFileLines: 300 } }),
    );
  }, ['.', '--for', 'default', '--no-reviewer']);
  try {
    const config = JSON.parse(readFileSync(path.join(dir, 'anti-slop.config.json'), 'utf8'));
    assert.deepEqual(config, { modularity: { maxFileLines: 300 } }, 'tuned config must survive');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('installer: the retired deslop-reviewer agent is removed on upgrade', () => {
  const dir = installInto((d) => {
    const agents = path.join(d, '.opencode', 'agents');
    mkdirSync(agents, { recursive: true });
    writeFileSync(path.join(agents, 'deslop-reviewer.md'), '---\nmode: subagent\n---\nold\n');
  });
  try {
    assert.equal(
      existsSync(path.join(dir, '.opencode', 'agents', 'deslop-reviewer.md')),
      false,
      'two reviewers side by side is the failure mode the retirement exists to prevent',
    );
    assert.ok(existsSync(path.join(dir, '.opencode', 'agents', 'code-reviewer.md')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('installer: a detected kit is upgraded in place, not just re-stamped', () => {
  // Regression: 0.6.0 wrote kit-version.json before copying the kit-owned files
  // and skipped every existing one, so `npx opencode-anti-slop@latest` on an
  // existing install stamped the new version while scripts/anti-slop stayed old.
  // check-affordances.mjs simply did not exist afterwards.
  const dir = installInto();
  try {
    const scripts = path.join(dir, 'scripts', 'anti-slop');
    const marker = path.join(scripts, 'kit-version.json');
    const newGate = path.join(scripts, 'check-affordances.mjs');
    assert.ok(existsSync(newGate), 'the fresh install must ship the new gate');

    // Recreate the damaged state: old marker, new gate missing, a stale script
    // that the install genuinely owned (its recorded hash matches its content,
    // so it is an old version rather than a local edit).
    writeFileSync(marker, JSON.stringify({ version: '0.5.0' }));
    rmSync(newGate);
    writeFileSync(path.join(scripts, 'config.mjs'), '// stale 0.5.0 body\n');
    const manifestFile = path.join(scripts, 'kit-files.json');
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    manifest.files['scripts/anti-slop/config.mjs'] = `sha256:${createHash('sha256')
      .update('// stale 0.5.0 body\n').digest('hex')}`;
    writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
    // Files the installer must never take over:
    writeFileSync(path.join(dir, 'AGENTS.md'), '# hand-written protocol\n');
    writeFileSync(path.join(dir, 'anti-slop.config.json'), JSON.stringify({ modularity: { maxFileLines: 300 } }));

    const run = spawnSync(process.execPath, [path.join(ROOT, 'install.mjs'), '.', '--for', 'default'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);

    assert.match(run.stdout, /\[upgrade\] 0\.5\.0 -> /, 'an upgrade must be announced, not a silent skip');
    assert.ok(existsSync(newGate), 'the gate added in the new version must arrive');
    assert.doesNotMatch(
      readFileSync(path.join(scripts, 'config.mjs'), 'utf8'),
      /stale 0\.5\.0 body/,
      'gate scripts must be replaced, not skipped',
    );
    assert.equal(JSON.parse(readFileSync(marker, 'utf8')).version, pkg.version);
    assert.equal(readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), '# hand-written protocol\n');
    assert.deepEqual(
      JSON.parse(readFileSync(path.join(dir, 'anti-slop.config.json'), 'utf8')),
      { modularity: { maxFileLines: 300 } },
      'a tuned config must survive an upgrade',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('installer: without a kit marker, existing files are still skipped', () => {
  // The upgrade rule must not become "clobber anything": a repo that has its own
  // .opencode/commands (no kit marker) keeps them unless --force.
  const dir = installInto((d) => {
    const commands = path.join(d, '.opencode', 'commands');
    mkdirSync(commands, { recursive: true });
    writeFileSync(path.join(commands, 'audit-ui.md'), 'team-owned command\n');
    rmSync(path.join(d, 'scripts'), { recursive: true, force: true });
  }, ['.', '--for', 'default']);
  try {
    assert.equal(
      readFileSync(path.join(dir, '.opencode', 'commands', 'audit-ui.md'), 'utf8'),
      'team-owned command\n',
      'no marker means no kit-owned overwrite',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('installer: shipped tests run in an adopter instead of crashing at import (#87)', () => {
  // 0.7.0 shipped install-kit-files.test.mjs, which statically imported the
  // kit-only root module. Every adopter's test run died with
  // ERR_MODULE_NOT_FOUND before any skip could run, and a kit upgrade restores
  // the deleted file, so the deletion was not even durable.
  const dir = installInto();
  try {
    const shipped = readdirSync(path.join(dir, 'scripts', 'anti-slop'))
      .filter((file) => file.endsWith('.test.mjs'));
    assert.ok(shipped.length > 10, 'the installer ships the suites');

    for (const file of shipped) {
      const text = readFileSync(path.join(dir, 'scripts', 'anti-slop', file), 'utf8');
      assert.doesNotMatch(
        text,
        /^import[^\n]*from\s+'\.\.\/\.\.\//m,
        `${file} statically imports a kit-only module, which crashes an adopter at load time`,
      );
    }

    for (const file of ['install-kit-files.test.mjs', 'context-mode.test.mjs']) {
      const run = spawnSync(
        process.execPath,
        ['--test', path.join('scripts', 'anti-slop', file)],
        { cwd: dir, encoding: 'utf8' },
      );
      const output = `${run.stdout}\n${run.stderr}`;
      assert.equal(run.status, 0, output);
      assert.doesNotMatch(output, /ERR_MODULE_NOT_FOUND|Cannot find module/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

kitTest('installer: --review-model pins the reviewer model in the agent frontmatter', () => {
  const dir = installInto(() => {}, ['.', '--for', 'default', '--review-model', 'anthropic/claude-sonnet-5-5']);
  try {
    const text = readFileSync(path.join(dir, '.opencode', 'agents', 'code-reviewer.md'), 'utf8');
    assert.match(text, /^model: anthropic\/claude-sonnet-5-5$/m);
    assert.match(text, /^mode: subagent$/m, 'frontmatter must stay valid');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
