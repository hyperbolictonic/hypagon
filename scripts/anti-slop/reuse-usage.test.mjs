/**
 * Tests for usage counting: named/aliased/default imports, wiring vs import-only,
 * and the shared/local/unused tiers. Fixtures are temp trees.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { buildUsage, isWired, parseImports, parseReExports, usageFor } from './reuse-usage.mjs';
import { loadAliases } from './check-imports.mjs';

test('parseImports: named, aliased and default bindings', () => {
  const source = [
    "import { alpha, beta as b, type Gamma } from './a.js';",
    "import Delta from './d.js';",
  ].join('\n');
  const clauses = parseImports(source);
  const names = clauses.flatMap((clause) => clause.names.map((entry) => `${clause.spec}:${entry.imported}>${entry.local}`));
  assert.deepEqual(names.sort(), [
    './a.js:alpha>alpha',
    './a.js:beta>b',
    './d.js:default>Delta',
  ]);
});

test('isWired: a binding used outside its import is wired; an unused import is not', () => {
  const source = "import { helper } from './x.js';\nexport const value = helper();\n";
  assert.equal(isWired(source, "import { helper } from './x.js';", 'helper'), true);

  const unused = "import { helper } from './x.js';\nexport const value = 1;\n";
  assert.equal(isWired(unused, "import { helper } from './x.js';", 'helper'), false);
});

test('buildUsage: shared, local and unused tiers with wired counts', () => {
  const root = fixture({
    'src/lib/a.ts': 'export function shared() {}\nexport function lonely() {}\nexport function orphan() {}\n',
    'src/use-b.ts': "import { shared } from './lib/a.js';\nexport const b = shared();\n",
    'src/use-c.ts': "import { shared } from './lib/a.js';\nexport const c = 1;\n",
    'src/use-d.ts': "import { lonely as l } from './lib/a.js';\nexport const d = l();\n",
  });
  const usage = buildUsage(path.join(root, 'src'));

  assert.deepEqual(usageFor(usage, 'lib/a.ts', 'shared'), { importers: 2, wired: 1, tier: 'shared' });
  assert.deepEqual(usageFor(usage, 'lib/a.ts', 'lonely'), { importers: 1, wired: 1, tier: 'local' });
  assert.deepEqual(usageFor(usage, 'lib/a.ts', 'orphan'), { importers: 0, wired: 0, tier: 'unused' });
  assert.deepEqual(usageFor(usage, 'lib/a.ts', 'missing'), { importers: 0, wired: 0, tier: 'unused' });
  rmSync(root, { recursive: true, force: true });
});

test('parseReExports: named and aliased re-exports, type re-exports skipped', () => {
  const source = [
    "export { alpha, beta as b } from './a.js';",
    "export type { Gamma } from './g.js';",
  ].join('\n');
  const clauses = parseReExports(source);
  assert.equal(clauses.length, 1);
  assert.deepEqual(
    clauses[0].names.map((entry) => `${entry.imported}>${entry.local}`).sort(),
    ['alpha>alpha', 'beta>b'],
  );
});

test('buildUsage: a barrel re-export counts as an importer, not as unused', () => {
  const root = fixture({
    'src/lib/a.ts': 'export function shared() {}\nexport function orphan() {}\n',
    'src/index.ts': "export { shared } from './lib/a.js';\n",
  });
  const usage = buildUsage(path.join(root, 'src'));
  assert.deepEqual(usageFor(usage, 'lib/a.ts', 'shared'), { importers: 1, wired: 1, tier: 'local' });
  assert.deepEqual(usageFor(usage, 'lib/a.ts', 'orphan'), { importers: 0, wired: 0, tier: 'unused' });
  rmSync(root, { recursive: true, force: true });
});

test('buildUsage: path aliases count the same as relative imports', () => {
  const root = fixture({
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
    'src/lib/a.ts': 'export function shared() {}\n',
    'src/use-b.ts': "import { shared } from '@/lib/a';\nexport const b = shared();\n",
  });
  const usage = buildUsage(path.join(root, 'src'), { aliases: loadAliases(root) });
  assert.deepEqual(usageFor(usage, 'lib/a.ts', 'shared'), { importers: 1, wired: 1, tier: 'local' });
  rmSync(root, { recursive: true, force: true });
});

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-usage-'));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}
