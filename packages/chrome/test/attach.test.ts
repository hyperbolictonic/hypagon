import test from 'node:test';
import assert from 'node:assert/strict';

import { attachToChrome, discoverChrome } from '../src/attach.ts';
import type { FetchJson } from '../src/attach.ts';

function discoveryFetch(calls: string[]): FetchJson {
  return async (url: string) => {
    calls.push(url);
    if (url.endsWith('/json/version')) {
      return { webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/abc' };
    }
    if (url.endsWith('/json/list')) {
      return [
        { id: 'worker-1', type: 'service_worker', url: 'https://example.test/sw.js' },
        { id: 'page-1', type: 'page', url: 'https://example.test/' },
        { id: 'page-2', type: 'page', url: 'https://example.test/two' },
        { id: 42, url: 'ignored' },
      ];
    }
    throw new Error(`unexpected URL ${url}`);
  };
}

test('discoverChrome parses the browser WebSocket and page list', async () => {
  const calls: string[] = [];

  const discovery = await discoverChrome(9222, { fetchJson: discoveryFetch(calls) });

  assert.equal(discovery.browserWs, 'ws://127.0.0.1:9222/devtools/browser/abc');
  assert.deepEqual(
    discovery.pages.map((page) => page.id),
    ['worker-1', 'page-1', 'page-2'],
  );
  assert.deepEqual(calls, [
    'http://127.0.0.1:9222/json/version',
    'http://127.0.0.1:9222/json/list',
  ]);
});

test('discoverChrome retries until the endpoint answers', async () => {
  let attempt = 0;
  const fetchJson: FetchJson = async (url: string) => {
    attempt += 1;
    if (attempt === 1) throw new Error('not ready');
    return url.endsWith('/json/version')
      ? { webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/abc' }
      : [];
  };

  const discovery = await discoverChrome(9222, { fetchJson, timeoutMs: 2_000 });

  assert.equal(discovery.browserWs, 'ws://127.0.0.1:9222/devtools/browser/abc');
  assert.deepEqual(discovery.pages, []);
});

test('attachToChrome refuses a non-loopback host before any request', async () => {
  let fetched = 0;
  const fetchJson: FetchJson = async () => {
    fetched += 1;
    return {};
  };

  await assert.rejects(
    attachToChrome({ port: 9222, host: '10.1.2.3', fetchJson }),
    /refusing non-loopback Chrome host: 10\.1\.2\.3/,
  );
  assert.equal(fetched, 0);
});

test('discoverChrome refuses a non-loopback host', async () => {
  await assert.rejects(discoverChrome(9222, { host: 'browser.internal' }), /non-loopback/);
});
