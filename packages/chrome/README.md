# @hyperbolictonic/hypagon-chrome

The raw Chrome DevTools Protocol adapter for the Hypagon browser SDK.

`createChromeTarget` implements `BrowserTarget` over one flattened CDP page
session. It speaks CDP directly, so there is no Playwright or Puppeteer
dependency, and `capabilities` reports `FULL_CAPABILITIES`.

```sh
npm install @hyperbolictonic/hypagon-chrome
```

## Launch or attach

Launch a throwaway browser and create a page target:

```ts
import { connect, createPageTarget, launchChrome } from '@hyperbolictonic/hypagon-chrome';

const chrome = await launchChrome({ headless: true });
const connection = await connect(chrome.browserWs);
const target = await createPageTarget(connection, 'https://example.test/');

await target.navigate('https://example.test/');
const shot = await target.screenshot({ fullPage: true });

await target.close();       // detaches the page session
connection.close();         // closes the browser connection
await chrome.close();       // kills the process and removes the profile
```

Attach to a browser that is already running with `--remote-debugging-port`. Picking a
page is explicit, so a default attach cannot land on an arbitrary user tab:

```ts
import { attachToChrome } from '@hyperbolictonic/hypagon-chrome';

const { target, send, close } = await attachToChrome({
  port: 9222,
  targetUrl: 'https://example.test/',
});

await send('Target.getTargets'); // browser-scoped, still governed by the policy
await close();                    // closes the connection behind the target

// Or pick by target id:
await attachToChrome({ port: 9222, pageId: 'page-target-id' });

// Or opt in to the first page:
await attachToChrome({ port: 9222, allowFirstPage: true });
```

Discovery only accepts loopback hosts and re-checks every discovered WebSocket
before connecting; HTTP redirects are refused. The attach result exposes a
governed `send` and a `close`, never the raw socket, so browser-scoped calls
still pass the policy. `launchChrome` is visible by
default; pass `headless: true` for headless. A caller-supplied `userDataDir` is
never deleted — only a profile the launcher created is removed on close.
`--remote-allow-origins=*` is opt-in via `allowRemoteOrigins` because it is a
local-development affordance, not a production default.

## Policy hooks

Every `sendCommand` — including the ones the target uses internally — can pass
through a `CdpPolicy`:

```ts
const target = await createPageTarget(connection, 'https://example.test/', {
  policy: {
    readOnly: true,
    allowedOrigins: ['https://example.test', '*.example.test'],
    allowRuntimeEnable: true,
    audit: (line) => console.log(line.method, line.decision, line.durationMs),
  },
});
```

The default block list refuses credential and site-data clearing, browser
close, target close, certificate bypass, download-behavior changes and
permission changes. `readOnly` refuses the whole `Input.` namespace plus
navigation, tab creation and activation; attaching is allowed because observing
an open page requires a session. `allowRuntimeEnable` defaults to false, so the
constructors only enable Runtime when it is explicitly true.
Refusals throw an error whose message starts with `CDP policy refused`. Audit
lines never include params, and any URL in a reason has userinfo and the query
stripped. `Network.*` events are redacted for `Authorization`, `Cookie`,
`Set-Cookie`, `headersText` and `postData` before listeners see them.

`allowedOrigins` constrains navigation entry points (`Page.navigate`,
`Target.createTarget`, attach). It is a navigation guard, not a sandbox:
`evaluate` can navigate the page directly. Host-only rules match any scheme and
port; `*.example.org` requires a real subdomain; `https://*.example.org` carries
the scheme; `https://*.example.org:8443` carries the port too.

`BrowserTarget` is the switch seam: the Electron host uses `ElectronTarget`, a
headless host uses this package, and the SDK above them does not change.
