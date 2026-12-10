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

Attach to a browser that is already running with `--remote-debugging-port`:

```ts
import { attachToChrome } from '@hyperbolictonic/hypagon-chrome';

const { connection, target } = await attachToChrome({ port: 9222 });
```

Discovery only accepts loopback hosts. `launchChrome` is visible by default;
pass `headless: true` for headless. `--remote-allow-origins=*` is opt-in via
`allowRemoteOrigins` because it is a local-development affordance, not a
production default.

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
permission changes. `readOnly` also refuses input, navigation, tab creation and
activation; `allowRuntimeEnable` defaults to false. Refusals throw an error whose
message starts with `CDP policy refused`. Audit lines never include params, and
`Network.*` events are redacted for `Authorization`, `Cookie`, `Set-Cookie` and
`postData` before listeners see them.

`BrowserTarget` is the switch seam: the Electron host uses `ElectronTarget`, a
headless host uses this package, and the SDK above them does not change.
