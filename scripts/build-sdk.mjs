#!/usr/bin/env node
/**
 * Build the SDK packages into `dist/` with declarations.
 *
 * Two things make this more than a `tsc` loop:
 *
 * 1. The source imports sibling packages by relative path (so the app and the
 *    `node --test` suites run without workspace links). Those specifiers must
 *    become package names in the published output.
 * 2. TypeScript emits `.ts` specifiers in `.d.ts` files even with
 *    `rewriteRelativeImportExtensions`; declaration consumers need `.js`.
 *
 * The rewrite runs on emitted `.js` and `.d.ts` only. Source, tests and the app
 * stay unchanged.
 */
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORDER = ['browser', 'electron', 'chrome', 'stealth', 'research', 'agent', 'memory'];
const SDK = new Set(ORDER);
const TSC = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

if (!existsSync(TSC)) {
  console.error('[x] TypeScript is not installed; run the repository install first.');
  process.exit(1);
}

const requested = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));
const needsBrowser = requested.some((name) => ['electron', 'chrome', 'stealth', 'agent'].includes(name));
const packages =
  requested.length > 0
    ? ORDER.filter((name) => requested.includes(name) || (needsBrowser && name === 'browser'))
    : ORDER;

if (requested.length > 0 && packages.length === 0) {
  console.error(`[x] Unknown package(s): ${requested.join(', ')}. Use ${ORDER.join(', ')}.`);
  process.exit(1);
}

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.d.ts'))) files.push(full);
  }
  return files;
}

const RELATIVE_SPECIFIER = /(['"])(\.{1,2}\/[^'"]+)(\1)/g;

function rewriteFile(file) {
  const before = readFileSync(file, 'utf8');
  let changed = false;
  const after = before.replace(RELATIVE_SPECIFIER, (match, quote, specifier) => {
    const resolved = path.resolve(path.dirname(file), specifier).replace(/\\/g, '/');
    const sibling = resolved.match(/\/packages\/([^/]+)\/src\//);
    if (sibling && SDK.has(sibling[1])) {
      changed = true;
      return `${quote}@hyperbolictonic/hypagon-${sibling[1]}${quote}`;
    }
    if (specifier.endsWith('.ts')) {
      changed = true;
      return `${quote}${specifier.slice(0, -3)}.js${quote}`;
    }
    return match;
  });
  if (changed) writeFileSync(file, after);
  return changed;
}

let totalFiles = 0;
for (const name of packages) {
  const dir = path.join(ROOT, 'packages', name);
  const dist = path.join(dir, 'dist');
  const config = path.join(dir, 'tsconfig.build.json');
  if (!existsSync(config)) {
    console.error(`[x] ${name}: missing tsconfig.build.json`);
    process.exit(1);
  }

  rmSync(dist, { recursive: true, force: true });
  process.stdout.write(`[build] ${name} ... `);
  const result = spawnSync(process.execPath, [TSC, '-p', config], { cwd: ROOT, stdio: 'inherit' });
  if (result.status !== 0) {
    console.error(`\n[x] ${name}: tsc failed`);
    process.exit(result.status ?? 1);
  }

  const files = walk(dist);
  let bytes = 0;
  let rewritten = 0;
  for (const file of files) {
    bytes += statSync(file).size;
    if (rewriteFile(file)) rewritten += 1;
  }
  totalFiles += files.length;
  console.log(`ok (${files.length} files, ${(bytes / 1024).toFixed(1)} KB, ${rewritten} rewritten)`);
}

console.log(`[ok] ${packages.length} package(s), ${totalFiles} emitted file(s).`);
