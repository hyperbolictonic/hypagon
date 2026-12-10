import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CdpEvent } from '@hyperbolictonic/hypagon-browser';

import { attachToChrome, discoverChrome } from '../src/attach.ts';
import type { FetchJson } from '../src/attach.ts';
import type { CdpConnection } from '../src/connection.ts';

interface Call {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

class FakeConnection {
  readonly calls: Call[] = [];
  closed = false;

  async send<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    this.calls.push({ method, params, sessionId });
    if (method === 'Target.attachToTarget') return { sessionId: 'session-1' } as T;
    return {} as T;
  }

  onEvent(_listener: (event: CdpEvent) => void): () => void {
    return () => undefined;
  }

  onClose(_listener: () => void): () => void {
    return () => undefined;
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    this.closed = true;
  }

  methods(): string[] {
    return this.calls.map((call) => call.method);
  }
}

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

function fakeConnect(fake: FakeConnection): (url: string) => Promise<CdpConnection> {
  return async () => fake as unknown as CdpConnection;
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

test('discovery refuses a non-loopback browser WebSocket', async () => {
  const fetchJson: FetchJson = async (url: string) =>
    url.endsWith('/json/version')
      ? { webSocketDebuggerUrl: 'ws://10.0.0.1:9222/devtools/browser/abc' }
      : [];

  await assert.rejects(
    discoverChrome(9222, { fetchJson, timeoutMs: 150 }),
    /non-loopback|not available/,
  );
});

test('discovery refuses a non-loopback page WebSocket', async () => {
  const fetchJson: FetchJson = async (url: string) =>
    url.endsWith('/json/version')
      ? { webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/abc' }
      : [{ id: 'page-1', url: 'https://example.test/', webSocketDebuggerUrl: 'ws://10.0.0.1:9222/page' }];

  await assert.rejects(
    discoverChrome(9222, { fetchJson, timeoutMs: 150 }),
    /non-loopback|not available/,
  );
});

test('discovery refuses an HTTP redirect', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(302, { location: 'http://example.test/' });
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(discoverChrome(port, { timeoutMs: 150 }), /not available|responded 302/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('attachToChrome refuses to pick an arbitrary page by default', async () => {
  let connected = 0;
  const fake = new FakeConnection();

  await assert.rejects(
    attachToChrome({
      port: 9222,
      fetchJson: discoveryFetch([]),
      connect: async () => {
        connected += 1;
        return fake as unknown as CdpConnection;
      },
    }),
    /no page target selected/,
  );
  assert.equal(connected, 0);
});

test('attachToChrome opts in to the first page explicitly', async () => {
  const fake = new FakeConnection();
  const result = await attachToChrome({
    port: 9222,
    fetchJson: discoveryFetch([]),
    allowFirstPage: true,
    connect: fakeConnect(fake),
  });

  assert.equal(result.target.url(), 'https://example.test/');
  assert.deepEqual(fake.calls[0], {
    method: 'Target.attachToTarget',
    params: { targetId: 'page-1', flatten: true },
    sessionId: undefined,
  });
  assert.ok(fake.methods().includes('Page.enable'));
  assert.equal(fake.methods().includes('Runtime.enable'), false);
});

test('attachToChrome selects a pageId under an empty policy without enabling Runtime', async () => {
  const fake = new FakeConnection();
  const result = await attachToChrome({
    port: 9222,
    pageId: 'page-2',
    policy: {},
    fetchJson: discoveryFetch([]),
    connect: fakeConnect(fake),
  });

  assert.equal(result.target.url(), 'https://example.test/two');
  assert.equal(fake.calls[0]?.params.targetId, 'page-2');
  assert.equal(fake.methods().includes('Runtime.enable'), false);
});

test('attachToChrome exposes a governed sender and an idempotent close, never the socket', async () => {
  const fake = new FakeConnection();
  const attached = await attachToChrome({
    port: 9222,
    pageId: 'page-2',
    policy: {},
    fetchJson: discoveryFetch([]),
    connect: fakeConnect(fake),
  });

  assert.equal('connection' in attached, false);
  await assert.rejects(attached.send('Network.clearBrowserCookies'), /CDP policy refused/);
  await attached.close();
  await attached.close();
  assert.equal(fake.closed, true);
});

test('attachToChrome under readOnly attaches but refuses synthetic input', async () => {
  const fake = new FakeConnection();
  const result = await attachToChrome({
    port: 9222,
    pageId: 'page-2',
    policy: { readOnly: true },
    fetchJson: discoveryFetch([]),
    connect: fakeConnect(fake),
  });

  assert.equal(result.target.isAttached?.(), true);
  await assert.rejects(
    result.target.input({ type: 'mouse', action: 'move', x: 1, y: 1 }),
    (error: unknown) => error instanceof Error && error.message.startsWith('CDP policy refused'),
  );
  assert.equal(fake.methods().includes('Input.dispatchMouseEvent'), false);
  await assert.rejects(
    result.send('Target.createTarget', { url: 'about:blank' }),
    /CDP policy refused Target\.createTarget/,
  );
});

test('attachToChrome applies the origin allow list before discovery', async () => {
  let fetched = 0;

  await assert.rejects(
    attachToChrome({
      port: 9222,
      targetUrl: 'https://evil.test/',
      policy: { allowedOrigins: ['https://ok.test'] },
      fetchJson: async () => {
        fetched += 1;
        return {};
      },
    }),
    /origin is not allowed/,
  );

  assert.equal(fetched, 0);
});

test('attachToChrome enables Runtime only when the policy permits it', async () => {
  const fake = new FakeConnection();
  await attachToChrome({
    port: 9222,
    pageId: 'page-2',
    policy: { allowRuntimeEnable: true },
    fetchJson: discoveryFetch([]),
    connect: fakeConnect(fake),
  });

  assert.ok(fake.methods().includes('Runtime.enable'));
});
