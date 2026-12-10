/**
 * The tool engine: one primitives facade whose backend is chosen by environment.
 *
 * Electron stays the default and keeps owning the shell/HUD. `HYPAGON_ENGINE=chrome`
 * swaps only the primitives backend for a real Chrome. The Chrome path starts
 * lazily on the first `primitives()` call, and a start failure propagates: there
 * is no silent fallback to Electron, because a fallback would hide which browser
 * the agent is actually driving.
 */
import type { Primitives } from '@hyperbolictonic/hypagon-browser';
import {
  createChromeEngine,
  readChromeEngineConfig,
  type ChromeEngine,
  type ChromeEngineConfig,
  type ChromeEngineHooks,
} from './chrome-engine.js';

/** When to use: the bridge and any surface that must follow the selected engine. */
export interface ToolEngine {
  /** The backend selected by `HYPAGON_ENGINE` when the app started. */
  kind(): 'electron' | 'chrome';
  /** The primitives for this request; starts Chrome on the first Chrome call. */
  primitives(): Promise<Primitives>;
  /** Idempotent teardown; a no-op for the Electron backend. */
  close(): Promise<void>;
}

/** When to use: constructing the tool engine — the Electron primitives plus the Chrome seams. */
export interface ToolEngineDeps {
  hooks: ChromeEngineHooks;
  /** The existing chassis `Primitives`; Electron must stay the default. */
  electronPrimitives: () => Primitives;
  /** Read once at construction; tests pass an explicit environment. */
  env?: NodeJS.ProcessEnv;
  /** Test seam: build a fake engine instead of a real Chrome lifecycle. */
  createChrome?: (config: ChromeEngineConfig, hooks: ChromeEngineHooks) => ChromeEngine;
}

/** When to use: the chassis constructor — one engine, one backend, no fallback. */
export function createToolEngine(deps: ToolEngineDeps): ToolEngine {
  const config = readChromeEngineConfig(deps.env);
  if (!config.enabled) {
    return {
      kind: () => 'electron',
      primitives: () => Promise.resolve(deps.electronPrimitives()),
      close: () => Promise.resolve(),
    };
  }

  const buildChrome = deps.createChrome ?? ((cfg, hooks) => createChromeEngine({ config: cfg, hooks }));
  let chrome: ChromeEngine | null = null;

  const engineFor = (): ChromeEngine => {
    chrome ??= buildChrome(config, deps.hooks);
    return chrome;
  };

  return {
    kind: () => 'chrome',
    async primitives() {
      try {
        return await engineFor().start();
      } catch (error) {
        deps.hooks.log(
          'warn',
          `Chrome engine failed to start; primitives are unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
        throw error;
      }
    },
    async close() {
      await chrome?.close();
    },
  };
}
