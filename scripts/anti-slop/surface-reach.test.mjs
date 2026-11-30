/**
 * Tests for reachability: HTML and package roots, UI vs system classification,
 * and the tier a candidate receives. Fixtures are temp trees so the test does
 * not depend on this repo's own layout.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { findRoots, reachability, tierFor } from './surface-reach.mjs';
import { walk } from './lib.mjs';

test('findRoots: the HTML script and the DOM-using entry are UI roots', () => {
  const root = fixture({
    'index.html': '<script type="module" src="/src/app/main.ts"></script>',
    'src/app/main.ts': "import './shell.js';\ndocument.getElementById('root');\n",
    'src/app/shell.ts': "import './widget.js';\n",
    'src/app/widget.ts': 'export function render() {}\n',
    'src/server/index.ts': "import '../app/widget.js';\n",
  });
  const srcAbs = path.join(root, 'src');
  const roots = findRoots(srcAbs, walk(srcAbs, srcAbs, { extensions: ['.ts'] }));
  assert.ok(roots.ui.includes('app/main.ts'));
  assert.ok(roots.system.includes('server/index.ts'));
  assert.ok(!roots.system.includes('app/main.ts'), 'a UI root is never also a system root');
  rmSync(root, { recursive: true, force: true });
});

test('reachability: the UI root reaches its shell, not the server tree', () => {
  const root = fixture({
    'index.html': '<script type="module" src="/src/app/main.ts"></script>',
    'src/app/main.ts': "import './shell.js';\ndocument.getElementById('root');\n",
    'src/app/shell.ts': "import './widget.js';\n",
    'src/app/widget.ts': 'export function render() {}\n',
    'src/server/index.ts': "import '../app/widget.js';\n",
  });
  const srcAbs = path.join(root, 'src');
  const reach = reachability(srcAbs);
  assert.equal(tierFor('app/shell.ts', reach), 'ui');
  assert.equal(tierFor('app/widget.ts', reach), 'ui');
  assert.equal(tierFor('server/index.ts', reach), 'system');
  assert.equal(tierFor('orphan.ts', reach), 'unreached');
  rmSync(root, { recursive: true, force: true });
});

test('reachability: a package entry with no DOM is a system root', () => {
  const root = fixture({
    'package.json': JSON.stringify({ main: 'src/server.js' }),
    'src/server.js': "require('./worker.js');\n",
    'src/worker.js': 'module.exports = {};\n',
  });
  const srcAbs = path.join(root, 'src');
  const reach = reachability(srcAbs);
  assert.deepEqual(reach.roots.ui, []);
  assert.equal(tierFor('worker.js', reach), 'system');
  rmSync(root, { recursive: true, force: true });
});

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-reach-'));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}
