/**
 * Hermetic tests for the Chrome engine: environment parsing and lifecycle.
 *
 * Every browser seam is injected. No Chrome is launched and no CDP socket is
 * opened; the real attach/launch path stays with `npm run test:chrome:live`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AttachChromeOptions, AttachedChrome, LaunchedChrome } from '@hyperbolictonic/hypagon-chrome';
import type { BrowserTarget, Primitives } from '@hyperbolictonic/hypagon-browser';
import type { HumanizedBrowserHostOptions, HumanizedBrowserTools } from '@hyperbolictonic/hypagon-stealth';
import {
  createChromeEngine,
  readChromeEngineConfig,
  type ChromeEngineConfig,
  type ChromeEngineHooks,
} from './chrome-engine.js';

const PRIMITIVES = {} as Primitives;

function config(overrides: Partial<ChromeEngineConfig> = {}): ChromeEngineConfig {
  return {
    enabled: true,
    allowFirstPage: false,
    headless: false,
    readOnly: true,
    startUrl: 'about:blank',
    ...overrides,
  };
}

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

function fakeTarget(counts: { targetClosed: number }): BrowserTarget {
  return {
    id: 'fake',
    url: () => 'https://example.test/',
    close: async () => {
      counts.targetClosed += 1;
    },
  } as unknown as BrowserTarget;
}

function fakeAttached(counts: { closed: number; targetClosed: number }): AttachedChrome {
  return {
    send: async () => ({}),
    target: fakeTarget(counts),
    close: async () => {
      counts.closed += 1;
    },
  } as unknown as AttachedChrome;
}

function fakeTools(options: HumanizedBrowserHostOptions[]): (opts: HumanizedBrowserHostOptions) => HumanizedBrowserTools {
  return (opts) => {
    options.push(opts);
    return { primitives: PRIMITIVES } as unknown as HumanizedBrowserTools;
  };
}

test('the engine defaults to off, read-only and input disabled', () => {
  const parsed = readChromeEngineConfig({});
  assert.equal(parsed.enabled, false);
  assert.equal(parsed.readOnly, true);
  assert.equal(parsed.port, undefined);
  assert.equal(parsed.pageUrl, undefined);
  assert.equal(parsed.startUrl, 'about:blank');
  assert.equal(parsed.allowFirstPage, false);
  assert.equal(parsed.profile, undefined);
  assert.equal(parsed.headless, false);
  assert.equal(parsed.origins, undefined);
});

test('only HYPAGON_ENGINE=chrome selects the Chrome engine', () => {
  assert.equal(readChromeEngineConfig({ HYPAGON_ENGINE: 'chrome' }).enabled, true);
  assert.equal(readChromeEngineConfig({ HYPAGON_ENGINE: ' electron ' }).enabled, false);
  assert.equal(readChromeEngineConfig({ HYPAGON_ENGINE: 'firefox' }).enabled, false);
  assert.equal(readChromeEngineConfig({ HYPAGON_ENGINE: '' }).enabled, false);
});

test('the environment maps to attach, launch and read-only settings', () => {
  const parsed = readChromeEngineConfig({
    HYPAGON_ENGINE: 'chrome',
    HYPAGON_CHROME_PORT: '9222',
    HYPAGON_CHROME_PROFILE: 'caller-owned-profile',
    HYPAGON_CHROME_HEADLESS: '1',
    HYPAGON_CHROME_ORIGINS: 'example.com, *.example.org',
    HYPAGON_CHROME_START_URL: 'data:text/html,<title>engine-smoke</title>',
    HYPAGON_CHROME_ALLOW_INPUT: '1',
  });
  assert.equal(parsed.port, 9222);
  assert.equal(parsed.profile, 'caller-owned-profile');
  assert.equal(parsed.headless, true);
  assert.equal(parsed.startUrl, 'data:text/html,<title>engine-smoke</title>');
  assert.deepEqual(parsed.origins, ['example.com', '*.example.org']);
  assert.equal(parsed.readOnly, false);

  assert.equal(readChromeEngineConfig({ HYPAGON_CHROME_PORT: 'abc' }).port, undefined);
  assert.equal(readChromeEngineConfig({ HYPAGON_CHROME_PORT: '0' }).port, undefined);
  assert.equal(readChromeEngineConfig({ HYPAGON_CHROME_PORT: '70000' }).port, undefined);
  assert.equal(readChromeEngineConfig({ HYPAGON_CHROME_ALLOW_INPUT: '0' }).readOnly, true);
});

test('attach selection needs a URL, or the explicit first-page opt-in', () => {
  const byUrl = readChromeEngineConfig({
    HYPAGON_CHROME_PAGE_URL: 'https://example.test/page',
    HYPAGON_CHROME_FIRST_PAGE: '1',
  });
  assert.equal(byUrl.pageUrl, 'https://example.test/page');
  assert.equal(byUrl.allowFirstPage, false);

  assert.equal(readChromeEngineConfig({ HYPAGON_CHROME_FIRST_PAGE: '1' }).allowFirstPage, true);
  assert.equal(readChromeEngineConfig({}).allowFirstPage, false);
});

test('start attaches once and is idempotent', async () => {
  const counts = { closed: 0, targetClosed: 0 };
  const attachCalls: AttachChromeOptions[] = [];
  const toolsCalls: HumanizedBrowserHostOptions[] = [];
  const logs: string[] = [];
  const engine = createChromeEngine({
    config: config({ port: 9222, readOnly: true }),
    hooks: hooks(logs),
    attach: async (options) => {
      attachCalls.push(options);
      return fakeAttached(counts);
    },
    createTools: fakeTools(toolsCalls),
  });

  const first = await engine.start();
  const second = await engine.start();

  assert.equal(first, PRIMITIVES);
  assert.equal(second, PRIMITIVES);
  assert.equal(attachCalls.length, 1);
  assert.equal(attachCalls[0].port, 9222);
  assert.equal(attachCalls[0].targetUrl, undefined);
  assert.equal(attachCalls[0].allowFirstPage, undefined);
  assert.equal(attachCalls[0].policy?.readOnly, true);
  assert.equal(toolsCalls[0].readOnly, true);
  assert.ok(
    logs.some((line) => line.startsWith('warn:') && line.includes('any origin is allowed')),
    'expected the no-allow-list warning',
  );
});

test('a launch path attaches to the launched port and closes what it owns', async () => {
  const counts = { closed: 0, targetClosed: 0 };
  const launchCalls: Array<Record<string, unknown>> = [];
  const attachCalls: AttachChromeOptions[] = [];
  const launched: LaunchedChrome = {
    child: {} as LaunchedChrome['child'],
    userDataDir: 'caller-owned-profile',
    port: 9333,
    browserWs: 'ws://127.0.0.1:9333/devtools/browser/x',
    close: async () => {
      counts.closed += 1;
    },
  };
  const engine = createChromeEngine({
    config: config({ profile: 'caller-owned-profile', headless: true, readOnly: false }),
    hooks: hooks(),
    launch: async (options) => {
      launchCalls.push(options as Record<string, unknown>);
      return launched;
    },
    attach: async (options) => {
      attachCalls.push(options);
      return fakeAttached(counts);
    },
    createTools: fakeTools([]),
  });

  await engine.start();
  assert.equal(launchCalls.length, 1);
  assert.equal(launchCalls[0].userDataDir, 'caller-owned-profile');
  assert.equal(launchCalls[0].headless, true);
  assert.equal(launchCalls[0].startUrl, 'about:blank');
  assert.equal(attachCalls[0].port, 9333);
  assert.equal(attachCalls[0].allowFirstPage, true);
  assert.equal(attachCalls[0].targetUrl, undefined);
  assert.equal(attachCalls[0].policy?.readOnly, false);

  await engine.close();
  await engine.close();
  assert.equal(counts.targetClosed, 1);
  assert.equal(counts.closed, 2); // one detach connection + one launched browser close
});

test('a launch start URL is passed to Chrome and selected by URL', async () => {
  const counts = { closed: 0, targetClosed: 0 };
  const launchCalls: Array<Record<string, unknown>> = [];
  const attachCalls: AttachChromeOptions[] = [];
  const startUrl = 'data:text/html,<title>engine-smoke</title><p>ok</p>';
  const engine = createChromeEngine({
    config: config({ startUrl }),
    hooks: hooks(),
    launch: async (options) => {
      launchCalls.push(options as Record<string, unknown>);
      return {
        child: {} as LaunchedChrome['child'],
        userDataDir: 'temp-profile',
        port: 9335,
        browserWs: 'ws://127.0.0.1:9335/devtools/browser/x',
        close: async () => {
          counts.closed += 1;
        },
      };
    },
    attach: async (options) => {
      attachCalls.push(options);
      return fakeAttached(counts);
    },
    createTools: fakeTools([]),
  });

  await engine.start();
  assert.equal(launchCalls[0].startUrl, startUrl);
  assert.equal(attachCalls[0].targetUrl, startUrl);
  assert.equal(attachCalls[0].allowFirstPage, undefined);
  await engine.close();
});

test('an explicit page URL wins over the launch start URL', async () => {
  const counts = { closed: 0, targetClosed: 0 };
  const attachCalls: AttachChromeOptions[] = [];
  const engine = createChromeEngine({
    config: config({ startUrl: 'https://start.test/', pageUrl: 'https://page.test/target' }),
    hooks: hooks(),
    launch: async () => ({
      child: {} as LaunchedChrome['child'],
      userDataDir: 'temp-profile',
      port: 9336,
      browserWs: 'ws://127.0.0.1:9336/devtools/browser/x',
      close: async () => {
        counts.closed += 1;
      },
    }),
    attach: async (options) => {
      attachCalls.push(options);
      return fakeAttached(counts);
    },
    createTools: fakeTools([]),
  });

  await engine.start();
  assert.equal(attachCalls[0].targetUrl, 'https://page.test/target');
  assert.equal(attachCalls[0].allowFirstPage, undefined);
  await engine.close();
});

test('an attach with an origin allow list does not warn', async () => {
  const logs: string[] = [];
  const engine = createChromeEngine({
    config: config({ port: 9222, origins: ['example.com'] }),
    hooks: hooks(logs),
    attach: async () => fakeAttached({ closed: 0, targetClosed: 0 }),
    createTools: fakeTools([]),
  });
  await engine.start();
  assert.equal(logs.some((line) => line.includes('any origin is allowed')), false);
  await engine.close();
});

test('a start failure propagates and cleans up the launched browser', async () => {
  const counts = { closed: 0, targetClosed: 0 };
  const engine = createChromeEngine({
    config: config(),
    hooks: hooks(),
    launch: async () => ({
      child: {} as LaunchedChrome['child'],
      userDataDir: 'temp-profile',
      port: 9334,
      browserWs: 'ws://127.0.0.1:9334/devtools/browser/x',
      close: async () => {
        counts.closed += 1;
      },
    }),
    attach: async () => {
      throw new Error('attach boom');
    },
    createTools: fakeTools([]),
  });

  await assert.rejects(engine.start(), /attach boom/);
  assert.equal(counts.closed, 1);
});

test('close is idempotent before and after a start', async () => {
  const counts = { closed: 0, targetClosed: 0 };
  const engine = createChromeEngine({
    config: config({ port: 9222 }),
    hooks: hooks(),
    attach: async () => fakeAttached(counts),
    createTools: fakeTools([]),
  });

  await engine.close();
  await engine.close();
  assert.equal(counts.closed, 0);

  await engine.start();
  await engine.close();
  assert.equal(counts.targetClosed, 1);
  assert.equal(counts.closed, 1);
});
