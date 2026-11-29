# @hyperbolictonic/hypagon-agent

The portable agent layer for the Hypagon browser SDK: the JEV (Just-Enough-View)
read funnel, its depth store, the sensitive-gate policy and the decision
question helpers.

```sh
npm install @hyperbolictonic/hypagon-agent
```

The package is host-agnostic. It imports no Electron and opens no window; the
host supplies page info, harvesting and the model. The page-read types are the
browser package's public contracts.

## JEV

- `JevEngine` folds a page's Markdown into sections, renders a bounded index,
  reads one section and searches the page.
- `decideFunnel` decides whether an unscoped read is allowed, and `FunnelBreaker`
  releases a page refused twice in 60s so an agent cannot dead-loop.
- `JevPolicyGate` is the enforce switch; `JevFunnel` is the precheck + guard;
  `JevDepthStore` is index/read/search over the engine; `JevController` composes
  them and exposes the `guardPageRead` / `precheckPageRead` hooks the browser
  host expects.

## Decide

- `detectSensitiveGate(text, { url })` stops the agent before age/captcha walls.
- `summarizeQuestions` renders a decision request's options for the guard.

## Drive

`driveTask(primitives, options, decide)` runs observe → decide → act. The host
supplies the guarded decision call; the loop stops on done, blocked, a gate,
exhausted candidates, a failed action, a missing typed value or the step cap.

## Status

`0.1.0`, published on npm. Extracted from the Hypagon Gateway app. The app keeps its model client and decision
guard, and supplies `decideGuarded` to `driveTask` through a shim; the JEV controller and the drive
loop are portable.

The publishable build is `dist` + `.d.ts`; run `npm run build:sdk` from the repository root when
building from source.

For a complete host guide, including the JEV wiring and the `driveTask` decision port, see
[`docs/SDK.md`](../../docs/SDK.md).

## Scripts

```sh
npm run typecheck:agent
npm run test:sdk
```
