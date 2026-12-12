/**
 * Unit tests for the import-boundary gate's graph logic (check-imports.mjs).
 * The script guards its CLI behind an isMain check so these can import it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { buildImportGraph, findCycles, loadAliases, resolveSpecifier } from './check-imports.mjs';

const GATE = fileURLToPath(new URL('./check-imports.mjs', import.meta.url));

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-imports-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

test('resolveSpecifier: probes extensions and index files', () => {
  const root = fixture({
    'lib/date.ts': 'export const d = 1;',
    'lib/util.ts': 'export const u = 1;',
    'lib/legacy.mjs': 'export const l = 1;',
    'lib/store/index.ts': 'export const s = 1;',
  });
  const from = path.join(root, 'lib', 'date.ts');
  assert.equal(resolveSpecifier(from, './util', root), 'lib/util.ts');
  // TS convention: a .js specifier may point at a .ts file
  assert.equal(resolveSpecifier(from, './util.js', root), 'lib/util.ts');
  assert.equal(resolveSpecifier(from, './legacy.mjs', root), 'lib/legacy.mjs');
  assert.equal(resolveSpecifier(from, './store', root), 'lib/store/index.ts');
  assert.equal(resolveSpecifier(from, 'react', root), null);
  assert.equal(resolveSpecifier(from, './missing', root), null);
  assert.equal(resolveSpecifier(from, './missing.js', root), null);
  rmSync(root, { recursive: true, force: true });
});

test('buildImportGraph: edges from import/export-from/require/dynamic', () => {
  const root = fixture({
    'src/a.ts': [
      "import { b } from './b';",
      "export * from './c.js';",
      "const d = require('./d');",
      "async () => { const e = await import('./e'); };",
    ].join('\n'),
    'src/b.ts': "import { c } from './c';",
    'src/c.ts': 'export const c = 1;',
    'src/d.ts': 'export const d = 1;',
    'src/e.ts': 'export const e = 1;',
  });
  const files = [
    'src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts',
  ].map((rel) => ({ full: path.join(root, rel), rel }));
  const graph = buildImportGraph(files, root);
  assert.deepEqual([...graph.get('src/a.ts')].sort(), ['src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts']);
  assert.deepEqual([...graph.get('src/b.ts')], ['src/c.ts']);
  rmSync(root, { recursive: true, force: true });
});

test('buildImportGraph: imports inside comments and strings are ignored', () => {
  const root = fixture({
    'src/a.ts': [
      "// import { ghost } from './ghost';",
      '/* import { ghost2 } from "./ghost2"; */',
      "const tip = \"import x from './ghost3';\";",
      "import { b } from './b';",
    ].join('\n'),
    'src/b.ts': 'export const b = 1;',
    'src/ghost.ts': 'export const g = 1;',
    'src/ghost2.ts': 'export const g2 = 1;',
    'src/ghost3.ts': 'export const g3 = 1;',
  });
  const files = ['src/a.ts', 'src/b.ts', 'src/ghost.ts', 'src/ghost2.ts', 'src/ghost3.ts']
    .map((rel) => ({ full: path.join(root, rel), rel }));
  const graph = buildImportGraph(files, root);
  assert.deepEqual([...graph.get('src/a.ts')], ['src/b.ts']);
  rmSync(root, { recursive: true, force: true });
});

test('resolveSpecifier: path aliases from tsconfig resolve like relative imports', () => {
  const root = fixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '@/*': ['src/*'],
          '@/components/*': ['src/ui/*'],
          '#lib/*': ['missing/*', 'src/lib/*'],
        },
      },
    }),
    'src/lib/date.ts': 'export const d = 1;',
    'src/lib/store/index.ts': 'export const s = 1;',
    'src/ui/button.ts': 'export const b = 1;',
    'src/app.ts': '',
  });
  const aliases = loadAliases(root);
  const from = path.join(root, 'src', 'app.ts');
  assert.equal(resolveSpecifier(from, '@/lib/date', root, aliases), 'src/lib/date.ts');
  assert.equal(resolveSpecifier(from, '@/lib/store', root, aliases), 'src/lib/store/index.ts');
  // the longer alias wins over the catch-all
  assert.equal(resolveSpecifier(from, '@/components/button', root, aliases), 'src/ui/button.ts');
  // targets are tried in order, so a declared fallback still resolves
  assert.equal(resolveSpecifier(from, '#lib/date', root, aliases), 'src/lib/date.ts');
  assert.equal(resolveSpecifier(from, '@/missing', root, aliases), null);
  assert.equal(resolveSpecifier(from, 'react', root, aliases), null);
  rmSync(root, { recursive: true, force: true });
});

test('loadAliases: reads commented tsconfig and an explicit aliases override', () => {
  const root = fixture({
    'tsconfig.web.json': [
      '{',
      '  // comments and trailing commas are legal in tsconfig',
      '  "compilerOptions": {',
      '    "baseUrl": ".",',
      '    "paths": { "@/*": ["src/*"], },',
      '  },',
      '}',
    ].join('\n'),
    'src/lib/date.ts': 'export const d = 1;',
  });
  const from = path.join(root, 'src', 'app.ts');
  assert.equal(resolveSpecifier(from, '@/lib/date', root, loadAliases(root)), 'src/lib/date.ts');
  // a project that keeps aliases outside tsconfig can declare them in the config
  const configured = loadAliases(root, { '~/*': ['src/lib/*'] });
  assert.equal(resolveSpecifier(from, '~/date', root, configured), 'src/lib/date.ts');
  rmSync(root, { recursive: true, force: true });
});

test('buildImportGraph: a cycle formed through an alias is found', () => {
  const root = fixture({
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
    'src/a.ts': "import { b } from './b';",
    'src/b.ts': "import { a } from '@/a';",
  });
  const src = path.join(root, 'src');
  const files = ['a.ts', 'b.ts'].map((rel) => ({ full: path.join(src, rel), rel }));
  const graph = buildImportGraph(files, src, loadAliases(root));
  const cycles = findCycles(graph);
  assert.equal(cycles.length, 1);
  assert.deepEqual([...cycles[0].slice(0, -1)].sort(), ['a.ts', 'b.ts']);
  rmSync(root, { recursive: true, force: true });
});

test('findCycles: two-node cycle found once', () => {
  const graph = new Map([
    ['a.ts', new Set(['b.ts'])],
    ['b.ts', new Set(['a.ts'])],
    ['c.ts', new Set(['a.ts'])],
  ]);
  const cycles = findCycles(graph);
  assert.equal(cycles.length, 1);
  const chain = cycles[0];
  assert.equal(chain[0], chain[chain.length - 1]);
  assert.deepEqual([...chain.slice(0, -1)].sort(), ['a.ts', 'b.ts']);
});

test('findCycles: three-node cycle and self-import', () => {
  const graph = new Map([
    ['a.ts', new Set(['b.ts'])],
    ['b.ts', new Set(['c.ts'])],
    ['c.ts', new Set(['a.ts'])],
    ['d.ts', new Set(['d.ts'])],
  ]);
  const cycles = findCycles(graph);
  assert.equal(cycles.length, 2);
  const three = cycles.find((c) => c.length === 4);
  assert.deepEqual(three, ['a.ts', 'b.ts', 'c.ts', 'a.ts']);
  const self = cycles.find((c) => c.length === 2);
  assert.deepEqual(self, ['d.ts', 'd.ts']);
});

test('findCycles: acyclic graph -> no cycles', () => {
  const graph = new Map([
    ['a.ts', new Set(['b.ts', 'c.ts'])],
    ['b.ts', new Set(['c.ts'])],
    ['c.ts', new Set([])],
  ]);
  assert.deepEqual(findCycles(graph), []);
});

test('CLI: --summary keeps the exit code and caps the cycle list', () => {
  const files = {};
  for (let i = 0; i < 12; i++) {
    files[`src/a${i}.ts`] = `import { b } from './b${i}';\n`;
    files[`src/b${i}.ts`] = `import { a } from './a${i}';\n`;
  }
  const root = fixture(files);
  try {
    const plain = spawnSync(process.execPath, [GATE, '--src', 'src'], { cwd: root, encoding: 'utf8' });
    const summary = spawnSync(process.execPath, [GATE, '--src', 'src', '--summary'], { cwd: root, encoding: 'utf8' });
    assert.equal(plain.status, 1, plain.stderr);
    assert.equal(summary.status, 1, 'a summary hides rows, never the failure');
    assert.match(summary.stdout, /2 more violation\(s\) hidden - run without --summary/);
    const count = (out) => out.split('\n').filter((line) => /^\s{2}a\d+\.ts ->/.test(line)).length;
    assert.equal(count(plain.stdout), 12);
    assert.equal(count(summary.stdout), 10);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findCycles: deep cycle through many nodes does not blow the stack guard', () => {
  const graph = new Map();
  for (let i = 0; i < 200; i++) graph.set(`f${i}.ts`, new Set([`f${(i + 1) % 200}.ts`]));
  const cycles = findCycles(graph);
  assert.equal(cycles.length, 1);
  assert.equal(cycles[0].length, 201);
});

test('CLI: a repo-relative deny rule fires with the default imports.src (#101)', () => {
  const root = fixture({
    'src/main/index.ts': 'export const main = 1;\n',
    'src/shared/canary.ts': "import '../main/index.js';\nexport const x = 1;\n",
    'anti-slop.config.json': JSON.stringify({
      imports: { src: 'src', deny: [{ from: 'src/shared/**', forbid: 'src/main/**' }] },
    }),
  });
  try {
    const run = spawnSync(process.execPath, [GATE], { cwd: root, encoding: 'utf8' });
    assert.equal(run.status, 1, 'the starter rule shape must not be inert');
    assert.match(run.stdout, /Layer violation: src\/shared\/canary\.ts imports src\/main\/index\.ts/);
    assert.match(run.stdout, /\[arming\] \{"state":"armed","scanned":2\}/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
