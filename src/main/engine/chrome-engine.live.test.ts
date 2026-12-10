/**
 * Live Chrome engine smoke test.
 *
 * Exercises the real `createChromeEngine` launch path: no injected target, no
 * fake tools. It is skipped unless `CHROME_SMOKE=1`, so `npm run test:engine`
 * and CI stay hermetic; `npm run test:chrome:live` runs it against the Chrome
 * installed on the machine.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createChromeEngine,
  readChromeEngineConfig,
  type ChromeEngineHooks,
} from './chrome-engine.js';

const SKIP =
  process.env.CHROME_SMOKE === '1'
    ? false
    : 'set CHROME_SMOKE=1 and run npm run test:chrome:live';

const START_URL = 'data:text/html,<title>engine-smoke</title><p>ok</p>';

const HOOKS: ChromeEngineHooks = {
  log: () => undefined,
  guardPageRead: () => ({ allowed: true, reason: 'live smoke is permissive' }),
  precheckPageRead: async () => ({ blocked: false }),
  recordTransition: () => undefined,
  appIdentity: { name: 'hypagon-engine-smoke', version: '0.0.0' },
  windowFocused: () => false,
};

test('launch mode reaches its start URL read-only', { skip: SKIP }, async (t) => {
  const config = readChromeEngineConfig({
    HYPAGON_ENGINE: 'chrome',
    HYPAGON_CHROME_HEADLESS: '1',
    HYPAGON_CHROME_START_URL: START_URL,
  });
  const engine = createChromeEngine({ config, hooks: HOOKS });

  try {
    const primitives = await engine.start();
    const state = await primitives.pageState();
    t.diagnostic(`page state: ${state.url} title="${state.title}" nodes=${state.nodeCount}`);
    assert.match(state.title, /engine-smoke/);

    const page = await primitives.observe({ as: 'text' });
    assert.match(page.text, /ok/);

    await assert.rejects(
      () => primitives.act({ selector: 'p', action: 'click' }),
      (error: unknown) => (error as { code?: string } | null)?.code === 'NOT_SUPPORTED',
    );
  } finally {
    await engine.close();
    await engine.close();
  }
});
