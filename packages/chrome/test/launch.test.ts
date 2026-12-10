import test from 'node:test';
import assert from 'node:assert/strict';

import { buildArgs, findChrome } from '../src/launch.ts';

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
