import test from 'node:test';
import assert from 'node:assert/strict';
import { FULL_CAPABILITIES } from '@hyperbolictonic/hypagon-browser';
import type { CdpEvent } from '@hyperbolictonic/hypagon-browser';

import { createChromeTarget, createPageTarget } from '../src/target.ts';
import type { CdpConnection } from '../src/connection.ts';

interface Call {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

class FakeConnection {
  readonly calls: Call[] = [];
  readonly handlers = new Map<string, (params: Record<string, unknown>) => unknown>();
  private readonly eventListeners = new Set<(event: CdpEvent) => void>();
  private readonly closeListeners = new Set<() => void>();
  closed = false;

  async send<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    this.calls.push({ method, params, sessionId });
    const handler = this.handlers.get(method);
    return (handler ? handler(params) : {}) as T;
  }

  onEvent(listener: (event: CdpEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  isClosed(): boolean {
    return this.closed;
  }

  emit(event: CdpEvent): void {
    for (const listener of this.eventListeners) listener(event);
  }

  emitClose(): void {
    for (const listener of this.closeListeners) listener();
  }

  methods(): string[] {
    return this.calls.map((call) => call.method);
  }
}

function connection(): { fake: FakeConnection; cdp: CdpConnection } {
  const fake = new FakeConnection();
  return { fake, cdp: fake as unknown as CdpConnection };
}

function pngOf(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(24);
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

test('navigate waits for readyState=complete', async () => {
  const { fake, cdp } = connection();
  const states = ['loading', 'loading', 'complete'];
  fake.handlers.set('Runtime.evaluate', () => ({ result: { value: states.shift() ?? 'complete' } }));
  const target = createChromeTarget(cdp, 'session-1', { url: 'https://before.test/' });

  await target.navigate('https://after.test/');

  assert.equal(fake.methods().filter((method) => method === 'Runtime.evaluate').length, 3);
  assert.deepEqual(fake.calls[0], {
    method: 'Page.navigate',
    params: { url: 'https://after.test/' },
    sessionId: 'session-1',
  });
  assert.equal(target.url(), 'https://after.test/');
});

test('evaluate maps exceptionDetails to an Error', async () => {
  const { fake, cdp } = connection();
  fake.handlers.set('Runtime.evaluate', () => ({
    exceptionDetails: { exception: { description: 'SyntaxError: bad token' } },
  }));
  const target = createChromeTarget(cdp, 'session-1');

  await assert.rejects(target.evaluate('bad('), /SyntaxError: bad token/);
});

test('evaluate returns the by-value result', async () => {
  const { fake, cdp } = connection();
  fake.handlers.set('Runtime.evaluate', () => ({ result: { value: 42 } }));
  const target = createChromeTarget(cdp, 'session-1');

  assert.equal(await target.evaluate<number>('6 * 7'), 42);
  assert.deepEqual(fake.calls[0]?.params, {
    expression: '6 * 7',
    returnByValue: true,
    awaitPromise: true,
    userGesture: false,
  });
});

test('screenshot reads the PNG size and honours fullPage', async () => {
  const { fake, cdp } = connection();
  const png = pngOf(640, 480);
  fake.handlers.set('Page.captureScreenshot', () => ({ data: png.toString('base64') }));
  const target = createChromeTarget(cdp, 'session-1');

  const shot = await target.screenshot({ fullPage: true });

  assert.equal(shot.width, 640);
  assert.equal(shot.height, 480);
  assert.deepEqual(Array.from(shot.png), Array.from(png));
  assert.deepEqual(fake.calls[0]?.params, { format: 'png', captureBeyondViewport: true });
});

test('input dispatches mouse and key params', async () => {
  const { fake, cdp } = connection();
  const target = createChromeTarget(cdp, 'session-1');

  await target.input({ type: 'mouse', action: 'down', x: 10, y: 20 });
  await target.input({ type: 'key', action: 'char', key: 'a', text: 'a', modifiers: 8 });

  assert.deepEqual(fake.calls[0], {
    method: 'Input.dispatchMouseEvent',
    params: { type: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 1, modifiers: 0 },
    sessionId: 'session-1',
  });
  assert.deepEqual(fake.calls[1], {
    method: 'Input.dispatchKeyEvent',
    params: { type: 'char', key: 'a', text: 'a', modifiers: 8 },
    sessionId: 'session-1',
  });
});

test('cookies map to the portable shape', async () => {
  const { fake, cdp } = connection();
  fake.handlers.set('Network.getCookies', () => ({
    cookies: [
      { name: 'sid', value: 'abc', domain: 'example.test', path: '/', secure: true, httpOnly: true },
      { name: 'theme', value: 'dark', sameSite: 'Lax', expires: 1234 },
    ],
  }));
  const target = createChromeTarget(cdp, 'session-1', { url: 'https://example.test/page' });

  const cookies = await target.cookies();

  assert.equal(cookies.length, 2);
  assert.deepEqual(cookies[0], {
    name: 'sid',
    value: 'abc',
    domain: 'example.test',
    path: '/',
    secure: true,
    httpOnly: true,
  });
  assert.equal(cookies[1]?.sameSite, 'lax');
  assert.equal(cookies[1]?.expires, 1234);
  assert.equal(cookies[1]?.path, '/');
  assert.deepEqual(fake.calls[0]?.params, { urls: ['https://example.test/page'] });
});

test('detach fires for this session only, and on connection close', () => {
  const { fake, cdp } = connection();
  const target = createChromeTarget(cdp, 'session-1');
  let detached = 0;
  target.onDetach?.(() => {
    detached += 1;
  });

  fake.emit({ method: 'Target.detachedFromTarget', params: { sessionId: 'other' } });
  assert.equal(detached, 0);

  fake.emit({ method: 'Target.detachedFromTarget', params: { sessionId: 'session-1' } });
  assert.equal(detached, 1);

  fake.emitClose();
  assert.equal(detached, 1);
  assert.equal(target.isAttached?.(), false);
});

test('close detaches the page session and never closes the browser connection', async () => {
  const { fake, cdp } = connection();
  const target = createChromeTarget(cdp, 'session-1');

  await target.close();

  assert.deepEqual(fake.calls, [
    { method: 'Target.detachFromTarget', params: { sessionId: 'session-1' }, sessionId: undefined },
  ]);
  assert.equal(fake.closed, false);
  assert.equal(target.isAttached?.(), false);
});

test('reports FULL_CAPABILITIES and the chrome-cdp kind', () => {
  const { cdp } = connection();
  const target = createChromeTarget(cdp, 'session-1');

  assert.equal(target.kind, 'chrome-cdp');
  assert.deepEqual(target.capabilities, FULL_CAPABILITIES);
  assert.equal(Object.isFrozen(FULL_CAPABILITIES), true);
  assert.equal(Object.isFrozen(FULL_CAPABILITIES.refusedMethods), true);
});

test('createPageTarget accepts an empty policy without enabling Runtime', async () => {
  const { fake, cdp } = connection();
  fake.handlers.set('Target.createTarget', () => ({ targetId: 'target-1' }));
  fake.handlers.set('Target.attachToTarget', () => ({ sessionId: 'session-1' }));

  const target = await createPageTarget(cdp, 'https://example.test/', { policy: {} });

  assert.equal(target.url(), 'https://example.test/');
  assert.ok(fake.methods().includes('Page.enable'));
  assert.equal(fake.methods().includes('Runtime.enable'), false);
});

test('createPageTarget enables Runtime only when the policy permits it', async () => {
  const { fake, cdp } = connection();
  fake.handlers.set('Target.createTarget', () => ({ targetId: 'target-1' }));
  fake.handlers.set('Target.attachToTarget', () => ({ sessionId: 'session-1' }));

  await createPageTarget(cdp, 'https://example.test/', { policy: { allowRuntimeEnable: true } });

  assert.ok(fake.methods().includes('Runtime.enable'));
});

test('createPageTarget refuses target creation under readOnly before sending anything', async () => {
  const { fake, cdp } = connection();

  await assert.rejects(
    createPageTarget(cdp, 'https://example.test/', { policy: { readOnly: true } }),
    /CDP policy refused Target\.createTarget/,
  );

  assert.deepEqual(fake.calls, []);
});

test('createPageTarget applies the origin allow list before Target.createTarget', async () => {
  const { fake, cdp } = connection();

  await assert.rejects(
    createPageTarget(cdp, 'https://evil.test/', {
      policy: { allowedOrigins: ['https://ok.test'] },
    }),
    /origin is not allowed/,
  );

  assert.deepEqual(fake.calls, []);
});

