/**
 * Spike-only `BrowserTarget` over a CDP page session.
 *
 * Everything the SDK needs from a page lives here: navigate, evaluate,
 * screenshot, input, raw commands, events, cookies and detach.
 */
import type {
  BrowserCookie,
  BrowserInputEvent,
  BrowserScreenshot,
  BrowserTarget,
  CdpEventListener,
} from '@hyperbolictonic/hypagon-browser';
import { CdpConnection } from './cdp-connection.ts';

type SendCommand = <T = unknown>(
  method: string,
  params?: Record<string, unknown>,
  sessionId?: string,
) => Promise<T>;

type Evaluate = <T = unknown>(script: string, options?: { userGesture?: boolean }) => Promise<T>;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Read the pixel size from a PNG header. */
function pngSize(png: Uint8Array): { width: number; height: number } {
  if (png.length < 24) return { width: 0, height: 0 };
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

async function navigateAndWait(send: SendCommand, evaluate: Evaluate, url: string): Promise<void> {
  await send('Page.navigate', { url });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const state = await evaluate<string>('document.readyState').catch(() => '');
    if (state === 'complete') return;
    await sleep(100);
  }
  throw new Error(`navigation did not reach readyState=complete: ${url}`);
}

async function capturePng(send: SendCommand, opts: { fullPage?: boolean }): Promise<BrowserScreenshot> {
  const { data } = await send<{ data: string }>('Page.captureScreenshot', {
    format: 'png',
    ...(opts.fullPage === true ? { captureBeyondViewport: true } : {}),
  });
  const png = Buffer.from(data, 'base64');
  return { png, ...pngSize(png) };
}

async function dispatchInput(send: SendCommand, event: BrowserInputEvent): Promise<void> {
  if (event.type === 'mouse') {
    const type =
      event.action === 'move' ? 'mouseMoved' : event.action === 'down' ? 'mousePressed' : 'mouseReleased';
    await send('Input.dispatchMouseEvent', {
      type,
      x: event.x,
      y: event.y,
      button: event.button ?? 'left',
      clickCount: event.clickCount ?? 1,
      modifiers: event.modifiers ?? 0,
    });
    return;
  }
  const type = event.action === 'down' ? 'keyDown' : event.action === 'up' ? 'keyUp' : 'char';
  await send('Input.dispatchKeyEvent', {
    type,
    key: event.key,
    ...(event.code ? { code: event.code } : {}),
    ...(event.text ? { text: event.text } : {}),
    modifiers: event.modifiers ?? 0,
  });
}

async function readCookies(send: SendCommand, url: string): Promise<BrowserCookie[]> {
  const { cookies } = await send<{ cookies: any[] }>('Network.getCookies', { urls: [url] });
  return (cookies || []).map((cookie) => ({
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

/** When to use: constructing a target — an optional id and starting URL. */
export interface ChromeCdpTargetOptions {
  id?: string;
  url?: string;
}

/** When to use: one page session on a raw CDP connection. */
export function createChromeCdpTarget(
  cdp: CdpConnection,
  sessionId: string,
  options: ChromeCdpTargetOptions = {},
): BrowserTarget {
  let currentUrl = options.url ?? 'about:blank';
  const id = options.id ?? `chrome-cdp:${sessionId}`;

  const sendCommand: SendCommand = (method, params = {}, explicitSessionId) =>
    cdp.send(method, params, explicitSessionId ?? sessionId);

  const evaluate: Evaluate = async <T = unknown>(
    script: string,
    evalOptions: { userGesture?: boolean } = {},
  ): Promise<T> => {
    const result = await sendCommand<{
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

  const onCdpEvent = (listener: CdpEventListener): (() => void) =>
    cdp.onEvent((event) => {
      if (event.sessionId !== sessionId) return;
      listener(event);
    });

  return {
    kind: 'chrome-cdp',
    id,
    async navigate(url: string): Promise<void> {
      currentUrl = url;
      await navigateAndWait(sendCommand, evaluate, url);
    },
    evaluate,
    screenshot: (opts = {}) => capturePng(sendCommand, opts),
    input: (event) => dispatchInput(sendCommand, event),
    sendCommand,
    onCdpEvent,
    ensureAttached(): void {
      // The session is attached when the target is constructed.
    },
    isAttached(): boolean {
      return !cdp.isClosed();
    },
    onDetach(listener: () => void): () => void {
      const offClose = cdp.onClose(listener);
      const offEvent = onCdpEvent((event) => {
        if (event.method === 'Target.detachedFromTarget' && event.params.sessionId === sessionId) listener();
      });
      return () => {
        offClose();
        offEvent();
      };
    },
    cookies: () => readCookies(sendCommand, currentUrl),
    url(): string {
      return currentUrl;
    },
    async close(): Promise<void> {
      try {
        await cdp.send('Target.detachFromTarget', { sessionId });
      } catch {
        // Detaching after the browser is gone is not a failure.
      }
    },
  };
}

/** When to use: creating the page session a target will drive. */
export async function createPageTarget(cdp: CdpConnection, url = 'about:blank'): Promise<BrowserTarget> {
  const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url });
  const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  const target = createChromeCdpTarget(cdp, sessionId, { id: targetId, url });
  await target.sendCommand('Page.enable');
  return target;
}
