# @hyperbolictonic/hypagon-browser

The portable browser layer of Hypagon Gateway. It turns any page driver into an
agent-usable page: observe, act, find, extract, wait, marks and harvesting.

The package does **not** bundle Chromium and does **not** import Electron. A host
implements one interface, `BrowserTarget`, and the primitives run against it.

```sh
npm install @hyperbolictonic/hypagon-browser
```

```ts
import type { BrowserTarget } from '@hyperbolictonic/hypagon-browser';

const target: BrowserTarget = myHost.createTarget(); // Electron, CDP, Playwright, ...
```

## The port

`BrowserTarget` is deliberately small:

| Member | Purpose |
| --- | --- |
| `id`, `kind` | stable identity for logs and marks |
| `navigate(url)` | go to a URL |
| `evaluate(script)` | run page code |
| `screenshot({ fullPage })` | PNG bytes and pixel size |
| `input(event)` | synthetic pointer/key events |
| `sendCommand(method, params, sessionId?)` | the CDP escape hatch |
| `onCdpEvent(listener)` | subscribe to CDP events; returns an unsubscribe function |
| `cookies()` | cookies the host would send |
| `url()` | the current URL |
| `close()` | release adapter resources; the host owns the view |

## The host contract

`PrimitivesHost` is what the `Primitives` facade asks its host for: evaluate,
harvest, marks, input, frames, sealed discovery, network traffic and page info.
The Electron app implements it in `src/main/chassis/interaction-stack.ts`; another
host implements the same interface.

## Using the facade

```ts
import { Primitives } from '@hyperbolictonic/hypagon-browser';

const tools = new Primitives(host);
const page = await tools.observe({ as: 'markdown' });
await tools.act({ markId: 3, action: 'click' });
const rows = await tools.extract({ kind: 'list' });
```

## One-call host

If you do not already have a `PrimitivesHost`, `createBrowserTools` wires the
package modules to one target:

```ts
import { createBrowserTools } from '@hyperbolictonic/hypagon-browser';

const { primitives, host } = createBrowserTools({
  target,                 // your BrowserTarget
  input,                  // optional: a humanised driver for click/type/press
  network: false,         // omit to capture traffic, false to skip
});

const page = await primitives.observe({ as: 'som' });
await primitives.find({ contains: 'Sign in' });
```

Without `input`, `observe`, `find`, `read`, `wait`, `state` and `extract` work;
click/type/press report `NOT_SUPPORTED`. `@hyperbolictonic/hypagon-stealth`
exports `createHumanizedBrowserTools`, which supplies the driver and sealed
discovery.

## What is in the package

Extracted from the app, with the app still importing through re-export shims:

- **primitives** — `observe`, `act`, `wait`, `find`, `read`, `state`, `net` and
  the `Primitives` facade.
- **targeting** — shadow-aware selectors, text anchors, control facts.
- **marks** — the Set-of-Marks injector, the overlay and the badge formatter.
- **harvesting** — composed-DOM serialisation and Readability/Turndown Markdown.
- **shadow-walk** — component signatures.

Still in the browser package: frame discovery, geometry and evaluation, and network capture.
Sealed (closed shadow root) discovery and the humanised input driver live in
`@hyperbolictonic/hypagon-stealth`, which builds on this package without making it depend on the
stealth profile.

For a complete host guide, including an Electron `WebContentsView` example and a CDP/Playwright
adapter, see [`docs/SDK.md`](../../docs/SDK.md).

## Status

`0.1.0`, published on npm. The package builds to `dist` with `.d.ts` declarations.

## Build

From the repository root:

```sh
npm run build:sdk   # all six packages -> packages/<name>/dist
npm run pack:sdk    # build, then verify the real npm pack file list
```

Cross-package imports are rewritten to package names in the built output, so a published
`hypagon-stealth` depends on `hypagon-browser` instead of reaching into its `src`.

## Scripts

```sh
npm run typecheck:browser
npm run test:sdk
```

The tests run under plain `node --test` with type stripping, so the package stays
loadable without a bundler.
