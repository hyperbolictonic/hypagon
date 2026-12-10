/**
 * Discovery and attachment over Chrome's local DevTools HTTP surface.
 *
 * The HTTP endpoint only ever answers on loopback in this package: a remote
 * host would expose the whole browser, so it is refused before any request, and
 * every discovered WebSocket is re-checked before it is connected.
 */
import type { BrowserTarget } from '@hyperbolictonic/hypagon-browser';
import { connect as connectWebSocket, type CdpConnection, type CdpSend } from './connection.ts';
import { assertLoopbackHost, assertLoopbackWebSocket } from './loopback.ts';
import { governedSend, isOriginAllowed, redactUrl, type CdpPolicy } from './policy.ts';
import { createChromeTarget } from './target.ts';

/** When to use: reading `/json/list`; one debuggable page or worker. */
export interface ChromePageInfo {
  id: string;
  url: string;
  type?: string;
  webSocketDebuggerUrl?: string;
}

/** When to use: the result of discovering one local Chrome endpoint. */
export interface ChromeDiscovery {
  browserWs: string;
  pages: ChromePageInfo[];
}

/** When to use: injecting a deterministic HTTP reader in tests. */
export type FetchJson = (url: string) => Promise<unknown>;

/** When to use: tuning `discoverChrome`. */
export interface DiscoverChromeOptions {
  host?: string;
  timeoutMs?: number;
  fetchJson?: FetchJson;
}

/**
 * When to use: the target and the governed browser sender `attachToChrome` returns.
 * The raw socket stays internal, so every command goes through the policy.
 */
export interface AttachedChrome {
  /** Browser-scoped commands, governed by the same policy as the target. */
  send: CdpSend;
  target: BrowserTarget;
  /** Close the connection behind the attached target; safe to call twice. */
  close: () => Promise<void>;
}

/** When to use: tuning which page `attachToChrome` picks and how it is policed. */
export interface AttachChromeOptions extends DiscoverChromeOptions {
  port: number;
  /** Pick a page by exact URL. Mutually exclusive with `pageId` (which wins). */
  targetUrl?: string;
  /** Pick a page by target id. */
  pageId?: string;
  /** Opt in to the first page when neither `targetUrl` nor `pageId` is given. */
  allowFirstPage?: boolean;
  policy?: CdpPolicy;
  /** Test seam: replace the WebSocket connector. */
  connect?: (url: string) => Promise<CdpConnection>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function defaultFetchJson(url: string, timeoutMs: number): Promise<unknown> {
  return fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) }).then((response) => {
    if (!response.ok) throw new Error(`${url} responded ${response.status}`);
    return response.json();
  });
}

function parsePages(value: unknown): ChromePageInfo[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== 'string') return [];
    return [
      {
        id: record.id,
        url: typeof record.url === 'string' ? record.url : 'about:blank',
        ...(typeof record.type === 'string' ? { type: record.type } : {}),
        ...(typeof record.webSocketDebuggerUrl === 'string'
          ? { webSocketDebuggerUrl: record.webSocketDebuggerUrl }
          : {}),
      },
    ];
  });
}

/** When to use: reading the browser WebSocket and page list from a local Chrome port. */
export async function discoverChrome(
  port: number,
  options: DiscoverChromeOptions = {},
): Promise<ChromeDiscovery> {
  const host = options.host ?? '127.0.0.1';
  assertLoopbackHost(host);
  const deadline = Date.now() + (options.timeoutMs ?? 5_000);
  const fetchJson =
    options.fetchJson ??
    ((url: string) => defaultFetchJson(url, Math.max(1, deadline - Date.now())));
  const base = `http://${host}:${port}`;
  let last: Error | null = null;
  do {
    try {
      const version = (await fetchJson(`${base}/json/version`)) as { webSocketDebuggerUrl?: unknown };
      if (typeof version.webSocketDebuggerUrl !== 'string' || !version.webSocketDebuggerUrl) {
        throw new Error('Chrome did not report a browser WebSocket');
      }
      assertLoopbackWebSocket(version.webSocketDebuggerUrl);
      const pages = parsePages(await fetchJson(`${base}/json/list`));
      for (const page of pages) {
        if (page.webSocketDebuggerUrl) assertLoopbackWebSocket(page.webSocketDebuggerUrl);
      }
      return { browserWs: version.webSocketDebuggerUrl, pages };
    } catch (error) {
      last = error instanceof Error ? error : new Error(String(error));
      await sleep(100);
    }
  } while (Date.now() < deadline);
  throw new Error(
    `Chrome DevTools endpoint at ${base} was not available: ${last?.message ?? 'timed out'}`,
  );
}

function selectPage(pages: readonly ChromePageInfo[], options: AttachChromeOptions): ChromePageInfo | null {
  if (options.pageId) return pages.find((page) => page.id === options.pageId) ?? null;
  if (options.targetUrl) return pages.find((page) => page.url === options.targetUrl) ?? null;
  if (options.allowFirstPage === true) return pages.find((page) => page.type === 'page') ?? pages[0] ?? null;
  return null;
}

function assertAttachOrigin(url: string, policy: CdpPolicy | undefined): void {
  if (!isOriginAllowed(url, policy?.allowedOrigins)) {
    throw new Error(`CDP policy refused attach: origin is not allowed: ${redactUrl(url)}`);
  }
}

/** When to use: attaching a `BrowserTarget` to a page already running in Chrome. */
export async function attachToChrome(options: AttachChromeOptions): Promise<AttachedChrome> {
  const host = options.host ?? '127.0.0.1';
  assertLoopbackHost(host);
  if (options.targetUrl) assertAttachOrigin(options.targetUrl, options.policy);
  const discovery = await discoverChrome(options.port, {
    host,
    timeoutMs: options.timeoutMs,
    fetchJson: options.fetchJson,
  });
  const page = selectPage(discovery.pages, options);
  if (!page) {
    throw new Error(
      `no page target selected on ${host}:${options.port}; pass targetUrl or pageId, ` +
        'or set allowFirstPage: true',
    );
  }
  assertAttachOrigin(page.url, options.policy);

  const connector = options.connect ?? connectWebSocket;
  const connection = await connector(discovery.browserWs);
  const browserSend = governedSend(connection, options.policy);
  const close = (): Promise<void> => {
    connection.close();
    return Promise.resolve();
  };
  try {
    const { sessionId } = await browserSend<{ sessionId: string }>('Target.attachToTarget', {
      targetId: page.id,
      flatten: true,
    });
    const target = createChromeTarget(connection, sessionId, {
      id: page.id,
      url: page.url,
      policy: options.policy,
    });
    await target.sendCommand('Page.enable');
    if (options.policy?.allowRuntimeEnable === true) await target.sendCommand('Runtime.enable');
    return { send: browserSend, target, close };
  } catch (error) {
    await close();
    throw error;
  }
}
