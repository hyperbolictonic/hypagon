/**
 * Hermetic tests for the tool engine: backend selection, lazy Chrome start,
 * failure propagation and teardown.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Primitives } from '@hyperbolictonic/hypagon-browser';
import type { ChromeEngine, ChromeEngineHooks } from './chrome-engine.js';
import { createToolEngine } from './tool-engine.js';

const ELECTRON = { id: 'electron-primitives' } as unknown as Primitives;
const CHROME = { id: 'chrome-primitives' } as unknown as Primitives;

function hooks(logs: string[] = []): ChromeEngineHooks {
  return {
    log: (level, message) => logs.push(`${level}: ${message}`),
    guardPageRead: () => ({ allowed: true, reason: 'test' }),
    precheckPageRead: async () => ({ blocked: false }),
    recordTransition: () => undefined,
    appIdentity: { name: 'test', version: '0.0.0' },
    windowFocused: () => false,
  };
}

function fakeChrome(options: { fail?: Error; counts: { starts: number; closes: number } }): ChromeEngine {
  return {
    start: async () => {
      options.counts.starts += 1;
      if (options.fail) throw options.fail;
      return CHROME;
    },
    close: async () => {
      options.counts.closes += 1;
    },
  };
}

test('the absent flag keeps Electron as the immediate backend', async () => {
  let electronCalls = 0;
  let chromeBuilt = 0;
  const engine = createToolEngine({
    env: {},
    hooks: hooks(),
    electronPrimitives: () => {
      electronCalls += 1;
      return ELECTRON;
    },
    createChrome: () => {
      chromeBuilt += 1;
      return fakeChrome({ counts: { starts: 0, closes: 0 } });
    },
  });

  assert.equal(engine.kind(), 'electron');
  assert.equal(await engine.primitives(), ELECTRON);
  assert.equal(electronCalls, 1);
  assert.equal(chromeBuilt, 0);
  await engine.close();
});

test('HYPAGON_ENGINE=chrome starts the Chrome backend lazily and closes it', async () => {
  const counts = { starts: 0, closes: 0 };
  let built = 0;
  const engine = createToolEngine({
    env: { HYPAGON_ENGINE: 'chrome' },
    hooks: hooks(),
    electronPrimitives: () => ELECTRON,
    createChrome: () => {
      built += 1;
      return fakeChrome({ counts });
    },
  });

  assert.equal(engine.kind(), 'chrome');
  assert.equal(built, 0);
  assert.equal(await engine.primitives(), CHROME);
  assert.equal(await engine.primitives(), CHROME);
  assert.equal(built, 1);
  assert.equal(counts.starts, 2);

  await engine.close();
  assert.equal(counts.closes, 1);
});

test('a Chrome start failure propagates and is logged, never falls back', async () => {
  const logs: string[] = [];
  const engine = createToolEngine({
    env: { HYPAGON_ENGINE: 'chrome' },
    hooks: hooks(logs),
    electronPrimitives: () => ELECTRON,
    createChrome: () => fakeChrome({ fail: new Error('no browser'), counts: { starts: 0, closes: 0 } }),
  });

  await assert.rejects(engine.primitives(), /no browser/);
  assert.ok(logs.some((line) => line.startsWith('warn:') && line.includes('failed to start')));
});

test('a non-chrome engine value stays on Electron', async () => {
  const engine = createToolEngine({
    env: { HYPAGON_ENGINE: 'firefox' },
    hooks: hooks(),
    electronPrimitives: () => ELECTRON,
  });
  assert.equal(engine.kind(), 'electron');
  await engine.close();
});
