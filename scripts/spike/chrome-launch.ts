/**
 * Spike-only Chrome launcher.
 *
 * Finds a Chrome-family executable from the environment, starts a throwaway
 * profile with a DevTools port, and owns the process/profile teardown.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** When to use: the launcher — the process, profile and browser WebSocket. */
export interface LaunchedChrome {
  child: ChildProcess;
  userDataDir: string;
  port: number;
  browserWs: string;
  close: () => Promise<void>;
}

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
  throw new Error(`Chrome did not open a DevTools port (${portFile})`);
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} responded ${response.status}`);
  return (await response.json()) as T;
}

/** When to use: starting the throwaway browser for a spike run. */
export async function launchChrome(
  options: { chromePath?: string; headless?: boolean } = {},
): Promise<LaunchedChrome> {
  const chromePath = options.chromePath || findChrome();
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'hypagon-cdp-'));
  const args = [
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-extensions',
    '--window-size=1280,900',
    ...(options.headless === false ? [] : ['--headless=new']),
    'about:blank',
  ];
  const child = spawn(chromePath, args, {
    stdio: ['ignore', 'ignore', process.env.CDP_SPIKE_DEBUG ? 'inherit' : 'ignore'],
    windowsHide: true,
  });
  if (process.env.CDP_SPIKE_DEBUG) {
    child.on('exit', (code, signal) => console.error(`[chrome] exit code=${code} signal=${signal}`));
  }
  const port = await waitForPort(userDataDir, 20_000);
  const version = await getJson<{ webSocketDebuggerUrl?: string }>(`http://127.0.0.1:${port}/json/version`);
  if (!version.webSocketDebuggerUrl) throw new Error('Chrome did not report a browser WebSocket');

  const close = async (): Promise<void> => {
    if (process.platform === 'win32' && child.pid) {
      await new Promise<void>((resolve) => {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.on('exit', () => resolve());
        killer.on('error', () => resolve());
      });
    } else {
      child.kill('SIGKILL');
    }
    await sleep(300);
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
  };

  return { child, userDataDir, port, browserWs: version.webSocketDebuggerUrl, close };
}
