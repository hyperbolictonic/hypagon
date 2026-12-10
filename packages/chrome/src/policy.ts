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
  /** Refuse the whole `Input.` namespace, navigation, tab creation and activation. */
  readOnly?: boolean;
  /**
   * Navigation guard for `Page.navigate`, `Target.createTarget` and attach.
   * This is not a sandbox: `evaluate` can navigate the page directly, so the
   * list constrains the SDK's navigation entry points, not arbitrary script.
   */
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

interface OriginRule {
  scheme?: string;
  host: string;
  wildcard: boolean;
  port?: string;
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

// Attach is deliberately absent: a read-only observer still needs a session to
// read a page that is already open, and `Target.attachToTarget` mutates nothing.
// Tab creation stays refused, so readOnly cannot open a tab of its own.
const READ_ONLY_BLOCKED_METHODS = [
  'Page.navigate',
  'Page.navigateToHistoryEntry',
  'Page.reload',
  'Page.bringToFront',
  'Target.createTarget',
  'Target.activateTarget',
] as const;

const RUNTIME_ENABLE_METHODS = ['Runtime.enable', 'Console.enable'] as const;
const SECRET_HEADERS = new Set(['authorization', 'cookie', 'set-cookie']);
const DEFAULT_PORTS: Record<string, string> = { http: '80', https: '443', ws: '80', wss: '443' };

function matchesMethod(method: string, entries: readonly string[]): boolean {
  return entries.some((entry) => method === entry || method.startsWith(`${entry}.`));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function effectivePort(parsed: URL): string {
  return parsed.port || DEFAULT_PORTS[parsed.protocol.slice(0, -1)] || '';
}

function parseOriginRule(entry: string): OriginRule | null {
  const text = entry.trim().toLowerCase();
  if (!text) return null;
  const schemeIndex = text.indexOf('://');
  if (schemeIndex === -1) {
    const wildcard = text.startsWith('*.');
    const host = wildcard ? text.slice(2) : text;
    if (!host || host.includes('*') || host.includes('/') || host.includes(':')) return null;
    return { host, wildcard };
  }
  const scheme = text.slice(0, schemeIndex);
  if (!/^[a-z][a-z0-9+.-]*$/.test(scheme)) return null;
  const authority = (text.slice(schemeIndex + 3).split(/[/?#]/)[0] ?? '');
  if (!authority || authority.includes('@')) return null;
  const bracketEnd = authority.startsWith('[') ? authority.indexOf(']') : -1;
  const hostPart = bracketEnd === -1 ? (authority.split(':')[0] ?? '') : authority.slice(0, bracketEnd + 1);
  const portPart =
    bracketEnd === -1
      ? authority.includes(':')
        ? authority.slice(authority.lastIndexOf(':') + 1)
        : ''
      : authority.slice(bracketEnd + 1).replace(/^:/, '');
  const wildcard = hostPart.startsWith('*.');
  const host = wildcard ? hostPart.slice(2) : hostPart;
  if (!host || host.includes('*')) return null;
  if (portPart && !/^\d+$/.test(portPart)) return null;
  return { scheme, host, wildcard, ...(portPart ? { port: portPart } : {}) };
}

function matchesOriginRule(parsed: URL, rule: OriginRule): boolean {
  const scheme = parsed.protocol.slice(0, -1).toLowerCase();
  if (rule.scheme && rule.scheme !== scheme) return false;
  if (rule.port && rule.port !== effectivePort(parsed)) return false;
  const host = parsed.hostname.toLowerCase();
  if (rule.wildcard) return host !== rule.host && host.endsWith(`.${rule.host}`);
  return host === rule.host;
}

/**
 * When to use: putting a URL in a log or refusal reason without credentials or a
 * query. Invalid values collapse to a placeholder so nothing leaks by accident.
 */
export function redactUrl(value: string): string {
  try {
    const parsed = new URL(value);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '<invalid url>';
  }
}

/**
 * When to use: deciding whether a navigate, target-create or attach URL fits the
 * allow list. Host-only rules match any scheme/port; a rule with a scheme or port
 * carries it. `*.example.org` requires a real subdomain, not the apex.
 */
export function isOriginAllowed(url: string, allowedOrigins: readonly string[] | undefined): boolean {
  if (!allowedOrigins || allowedOrigins.length === 0) return true;
  if (url === 'about:blank') return true;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.origin === 'null') return false;
  return allowedOrigins.some((entry) => {
    const rule = parseOriginRule(entry);
    return rule !== null && matchesOriginRule(parsed, rule);
  });
}

function urlRefusal(method: string, params: Record<string, unknown> | undefined, policy: CdpPolicy): string | null {
  const url = typeof params?.url === 'string' ? params.url : '';
  if (!isOriginAllowed(url, policy.allowedOrigins)) {
    return `origin is not allowed: ${redactUrl(url)}`;
  }
  return null;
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
  if (policy.readOnly === true && (method.startsWith('Input.') || matchesMethod(method, READ_ONLY_BLOCKED_METHODS))) {
    return 'readOnly policy refused a mutating method';
  }
  if (method === 'Page.navigate' || method === 'Target.createTarget') {
    return urlRefusal(method, params, policy);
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

function deleteKeyCaseInsensitive(record: Record<string, unknown>, key: string): void {
  for (const name of Object.keys(record)) {
    if (name.toLowerCase() === key) delete record[name];
  }
}

function redactPart(part: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...part };
  if (copy.headers !== undefined) copy.headers = stripSecretHeaders(copy.headers);
  deleteKeyCaseInsensitive(copy, 'headerstext');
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
  deleteKeyCaseInsensitive(params, 'headerstext');
  if (params.headers !== undefined) params.headers = stripSecretHeaders(params.headers);
  for (const key of ['request', 'response'] as const) {
    const part = params[key];
    if (isRecord(part)) params[key] = redactPart(part);
  }
  return { ...event, params };
}
