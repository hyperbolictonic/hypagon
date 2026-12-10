/**
 * Discovery and attachment over Chrome's local DevTools HTTP surface.
 *
 * The HTTP endpoint only ever answers on loopback in this package: a remote
 * host would expose the whole browser, so it is refused before any request.
 */
import type { BrowserTarget } from '@hyperbolictonic/hypagon-browser';
import { connect, type CdpConnection } from './connection.ts';
import { governedSend, isOriginAllowed, type CdpPolicy } from './policy.ts';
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

/** When to use: the connection and target `attachToChrome` returns. */
export interface AttachedChrome {
  connection: CdpConnection;
  target: BrowserTarget;
}

/** When to use: tuning which page `attachToChrome` picks and how it is policed. */
export interface AttachChromeOptions extends DiscoverChromeOptions {
  port: number;
  targetUrl?: string;
  policy?: CdpPolicy;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function assertLoopback(host: string): void {
  if (!LOOPBACK_HOSTS.has(host.toLowerCase())) {
    throw new Error(`refusing non-loopback Chrome host: ${host}`);
  }
}

function defaultFetchJson(url: string): Promise<unknown> {
  return fetch(url, { signal: AbortSignal.timeout(5_000) }).then((response) => {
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
  assertLoopback(host);
  const fetchJson = options.fetchJson ?? defaultFetchJson;
  const deadline = Date.now() + (options.timeoutMs ?? 5_000);
  const base = `http://${host}:${port}`;
  let last: Error | null = null;
  do {
    try {
      const version = (await fetchJson(`${base}/json/version`)) as { webSocketDebuggerUrl?: unknown };
      if (typeof version.webSocketDebuggerUrl !== 'string' || !version.webSocketDebuggerUrl) {
        throw new Error('Chrome did not report a browser WebSocket');
      }
      const pages = parsePages(await fetchJson(`${base}/json/list`));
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

function selectPage(pages: readonly ChromePageInfo[], targetUrl?: string): ChromePageInfo | null {
  if (targetUrl) {
    const exact = pages.find((page) => page.url === targetUrl);
    if (exact) return exact;
  }
  return pages.find((page) => page.type === 'page') ?? pages[0] ?? null;
}

/** When to use: attaching a `BrowserTarget` to a page already running in Chrome. */
export async function attachToChrome(options: AttachChromeOptions): Promise<AttachedChrome> {
  const host = options.host ?? '127.0.0.1';
  assertLoopback(host);
  if (options.targetUrl && !isOriginAllowed(options.targetUrl, options.policy?.allowedOrigins)) {
    throw new Error(`CDP policy refused attach: origin is not allowed: ${options.targetUrl}`);
  }
  const discovery = await discoverChrome(options.port, {
    host,
    timeoutMs: options.timeoutMs,
    fetchJson: options.fetchJson,
  });
  const page = selectPage(discovery.pages, options.targetUrl);
  if (!page) throw new Error(`no page target found on ${host}:${options.port}`);
  if (!isOriginAllowed(page.url, options.policy?.allowedOrigins)) {
    throw new Error(`CDP policy refused attach: origin is not allowed: ${page.url}`);
  }

  const connection = await connect(discovery.browserWs);
  const browserSend = governedSend(connection, options.policy);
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
    await target.sendCommand('Runtime.enable');
    return { connection, target };
  } catch (error) {
    connection.close();
    throw error;
  }
}
