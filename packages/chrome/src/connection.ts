/**
 * A single raw Chrome DevTools Protocol WebSocket connection.
 *
 * Calls are id-matched and time out per call; protocol events are fanned out to
 * listeners. There is no automatic reconnect in v1: when the socket closes, every
 * pending call is rejected and the owner must connect again.
 */
import type { CdpEvent } from '@hyperbolictonic/hypagon-browser';

/** When to use: injecting a fake socket in a test, or wrapping another transport. */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(
    type: 'open' | 'message' | 'close' | 'error',
    listener: (event: unknown) => void,
    options?: { once?: boolean },
  ): void;
}

/** When to use: the send signature every CDP layer above the socket shares. */
export type CdpSend = <T = unknown>(
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
) => Promise<T>;

/** When to use: tuning a connection's per-call timeout. */
export interface CdpConnectionOptions {
  /** Per-call timeout in milliseconds. Defaults to 30 seconds. */
  callTimeoutMs?: number;
}

/** When to use: tuning `connect` retries while Chrome is still starting. */
export interface CdpConnectOptions {
  /** Timeout for one connection attempt in milliseconds. Defaults to 10 seconds. */
  timeoutMs?: number;
  /** Number of attempts before giving up. Defaults to 6. */
  attempts?: number;
}

interface PendingCall {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ConnectionState {
  nextId: number;
  pending: Map<number, PendingCall>;
  listeners: Set<(event: CdpEvent) => void>;
  closeListeners: Set<() => void>;
  closed: boolean;
}

interface ProtocolMessage {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  sessionId?: unknown;
  result?: unknown;
  error?: { message?: string; code?: number | string };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function rejectPending(state: ConnectionState): void {
  for (const [, call] of state.pending) {
    clearTimeout(call.timer);
    call.reject(new Error(`CDP connection closed during ${call.method}`));
  }
  state.pending.clear();
}

function notifyClose(state: ConnectionState): void {
  for (const listener of state.closeListeners) listener();
  state.closeListeners.clear();
  state.listeners.clear();
}

function handleSocketClose(state: ConnectionState): void {
  if (state.closed) return;
  state.closed = true;
  rejectPending(state);
  notifyClose(state);
}

function resolveCall(state: ConnectionState, id: number, message: ProtocolMessage): void {
  const call = state.pending.get(id);
  if (!call) return;
  clearTimeout(call.timer);
  state.pending.delete(id);
  if (message.error) {
    const detail = message.error.message || message.error.code || 'error';
    call.reject(new Error(`CDP ${call.method}: ${detail}`));
    return;
  }
  call.resolve(message.result ?? {});
}

function onMessage(state: ConnectionState, raw: string): void {
  let message: ProtocolMessage;
  try {
    message = JSON.parse(raw) as ProtocolMessage;
  } catch {
    return;
  }
  if (!message || typeof message !== 'object') return;
  if (typeof message.id === 'number') {
    resolveCall(state, message.id, message);
    return;
  }
  if (typeof message.method !== 'string') return;
  const event: CdpEvent = {
    method: message.method,
    params: (message.params ?? {}) as Record<string, unknown>,
    sessionId: typeof message.sessionId === 'string' ? message.sessionId : undefined,
  };
  for (const listener of state.listeners) {
    try {
      listener(event);
    } catch {
      // One listener must not stop the fan-out.
    }
  }
}

/** When to use: one CDP socket, owned by the caller for exactly one browser session. */
export class CdpConnection {
  private readonly socket: SocketLike;
  private readonly callTimeoutMs: number;
  private readonly state: ConnectionState = {
    nextId: 1,
    pending: new Map(),
    listeners: new Set(),
    closeListeners: new Set(),
    closed: false,
  };

  constructor(socket: SocketLike, options: CdpConnectionOptions = {}) {
    this.socket = socket;
    this.callTimeoutMs = options.callTimeoutMs ?? 30_000;
    socket.addEventListener('message', (event) => onMessage(this.state, String((event as { data?: unknown }).data)));
    socket.addEventListener('close', () => handleSocketClose(this.state));
    socket.addEventListener('error', () => handleSocketClose(this.state));
  }

  /** When to use: opening a DevTools WebSocket, retrying while Chrome finishes booting. */
  static async connect(url: string, options: CdpConnectOptions = {}): Promise<CdpConnection> {
    const timeoutMs = options.timeoutMs ?? 10_000;
    const attempts = Math.max(1, options.attempts ?? 6);
    let last: Error | null = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await CdpConnection.connectOnce(url, timeoutMs);
      } catch (error) {
        last = error instanceof Error ? error : new Error(String(error));
        await sleep(250);
      }
    }
    throw last ?? new Error(`CDP connect failed: ${url}`);
  }

  private static connectOnce(url: string, timeoutMs: number): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const SocketCtor = (globalThis as unknown as {
        WebSocket?: new (target: string) => SocketLike;
      }).WebSocket;
      if (!SocketCtor) {
        reject(new Error('Global WebSocket is unavailable; Node 22.18 or newer is required.'));
        return;
      }
      const connection = new CdpConnection(new SocketCtor(url));
      const timer = setTimeout(() => {
        connection.close();
        reject(new Error(`CDP connect timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      connection.socket.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          if (connection.isClosed()) reject(new Error('CDP socket closed immediately after open'));
          else resolve(connection);
        },
        { once: true },
      );
      connection.socket.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error(`CDP connect failed: ${url}`));
        },
        { once: true },
      );
    });
  }

  /** When to use: deciding whether a session can still receive commands. */
  isClosed(): boolean {
    return this.state.closed;
  }

  /** When to use: issuing any CDP call; `sessionId` selects a flattened child session. */
  send<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = this.callTimeoutMs,
  ): Promise<T> {
    if (this.state.closed) return Promise.reject(new Error('CDP connection is closed'));
    const id = this.state.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.state.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.state.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      try {
        this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (error) {
        clearTimeout(timer);
        this.state.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** When to use: subscribing to protocol events; returns the unsubscribe function. */
  onEvent(listener: (event: CdpEvent) => void): () => void {
    this.state.listeners.add(listener);
    return () => this.state.listeners.delete(listener);
  }

  /** When to use: reacting to a dropped socket; returns the unsubscribe function. */
  onClose(listener: () => void): () => void {
    this.state.closeListeners.add(listener);
    return () => this.state.closeListeners.delete(listener);
  }

  /** When to use: releasing the socket; every pending call rejects with a clear message. */
  close(): void {
    if (this.state.closed) return;
    this.state.closed = true;
    rejectPending(this.state);
    try {
      this.socket.close();
    } catch {
      // Already closing; nothing to release.
    }
    notifyClose(this.state);
  }
}

/** When to use: opening the one CDP connection a Chrome host keeps for a browser. */
export function connect(url: string, options: CdpConnectOptions = {}): Promise<CdpConnection> {
  return CdpConnection.connect(url, options);
}
