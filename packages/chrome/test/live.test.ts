/**
 * Live Chrome smoke test.
 *
 * Every other test in this package drives a fake. This one launches the Chrome
 * installed on the machine, drives a loopback fixture page and detaches again, so
 * the launcher, connection, target, input, screenshot, cookie, event and policy
 * paths are all exercised against a real browser. It serves one local page and
 * never reaches the external network.
 *
 * It is skipped unless `CHROME_SMOKE=1`, so CI and `npm run test:sdk` stay
 * hermetic. Run it with `npm run test:chrome:live`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, statSync } from 'node:fs';
import type { BrowserTarget } from '@hyperbolictonic/hypagon-browser';

import { attachToChrome, connect, createPageTarget, discoverChrome, launchChrome } from '../src/index.ts';
import type { AttachedChrome, CdpConnection, LaunchedChrome } from '../src/index.ts';

const SKIP = process.env.CHROME_SMOKE === '1'
  ? false
  : 'set CHROME_SMOKE=1 and run npm run test:chrome:live';

const FIXTURE_TITLE = 'chrome live fixture';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Fixture {
  url: string;
  close: () => Promise<void>;
}

function fixtureHtml(): string {
  return [
    '<!doctype html>',
    `<html><head><meta charset="utf-8"><title>${FIXTURE_TITLE}</title></head>`,
    '<body>',
    '<button id="go">Go</button>',
    '<input id="q">',
    '<script>',
    "document.getElementById('go').addEventListener('click', () => {",
    "  document.body.dataset.clicked = 'yes';",
    '});',
    '</script>',
    '</body></html>',
  ].join('\n');
}

async function startFixture(): Promise<Fixture> {
  const server = createServer((_request, response) => {
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'set-cookie': 'smoke=1; Path=/',
    });
    response.end(fixtureHtml());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function closeQuietly(step: () => Promise<void> | void): Promise<void> {
  try {
    await step();
  } catch {
    // Cleanup must not hide the failure that triggered it.
  }
}

function assertLaunchShape(launched: LaunchedChrome): void {
  assert.ok(launched.port > 0, 'expected Chrome to report a DevTools port');
  assert.ok(
    launched.browserWs.startsWith('ws://127.0.0.1') || launched.browserWs.startsWith('ws://localhost'),
    `expected a loopback browser WebSocket, got ${launched.browserWs}`,
  );
  assert.equal(existsSync(launched.userDataDir), true, 'expected the profile directory to exist');
  assert.equal(statSync(launched.userDataDir).isDirectory(), true);
}

async function reportChromeVersion(port: number, diagnostic: (message: string) => void): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/json/version`);
  assert.equal(response.ok, true, 'expected the DevTools version endpoint to answer');
  const payload = (await response.json()) as { Browser?: string };
  const browser = payload.Browser ?? 'unknown';
  diagnostic(`Chrome version: ${browser}`);
  return browser;
}

async function assertLoadedPage(target: BrowserTarget, url: string): Promise<void> {
  await target.navigate(url);
  assert.equal(await target.evaluate('document.readyState'), 'complete');
  assert.equal(await target.evaluate('document.title'), FIXTURE_TITLE);
}

async function assertScreenshot(target: BrowserTarget): Promise<void> {
  const shot = await target.screenshot();
  assert.deepEqual(
    Array.from(shot.png.subarray(0, 4)),
    [0x89, 0x50, 0x4e, 0x47],
    'expected PNG magic bytes',
  );
  assert.ok(shot.width > 0, `expected a screenshot width, got ${shot.width}`);
  assert.ok(shot.height > 0, `expected a screenshot height, got ${shot.height}`);
}

async function assertSmokeCookie(target: BrowserTarget): Promise<void> {
  const cookies = await target.cookies();
  const smoke = cookies.find((cookie) => cookie.name === 'smoke');
  assert.ok(smoke, `expected the fixture cookie, got ${cookies.map((cookie) => cookie.name).join(', ')}`);
  assert.equal(smoke.value, '1');
}

/** Click `#go` with real protocol-level mouse events, then type into `#q`. */
async function assertRealInput(target: BrowserTarget): Promise<void> {
  const point = await target.evaluate<{ x: number; y: number }>(
    `(() => {
       const box = document.getElementById('go').getBoundingClientRect();
       return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
     })()`,
  );
  assert.ok(point.x > 0 && point.y > 0, 'expected the button to have a layout box');
  await target.input({ type: 'mouse', action: 'move', x: point.x, y: point.y });
  await target.input({ type: 'mouse', action: 'down', x: point.x, y: point.y });
  await target.input({ type: 'mouse', action: 'up', x: point.x, y: point.y });
  assert.equal(await target.evaluate('document.body.dataset.clicked'), 'yes');

  await target.evaluate("document.getElementById('q').focus()");
  await target.sendCommand('Input.insertText', { text: 'smoke' });
  assert.equal(await target.evaluate("document.getElementById('q').value"), 'smoke');
}

async function collectNavigationEvents(target: BrowserTarget, url: string): Promise<string[]> {
  const methods: string[] = [];
  const off = target.onCdpEvent((event) => {
    if (event.method.startsWith('Page.') || event.method.startsWith('Network.')) methods.push(event.method);
  });
  try {
    await target.navigate(url);
    const deadline = Date.now() + 3_000;
    while (methods.length === 0 && Date.now() < deadline) await sleep(50);
  } finally {
    off();
  }
  return methods;
}

test('launch, drive and detach a real Chrome page', { skip: SKIP }, async (t) => {
  const fixture = await startFixture();
  try {
    const launchStarted = Date.now();
    const launched = await launchChrome({ headless: true, timeoutMs: 30_000 });
    t.diagnostic(`launch: ${Date.now() - launchStarted}ms`);

    let connection: CdpConnection | undefined;
    let target: BrowserTarget | undefined;
    try {
      // 1. The launcher found a port, a loopback WebSocket and its own profile.
      assertLaunchShape(launched);
      const browser = await reportChromeVersion(launched.port, (message) => t.diagnostic(message));
      assert.match(browser, /Chrome\/\d+\./);

      // 2. Connect and open a page session.
      connection = await connect(launched.browserWs);
      target = await createPageTarget(connection, 'about:blank');
      assert.equal(target.kind, 'chrome-cdp');
      assert.equal(target.isAttached?.(), true);

      // 3. Navigate to the local fixture.
      const navigateStarted = Date.now();
      await assertLoadedPage(target, fixture.url);
      t.diagnostic(`first navigation: ${Date.now() - navigateStarted}ms`);

      // 4-5. Capture the page and read the response cookie.
      await assertScreenshot(target);
      await assertSmokeCookie(target);

      // 6. Real mouse and text input reach the page.
      await assertRealInput(target);

      // 7. Protocol events are scoped to this session.
      const events = await collectNavigationEvents(target, fixture.url);
      assert.ok(events.length > 0, 'expected at least one Page.* or Network.* event for this session');
      t.diagnostic(`events on second navigation: ${events.slice(0, 4).join(', ')}`);

      // 8. close() detaches the session; it does not close the browser.
      await target.close();
      assert.equal(target.isAttached?.(), false);
      const reopened = await createPageTarget(connection, 'about:blank');
      assert.equal(reopened.isAttached?.(), true);
      await reopened.close();
    } finally {
      await closeQuietly(() => target?.close());
      await closeQuietly(() => connection?.close());
      await launched.close();
    }

    // 9. The launcher removes the profile it created.
    assert.equal(existsSync(launched.userDataDir), false, 'expected the profile directory to be removed');
  } finally {
    await fixture.close();
  }
});

test('attach to a real Chrome page under readOnly', { skip: SKIP }, async (t) => {
  const launchStarted = Date.now();
  const launched = await launchChrome({ headless: true, timeoutMs: 30_000 });
  t.diagnostic(`launch: ${Date.now() - launchStarted}ms`);

  let attached: AttachedChrome | undefined;
  let target: BrowserTarget | undefined;
  try {
    await reportChromeVersion(launched.port, (message) => t.diagnostic(message));

    // 1. Discover the running browser and attach to a page by URL.
    const discovery = await discoverChrome(launched.port);
    const page = discovery.pages.find((candidate) => candidate.type === 'page');
    assert.ok(page, `expected a page target, got ${discovery.pages.map((entry) => entry.type).join(', ')}`);

    attached = await attachToChrome({
      port: launched.port,
      targetUrl: page.url,
      policy: { readOnly: true },
    });
    target = attached.target;

    // The attach result exposes a governed browser sender, not the raw socket.
    assert.equal('connection' in attached, false);
    const targets = await attached.send<{ targetInfos: unknown[] }>('Target.getTargets');
    assert.ok(Array.isArray(targets.targetInfos), 'expected the governed sender to reach the browser');

    // 2. Reading works; synthetic input is refused by the policy.
    assert.equal(await target.evaluate('1+1'), 2);
    await assert.rejects(
      target.input({ type: 'mouse', action: 'move', x: 1, y: 1 }),
      (error: unknown) => error instanceof Error && error.message.startsWith('CDP policy refused'),
    );

    // 3. A read-only attach still refuses to pick an arbitrary page.
    await assert.rejects(
      attachToChrome({ port: launched.port, policy: { readOnly: true } }),
      /no page target selected/,
    );
  } finally {
    await closeQuietly(() => target?.close());
    await closeQuietly(() => attached?.close());
    await launched.close();
  }

  assert.equal(existsSync(launched.userDataDir), false, 'expected the profile directory to be removed');
});
