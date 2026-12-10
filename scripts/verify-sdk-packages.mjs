#!/usr/bin/env node
/**
 * Verify the packed contents of the SDK packages.
 *
 * `npm pack --dry-run --json` is the authority on what would publish, so this
 * checks the real file list rather than the `files` intent. It catches the
 * classic monorepo mistake: `dist` is listed but the build never ran, or the
 * `exports` target is missing from the tarball.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORDER = ['browser', 'electron', 'chrome', 'stealth', 'research', 'agent', 'memory'];
const MAX_BYTES = 8 * 1024 * 1024;

let failed = 0;

for (const name of ORDER) {
  const dir = path.join(ROOT, 'packages', name);
  const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const issues = [];

  for (const target of [pkg.main, pkg.types, pkg.exports?.['.']?.types, pkg.exports?.['.']?.import]) {
    if (typeof target !== 'string') continue;
    const file = path.join(dir, target.replace(/^\.\//, ''));
    if (!existsSync(file)) issues.push(`missing build target ${target}`);
  }

  const result = spawnSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: dir,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    console.error(`[x] ${name}: npm pack failed\n${result.stderr || result.stdout}`);
    failed += 1;
    continue;
  }

  let packed;
  try {
    const parsed = JSON.parse(result.stdout.trim());
    packed = Array.isArray(parsed)
      ? parsed[0]
      : parsed.files
        ? parsed
        : Object.values(parsed)[0];
  } catch {
    console.error(`[x] ${name}: could not read npm pack output\n${result.stdout}`);
    failed += 1;
    continue;
  }

  const files = new Set((packed.files || []).map((entry) => entry.path.replace(/\\/g, '/')));
  for (const required of ['dist/index.js', 'dist/index.d.ts', 'README.md', 'package.json']) {
    if (!files.has(required)) issues.push(`missing ${required}`);
  }
  for (const file of files) {
    if (file.endsWith('.ts') && !file.endsWith('.d.ts')) issues.push(`source file shipped: ${file}`);
    if (file.startsWith('src/')) issues.push(`src/ shipped: ${file}`);
  }
  if (packed.size > MAX_BYTES) issues.push(`tarball is ${(packed.size / 1024 / 1024).toFixed(1)} MB`);

  if (issues.length > 0) {
    failed += 1;
    console.error(`[x] ${pkg.name}@${pkg.version}`);
    for (const issue of issues) console.error(`    - ${issue}`);
  } else {
    console.log(
      `[ok] ${pkg.name}@${pkg.version} - ${files.size} files, ${(packed.size / 1024).toFixed(1)} KB packed`,
    );
  }
}

if (failed > 0) {
  console.error(`\n[x] ${failed} package(s) failed the pack check.`);
  process.exit(1);
}
console.log('\n[ok] all SDK packages pack cleanly.');
