/**
 * Chrome launcher and argument builder.
 *
 * It finds a Chrome-family executable, starts a profile with a DevTools port,
 * and owns process/profile teardown. `--remote-allow-origins=*` is a
 * local-development affordance and is off unless requested.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertLoopbackWebSocket } from './loopback.ts';

/** When to use: the launcher's result — the process, profile and browser WebSocket. */
export interface LaunchedChrome {
  child: ChildProcess;
  userDataDir: string;
  port: number;
  browserWs: string;
  close: () => Promise<void>;
}

/** When to use: tuning `launchChrome`; every field has a production default. */
export interface ChromeLaunchOptions {
  chromePath?: string;
  /** A caller-owned profile is never deleted; an omitted one is created and removed. */
  userDataDir?: string;
  /** Defaults to false (a visible window); the spike defaulted to headless. */
  headless?: boolean;
  /** Defaults to 0, letting Chrome choose a free port. */
  port?: number;
  /** Allow any WebSocket origin. Local development only; defaults to false. */
  allowRemoteOrigins?: boolean;
  /** The positional start page; defaults to `about:blank`. */
  startUrl?: string;
  extraArgs?: string[];
  timeoutMs?: number;
}

/** When to use: building the argument list without spawning anything (tests). */
export interface ChromeLaunchArgs {
  userDataDir: string;
  headless?: boolean;
  port?: number;
  allowRemoteOrigins?: boolean;
  /** The positional start page; defaults to `about:blank`. */
  startUrl?: string;
  extraArgs?: string[];
}

interface LaunchDeps {
  spawnProcess: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  spawnTaskkill: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  waitForPort: (userDataDir: string, timeoutMs: number) => Promise<number>;
  fetchJson: (url: string, timeoutMs: number) => Promise<unknown>;
  makeProfile: () => Promise<string>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** When to use: locating a Chrome-family executable without a hard-coded path. */
export function findChrome(): string {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'),
    process.env['PROGRAMFILES(X86)'] &&
      path.join(process.env['PROGRAMFILES(X86)'], 'Google/Chrome/Application/chrome.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    process.env['PROGRAMFILES(X86)'] &&
      path.join(process.env['PROGRAMFILES(X86)'], 'Microsoft/Edge/Application/msedge.exe'),
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Microsoft/Edge/Application/msedge.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('No Chrome or Edge executable found; set CHROME_PATH.');
}

/** When to use: asserting the exact flags a launch will use, in a test. */
export function buildArgs(options: ChromeLaunchArgs): string[] {
  const port = options.port ?? 0;
  const startUrl = options.startUrl?.trim() || 'about:blank';
  return [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${options.userDataDir}`,
    ...(options.allowRemoteOrigins === true ? ['--remote-allow-origins=*'] : []),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-extensions',
    '--window-size=1280,900',
    ...(options.headless === true ? ['--headless=new'] : []),
    ...(options.extraArgs ?? []),
    startUrl,
  ];
}

async function waitForPort(userDataDir: string, timeoutMs: number): Promise<number> {
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = await readFile(portFile, 'utf8');
      const port = Number(raw.split(/\r?\n/)[0]);
      if (Number.isInteger(port) && port > 0) return port;
    } catch {
      // Chrome has not written the file yet.
    }
    await sleep(100);
  }
  throw new Error(
    `Chrome did not open a DevTools port within ${timeoutMs}ms (profile: ${userDataDir}); ` +
      'check that the executable can start and that the profile directory is writable.',
  );
}

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const response = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`${url} responded ${response.status}`);
  return response.json();
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const onExit = (): void => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      reject(new Error(`Chrome process did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    child.once('exit', onExit);
  });
}

function runTaskkill(
  pid: number,
  spawnTaskkill: LaunchDeps['spawnTaskkill'],
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const killer = spawnTaskkill('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    killer.once('error', (error) => finish(new Error(`taskkill failed: ${error.message}`)));
    killer.once('exit', (code, signal) => {
      finish(code === 0 ? undefined : new Error(`taskkill exited ${code ?? signal ?? 'unknown'}`));
    });
    timer = setTimeout(() => finish(new Error(`taskkill timed out after ${timeoutMs}ms`)), timeoutMs);
  });
}

async function killTree(
  child: ChildProcess,
  spawnTaskkill: LaunchDeps['spawnTaskkill'],
  timeoutMs: number,
): Promise<void> {
  if (child.pid === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    let last: Error | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await runTaskkill(child.pid, spawnTaskkill, timeoutMs);
        await waitForExit(child, timeoutMs);
        return;
      } catch (error) {
        last = error instanceof Error ? error : new Error(String(error));
        if (child.exitCode !== null || child.signalCode !== null) return;
        if (attempt === 0) await sleep(100);
      }
    }
    throw new Error(`failed to terminate Chrome process tree: ${last?.message ?? 'unknown error'}`);
  }
  const exited = waitForExit(child, timeoutMs);
  let killError: Error | null = null;
  try {
    child.kill('SIGKILL');
  } catch (error) {
    killError = error instanceof Error ? error : new Error(String(error));
  }
  try {
    await exited;
  } catch (error) {
    killError ??= error instanceof Error ? error : new Error(String(error));
  }
  if (killError) throw killError;
}

/** When to use: starting a throwaway browser for a Chrome CDP target. */
export async function launchChrome(
  options: ChromeLaunchOptions = {},
  deps: Partial<LaunchDeps> = {},
): Promise<LaunchedChrome> {
  const spawnProcess = deps.spawnProcess ?? spawn;
  const spawnTaskkill = deps.spawnTaskkill ?? spawn;
  const waitForDevToolsPort = deps.waitForPort ?? waitForPort;
  const fetchDevToolsJson = deps.fetchJson ?? fetchJson;
  const makeProfile = deps.makeProfile ?? (() => mkdtemp(path.join(tmpdir(), 'hypagon-cdp-')));
  const chromePath = options.chromePath || findChrome();
  const ownsProfile = options.userDataDir === undefined;
  const userDataDir = options.userDataDir ?? (await makeProfile());
  const timeoutMs = options.timeoutMs ?? 20_000;
  const args = buildArgs({
    userDataDir,
    headless: options.headless === true,
    port: options.port ?? 0,
    allowRemoteOrigins: options.allowRemoteOrigins === true,
    startUrl: options.startUrl,
    extraArgs: options.extraArgs,
  });
  const child = spawnProcess(chromePath, args, {
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true,
  });

  let spawnError: Error | null = null;
  const failure = new Promise<never>((_, reject) => {
    child.once('error', (error) => {
      spawnError = error;
      reject(new Error(`Chrome failed to start: ${error.message}`));
    });
    child.once('exit', (code, signal) => {
      if (spawnError) return;
      reject(new Error(`Chrome exited before DevTools was ready (code=${code ?? 'none'} signal=${signal ?? 'none'})`));
    });
  });

  const cleanup = async (): Promise<void> => {
    await killTree(child, spawnTaskkill, timeoutMs);
    if (ownsProfile) {
      await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
        () => undefined,
      );
    }
  };

  let port: number;
  let version: { webSocketDebuggerUrl?: string };
  try {
    const startup = (async () => {
      const detectedPort = await waitForDevToolsPort(userDataDir, timeoutMs);
      const payload = (await fetchDevToolsJson(
        `http://127.0.0.1:${detectedPort}/json/version`,
        timeoutMs,
      )) as { webSocketDebuggerUrl?: unknown };
      return { port: detectedPort, version: payload };
    })();
    const result = await Promise.race([startup, failure]);
    port = result.port;
    version = result.version as { webSocketDebuggerUrl?: string };
    if (typeof version.webSocketDebuggerUrl !== 'string' || !version.webSocketDebuggerUrl) {
      throw new Error('Chrome did not report a browser WebSocket');
    }
    assertLoopbackWebSocket(version.webSocketDebuggerUrl);
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= cleanup();
    return closing;
  };

  return { child, userDataDir, port, browserWs: version.webSocketDebuggerUrl, close };
}
