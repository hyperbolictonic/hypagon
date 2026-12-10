import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { buildArgs, findChrome, launchChrome } from '../src/launch.ts';

function fakeChild(pid?: number): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: (): boolean => {
      queueMicrotask(() => emitChildExit(child, 0));
      return true;
    },
  });
  return child as unknown as ChildProcess;
}

function emitChildExit(child: EventEmitter, code: number): void {
  (child as unknown as { exitCode: number | null }).exitCode = code;
  child.emit('exit', code, null);
}

function fakeTaskkill(emit: (child: ChildProcess) => void): () => ChildProcess {
  return () => {
    const killer = Object.assign(new EventEmitter(), { pid: 1 });
    queueMicrotask(() => emit(killer as unknown as ChildProcess));
    return killer as unknown as ChildProcess;
  };
}

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'hypagon-test-'));
}

function happyDeps(child: ChildProcess, userDataDir?: string) {
  return {
    spawnProcess: () => child,
    waitForPort: async () => 9222,
    fetchJson: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/abc' }),
    ...(userDataDir ? { makeProfile: async () => userDataDir } : {}),
  };
}

test('findChrome honours CHROME_PATH', () => {
  const previous = process.env.CHROME_PATH;
  process.env.CHROME_PATH = process.execPath;
  try {
    assert.equal(findChrome(), process.execPath);
  } finally {
    if (previous === undefined) delete process.env.CHROME_PATH;
    else process.env.CHROME_PATH = previous;
  }
});

test('buildArgs defaults to port 0, a visible window and no remote origins', () => {
  const args = buildArgs({ userDataDir: 'profile-dir' });

  assert.ok(args.includes('--remote-debugging-port=0'));
  assert.ok(args.includes('--user-data-dir=profile-dir'));
  assert.equal(args.includes('--headless=new'), false);
  assert.equal(args.includes('--remote-allow-origins=*'), false);
  assert.equal(args[args.length - 1], 'about:blank');
});

test('buildArgs toggles headless and remote origins', () => {
  const args = buildArgs({
    userDataDir: 'profile-dir',
    headless: true,
    port: 9333,
    allowRemoteOrigins: true,
    extraArgs: ['--lang=en-GB'],
  });

  assert.ok(args.includes('--remote-debugging-port=9333'));
  assert.ok(args.includes('--headless=new'));
  assert.ok(args.includes('--remote-allow-origins=*'));
  assert.ok(args.includes('--lang=en-GB'));
});

test('buildArgs uses the requested start URL as the last positional argument', () => {
  const startUrl = 'data:text/html,<title>engine-smoke</title><p>ok</p>';
  const args = buildArgs({ userDataDir: 'profile-dir', startUrl });

  assert.equal(args[args.length - 1], startUrl);
  assert.equal(buildArgs({ userDataDir: 'profile-dir', startUrl: '   ' })[args.length - 1], 'about:blank');
});

test('close keeps a caller-supplied profile directory', async () => {
  const dir = await tempDir();
  const launched = await launchChrome(
    { chromePath: 'fake-chrome', userDataDir: dir, timeoutMs: 500 },
    happyDeps(fakeChild()),
  );

  await launched.close();
  await launched.close();

  await access(dir);
  await rm(dir, { recursive: true, force: true });
});

test('close removes a profile directory this launch created', async () => {
  const dir = await tempDir();
  const launched = await launchChrome(
    { chromePath: 'fake-chrome', timeoutMs: 500 },
    happyDeps(fakeChild(), dir),
  );

  await launched.close();

  await assert.rejects(access(dir));
});

test('a spawn error rejects and cleans up a created profile', async () => {
  const dir = await tempDir();

  await assert.rejects(
    launchChrome(
      { chromePath: 'missing-chrome', timeoutMs: 500 },
      {
        spawnProcess: () => {
          const child = fakeChild();
          queueMicrotask(() => child.emit('error', new Error('spawn ENOENT')));
          return child;
        },
        waitForPort: async () => 9222,
        fetchJson: async () => ({}),
        makeProfile: async () => dir,
      },
    ),
    /Chrome failed to start: spawn ENOENT/,
  );

  await assert.rejects(access(dir));
});

test('a non-existent chromePath rejects instead of crashing the host', async () => {
  const dir = await tempDir();
  try {
    await assert.rejects(
      launchChrome({
        chromePath: path.join(dir, 'no-such-chrome'),
        userDataDir: dir,
        timeoutMs: 500,
      }),
      /Chrome failed to start/,
    );
    await access(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an early exit rejects without waiting for the port timeout', async () => {
  const dir = await tempDir();
  const started = Date.now();

  await assert.rejects(
    launchChrome(
      { chromePath: 'fake-chrome', timeoutMs: 20_000 },
      {
        spawnProcess: () => {
          const child = fakeChild();
          queueMicrotask(() => emitChildExit(child, 1));
          return child;
        },
        waitForPort: () => new Promise<number>(() => undefined),
        fetchJson: async () => ({}),
        makeProfile: async () => dir,
      },
    ),
    /Chrome exited before DevTools was ready/,
  );

  assert.ok(Date.now() - started < 1_000);
  await assert.rejects(access(dir));
});

test('launch refuses a non-loopback browser WebSocket', async () => {
  const dir = await tempDir();

  await assert.rejects(
    launchChrome(
      { chromePath: 'fake-chrome', timeoutMs: 500 },
      {
        spawnProcess: () => fakeChild(),
        waitForPort: async () => 9222,
        fetchJson: async () => ({ webSocketDebuggerUrl: 'ws://10.0.0.1:9222/devtools/browser/abc' }),
        makeProfile: async () => dir,
      },
    ),
    /non-loopback Chrome WebSocket/,
  );

  await assert.rejects(access(dir));
});

test('a DevTools HTTP response that never arrives times out', async () => {
  const server = createServer(() => {
    // Deliberately never respond.
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(
      launchChrome(
        { chromePath: 'fake-chrome', timeoutMs: 150 },
        {
          spawnProcess: () => fakeChild(),
          waitForPort: async () => port,
        },
      ),
      /abort|timed out|timeout/i,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a DevTools HTTP redirect is refused', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(302, { location: 'http://example.test/' });
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(
      launchChrome(
        { chromePath: 'fake-chrome', timeoutMs: 500 },
        {
          spawnProcess: () => fakeChild(),
          waitForPort: async () => port,
        },
      ),
      /responded 302/,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('close rejects when taskkill cannot stop Chrome and keeps the profile', { skip: process.platform !== 'win32' }, async () => {
  const dir = await tempDir();
  const child = fakeChild(4242);
  const launched = await launchChrome(
    { chromePath: 'fake-chrome', timeoutMs: 500 },
    {
      ...happyDeps(child, dir),
      spawnTaskkill: fakeTaskkill((killer) => killer.emit('error', new Error('taskkill failed'))),
    },
  );

  await assert.rejects(launched.close(), /failed to terminate Chrome process tree/);
  await access(dir);
  await rm(dir, { recursive: true, force: true });
});

test('close waits for taskkill and the child exit before removing the profile', { skip: process.platform !== 'win32' }, async () => {
  const dir = await tempDir();
  const child = fakeChild(4242);
  const launched = await launchChrome(
    { chromePath: 'fake-chrome', timeoutMs: 500 },
    {
      ...happyDeps(child, dir),
      spawnTaskkill: fakeTaskkill((killer) => {
        emitChildExit(child as unknown as EventEmitter, 0);
        killer.emit('exit', 0, null);
      }),
    },
  );

  await launched.close();

  await assert.rejects(access(dir));
});
