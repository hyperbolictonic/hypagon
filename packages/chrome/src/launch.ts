/**
 * Chrome launcher and argument builder.
 *
 * It finds a Chrome-family executable, starts a throwaway profile with a
 * DevTools port, and owns process/profile teardown. `--remote-allow-origins=*`
 * is a local-development affordance and is off unless requested.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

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
  userDataDir?: string;
  /** Defaults to false (a visible window); the spike defaulted to headless. */
  headless?: boolean;
  /** Defaults to 0, letting Chrome choose a free port. */
  port?: number;
  /** Allow any WebSocket origin. Local development only; defaults to false. */
  allowRemoteOrigins?: boolean;
  extraArgs?: string[];
  timeoutMs?: number;
}

/** When to use: building the argument list without spawning anything (tests). */
export interface ChromeLaunchArgs {
  userDataDir: string;
  headless?: boolean;
  port?: number;
  allowRemoteOrigins?: boolean;
  extraArgs?: string[];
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
    'about:blank',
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

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} responded ${response.status}`);
  return (await response.json()) as T;
}

async function killTree(child: ChildProcess): Promise<void> {
  if (process.platform === 'win32' && child.pid) {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('exit', () => resolve());
      killer.on('error', () => resolve());
    });
    return;
  }
  child.kill('SIGKILL');
}

/** When to use: starting a throwaway browser for a Chrome CDP target. */
export async function launchChrome(options: ChromeLaunchOptions = {}): Promise<LaunchedChrome> {
  const chromePath = options.chromePath || findChrome();
  const userDataDir = options.userDataDir ?? (await mkdtemp(path.join(tmpdir(), 'hypagon-cdp-')));
  const args = buildArgs({
    userDataDir,
    headless: options.headless === true,
    port: options.port ?? 0,
    allowRemoteOrigins: options.allowRemoteOrigins === true,
    extraArgs: options.extraArgs,
  });
  const child = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
  const cleanup = async (): Promise<void> => {
    await killTree(child);
    await sleep(300);
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
      () => undefined,
    );
  };

  let port: number;
  let version: { webSocketDebuggerUrl?: string };
  try {
    port = await waitForPort(userDataDir, options.timeoutMs ?? 20_000);
    version = await getJson<{ webSocketDebuggerUrl?: string }>(
      `http://127.0.0.1:${port}/json/version`,
    );
  } catch (error) {
    await cleanup();
    throw error;
  }
  if (!version.webSocketDebuggerUrl) {
    await cleanup();
    throw new Error('Chrome did not report a browser WebSocket');
  }

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= cleanup();
    return closing;
  };

  return { child, userDataDir, port, browserWs: version.webSocketDebuggerUrl, close };
}
