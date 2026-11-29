# Using the Hypagon SDK in another product

**Status:** implementation guide · **Packages:** `0.1.0`, private · **Publishing:** deferred until the
packaging pass is verified.

Hypagon Gateway is the first host of a portable browser SDK. The core packages do not open a window,
and only `hypagon-electron` imports Electron (types only). A host supplies one page driver,
`BrowserTarget`; the SDK supplies the page model, the humanised input, the research loop, the agent
helpers and the optional memory.

This guide is for another app that wants the same capabilities. It covers the seam, two host
examples, each package's public surface, lifecycle rules, and what is not ready yet.

---

## 1. What the SDK is, and what it is not

It **is**:

- a `BrowserTarget` port plus primitives (`observe`, `act`, `wait`, `find`, `extract`, page state,
  network capture);
- Set-of-Marks, composed-DOM harvesting, frames (including OOPIFs), and network/HAR capture;
- humanised pointer and keyboard input, chaos kinematics, sealed shadow-root discovery and the
  consent shield;
- search, crawl, research escalation and citation anchors;
- JEV page compaction, the sensitive gate and the `drive` loop;
- optional LanceDB memory (history, bookmarks, script vault).

It is **not**:

- a browser engine, a Chromium download, or a Playwright replacement;
- an agent framework with its own model client;
- an MCP server package (see [§14](#14-mcp-and-why-there-is-no-hypagon-mcp-package));
- a turnkey cloud service. It runs in your process, on your machine.

The host owns the view, the session, the model and the policy. The SDK owns the page logic.

---

## 2. Package map

| Package | What it gives you | Runtime shape |
| --- | --- | --- |
| `@hyperbolictonic/hypagon-browser` | `BrowserTarget`, `Primitives`, marks, harvesting, frames, network | pure JS (Readability, Turndown, jsdom) |
| `@hyperbolictonic/hypagon-electron` | `ElectronTarget` over a `WebContents` | optional peer `electron` |
| `@hyperbolictonic/hypagon-stealth` | humanised input, profile pacing, sealed targets, consent shield | pure; sends CDP through the target |
| `@hyperbolictonic/hypagon-research` | `SearchHub`, `Crawler`, `Researcher`, citation anchors | ports for pages and fetch; `hypagon-scrap` for anchors |
| `@hyperbolictonic/hypagon-agent` | JEV, sensitive gate, decision helpers, `driveTask` | pure; ports for harvest and decide |
| `@hyperbolictonic/hypagon-memory` | `CortexDB`, history/bookmarks/scripts, hash-128 embeddings | native `@lancedb/lancedb` |

Install only what the host can run. A headless host can skip `hypagon-electron`; a host without local
memory can skip `hypagon-memory` and its native dependency. `hypagon-research` brings
`hypagon-scrap` (a libxml2 binding) for citation matching, so it is not a zero-native install either.

**Import order:** `browser` is the base. `stealth`, `research` and `agent` sit on it. `electron` and
`memory` are adapters/storage and are optional.

---

## 3. Install and import status

The packages are **private `0.1.0`**. The source is the working tree; the publishable form is a
`dist` folder with `.js` and `.d.ts` files.

1. **In this repository** (the app and the SDK tests): source imports with explicit `.ts` extensions,
   run by Node's type stripping (`node --test`, Node 22.18+). The app has re-export shims under
   `src/main/*`, a Vite alias for the package names, and a small Node loader for the source tests.
2. **Build locally:** `npm run build:sdk` emits `packages/<name>/dist` with declarations.
   `npm run pack:sdk` builds all six and checks the real `npm pack --dry-run` file list.
3. **In another repository, after a publish:** normal package imports, for example
   `import { Primitives } from '@hyperbolictonic/hypagon-browser'`.

The cross-package runtime imports are package specifiers in the built output, not relative paths
into another package's `src`. The build rewrites them, so a consumer can install `hypagon-stealth`
and get `hypagon-browser` as a declared dependency.

Do not copy the repository's relative `.ts` imports into a consumer. The package specifiers in this
guide are the intended published surface.

> The tarballs have passed `npm pack`, `publint` and a clean consumer install. They are still private
> and not on npm; publishing is the remaining step, and `"private": true` must be removed first.

---

## 4. The seam: `BrowserTarget`

Everything the SDK does with a page goes through one interface. Implement it once per view.

```ts
export interface BrowserTarget {
  readonly id: string;
  readonly kind: 'electron' | 'chrome-cdp' | 'playwright';

  navigate(url: string): Promise<void>;
  evaluate<T = unknown>(script: string, options?: { userGesture?: boolean }): Promise<T>;
  screenshot(options?: { fullPage?: boolean }): Promise<{
    png: Uint8Array;
    width: number;
    height: number;
  }>;

  input(event: BrowserInputEvent): Promise<void>;
  sendCommand<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<T>;
  onCdpEvent(listener: (event: { method: string; params: Record<string, unknown>; sessionId?: string }) => void): () => void;

  ensureAttached?(): void;
  isAttached?(): boolean;
  onDetach?(listener: () => void): () => void;

  cookies(): Promise<BrowserCookie[]>;
  url(): string;
  close(): Promise<void>;
}
```

Design rules that matter in practice:

- **`sendCommand` is not optional.** Marks, frames, network and the humanised driver use CDP. An
  adapter that only wraps `evaluate` will fail at the first mark or click.
- **`onCdpEvent` must return an unsubscribe function.** Network capture and frame tracking rely on
  clean detach.
- **`ensureAttached` is idempotent.** The default host calls it when network capture attaches. If you
  disable network capture, call it yourself before CDP input.
- **`close()` releases adapter resources, not the host's view.** The host still owns the window,
  tab or browser context.
- **`id` must be stable for the life of the view.** Marks and frame ids are keyed by it.

`BrowserTarget` is exported from `@hyperbolictonic/hypagon-browser`.

---

## 5. Host example: Electron `WebContentsView`

`hypagon-electron` supplies the adapter. The app keeps the window, the view and the session.

```ts
import { app, BaseWindow, WebContentsView } from 'electron';
import { ElectronTarget } from '@hyperbolictonic/hypagon-electron';
import { createHumanizedBrowserTools } from '@hyperbolictonic/hypagon-stealth';

app.whenReady().then(async () => {
  const window = new BaseWindow({ width: 1280, height: 900 });
  const view = new WebContentsView({
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  window.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 1280, height: 900 });

  const target = new ElectronTarget(view.webContents, { id: 'main' });
  target.ensureAttached();

  const { primitives, host, input } = createHumanizedBrowserTools({ target });

  await target.navigate('https://example.com/');
  await primitives.waitFor([{ type: 'selector', selector: 'body' }], { timeoutMs: 10_000 });

  const page = await primitives.observe({ as: 'markdown' });
  console.log(page.text.slice(0, 400));

  const found = await primitives.find({ contains: 'More information' });
  if (found.count > 0) {
    await primitives.act({ markId: found.marks[0].id, action: 'click' });
  }

  // The human-takeover gate is host policy: while it returns true, synthetic input is refused.
  input.setHumanGate(() => false);

  window.on('closed', async () => {
    await target.close();
  });
});
```

Notes:

- **One target per `WebContents`.** The app caches targets in
  `src/main/browser/electron-targets.ts`; constructing a new adapter per call breaks frame marks
  because marks are registered against the adapter identity. The live run caught exactly this
  (`STALE_REF` on frame marks) before the cache was shared.
- **The debugger is shared.** If the host attaches `webContents.debugger` elsewhere, `ElectronTarget`
  reuses it. If the host detaches, the adapter learns through `onDetach` and network capture stops
  cleanly.
- **A destroyed view is not an error.** Check `isDestroyed()` in host code before reusing a target.
- **`backgroundThrottling: false`** is a host choice, not an SDK requirement, but long harvests and
  lazy lists behave better with it.

### Without the stealth package

If the host already has its own input driver, use the browser package directly:

```ts
import { createBrowserTools } from '@hyperbolictonic/hypagon-browser';

const { primitives, host } = createBrowserTools({
  target,
  input: myInputPort,   // optional; observe/find/read/wait work without it
  network: false,       // false disables capture; omit to capture
});
```

Without an `input` port, click/type/press report `NOT_SUPPORTED`. Reads still work.

---

## 6. Host example: any CDP or Playwright driver

A non-Electron host implements the same port. The example below keeps the transport explicit so the
mapping to a real driver is obvious.

```ts
import type {
  BrowserCookie,
  BrowserInputEvent,
  BrowserScreenshot,
  BrowserTarget,
  CdpEventListener,
} from '@hyperbolictonic/hypagon-browser';
import { createHumanizedBrowserTools } from '@hyperbolictonic/hypagon-stealth';

interface CdpConnection {
  send<T>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>;
  subscribe(listener: (event: { method: string; params: Record<string, unknown>; sessionId?: string }) => void): () => void;
}

interface PageDriver {
  goto(url: string): Promise<void>;
  evaluate<T>(script: string, userGesture?: boolean): Promise<T>;
  screenshot(fullPage: boolean): Promise<{ png: Uint8Array; width: number; height: number }>;
  input(event: BrowserInputEvent): Promise<void>;
  cookies(): Promise<BrowserCookie[]>;
  url(): string;
  close(): Promise<void>;
}

class CdpTarget implements BrowserTarget {
  readonly kind = 'chrome-cdp' as const;

  constructor(
    readonly id: string,
    private readonly cdp: CdpConnection,
    private readonly page: PageDriver,
  ) {}

  navigate(url: string) { return this.page.goto(url); }
  evaluate<T>(script: string, options?: { userGesture?: boolean }) {
    return this.page.evaluate<T>(script, options?.userGesture);
  }
  screenshot(options?: { fullPage?: boolean }) { return this.page.screenshot(options?.fullPage === true); }
  input(event: BrowserInputEvent) { return this.page.input(event); }
  sendCommand<T>(method: string, params?: Record<string, unknown>, sessionId?: string) {
    return this.cdp.send<T>(method, params, sessionId);
  }
  onCdpEvent(listener: CdpEventListener) { return this.cdp.subscribe(listener); }
  cookies() { return this.page.cookies(); }
  url() { return this.page.url(); }
  close() { return this.page.close(); }
}

const target = new CdpTarget('chrome-1', connection, page);
target.ensureAttached?.();

const { primitives, input } = createHumanizedBrowserTools({ target });
const pageText = await primitives.observe({ as: 'text' });
```

What each branch needs:

- **Chrome/CDP:** enable `Page`, `Runtime`, `Network`, `Accessibility` and input domains as needed.
  Forward `Runtime.executionContextCreated`/`destroyed` and `Page.frameAttached`/`detached` events
  through `onCdpEvent`; frames and OOPIF marks depend on them.
- **Playwright:** back `evaluate`, `input`, `screenshot` and `cookies` with the page; back
  `sendCommand` with a CDP session (`page.context().newCDPSession(page)` in Playwright). Keep one
  session per page and one `BrowserTarget` per page.
- **Remote CDP:** keep the connection authenticated and bound to loopback or an encrypted tunnel.
  The SDK does not add transport security.

`kind` is informational, but use the honest value: logs and diagnostics group by it.

---

## 7. One-call hosts and options

| Factory | Package | Adds |
| --- | --- | --- |
| `createBrowserHost({ target })` | browser | marks, harvest, frames, network; no input unless supplied |
| `createBrowserTools({ target })` | browser | the same host plus a `Primitives` facade |
| `createHumanizedBrowserHost({ target })` | stealth | browser host plus humanised input and sealed discovery |
| `createHumanizedBrowserTools({ target })` | stealth | the same plus `{ host, primitives, input }` |

Common options:

| Option | Meaning |
| --- | --- |
| `target` | required `BrowserTarget` |
| `input` | a `BrowserInputPort`; required for click/type/press in the browser package |
| `network` | `false` disables capture; omit to create and attach one |
| `log` | `(level, message) => void`; defaults to silent |
| `appIdentity` | host/app name used by page-side helpers |
| `windowFocused` | optional focus probe |
| `detectSensitiveGate` | optional age/captcha policy hook |
| `guardPageRead` / `precheckPageRead` | optional JEV hard funnel |
| `findSealed` / `resolveSealedToken` | optional sealed discovery; the stealth host supplies both |
| `recordTransition` | optional audit hook |

The stealth host adds `profile`, `sealed`, `reporter`, `native`, `clipboard` and `metrics`.
`createHumanizedBrowserTools` returns the `HumanizedInput` instance so the host can set the takeover
gate and synthetic marker.

---

## 8. Primitives at a glance

```ts
const page = await primitives.observe({ as: 'markdown' });
const som = await primitives.observe({ as: 'som' });

const menu = await primitives.find({ contains: 'Settings' });
await primitives.act({ markId: menu.marks[0].id, action: 'click' });
await primitives.act({ selector: '#email', action: 'type', text: 'a@b.test' });
await primitives.act({ x: 420, y: 310, action: 'click' });

await primitives.waitFor([{ type: 'stable', target: 'text', holdMs: 250 }], { timeoutMs: 5000 });
await primitives.expect([{ type: 'text', contains: 'Saved' }]);

const rows = await primitives.extract({ kind: 'list' });
const state = await primitives.pageState();
const delta = await primitives.diff(state.revision);
```

Rules:

- Refs are mark ids. Resolve a fresh ref after a navigation or a large DOM change; a stale ref raises
  `STALE_REF`.
- `act` accepts a mark id, a CSS selector, or coordinates. One action tool, three address modes.
- `waitFor` is the readiness gate. Prefer it over sleeps.
- `observe({ as: 'markdown', budget: 0 })` returns the whole construct; the default is paged.
- `observe({ as: 'som' })` injects badges; call `act` with those ids.
- Frame marks use ids from 100 upward. Keep the same target so they resolve.

Error codes: `STALE_REF`, `TIMEOUT`, `NO_TARGET`, `BAD_REQUEST`, `NOT_SUPPORTED`, `JEV_REQUIRED`.
They are `PrimitiveError` instances with a `code` and optional details.

---

## 9. Stealth: humanised input and sealed targets

```ts
import { HumanizedInput } from '@hyperbolictonic/hypagon-stealth';

const input = new HumanizedInput({
  profile: { typingWpm: 68 },
  metrics: {
    cdpInput: () => counters.cdpInput++,
    click: () => counters.clicks++,
  },
});

await input.pointer.clickAt(target, { x: 320, y: 240 });
await input.keyboard.typeText(target, 'hello');
await input.scrollPage(target, 600);
```

Host ports:

- `NativeInputPort` is the fallback when CDP is unavailable (Electron `sendInputEvent`).
- `ClipboardPort` supplies a trusted paste.
- `InputMetrics` keeps host counters honest.
- `InputTelemetryReporter` streams pointer/key events for a HUD.

The driver sends CDP input through the target. If you disable network capture, call
`target.ensureAttached()` first.

Sealed (closed shadow root) discovery is part of the same package:

- `findSealedControls(target, options, settings)` scans and measures;
- `resolveSealedToken(target, token)` re-resolves a token before acting;
- `SealedScanGate` enforces the rate limit and returns `SealedRateLimitError`.

The stealth host wires both into `createHumanizedBrowserTools`; the app keeps the Shadow Walk
settings that decide whether each surface is allowed.

---

## 10. Research: search, crawl, research, citations

Research is a set of ports. The host decides how a page is loaded and rendered.

```ts
import { SearchHub, Crawler, Researcher } from '@hyperbolictonic/hypagon-research';

const hub = new SearchHub({
  load: (url, script) => detachedView.load(url, script),
});

const outcome = await hub.search('browser automation research', {
  engines: ['duckduckgo', 'brave', 'google'],
});

const crawler = new Crawler({
  renderPage: (url) => detachedView.read(url),
  fetchStatic: (url) => staticFetcher.fetch(url),
  indexPage: (url, title, markdown) => db.history.indexPage(url, title, markdown),
});

const crawl = await crawler.crawl({
  startUrl: outcome.results[0].url,
  maxDepth: 2,
  maxPages: 8,
  sameOrigin: true,
});

const researcher = new Researcher({
  search: (query, opts) => hub.search(query, opts),
  crawl: (opts) => crawler.crawl(opts),
  events: (event) => console.log(event.type),
});

const research = await researcher.research({ query: 'browser automation research', maxSources: 5 });
```

Ports and defaults:

- `SearchHubDeps.load` renders a SERP and runs the extractor. Each attempt is reported, so a
  challenge falls through to the next engine.
- `CrawlerDeps` supplies `renderPage`, optional `fetchStatic`, optional `tryLlm`, optional
  `indexPage`, optional `beforePage`, and a log. It walks same-origin links breadth-first with depth
  and page caps.
- `ResearcherDeps` supplies `search`, `crawl`, an optional log and an optional event sink. It
  escalates search -> crawl -> hand-off and emits `ResearchEvent`s.
- Anchors: `AnchorStore` persists fingerprints at a host-supplied file. `CitationAnchors` revalidates
  them through a narrow `fetch(url) -> { html }` port. `relocateCitation` and `anchorHighlights` do
  the matching.

The package never opens a window. A detached `WebContentsView`, a headless Chrome tab, or `fetch` can
all be the renderer.

---

## 11. Agent: JEV, sensitive gate, drive

### JEV

```ts
import { JevController, JevEngine } from '@hyperbolictonic/hypagon-agent';

const engine = new JevEngine();
const session = engine.build(markdown, url, title);
const index = engine.renderIndex(session);
const section = engine.readSection(session.order[0]);
const hits = engine.search('invoice total');

let lastTitle = ''; // update from each harvest or observe result
const jev = new JevController({
  policy: () => ({ available: true, enforce: false }),
  pageInfo: () => ({ url: target.url(), title: lastTitle }),
  evaluate: (script) => target.evaluate(script),
  harvest: () => host.harvest({}),
});
```

- `JevEngine` folds Markdown into sections, renders a bounded index, reads one section and searches.
- `JevController` adds the policy switch, the pre-harvest estimate, the authoritative guard and the
  loop breaker. `guardPageRead` and `precheckPageRead` are the two hooks the browser host accepts.
- `decideFunnel` and `FunnelBreaker` are exported separately if the host wants its own wiring.

If you want JEV enforcement, wire the hooks with a late-bound controller:

```ts
let jev: JevController;
const tools = createHumanizedBrowserTools({
  target,
  guardPageRead: (input) => jev.guardPageRead(input),
  precheckPageRead: (input) => jev.precheckPageRead(input),
});
jev = new JevController({
  policy: () => ({ available: true, enforce: true }),
  pageInfo: () => ({ url: target.url(), title: lastTitle }),
  evaluate: (script) => target.evaluate(script),
  harvest: () => tools.host.harvest({}),
});
```

In `enforce` mode, an unscoped `observe(as: 'markdown' | 'text')` raises `JEV_REQUIRED`. Region,
budget, cursor, `full: true` and small pages still pass.

### Sensitive gate

`detectSensitiveGate(text, { url })` returns `null` or `{ kind, evidence, reason }`. It scans the
first 1,200 characters, ignores app pages, and deliberately does not treat the bare words "captcha"
or "robot" as a gate.

### Drive

```ts
import { driveTask } from '@hyperbolictonic/hypagon-agent';

const result = await driveTask(
  primitives,
  {
    goal: 'Sign in with the supplied account',
    values: { Email: 'a@b.test', Password: '...' },
    maxSteps: 8,
  },
  async (request) => decideGuarded(request), // your model client + guard
);

if (result.status === 'human_required') showHandOff(result.gate);
```

`driveTask` is plumbing, not policy. It never generates text: a typed value must be supplied, or it
stops with `needs_input`. It stops on `done`, `blocked`, a gate, exhausted candidates, a failed
action, a missing value or the step cap. The host supplies the guarded decision call; the SDK does
not ship a model client.

---

## 12. Memory: history, bookmarks, script vault

`hypagon-memory` is native and separate. The host passes the storage directory.

```ts
import path from 'node:path';
import { CortexDB } from '@hyperbolictonic/hypagon-memory';

const db = new CortexDB(path.join(app.getPath('userData'), 'cortex'));
await db.initialize();

await db.history.indexPage(url, title, markdown);
const recalled = await db.history.recall('quarterly revenue', { limit: 5 });

await db.bookmarks.add({
  url,
  title,
  notes: 'primary source',
  tags: ['research'],
});
const saved = await db.bookmarks.list({ query: 'revenue', limit: 10 });

await db.scripts.save({
  name: 'extract table rows',
  code: 'return [...document.querySelectorAll("tr")].map((row) => row.innerText)',
  description: 'Read the visible table',
  domain: 'example.com',
});

const scripts = await db.scripts.recall('extract table rows', 5);
```

Pieces:

- `chunkMarkdown` / `extractDomain` prepare page content.
- `embedText` / `generateEmbedding` use the deterministic `hash-128` provider; the provider registry
  is pluggable.
- `CortexConnection` owns the LanceDB database and tables.
- `CortexDB` exposes `history`, `bookmarks` and `scripts` over one connection.
- `scriptId` / `domainMatches` provide stable identity and host-boundary matching.

Embeddings are local. Do not point the storage directory at a network share if you need LanceDB's
locking to behave.

---

## 13. Lifecycle and ownership

A host checklist:

1. **Create one target per view/page.** Cache it for the life of the view. This is the frame-mark
   rule, not an optimisation.
2. **Attach before CDP input.** The default host attaches when network capture starts; call
   `target.ensureAttached()` if capture is disabled or if the host detached the debugger.
3. **Wait for the page.** Resolve navigation, then wait for a non-zero viewport and a stable read
   before observing.
4. **Reuse the target for marks, frames and input.** Do not construct a fresh adapter per call.
5. **Subscribe with the returned unsubscribe.** `onCdpEvent` and `onDetach` both return functions.
6. **Close the target when the view dies.** `close()` releases adapter resources; the host still
   destroys the view.
7. **Keep policy in the host.** Takeover gates, JEV enforcement, consent policy and HIL are host
   decisions. The SDK exposes hooks, not defaults.
8. **Do not share one `WebContents` across targets.** Identity collisions break mark resolution and
   network deduplication.

If a view is destroyed, stop using its target. A new view gets a new target and a fresh mark
registry.

---

## 14. MCP, and why there is no `hypagon-mcp` package

The browser product's MCP path is the app's hand-written bridge catalog plus its stdio/HTTP servers.
That catalog is application surface: it is shaped for the app's tool groups, settings and policy.

There is no planned `hypagon-mcp` SDK package because:

- another Electron/agent host can import the SDK directly;
- REST/API wrappers already use `anyapi-to-mcp`;
- a generated MCP catalog is a small host-side adapter, not a shared library.

If a real consumer needs a generated MCP surface over an HTTP facade, add it then. Do not add it
speculatively.

---

## 15. Testing a host without a browser

The primitives accept any object that satisfies `PrimitivesHost`; the host factories accept any
`BrowserTarget`. A fake target is enough for controller tests, and `createBrowserTools({ target,
network: false })` skips CDP attachment.

The SDK tests run under plain `node --test` with type stripping:

```sh
npm run typecheck:browser
npm run typecheck:electron
npm run typecheck:stealth
npm run typecheck:research
npm run typecheck:agent
npm run typecheck:memory
npm run test:sdk
```

For a consumer, mirror the shape:

```ts
const target = {
  id: 'test',
  kind: 'chrome-cdp',
  url: () => 'https://example.test/',
  evaluate: async (script: string) => fakePage(script),
  sendCommand: async () => ({}),
  onCdpEvent: () => () => undefined,
  cookies: async () => [],
  navigate: async () => {},
  input: async () => {},
  screenshot: async () => ({ png: new Uint8Array(), width: 0, height: 0 }),
  close: async () => {},
} satisfies BrowserTarget;
```

Add a live smoke test against your real adapter, not only the fake: marks, a click, a frame mark and
a harvested page. The app's live suites are the reference for coverage.

---

## 16. What is still moving

- **Packaging is implemented.** Each package builds to `dist` with `.d.ts`, has `main`/`types` and
  an `exports` map, and ships only `dist` + `README.md`. Cross-package imports are package
  specifiers in the built output. `npm run pack:sdk` checks the real tarball contents.
- **Publishing is the remaining step.** All six packages are `private: true` and unpublished. Remove
  that flag at publish time, publish in dependency order (`browser` first), and rerun the consumer
  smoke test against the registry versions.
- **Versions:** all six packages are `0.1.0`. Treat the API as pre-1.0 until a consumer has used it
  through the published package names.
- **Electron research surfaces:** detached view, hand-off, LLM surface and settings stay app-side.
  The portable research core is already in `hypagon-research`.
- **Model clients:** never part of the SDK. The decision model, LLM surface and embeddings provider
  are host ports so a consumer can bring its own.
- **`hypagon-mcp`:** not planned; see §14.

The app remains the reference host. Its adapters, re-export shims and live suites are the proof that
the packages work against a real Chromium, not just a fake target.
