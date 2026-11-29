import test from 'node:test';
import assert from 'node:assert/strict';

import { JevEngine } from '../src/jev/engine.ts';
import {
  DEFAULT_FUNNEL_MIN_TOKENS,
  FunnelBreaker,
  decideFunnel,
} from '../src/jev/policy.ts';

const MARKDOWN = [
  '# Alpha',
  'Alpha body text that should be readable.',
  '## Beta',
  'Beta body text with the keyword.',
  '# Gamma',
  'Gamma body text.',
].join('\n');

test('the JEV engine folds headings into sections and renders an index', () => {
  const engine = new JevEngine();
  const session = engine.build(MARKDOWN, 'https://example.test/doc', 'Doc');
  assert.equal(session.url, 'https://example.test/doc');
  assert.equal(session.title, 'Doc');
  assert.ok(session.sections.size >= 3);
  assert.ok(session.order.includes('sec_0'));

  const index = engine.renderIndex(session);
  assert.match(index, /Alpha/);
  assert.match(index, /Beta/);

  const read = engine.readSection('sec_0');
  assert.equal(read.ok, true);
  assert.match(read.content || '', /Alpha body text/);

  const search = engine.search('keyword');
  assert.equal(search.ok, true);
  assert.ok((search.hits || []).some((hit) => hit.section_id?.includes('sec_0')));

  const status = engine.status(true);
  assert.equal(status.enabled, true);
  assert.equal(status.ready, true);
  assert.equal(status.sections, session.order.length);

  engine.purge();
  assert.equal(engine.current, null);
  assert.equal(engine.status(true).ready, false);
});

test('a page with no headings becomes one section', () => {
  const engine = new JevEngine();
  const session = engine.build('Just one paragraph.', 'https://example.test/', 'Title');
  assert.equal(session.order.length, 1);
  assert.equal(session.sections.get('sec_0')?.heading, 'Title');
});

test('decideFunnel exempts overrides, regions, cursors, budgets and small pages', () => {
  const base = { enforce: true, as: 'markdown', pageTokens: 10_000 };
  assert.deepEqual(decideFunnel({ ...base, enforce: false }), { allowed: true, reason: 'not-enforced' });
  assert.deepEqual(decideFunnel({ ...base, as: 'som' }), { allowed: true, reason: 'not-content' });
  assert.deepEqual(decideFunnel({ ...base, full: true }), { allowed: true, reason: 'override' });
  assert.deepEqual(decideFunnel({ ...base, region: 2 }), { allowed: true, reason: 'region' });
  assert.deepEqual(decideFunnel({ ...base, cursor: '10' }), { allowed: true, reason: 'cursor' });
  assert.deepEqual(decideFunnel({ ...base, budget: 500 }), { allowed: true, reason: 'budget' });
  assert.deepEqual(decideFunnel({ ...base, pageTokens: DEFAULT_FUNNEL_MIN_TOKENS }), {
    allowed: true,
    reason: 'small-page',
  });
  assert.deepEqual(decideFunnel(base), { allowed: false, reason: 'unscoped' });
});

test('the loop breaker releases a page after two refusals in the window', () => {
  const breaker = new FunnelBreaker(60_000, 2);
  const now = 1_000_000;
  assert.equal(breaker.shouldRelease('https://e/', now), false);
  breaker.recordRefusal('https://e/', now);
  assert.equal(breaker.shouldRelease('https://e/', now + 10), false);
  breaker.recordRefusal('https://e/', now + 20);
  assert.equal(breaker.shouldRelease('https://e/', now + 30), true);
  assert.equal(breaker.shouldRelease('https://e/', now + 61_000), false);
  assert.equal(breaker.shouldRelease('https://other.test/', now), false);

  breaker.reset('https://e/');
  assert.equal(breaker.snapshot().length, 0);
});
