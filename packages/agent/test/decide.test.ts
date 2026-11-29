import test from 'node:test';
import assert from 'node:assert/strict';

import { detectSensitiveGate } from '../src/decide/sensitive-gate.ts';
import { summarizeQuestions } from '../src/decide/decision-questions.ts';

test('an age wall is detected with its evidence', () => {
  const gate = detectSensitiveGate('Welcome\nYou must be at least 18 to continue.\nEnter');
  assert.equal(gate?.kind, 'age_verification');
  assert.ok(gate!.evidence.some((line) => /18/.test(line)));
  assert.match(gate!.reason, /human/);
});

test('a captcha challenge is detected, not the bare word', () => {
  assert.equal(detectSensitiveGate('Please verify that you are human to continue')?.kind, 'captcha');
  assert.equal(detectSensitiveGate('This article explains how reCAPTCHA works')?.kind, 'captcha');
  assert.equal(detectSensitiveGate('A captcha is a challenge-response test.')?.kind ?? null, null);
});

test('ordinary forms and app pages are not gates', () => {
  assert.equal(detectSensitiveGate('Email\nPassword\nSign in'), null);
  assert.equal(detectSensitiveGate('You must be at least 18', { url: 'file:///manual.html' }), null);
  assert.equal(detectSensitiveGate('', {}), null);
});

test('only the first 1200 characters are scanned', () => {
  const far = `${'x'.repeat(1300)}\nYou must be at least 18`;
  assert.equal(detectSensitiveGate(far), null);
});

test('decision questions are clipped for the event log', () => {
  const summary = summarizeQuestions({
    q1: { type: 'choice', instructions: 'Pick one of the available actions.' },
    q2: { type: 'text', instructions: 'x'.repeat(500) },
  });
  assert.deepEqual(summary[0], {
    id: 'q1',
    type: 'choice',
    instruction: 'Pick one of the available actions.',
  });
  assert.equal(summary[1]?.instruction?.length, 120);
  assert.deepEqual(summarizeQuestions({}), []);
});
