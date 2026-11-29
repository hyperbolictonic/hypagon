import test from 'node:test';
import assert from 'node:assert/strict';

import { chunkMarkdown, extractDomain } from '../src/cortex/chunker.ts';
import { domainMatches, scriptId } from '../src/cortex/script-identity.ts';
import { cosineSimilarity, tokenizeQuery } from '../src/cortex/types.ts';
import { EMBEDDING_DIM, embedText, generateEmbedding } from '../src/cortex/embedder.ts';

test('chunkMarkdown keeps a short page as one chunk', () => {
  assert.deepEqual(chunkMarkdown('short page'), [{ chunkIndex: 0, content: 'short page' }]);
  assert.deepEqual(chunkMarkdown('   '), []);
});

test('chunkMarkdown splits long pages into ordered chunks', () => {
  const paragraph = 'word '.repeat(300).trim();
  const chunks = chunkMarkdown(`${paragraph}\n\n${paragraph}\n\n${paragraph}`, 500, 50);
  assert.ok(chunks.length > 3);
  assert.deepEqual(
    chunks.map((chunk) => chunk.chunkIndex),
    chunks.map((_chunk, index) => index),
  );
  for (const chunk of chunks) assert.ok(chunk.content.length > 0);
});

test('extractDomain drops www and handles junk', () => {
  assert.equal(extractDomain('https://www.example.com/a/b'), 'example.com');
  assert.equal(extractDomain('not a url'), 'unknown');
});

test('scriptId is stable and distinguishes punctuation', () => {
  assert.equal(scriptId('Sale Alert'), scriptId('Sale Alert'));
  assert.notEqual(scriptId('sale alert'), scriptId('sale-alert'));
  assert.match(scriptId('Sale Alert'), /^script_sale_alert_[0-9a-f]{8}$/);
});

test('domainMatches respects host boundaries', () => {
  assert.equal(domainMatches('example.com', 'https://docs.example.com/a'), true);
  assert.equal(domainMatches('docs.example.com', 'example.com'), true);
  assert.equal(domainMatches('example.com', 'notexample.com'), false);
  assert.equal(domainMatches('example.com', 'example.com.evil'), false);
  assert.equal(domainMatches('*', 'anything.test'), true);
});

test('cosineSimilarity and tokenizeQuery behave', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.deepEqual(tokenizeQuery('Hello, world! hello'), ['hello', 'world', 'hello']);
});

test('the hash embedding is deterministic and the advertised size', async () => {
  const a = generateEmbedding('alpha beta');
  const b = generateEmbedding('alpha beta');
  assert.equal(a.length, EMBEDDING_DIM);
  assert.deepEqual(a, b);
  assert.equal((await embedText('alpha beta')).length, EMBEDDING_DIM);
});
