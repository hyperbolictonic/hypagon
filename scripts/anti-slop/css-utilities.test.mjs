/**
 * Tests for the CSS utility scanner: what counts as a reusable composition unit,
 * and the two things that used to poison descriptions (a `/*` inside a string,
 * and a stale comment above a blank line).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { extractCssUtilities } from './css-utilities.mjs';

test('utilities: @utility is captured with the comment directly above it', () => {
  const css = `
@import 'tailwindcss';

/** Fill a pane edge to edge. */
@utility pane-fill {
  flex: 1;
}
`;
  const [found] = extractCssUtilities(css, 'main.css');
  assert.equal(found.name, 'pane-fill');
  assert.equal(found.kind, 'utility');
  assert.equal(found.desc, 'Fill a pane edge to edge.');
  assert.equal(found.line, 5);
});

test('utilities: @layer components classes are captured, nested rules are not', () => {
  const css = `
@layer components {
  /* Card chrome. */
  .panel-card { @apply rounded-lg border; }
  .panel-card:hover { border-color: red; }
  .panel-card .title { font-weight: 600; }
}
`;
  const found = extractCssUtilities(css, 'styles.css');
  assert.deepEqual(found.map((entry) => entry.name), ['panel-card']);
  assert.equal(found[0].desc, 'Card chrome.');
});

test('utilities: CSS module classes are captured at the top level only', () => {
  const css = `
/* A modal surface. */
.dialog { padding: 1rem; }
.dialog:hover { color: red; }
@media (min-width: 40rem) {
  .wide { max-width: 60rem; }
}
`;
  const found = extractCssUtilities(css, 'dialog.module.css');
  assert.deepEqual(found.map((entry) => entry.name), ['dialog']);
});

test('utilities: an import glob containing /* is not mistaken for a comment', () => {
  // The real-world failure: `@source '.../dist/*.js'` poisoned every later
  // description in the file.
  const css = `
@source '../../node_modules/streamdown/dist/*.js';

/** Flex child that fills the space. */
@utility pane-fill { flex: 1; }
`;
  const [found] = extractCssUtilities(css, 'main.css');
  assert.equal(found.desc, 'Flex child that fills the space.');
});

test('utilities: a comment separated by a blank line is not attached', () => {
  const css = `
/* Old unrelated note. */

.panel { display: block; }
`;
  const [found] = extractCssUtilities(css, 'panel.module.css');
  assert.equal(found.name, 'panel');
  assert.equal(found.desc, '');
});
