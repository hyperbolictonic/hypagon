/**
 * Tests for the screen map: artifact extraction, family clustering, and the
 * membership rules (producer/3 refs, import ownership, document fallback).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { buildFamilies, extractArtifacts, screenMap } from './surface-screens.mjs';

test('extractArtifacts: declared ids, assigned ids, data attributes and refs', () => {
  const source = [
    'const el = document.getElementById("settings-input-form");',
    'const tab = document.querySelector(`#settings-jev-mode`);',
    "const attrs = document.querySelectorAll('[data-settings-tab]');",
    "const made = document.createElement('div');",
    "made.id = 'settings-modal';",
    "const html = `<section id=\"settings-media-form\"></section>`;",
    "const tabs = `<button data-settings-tab=\"decision\"></button>`;",
  ].join('\n');
  const { declared, referenced } = extractArtifacts(source);
  assert.ok(declared.has('settings-modal'));
  assert.ok(declared.has('settings-media-form'));
  assert.ok(declared.has('data-settings-tab'), 'data-* attributes are declared artifacts');
  assert.ok(referenced.has('settings-input-form'));
  assert.ok(referenced.has('settings-jev-mode'));
  assert.ok(referenced.has('data-settings-tab'));
});

test('buildFamilies: a shared prefix clusters, unrelated ids stay apart', () => {
  const families = buildFamilies(['settings-input', 'settings-jev', 'settings-modal', 'tab-bar', 'brand-icon']);
  const byPrefix = Object.fromEntries(families.map((family) => [family.prefix, family.ids.length]));
  assert.equal(byPrefix.settings, 3);
  assert.equal(byPrefix['tab-bar'], 1, 'a lone id keeps its own label');
  assert.ok(families.every((family) => family.prefix.length >= 4));
});

test('screenMap: family members, import owners and document fallback', () => {
  const root = fixture({
    'index.html': [
      '<div id="settings-modal"></div>',
      '<input id="settings-input-form"><input id="settings-input-rate">',
      '<select id="settings-jev-mode"></select>',
      '<div id="tab-bar"></div><button id="tab-btn"></button>',
    ].join('\n'),
    'src/settings-input.ts': [
      "document.getElementById('settings-input-form');",
      "document.getElementById('settings-input-rate');",
      "document.querySelector('#settings-jev-mode');",
    ].join('\n'),
    'src/settings-jev.ts': [
      "document.getElementById('settings-jev-mode');",
      "document.querySelector('#settings-input-form');",
      "document.querySelector('#settings-input-rate');",
    ].join('\n'),
    'src/settings-modal.ts': "import './settings-input.js';\nimport './settings-jev.js';\ndocument.querySelector('[data-settings-tab]');\n",
    'src/tabs.ts': "document.getElementById('tab-bar');\ndocument.getElementById('tab-btn');\n",
    'src/chrome.ts': "document.querySelector('#tab-bar');\ndocument.querySelector('#tab-btn');\n",
    'src/service.ts': 'export const n = 1;\n',
  });
  const map = screenMap(path.join(root, 'src'), [
    { file: 'settings-input.ts' },
    { file: 'settings-jev.ts' },
    { file: 'settings-modal.ts' },
    { file: 'tabs.ts' },
    { file: 'chrome.ts' },
    { file: 'service.ts' },
  ]);
  const byCapability = Object.fromEntries(map.groups.map((group) => [group.capability, group]));
  assert.ok(byCapability.settings, 'settings family exists');
  assert.deepEqual(
    byCapability.settings.files.map((file) => file.file).sort(),
    ['settings-input.ts', 'settings-jev.ts', 'settings-modal.ts'],
  );
  assert.equal(byCapability.settings.rule, 'dom');
  assert.ok(byCapability['index.html'], 'chrome with no family falls back to the document');
  assert.deepEqual(
    byCapability['index.html'].files.map((file) => file.file).sort(),
    ['chrome.ts', 'tabs.ts'],
  );
  assert.deepEqual(map.leftovers, ['service.ts']);
  rmSync(root, { recursive: true, force: true });
});

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'antislop-screens-'));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}
