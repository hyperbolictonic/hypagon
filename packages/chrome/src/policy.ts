/**
 * Policy and audit hooks for a raw CDP connection.
 *
 * Raw CDP can do anything the browser can do, including clearing cookies and
 * closing the browser. A policy narrows that surface without replacing the
 * transport, and its audit line deliberately omits params because they can carry
 * credentials.
 */
import type { CdpEvent } from '@hyperbolictonic/hypagon-browser';
import type { CdpConnection, CdpSend } from './connection.ts';

/** When to use: reporting one policy decision; params are never included. */
export interface AuditLine {
  method: string;
  sessionId?: string;
  decision: 'allow' | 'refuse';
  reason?: string;
  durationMs: number;
}

/** When to use: narrowing what a CDP connection may do, and observing every call. */
export interface CdpPolicy {
  /** Refuse input, navigation, tab creation and activation. */
  readOnly?: boolean;
  /** When set, `Page.navigate` must target one of these origins. */
  allowedOrigins?: string[];
  /** Extra methods to refuse, on top of the built-in destructive list. */
  blockedMethods?: string[];
  /** Permit `Runtime.enable` and `Console.enable`. Defaults to false. */
  allowRuntimeEnable?: boolean;
  /** Called once per policy decision. */
  audit?: (line: AuditLine) => void;
  /** Replace the default secret stripping for protocol events. */
  redactEvent?: (event: CdpEvent) => CdpEvent;
}

const DEFAULT_BLOCKED_METHODS = [
  'Network.clearBrowserCookies',
  'Network.clearBrowserCache',
  'Storage.clearCookies',
  'Storage.clearDataForOrigin',
  'Storage.clearSharedStorageEntries',
  'Storage.clearTrustTokens',
  'Browser.close',
  'Target.closeTarget',
  'Security.setIgnoreCertificateErrors',
  'Page.setDownloadBehavior',
  'Browser.setPermission',
  'Browser.grantPermissions',
  'Browser.resetPermissions',
] as const;

const READ_ONLY_BLOCKED_METHODS = [
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.dispatchTouchEvent',
  'Input.insertText',
  'Input.setIgnoreInputEvents',
  'Page.navigate',
  'Page.navigateToHistoryEntry',
  'Page.reload',
  'Page.bringToFront',
  'Target.createTarget',
  'Target.activateTarget',
] as const;

const RUNTIME_ENABLE_METHODS = ['Runtime.enable', 'Console.enable'] as const;
const SECRET_HEADERS = new Set(['authorization', 'cookie', 'set-cookie']);

function matchesMethod(method: string, entries: readonly string[]): boolean {
  return entries.some((entry) => method === entry || method.startsWith(`${entry}.`));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** When to use: deciding whether a navigate or attach URL fits the allow list. */
export function isOriginAllowed(url: string, allowedOrigins: readonly string[] | undefined): boolean {
  if (!allowedOrigins || allowedOrigins.length === 0) return true;
  if (url === 'about:blank') return true;
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return false;
  }
  if (origin === 'null') return false;
  return allowedOrigins.some((entry) => {
    const rule = entry.trim().toLowerCase();
    if (!rule) return false;
    if (rule.startsWith('*.')) {
      const suffix = rule.slice(1);
      const host = new URL(origin).hostname.toLowerCase();
      return host === rule.slice(2) || host.endsWith(suffix);
    }
    try {
      return new URL(rule).origin === origin.toLowerCase();
    } catch {
      return false;
    }
  });
}

function refusalReason(
  method: string,
  params: Record<string, unknown> | undefined,
  policy: CdpPolicy,
): string | null {
  if (matchesMethod(method, DEFAULT_BLOCKED_METHODS)) return 'method is blocked by default';
  if (policy.blockedMethods && matchesMethod(method, policy.blockedMethods)) {
    return 'method is blocked by policy';
  }
  if (policy.allowRuntimeEnable !== true && matchesMethod(method, RUNTIME_ENABLE_METHODS)) {
    return 'Runtime.enable is disabled; set allowRuntimeEnable to permit it';
  }
  if (policy.readOnly === true && matchesMethod(method, READ_ONLY_BLOCKED_METHODS)) {
    return 'readOnly policy refused a mutating method';
  }
  if (method === 'Page.navigate') {
    const url = typeof params?.url === 'string' ? params.url : '';
    if (!isOriginAllowed(url, policy.allowedOrigins)) return `origin is not allowed: ${url}`;
  }
  return null;
}

/**
 * When to use: wrapping a CDP send function so every call is checked and audited.
 * Refusals throw an Error whose message starts with `CDP policy refused`.
 */
export function applyPolicy(send: CdpSend, policy: CdpPolicy = {}): CdpSend {
  return async <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<T> => {
    const started = Date.now();
    const reason = refusalReason(method, params, policy);
    if (reason) {
      policy.audit?.({ method, sessionId, decision: 'refuse', reason, durationMs: Date.now() - started });
      throw new Error(`CDP policy refused ${method}: ${reason}`);
    }
    try {
      return await send<T>(method, params, sessionId);
    } finally {
      policy.audit?.({ method, sessionId, decision: 'allow', durationMs: Date.now() - started });
    }
  };
}

/**
 * When to use: building a browser-level send function from a connection and its
 * policy; the target's page-level sender layers its default session on top.
 */
export function governedSend(connection: CdpConnection, policy?: CdpPolicy): CdpSend {
  const send: CdpSend = (method, params, sessionId) => connection.send(method, params, sessionId);
  return policy ? applyPolicy(send, policy) : send;
}

function stripSecretHeaders(headers: unknown): unknown {
  if (!isRecord(headers)) return headers;
  const kept: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!SECRET_HEADERS.has(name.toLowerCase())) kept[name] = value;
  }
  return kept;
}

function redactPart(part: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...part };
  if (copy.headers !== undefined) copy.headers = stripSecretHeaders(copy.headers);
  delete copy.postData;
  delete copy.postDataEntries;
  return copy;
}

/**
 * When to use: stripping credentials from a `Network.*` event before listeners
 * see it. Other protocol events pass through unchanged.
 */
export function redactCdpEvent(event: CdpEvent): CdpEvent {
  if (!event.method.startsWith('Network.') || !isRecord(event.params)) return event;
  const params: Record<string, unknown> = { ...event.params };
  delete params.postData;
  delete params.postDataEntries;
  if (params.headers !== undefined) params.headers = stripSecretHeaders(params.headers);
  for (const key of ['request', 'response'] as const) {
    const part = params[key];
    if (isRecord(part)) params[key] = redactPart(part);
  }
  return { ...event, params };
}
