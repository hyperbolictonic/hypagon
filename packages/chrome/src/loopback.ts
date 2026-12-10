/**
 * Loopback checks for Chrome's DevTools HTTP and WebSocket endpoints.
 *
 * Chrome exposes the whole browser through these endpoints, so the package only
 * ever talks to a local process. A URL from discovery is validated before any
 * connection is attempted, not just the host the caller supplied.
 */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** When to use: deciding whether a host name is one of the local loopback names. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/** When to use: refusing a caller-supplied DevTools host before a request. */
export function assertLoopbackHost(host: string): void {
  if (!isLoopbackHost(host)) {
    throw new Error(`refusing non-loopback Chrome host: ${host}`);
  }
}

/** When to use: validating a discovered browser or page WebSocket before `connect`. */
export function assertLoopbackWebSocket(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`refusing invalid Chrome WebSocket URL: ${url}`);
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`refusing non-WebSocket Chrome URL: ${url}`);
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new Error(`refusing non-loopback Chrome WebSocket: ${url}`);
  }
}
