/**
 * The Chrome engine: the agent-facing primitives on a real Chrome.
 *
 * The Electron chassis remains the default. This module is the alternative
 * lifecycle: it attaches to (or launches) Chrome through `packages/chrome`, then
 * builds the same `Primitives` facade with `createHumanizedBrowserTools` over the
 * Chrome `BrowserTarget`. Configuration is environment-only for this slice, so
 * the settings UI and the browser package stay untouched.
 *
 * Read-only is the default. `HYPAGON_CHROME_ALLOW_INPUT=1` is the only way to
 * reach `act`; observe/find/read/evaluate work either way.
 */
import {
  attachToChrome,
  launchChrome,
  type AttachChromeOptions,
  type AttachedChrome,
  type CdpPolicy,
  type ChromeLaunchOptions,
  type LaunchedChrome,
} from '@hyperbolictonic/hypagon-chrome';
import type {
  AppIdentity,
  GuardPageReadInput,
  GuardPageReadResult,
  PageReadRequest,
  PrecheckPageReadResult,
  Primitives,
  SensitiveGateDetection,
  TransitionRecord,
} from '@hyperbolictonic/hypagon-browser';
import {
  createHumanizedBrowserTools,
  type HumanizedBrowserHostOptions,
  type HumanizedBrowserTools,
} from '@hyperbolictonic/hypagon-stealth';

/** When to use: the parsed `HYPAGON_*` environment, before any browser work. */
export interface ChromeEngineConfig {
  /** True when `HYPAGON_ENGINE=chrome`; anything else keeps Electron. */
  enabled: boolean;
  /** Attach to an existing Chrome on this port; absent means launch one. */
  port?: number;
  /** Attach selection by exact page URL. */
  pageUrl?: string;
  /** The launch start page (positional Chrome argument); defaults to `about:blank`. */
  startUrl: string;
  /** Take the first page only when no URL was given and the opt-in is set. */
  allowFirstPage: boolean;
  /** A caller-owned launch profile; never deleted by the engine. */
  profile?: string;
  headless: boolean;
  /** The CDP origin allow list; undefined means no restriction. */
  origins?: string[];
  /** Defaults to true; only an explicit allow-input flag turns it off. */
  readOnly: boolean;
}

/** When to use: the app hooks a Chrome host must share with the Electron host. */
export interface ChromeEngineHooks {
  log: (level: 'info' | 'warn' | 'action', message: string) => void;
  guardPageRead: (input: GuardPageReadInput) => GuardPageReadResult;
  precheckPageRead: (input: PageReadRequest) => Promise<PrecheckPageReadResult>;
  recordTransition: (record: TransitionRecord) => void;
  detectSensitiveGate?: (text: string, opts: { url?: string }) => SensitiveGateDetection | null;
  appIdentity: AppIdentity;
  windowFocused: () => boolean;
}

/** When to use: constructing `createChromeEngine`; the last three fields are test seams. */
export interface ChromeEngineDeps {
  config: ChromeEngineConfig;
  hooks: ChromeEngineHooks;
  /** Replace `attachToChrome` in a test (no real Chrome). */
  attach?: (options: AttachChromeOptions) => Promise<AttachedChrome>;
  /** Replace `launchChrome` in a test (no real process). */
  launch?: (options: ChromeLaunchOptions) => Promise<LaunchedChrome>;
  /** Replace `createHumanizedBrowserTools` in a test (fake target). */
  createTools?: (options: HumanizedBrowserHostOptions) => HumanizedBrowserTools;
}

/** When to use: the tool engine and the lifecycle teardown — start once, close once. */
export interface ChromeEngine {
  /** Idempotent: the first call attaches/launches, later calls reuse the result. */
  start(): Promise<Primitives>;
  /** Idempotent: detach, then close the browser only when the engine launched it. */
  close(): Promise<void>;
}

const HEADLESS_FLAG = 'HYPAGON_CHROME_HEADLESS';
const PROFILE_VAR = 'HYPAGON_CHROME_PROFILE';
const ORIGINS_VAR = 'HYPAGON_CHROME_ORIGINS';
const ALLOW_INPUT_FLAG = 'HYPAGON_CHROME_ALLOW_INPUT';

function isEnabled(raw: string | undefined): boolean {
  return (raw ?? '').trim().toLowerCase() === 'chrome';
}

function readPort(raw: string | undefined): number | undefined {
  const value = Number((raw ?? '').trim());
  return Number.isInteger(value) && value > 0 && value <= 65_535 ? value : undefined;
}

function readText(raw: string | undefined): string | undefined {
  const value = (raw ?? '').trim();
  return value ? value : undefined;
}

function readOrigins(raw: string | undefined): string[] | undefined {
  const list = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

/** When to use: reading the engine environment once at startup (no settings UI yet). */
export function readChromeEngineConfig(env: NodeJS.ProcessEnv = process.env): ChromeEngineConfig {
  const pageUrl = readText(env.HYPAGON_CHROME_PAGE_URL);
  return {
    enabled: isEnabled(env.HYPAGON_ENGINE),
    port: readPort(env.HYPAGON_CHROME_PORT),
    pageUrl,
    startUrl: readText(env.HYPAGON_CHROME_START_URL) ?? 'about:blank',
    allowFirstPage: !pageUrl && (env.HYPAGON_CHROME_FIRST_PAGE ?? '').trim() === '1',
    profile: readText(env[PROFILE_VAR]),
    headless: (env[HEADLESS_FLAG] ?? '').trim() === '1',
    origins: readOrigins(env[ORIGINS_VAR]),
    readOnly: (env[ALLOW_INPUT_FLAG] ?? '').trim() !== '1',
  };
}

/** When to use: the single CDP policy the attach and launch paths share. */
function policyFor(config: ChromeEngineConfig): CdpPolicy {
  return {
    readOnly: config.readOnly,
    ...(config.origins ? { allowedOrigins: config.origins } : {}),
  };
}

/** When to use: the attach options for an existing browser (`HYPAGON_CHROME_PORT`). */
function attachOptionsFor(config: ChromeEngineConfig, port: number): AttachChromeOptions {
  return {
    port,
    policy: policyFor(config),
    ...(config.pageUrl ? { targetUrl: config.pageUrl } : {}),
    ...(config.allowFirstPage ? { allowFirstPage: true } : {}),
  };
}

/**
 * When to use: selecting the page on a browser the engine launched.
 *
 * `HYPAGON_CHROME_PAGE_URL` wins when set; otherwise the start URL is selected by
 * exact match unless it is `about:blank`, where the first page is the only stable
 * choice.
 */
function launchAttachOptionsFor(config: ChromeEngineConfig, port: number): AttachChromeOptions {
  const selection =
    config.pageUrl ?? (config.startUrl !== 'about:blank' ? config.startUrl : undefined);
  return {
    port,
    policy: policyFor(config),
    ...(selection ? { targetUrl: selection } : { allowFirstPage: true }),
  };
}

/** When to use: the humanised tools over a Chrome target, with the app's hooks. */
function toolsOptionsFor(
  config: ChromeEngineConfig,
  target: AttachedChrome['target'],
  hooks: ChromeEngineHooks,
): HumanizedBrowserHostOptions {
  return {
    target,
    readOnly: config.readOnly,
    log: hooks.log,
    guardPageRead: hooks.guardPageRead,
    precheckPageRead: hooks.precheckPageRead,
    recordTransition: hooks.recordTransition,
    detectSensitiveGate: hooks.detectSensitiveGate,
    appIdentity: hooks.appIdentity,
    windowFocused: hooks.windowFocused,
  };
}

/** When to use: the mutable lifecycle state behind one `createChromeEngine` call. */
interface EngineState {
  config: ChromeEngineConfig;
  hooks: ChromeEngineHooks;
  attach: NonNullable<ChromeEngineDeps['attach']>;
  launch: NonNullable<ChromeEngineDeps['launch']>;
  createTools: NonNullable<ChromeEngineDeps['createTools']>;
  primitives: Primitives | null;
  attached: AttachedChrome | null;
  launched: LaunchedChrome | null;
  starting: Promise<Primitives> | null;
  closing: Promise<void> | null;
}

async function release(state: EngineState): Promise<void> {
  const currentAttached = state.attached;
  const currentLaunched = state.launched;
  state.attached = null;
  state.launched = null;
  state.primitives = null;
  state.starting = null;
  try {
    await currentAttached?.target.close();
  } catch {
    // Detaching after the browser is already gone is not a failure.
  }
  try {
    await currentAttached?.close();
  } catch {
    // The connection may already be closed by Chrome.
  }
  try {
    await currentLaunched?.close();
  } catch (error) {
    state.hooks.log('warn', `Chrome engine: closing the launched browser failed: ${String(error)}`);
  }
}

async function begin(state: EngineState): Promise<Primitives> {
  const { config, hooks } = state;
  try {
    let attachOptions: AttachChromeOptions;
    if (config.port !== undefined) {
      if (!config.origins) {
        hooks.log(
          'warn',
          `Chrome engine: attaching on port ${config.port} without HYPAGON_CHROME_ORIGINS; any origin is allowed.`,
        );
      }
      attachOptions = attachOptionsFor(config, config.port);
    } else {
      state.launched = await state.launch({
        ...(config.profile ? { userDataDir: config.profile } : {}),
        headless: config.headless,
        startUrl: config.startUrl,
      });
      attachOptions = launchAttachOptionsFor(config, state.launched.port);
    }
    state.attached = await state.attach(attachOptions);
    state.primitives = state.createTools(toolsOptionsFor(config, state.attached.target, hooks)).primitives;
    hooks.log(
      'action',
      `Chrome engine ready on ${config.port !== undefined ? `port ${config.port}` : 'a launched browser'}` +
        `${config.readOnly ? ' (read-only)' : ' (input enabled)'}.`,
    );
    return state.primitives;
  } catch (error) {
    await release(state);
    throw error;
  }
}

function startEngine(state: EngineState): Promise<Primitives> {
  if (state.primitives) return Promise.resolve(state.primitives);
  if (!state.starting) {
    state.starting = begin(state).catch((error) => {
      state.starting = null;
      throw error;
    });
  }
  return state.starting;
}

function closeEngine(state: EngineState): Promise<void> {
  if (!state.closing) {
    state.closing = (async () => {
      if (state.starting) await state.starting.catch(() => undefined);
      await release(state);
    })().finally(() => {
      state.closing = null;
    });
  }
  return state.closing;
}

/** When to use: the tool engine constructing the Chrome lifecycle once. */
export function createChromeEngine(deps: ChromeEngineDeps): ChromeEngine {
  const state: EngineState = {
    config: deps.config,
    hooks: deps.hooks,
    attach: deps.attach ?? attachToChrome,
    launch: deps.launch ?? launchChrome,
    createTools: deps.createTools ?? createHumanizedBrowserTools,
    primitives: null,
    attached: null,
    launched: null,
    starting: null,
    closing: null,
  };
  return {
    start: () => startEngine(state),
    close: () => closeEngine(state),
  };
}
