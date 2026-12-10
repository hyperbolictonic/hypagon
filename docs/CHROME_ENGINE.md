# Chrome engine

The agent-facing primitives (`observe`, `find`, `act`, `wait`, `diff`, page state)
can run on a real Chrome instead of the in-app Electron tab. Electron stays the
default and still owns the shell, HUD, deck, marks overlay and every other app
surface. The selection is environment-only in this slice; there is no settings
UI.

The seam is `BrowserTarget`. `createHumanizedBrowserTools` in
`packages/stealth/src/host.ts` already returns `{ host, primitives, input }` over
any target, so the Chrome path reuses that host and only changes the target and
the lifecycle. There is no second `PrimitivesHost`.

## Configuration

| Variable | Meaning |
| --- | --- |
| `HYPAGON_ENGINE` | `chrome` selects the Chrome backend. Absent or any other value keeps Electron. |
| `HYPAGON_CHROME_PORT` | Attach to a Chrome already listening on this DevTools port. Absent means launch a dedicated browser. |
| `HYPAGON_CHROME_PAGE_URL` | Exact page URL to attach to. When launching, it also wins over the start URL for page selection. |
| `HYPAGON_CHROME_START_URL` | The launch start page, passed as Chrome's positional URL argument. Defaults to `about:blank`. |
| `HYPAGON_CHROME_FIRST_PAGE` | `1` allows taking the first page, but only when `HYPAGON_CHROME_PAGE_URL` is unset. |
| `HYPAGON_CHROME_PROFILE` | Launch profile directory. Caller-owned: the engine never deletes it. |
| `HYPAGON_CHROME_HEADLESS` | `1` launches Chrome headless. |
| `HYPAGON_CHROME_ORIGINS` | Comma-separated CDP origin allow list (`example.com, *.example.org`). Empty means no origin restriction. |
| `HYPAGON_CHROME_ALLOW_INPUT` | `1` enables the humanised pointer/keyboard driver. |

### Read-only by default

Without `HYPAGON_CHROME_ALLOW_INPUT=1` the engine is read-only:

- the CDP policy refuses the `Input.*` namespace and mutating navigation
  (`Page.navigate`, `Page.reload`, tab creation/activation);
- the host is built without an input port, so `act` fails with `NOT_SUPPORTED`
  instead of silently doing nothing;
- `evaluate`, `observe`, `find`, `wait`, `diff` and page state still work.

This matches the read-only position for agent browsing: observing an existing
browser is safe, driving it is an explicit opt-in.

### Launch and read-only

A launched Chrome starts on `HYPAGON_CHROME_START_URL` because the start page is a
command-line argument, not a `Page.navigate`. The read-only policy still refuses
navigation, so this is the only way a read-only launch can leave `about:blank`.
On attach the engine selects that URL by exact match; with `about:blank` it takes
the first page instead.

### Attaching without an allow list

When `HYPAGON_CHROME_PORT` is set and `HYPAGON_CHROME_ORIGINS` is not, the engine
attaches to an existing profile with no origin restriction. That is a deliberate
environment opt-in, and the engine logs one `warn` line at start so it is visible
in the HUD log rather than silent.

## Lifecycle

- `createToolEngine` reads the environment once and returns
  `kind(): 'electron' | 'chrome'`, `primitives()` and `close()`.
- The Electron path returns the existing chassis `Primitives` immediately.
- The Chrome path starts on the first `primitives()` call. `start()` is
  idempotent; a start failure throws and is logged, with no silent fallback to
  Electron.
- `close()` is idempotent. It detaches the page session and closes the
  connection. When the engine launched Chrome, it also stops the process and
  removes the temporary profile. A caller-supplied `HYPAGON_CHROME_PROFILE` is
  never deleted.
- The app's `before-quit` barrier closes the engine after stopping the remote
  tunnel, so a launched Chrome does not outlive the app. The close is capped at
  10 seconds: if a launch or kill is still running, the engine logs a `warn` and
  the app quits without waiting further.

## What is engine-aware today

Only the primitive verbs in `src/main/http/primitives-routes.ts`:

`GET|POST /page-state`, `POST /diff`, `POST /wait-for`, `POST /expect`,
`POST /find`, `POST /act`.

Each resolves `chassis.toolEngine.primitives()` once per request.

## What is not engine-aware yet (Phase 3)

- marks, network, shadow-walk and screenshot routes;
- read/LLM, research and crawl surfaces;
- raw input and chaos/mouse routes (`/chaos/trajectory`, `/mouse/move`);
- the HUD, deck, tabs, tray and every Electron IPC surface.

Those still call `chassis.primitives`, `chassis.shadow`, `chassis.input` and the
Electron `webContents` directly.

## Tests

`npm run test:engine` runs the hermetic engine tests. Every browser seam is
injected, so no Chrome is started. The live engine test self-skips unless
`CHROME_SMOKE=1`. `npm run test:chrome:live` runs both that test and the raw
`packages/chrome` live suite against the real Chrome installed on the machine.

## BrowseTarget note

This slice does **not** add a `BrowseTarget` abstraction or a provider switch for
the REST `browse` family. It switches the primitives backend only. If the `browse`
route family is moved onto the engine later, that switch belongs with the route
scoping work, not here.
