/**
 * Spike-only CDP WebSocket connection.
 *
 * Calls are id-matched; events are fanned out to listeners. Single-purpose: no
 * reconnect. The spike owns the lifetime.
 */
/** When to use: a raw CDP JSON object. */
export type Json = Record<string, unknown>;

interface PendingCall {
  method: string;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** When to use: one raw CDP socket for a throwaway Chrome session. */
export class CdpConnection {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private readonly listeners = new Set<(event: { method: string; params: Json; sessionId?: string }) => void>();
  private readonly closeListeners = new Set<() => void>();
  private closed = false;
  private debugEvents = 0;

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => this.onMessage(String((event as MessageEvent).data)));
    ws.addEventListener('close', (event) => {
      if (process.env.CDP_SPIKE_DEBUG) {
        const detail = event as CloseEvent;
        console.error(`[cdp] close code=${detail.code} reason=${detail.reason || ''}`);
      }
      this.handleSocketClose();
    });
    ws.addEventListener('error', () => {
      if (process.env.CDP_SPIKE_DEBUG) console.error('[cdp] socket error');
      this.handleSocketClose();
    });
  }

  static async connect(url: string, timeoutMs = 10_000, attempts = 6): Promise<CdpConnection> {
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
      const ws = new WebSocket(url);
      const connection = new CdpConnection(ws);
      const timer = setTimeout(() => {
        connection.close();
        reject(new Error(`CDP connect timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      ws.addEventListener(
        'open',
        () => {
          // Chrome writes DevToolsActivePort before the socket is ready to stay
          // open. Give it one short beat and retry if it drops immediately.
          setTimeout(() => {
            clearTimeout(timer);
            if (connection.isClosed()) reject(new Error('CDP socket closed immediately after open'));
            else resolve(connection);
          }, 150);
        },
        { once: true },
      );
      ws.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error(`CDP connect failed: ${url}`));
        },
        { once: true },
      );
    });
  }

  isClosed(): boolean {
    return this.closed;
  }

  send<T = unknown>(method: string, params: Json = {}, sessionId?: string, timeoutMs = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('CDP connection is closed'));
    const id = this.nextId++;
    if (process.env.CDP_SPIKE_DEBUG) console.error(`[cdp] -> ${method}${sessionId ? ` (${sessionId})` : ''}`);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve: resolve as (value: any) => void, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  onEvent(listener: (event: { method: string; params: Json; sessionId?: string }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, call] of this.pending) {
      clearTimeout(call.timer);
      call.reject(new Error(`CDP connection closed during ${call.method}`));
    }
    this.pending.clear();
    try {
      this.ws.close();
    } catch {
      // Already closing; nothing to release.
    }
    for (const listener of this.closeListeners) listener();
    this.closeListeners.clear();
    this.listeners.clear();
  }

  private onMessage(raw: string): void {
    let message: any;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof message?.id === 'number') {
      const call = this.pending.get(message.id);
      if (!call) return;
      clearTimeout(call.timer);
      this.pending.delete(message.id);
      if (message.error) {
        if (process.env.CDP_SPIKE_DEBUG) {
          console.error(`[cdp] <- ${call.method} ERROR ${message.error.message || message.error.code || ''}`);
        }
        call.reject(new Error(`CDP ${call.method}: ${message.error.message || message.error.code || 'error'}`));
      } else {
        if (process.env.CDP_SPIKE_DEBUG) console.error(`[cdp] <- ${call.method} ok`);
        call.resolve(message.result ?? {});
      }
      return;
    }
    if (typeof message?.method === 'string') {
      if (
        process.env.CDP_SPIKE_DEBUG &&
        this.debugEvents < 25 &&
        (/detached|targetCrashed|disconnected/i.test(message.method) || message.method.startsWith('Network.'))
      ) {
        this.debugEvents += 1;
        console.error(`[cdp] event ${message.method} ${JSON.stringify(message.params ?? {}).slice(0, 160)}`);
      }
      const event = {
        method: message.method,
        params: (message.params ?? {}) as Json,
        sessionId: typeof message.sessionId === 'string' ? message.sessionId : undefined,
      };
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch (error) {
          if (process.env.CDP_SPIKE_DEBUG) {
            console.error(`[cdp] listener threw on ${message.method}:`, error);
          }
        }
      }
    }
  }

  private handleSocketClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, call] of this.pending) {
      clearTimeout(call.timer);
      call.reject(new Error(`CDP connection closed during ${call.method}`));
    }
    this.pending.clear();
    for (const listener of this.closeListeners) listener();
    this.closeListeners.clear();
    this.listeners.clear();
  }
}
