/**
 * The raw Chrome CDP adapter for `BrowserTarget`.
 *
 * A target owns one flattened page session on a shared browser connection. It
 * never closes the browser; `close()` only detaches this session.
 */
import { FULL_CAPABILITIES, dispatchCdpInput, pngSize } from '@hyperbolictonic/hypagon-browser';
import type {
  BrowserCookie,
  BrowserScreenshot,
  BrowserTarget,
  CdpEvent,
  CdpEventListener,
} from '@hyperbolictonic/hypagon-browser';
import type { CdpConnection, CdpSend } from './connection.ts';
import { applyPolicy, governedSend, isOriginAllowed, redactCdpEvent, redactUrl, type CdpPolicy } from './policy.ts';

/** When to use: constructing a target — a stable id, starting URL and policy. */
export interface ChromeTargetOptions {
  id?: string;
  url?: string;
  policy?: CdpPolicy;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function navigateAndWait(send: CdpSend, url: string): Promise<void> {
  await send('Page.navigate', { url });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const state = await send<string>('Runtime.evaluate', {
      expression: 'document.readyState',
      returnByValue: true,
      awaitPromise: true,
    })
      .then((result) => (result as { result?: { value?: string } }).result?.value ?? '')
      .catch(() => '');
    if (state === 'complete') return;
    await sleep(100);
  }
  throw new Error(`navigation did not reach readyState=complete: ${url}`);
}

async function capturePng(send: CdpSend, options: { fullPage?: boolean }): Promise<BrowserScreenshot> {
  const { data } = await send<{ data: string }>('Page.captureScreenshot', {
    format: 'png',
    ...(options.fullPage === true ? { captureBeyondViewport: true } : {}),
  });
  const png = Buffer.from(data, 'base64');
  return { png, ...pngSize(png) };
}

async function readCookies(send: CdpSend, url: string): Promise<BrowserCookie[]> {
  const { cookies } = await send<{ cookies: Array<Record<string, unknown>> }>('Network.getCookies', {
    urls: [url],
  });
  return (cookies ?? []).map((cookie) => ({
    name: String(cookie.name ?? ''),
    value: String(cookie.value ?? ''),
    domain: String(cookie.domain ?? ''),
    path: String(cookie.path ?? '/'),
    secure: cookie.secure === true,
    httpOnly: cookie.httpOnly === true,
    ...(cookie.sameSite === 'Lax'
      ? { sameSite: 'lax' as const }
      : cookie.sameSite === 'Strict'
        ? { sameSite: 'strict' as const }
        : cookie.sameSite === 'None'
          ? { sameSite: 'none' as const }
          : {}),
    ...(typeof cookie.expires === 'number' ? { expires: cookie.expires } : {}),
  }));
}

/** When to use: the shared state a target and its helpers read. */
interface TargetState {
  url: string;
  readonly detached: boolean;
  detach(): void;
  send: CdpSend;
  browserSend: CdpSend;
  redact: (event: CdpEvent) => CdpEvent;
}

/** When to use: constructing a target controller — no protocol calls yet. */
function createController(connection: CdpConnection, sessionId: string, options: ChromeTargetOptions): TargetState {
  let currentUrl = options.url ?? 'about:blank';
  let detached = false;
  const { policy } = options;
  const rawSend: CdpSend = (method, params = {}, explicitSessionId) =>
    connection.send(method, params, explicitSessionId ?? sessionId);
  const send = policy ? applyPolicy(rawSend, policy) : rawSend;
  const browserSend = governedSend(connection, policy);
  const redact = policy?.redactEvent ?? redactCdpEvent;

  const detach = (): void => {
    detached = true;
  };

  return {
    get url(): string {
      return currentUrl;
    },
    set url(value: string) {
      currentUrl = value;
    },
    get detached(): boolean {
      return detached;
    },
    detach,
    send,
    browserSend,
    redact,
  };
}

function createEvaluate(state: TargetState) {
  return async <T = unknown>(
    script: string,
    evalOptions: { userGesture?: boolean } = {},
  ): Promise<T> => {
    const result = await state.send<{
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression: script,
      returnByValue: true,
      awaitPromise: true,
      userGesture: evalOptions.userGesture === true,
    });
    if (result.exceptionDetails) {
      const detail =
        result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluation failed';
      throw new Error(detail);
    }
    return result.result?.value as T;
  };
}

function createOnCdpEvent(connection: CdpConnection, sessionId: string, state: TargetState) {
  return (listener: CdpEventListener): (() => void) =>
    connection.onEvent((event) => {
      if (event.sessionId !== sessionId) return;
      listener(state.redact(event));
    });
}

/** When to use: driving one page session on a shared CDP connection. */
export function createChromeTarget(
  connection: CdpConnection,
  sessionId: string,
  options: ChromeTargetOptions = {},
): BrowserTarget {
  const state = createController(connection, sessionId, options);
  const id = options.id ?? `chrome-cdp:${sessionId}`;
  const evaluate = createEvaluate(state);
  const onCdpEvent = createOnCdpEvent(connection, sessionId, state);

  return {
    kind: 'chrome-cdp',
    id,
    capabilities: FULL_CAPABILITIES,
    async navigate(url: string): Promise<void> {
      await navigateAndWait(state.send, url);
      state.url = url;
    },
    evaluate,
    screenshot: (screenshotOptions = {}) => capturePng(state.send, screenshotOptions),
    input: (event) => dispatchCdpInput(state.send, event),
    sendCommand<T = unknown>(
      method: string,
      params: Record<string, unknown> = {},
      explicitSessionId?: string,
    ): Promise<T> {
      return state.send<T>(method, params, explicitSessionId ?? sessionId);
    },
    onCdpEvent,
    ensureAttached(): void {
      // The session is attached when the target is constructed.
    },
    isAttached(): boolean {
      return !state.detached && !connection.isClosed();
    },
    onDetach(listener: () => void): () => void {
      let notified = false;
      const notify = (): void => {
        if (notified) return;
        notified = true;
        state.detach();
        listener();
      };
      const offClose = connection.onClose(notify);
      const offEvent = connection.onEvent((event: CdpEvent) => {
        if (event.method !== 'Target.detachedFromTarget') return;
        if (event.params.sessionId !== sessionId) return;
        notify();
      });
      return () => {
        offClose();
        offEvent();
      };
    },
    cookies: () => readCookies(state.send, state.url),
    url(): string {
      return state.url;
    },
    async close(): Promise<void> {
      if (state.detached) return;
      state.detach();
      try {
        await state.browserSend('Target.detachFromTarget', { sessionId });
      } catch {
        // Detaching after the browser is gone is not a failure.
      }
    },
  };
}

/** When to use: creating the page session a target will drive. */
export async function createPageTarget(
  connection: CdpConnection,
  url = 'about:blank',
  options: ChromeTargetOptions = {},
): Promise<BrowserTarget> {
  const { policy } = options;
  if (!isOriginAllowed(url, policy?.allowedOrigins)) {
    throw new Error(`CDP policy refused Target.createTarget: origin is not allowed: ${redactUrl(url)}`);
  }
  const browserSend = governedSend(connection, policy);
  const { targetId } = await browserSend<{ targetId: string }>('Target.createTarget', { url });
  const { sessionId } = await browserSend<{ sessionId: string }>('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  const target = createChromeTarget(connection, sessionId, { ...options, id: options.id ?? targetId, url });
  try {
    await target.sendCommand('Page.enable');
    if (policy?.allowRuntimeEnable === true) await target.sendCommand('Runtime.enable');
  } catch (error) {
    await target.close();
    throw error;
  }
  return target;
}
