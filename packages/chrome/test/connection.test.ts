import test from 'node:test';
import assert from 'node:assert/strict';

import { CdpConnection } from '../src/connection.ts';
import type { SocketLike } from '../src/connection.ts';

type Listener = (event: unknown) => void;

class FakeSocket implements SocketLike {
  readonly sent: string[] = [];
  closed = false;
  private readonly listeners = new Map<string, Array<{ listener: Listener; once: boolean }>>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', {});
  }

  addEventListener(type: string, listener: Listener, options?: { once?: boolean }): void {
    const entries = this.listeners.get(type) ?? [];
    entries.push({ listener, once: options?.once === true });
    this.listeners.set(type, entries);
  }

  emit(type: string, event: unknown): void {
    const entries = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      entries.filter((entry) => !entry.once),
    );
    for (const entry of entries) entry.listener(event);
  }

  reply(message: unknown): void {
    this.emit('message', { data: JSON.stringify(message) });
  }

  lastMessage(): Record<string, unknown> {
    return JSON.parse(this.sent[this.sent.length - 1] ?? '{}') as Record<string, unknown>;
  }
}

test('resolves a call by its id', async () => {
  const socket = new FakeSocket();
  const connection = new CdpConnection(socket);
  const pending = connection.send<{ ok: boolean }>('Page.enable');
  const message = socket.lastMessage();

  assert.equal(message.method, 'Page.enable');
  socket.reply({ id: message.id, result: { ok: true } });

  assert.deepEqual(await pending, { ok: true });
  assert.equal(socket.lastMessage().sessionId, undefined);
});

test('sends the flattened session id when given', async () => {
  const socket = new FakeSocket();
  const connection = new CdpConnection(socket);
  const pending = connection.send('Runtime.evaluate', { expression: '1' }, 'session-1');
  const message = socket.lastMessage();

  assert.equal(message.sessionId, 'session-1');
  socket.reply({ id: message.id, result: {} });
  await pending;
});

test('rejects with the protocol error message', async () => {
  const socket = new FakeSocket();
  const connection = new CdpConnection(socket);
  const pending = connection.send('Runtime.evaluate');
  const message = socket.lastMessage();

  socket.reply({ id: message.id, error: { message: 'boom', code: -32000 } });

  await assert.rejects(pending, /CDP Runtime\.evaluate: boom/);
});

test('times out a single call', async () => {
  const socket = new FakeSocket();
  const connection = new CdpConnection(socket);

  await assert.rejects(connection.send('Slow.method', {}, undefined, 5), /timed out after 5ms/);
});

test('fans events out and honours unsubscribe', () => {
  const socket = new FakeSocket();
  const connection = new CdpConnection(socket);
  let first = 0;
  let second = 0;
  const unsubscribe = connection.onEvent(() => {
    first += 1;
  });
  connection.onEvent(() => {
    second += 1;
  });

  socket.reply({ method: 'Page.loadEventFired', params: {}, sessionId: 's1' });
  unsubscribe();
  socket.reply({ method: 'Page.loadEventFired', params: {}, sessionId: 's1' });

  assert.equal(first, 1);
  assert.equal(second, 2);
});

test('close rejects pending calls with a clear message', async () => {
  const socket = new FakeSocket();
  const connection = new CdpConnection(socket);
  const pending = connection.send('Page.enable');

  socket.emit('close', {});

  await assert.rejects(pending, /CDP connection closed during Page\.enable/);
  assert.equal(connection.isClosed(), true);
});

test('ignores non-JSON socket messages and keeps working', async () => {
  const socket = new FakeSocket();
  const connection = new CdpConnection(socket);

  socket.emit('message', { data: 'not json at all' });
  const pending = connection.send<{ ok: boolean }>('Page.enable');
  socket.reply({ id: socket.lastMessage().id, result: { ok: true } });

  assert.deepEqual(await pending, { ok: true });
});
