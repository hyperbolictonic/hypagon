# @hyperbolictonic/hypagon-stealth

Humanised movement for the Hypagon browser SDK.

This package is the stealth profile that sits on top of
`@hyperbolictonic/hypagon-browser`: pointer and keyboard pacing, chaos kinematics,
the host fingerprint, human-activity detection, the consent shield and sealed
(closed shadow root) targets.

The package is Electron-free. A host supplies a `BrowserTarget`; the driver sends
CDP input through `sendCommand`.

```sh
npm install @hyperbolictonic/hypagon-stealth
```

## Movement

`generateChaosTrajectory(start, target, options)` returns the pointer path the
driver replays: one point with a delay, velocity, acceleration, curvature and a
corrective flag. It models the parts of a hand that make a path look human:

- Ornstein-Uhlenbeck pink-noise tremor;
- asymmetric log-normal acceleration and braking (minimum-jerk);
- the two-thirds power law coupling speed to curvature;
- ballistic overshoot and saccadic micro-corrections;
- a Duffing-attractor perturbation.

`generateOrganicTrajectory` is the stable alias used by the driver.

## Driver

`HumanizedInput` takes a `BrowserTarget` for every action. Optional host ports
supply what only a host knows:

- `NativeInputPort` — `sendInputEvent`-style fallbacks (`mouseMove`, `mouseButton`,
  `wheel`, `key`, `focus`, `paste`) used when CDP is unavailable;
- `ClipboardPort` — the trusted paste;
- `InputMetrics` — the host's counters (`cdp.input`, `action.click/type/scroll`).

The app adapter in `src/main/telemetry/input-simulator.ts` keeps its
`WebContents`-shaped API and supplies the Electron ports, so app call sites did not
change.

## One-call product host

`createHumanizedBrowserTools({ target })` builds the complete host: browser marks,
frames, harvest and network, plus this package's pointer/keyboard driver and sealed
discovery.

```ts
import { createHumanizedBrowserTools } from '@hyperbolictonic/hypagon-stealth';

const { primitives, host, input } = createHumanizedBrowserTools({ target });
const page = await primitives.observe({ as: 'markdown' });
await primitives.act({ markId: 3, action: 'click' });
```

`input` is exposed so a host can set the human-takeover gate and synthetic marker.
The sealed policy and pacing profile are optional options.

For a complete host guide, including the profile, metrics and sealed options, see
[`docs/SDK.md`](../../docs/SDK.md).

## Status

`0.1.0`, published on npm. M2 is complete here: movement, key tables, ghost cursor,
human-activity detection, profile pacing, the pointer/keyboard driver, the host
fingerprint, the consent-wall breaker and sealed (closed shadow root) discovery
(scan, measure, cache/rate limit, tokens). The app keeps its `WebContents` adapters
and supplies the Shadow Walk settings and metrics counters.

The publishable build is `dist` + `.d.ts`; run `npm run build:sdk` from the repository root when
building from source.

## Scripts

```sh
npm run typecheck:stealth
npm run test:sdk
```
