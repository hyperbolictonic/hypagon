import test from 'node:test';
import assert from 'node:assert/strict';

import type { Primitives } from '../../browser/src/primitives/primitives.ts';
import { driveTask, type DriveDecide } from '../src/drive/driver.ts';

const COMPONENTS = [
  { id: 1, role: 'button', name: 'Go', actions: ['click'] },
  { id: 2, role: 'textbox', name: 'Email', actions: ['type'] },
];

function fakePrimitives(): { primitives: Primitives; actCalls: any[] } {
  const actCalls: any[] = [];
  const primitives = {
    observe: async (opts: any) =>
      opts?.as === 'components'
        ? { components: COMPONENTS, url: 'https://example.test/', title: 'Example' }
        : { text: 'page context' },
    act: async (opts: any) => {
      actCalls.push(opts);
      return { ok: true };
    },
    waitFor: async () => ({ ok: true }),
  } as unknown as Primitives;
  return { primitives, actCalls };
}

function decisions(...answers: any[]): DriveDecide {
  let index = 0;
  return async () => {
    const value = answers[Math.min(index, answers.length - 1)];
    index += 1;
    return {
      ok: true,
      accepted: true,
      attempts: 1,
      removed: {},
      rejections: [],
      reasons: [],
      answers: value,
    };
  };
}

test('done stops immediately', async () => {
  const { primitives, actCalls } = fakePrimitives();
  const result = await driveTask(primitives, { goal: 'finish' }, decisions({ operation: { choice: 'done' } }));
  assert.equal(result.status, 'done');
  assert.equal(result.steps.length, 0);
  assert.equal(actCalls.length, 0);
});

test('a click step is performed and the next decision can finish', async () => {
  const { primitives, actCalls } = fakePrimitives();
  const result = await driveTask(
    primitives,
    { goal: 'press go' },
    decisions(
      { operation: { choice: 'click' }, click_target: { choice: '1' } },
      { operation: { choice: 'done' } },
    ),
  );
  assert.equal(result.status, 'done');
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0]?.operation, 'click');
  assert.equal(result.steps[0]?.target, 1);
  assert.deepEqual(actCalls[0], { markId: 1, action: 'click', text: undefined, clearFirst: false });
});

test('type_text without a supplied value stops with needs_input', async () => {
  const { primitives } = fakePrimitives();
  const result = await driveTask(
    primitives,
    { goal: 'fill' },
    decisions({ operation: { choice: 'type_text' }, type_text_target: { choice: '2' } }),
  );
  assert.equal(result.status, 'needs_input');
  assert.equal(result.field?.id, 2);
  assert.equal(result.field?.name, 'Email');
});

test('type_text with a value is typed and can finish', async () => {
  const { primitives, actCalls } = fakePrimitives();
  const result = await driveTask(
    primitives,
    { goal: 'fill', values: { Email: 'a@b.test' } },
    decisions(
      { operation: { choice: 'type_text' }, type_text_target: { choice: '2' } },
      { operation: { choice: 'done' } },
    ),
  );
  assert.equal(result.status, 'done');
  assert.equal(actCalls[0]?.action, 'type');
  assert.equal(actCalls[0]?.text, 'a@b.test');
  assert.equal(result.steps[0]?.typedChars, 8);
});

test('a sensitive gate is reported as human_required', async () => {
  const { primitives } = fakePrimitives();
  const decide: DriveDecide = async () => ({
    ok: false,
    accepted: false,
    gate: 'captcha',
    reasons: ['CAPTCHA detected'],
    attempts: 1,
    removed: {},
    rejections: [],
  });
  const result = await driveTask(primitives, { goal: 'x' }, decide);
  assert.equal(result.status, 'human_required');
  assert.equal(result.gate, 'captcha');
});

test('a rejected decision returns needs_agent', async () => {
  const { primitives } = fakePrimitives();
  const decide: DriveDecide = async () => ({
    ok: true,
    accepted: false,
    reasons: ['no acceptable action'],
    attempts: 1,
    removed: {},
    rejections: [],
  });
  const result = await driveTask(primitives, { goal: 'x' }, decide);
  assert.equal(result.status, 'needs_agent');
  assert.deepEqual(result.reasons, ['no acceptable action']);
});

test('a page with no interactive components is blocked', async () => {
  const primitives = {
    observe: async () => ({ components: [], url: 'u', title: 't' }),
    act: async () => ({ ok: true }),
    waitFor: async () => ({ ok: true }),
  } as unknown as Primitives;
  const result = await driveTask(primitives, { goal: 'x' }, decisions({ operation: { choice: 'done' } }));
  assert.equal(result.status, 'blocked');
});

test('a dry run reports what it would do without acting', async () => {
  const { primitives, actCalls } = fakePrimitives();
  const result = await driveTask(
    primitives,
    { goal: 'x', dryRun: true },
    decisions({ operation: { choice: 'click' }, click_target: { choice: '1' } }),
  );
  assert.equal(result.status, 'needs_agent');
  assert.equal(result.dryRun, true);
  assert.equal(actCalls.length, 0);
  assert.match(result.message, /would click/);
});
