import test from 'node:test';
import assert from 'node:assert/strict';
import type { CdpEvent } from '@hyperbolictonic/hypagon-browser';

import { applyPolicy, isOriginAllowed, redactCdpEvent } from '../src/policy.ts';
import type { AuditLine } from '../src/policy.ts';
import type { CdpSend } from '../src/connection.ts';

function recorder(): { send: CdpSend; methods: string[] } {
  const methods: string[] = [];
  const send: CdpSend = async <T = unknown>(method: string): Promise<T> => {
    methods.push(method);
    return { ok: true } as T;
  };
  return { send, methods };
}

test('readOnly refuses input and navigation but allows evaluate', async () => {
  const { send, methods } = recorder();
  const governed = applyPolicy(send, { readOnly: true });

  await assert.rejects(governed('Input.dispatchMouseEvent', { type: 'mousePressed' }), /^Error: CDP policy refused/);
  await assert.rejects(governed('Page.navigate', { url: 'https://example.test/' }), /readOnly/);
  await governed('Runtime.evaluate', { expression: '1' });

  assert.deepEqual(methods, ['Runtime.evaluate']);
});

test('the default block list refuses Browser.close', async () => {
  const { send } = recorder();
  const governed = applyPolicy(send);

  await assert.rejects(governed('Browser.close'), /blocked by default/);
});

test('Runtime.enable is refused unless allowRuntimeEnable is true', async () => {
  const { send, methods } = recorder();

  await assert.rejects(applyPolicy(send)('Runtime.enable'), /allowRuntimeEnable/);
  await applyPolicy(send, { allowRuntimeEnable: true })('Runtime.enable');

  assert.deepEqual(methods, ['Runtime.enable']);
});

test('allowedOrigins accepts exact origins, wildcards and about:blank', async () => {
  const { send } = recorder();
  const governed = applyPolicy(send, {
    allowedOrigins: ['https://example.test', '*.example.org'],
  });

  await governed('Page.navigate', { url: 'https://example.test/deep/path' });
  await governed('Page.navigate', { url: 'https://app.example.org/dashboard' });
  await governed('Page.navigate', { url: 'https://example.org/' });
  await governed('Page.navigate', { url: 'about:blank' });

  await assert.rejects(governed('Page.navigate', { url: 'https://evil.test/' }), /origin is not allowed/);
});

test('isOriginAllowed handles unparseable and empty rules', () => {
  assert.equal(isOriginAllowed('not a url', ['https://example.test']), false);
  assert.equal(isOriginAllowed('https://example.test/', []), true);
  assert.equal(isOriginAllowed('https://example.test/', undefined), true);
});

test('audit records one line per call without params', async () => {
  const { send } = recorder();
  const lines: AuditLine[] = [];
  const governed = applyPolicy(send, {
    audit: (line) => lines.push(line),
  });

  await governed('Runtime.evaluate', { expression: 'secret-token-value' }, 'session-1');
  await assert.rejects(governed('Browser.close'));

  assert.equal(lines.length, 2);
  assert.deepEqual(
    lines.map((line) => line.decision),
    ['allow', 'refuse'],
  );
  assert.equal(lines[0]?.method, 'Runtime.evaluate');
  assert.equal(lines[0]?.sessionId, 'session-1');
  assert.equal(typeof lines[0]?.durationMs, 'number');
  assert.ok(lines[1]?.reason);
  assert.equal(JSON.stringify(lines).includes('secret-token-value'), false);
});

test('redaction strips the four secrets from Network events', () => {
  const event: CdpEvent = {
    method: 'Network.requestWillBeSent',
    params: {
      request: {
        url: 'https://example.test/',
        headers: { Authorization: 'Bearer secret', Cookie: 'sid=1', 'X-Keep': 'yes' },
        postData: 'password=secret',
      },
      response: { headers: { 'set-cookie': 'sid=2' } },
      postData: 'root-secret',
    },
  };

  const redacted = redactCdpEvent(event);
  const request = redacted.params.request as Record<string, unknown>;
  const headers = request.headers as Record<string, unknown>;
  const response = redacted.params.response as Record<string, unknown>;
  const responseHeaders = response.headers as Record<string, unknown>;

  assert.equal(headers.Authorization, undefined);
  assert.equal(headers.Cookie, undefined);
  assert.equal(headers['X-Keep'], 'yes');
  assert.equal(request.postData, undefined);
  assert.equal(responseHeaders['set-cookie'], undefined);
  assert.equal(redacted.params.postData, undefined);
  assert.equal(JSON.stringify(redacted).includes('secret'), false);
  assert.equal(JSON.stringify(event).includes('Bearer secret'), true);
});

test('redaction leaves non-network events alone', () => {
  const event: CdpEvent = {
    method: 'Page.loadEventFired',
    params: { postData: 'kept', headers: { Cookie: 'kept' } },
  };

  assert.deepEqual(redactCdpEvent(event), event);
});
