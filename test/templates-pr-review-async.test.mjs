import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compilePrReviewInput,
  compilePrReviewInputAsync,
} from '../src/templates/pr-review.mjs';
import {
  registerComposerAdapter,
} from '../src/ui-composer.mjs';

function baseInput(overrides = {}) {
  return {
    request_id: 'req_pr_test_1',
    source_bot: 'pr-reviewer',
    pr: {
      repo: 'acme/service',
      number: 7,
      title: 'Fix race condition',
      url: 'https://github.com/acme/service/pull/7',
      head_sha: 'abcdef1234567890',
    },
    verdict_summary: '建议合并：已修复竞态，测试通过。',
    ci_status: { state: 'passed', summary: 'All checks passed.' },
    ...overrides,
  };
}

test('P1-1: compilePrReviewInput stays strictly synchronous — returns a plain result, never a thenable', () => {
  const result = compilePrReviewInput(baseInput());
  assert.equal(result && typeof result === 'object', true);
  assert.equal(typeof result.then, 'undefined', 'compile() must never return a thenable');
  assert.equal(result.ok, true);
});

test('P1-1: compilePrReviewInput with an explicit adapter degrades synchronously to core + warning (compileTemplate-safe)', () => {
  registerComposerAdapter({
    name: 'probe-r2-sync-adapter',
    compose: () => [{ type: 'summary', markdown: 'SYNC-ADAPTER-MARKER' }],
  });
  const result = compilePrReviewInput(baseInput(), { adapter: 'probe-r2-sync-adapter' });
  assert.equal(typeof result.then, 'undefined', 'sync entry stays sync even with an adapter');
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings ?? [], [
    { code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'error', adapter: 'probe-r2-sync-adapter' },
  ]);
});

test('P1-2: createTemplateCatalog().compileTemplate never throws TEMPLATE_COMPILE_ERROR for pr-review (sync contract holds)', async () => {
  const { createTemplateCatalog } = await import('../src/templates/index.mjs');
  registerComposerAdapter({
    name: 'probe-r2-catalog-adapter',
    compose: () => [{ type: 'summary', markdown: 'CATALOG-ADAPTER-MARKER' }],
  });
  const catalog = createTemplateCatalog();
  // The catalog entry stays synchronous: an explicit adapter degrades to the
  // profile-filtered core plus one structured warning — never a thrown
  // TEMPLATE_COMPILE_ERROR / SANITIZED_BOUNDS_ERROR (the R2 P1-2 regression).
  const result = catalog.compileTemplate('pr-review', baseInput(), {
    adapter: 'probe-r2-catalog-adapter',
    secrets: [],
  });
  assert.equal(typeof result.then, 'undefined', 'catalog compile stays synchronous');
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 500));
  assert.deepEqual(result.warnings ?? [], [
    { code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'error', adapter: 'probe-r2-catalog-adapter' },
  ]);
  // The async entry is where an adapter result is delivered:
  const asyncResult = await compilePrReviewInputAsync(baseInput(), {
    adapter: 'probe-r2-catalog-adapter',
  });
  assert.ok(
    JSON.stringify(asyncResult.card).includes('CATALOG-ADAPTER-MARKER'),
    'the adapter marker reaches the card through the async entry',
  );
});

test('P1-2: compilePrReviewInputAsync awaits an explicit adapter and its blocks reach the card', async () => {
  registerComposerAdapter({
    name: 'probe-r2-async-adapter',
    compose: () => [{ type: 'summary', markdown: 'ASYNC-ADAPTER-MARKER' }],
  });
  const result = await compilePrReviewInputAsync(baseInput(), { adapter: 'probe-r2-async-adapter' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings ?? [], [], 'a valid adapter emits zero warnings');
  assert.deepEqual(
    result.blocks.map((block) => block.type),
    ['summary'],
  );
  assert.ok(JSON.stringify(result.card).includes('ASYNC-ADAPTER-MARKER'));
});

test('P1-2: compilePrReviewInputAsync falls back losslessly on a throwing adapter', async () => {
  registerComposerAdapter({
    name: 'probe-r2-async-throw',
    compose: () => { throw new Error('boom'); },
  });
  const plain = compilePrReviewInput(baseInput());
  const result = await compilePrReviewInputAsync(baseInput(), { adapter: 'probe-r2-async-throw' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.blocks, plain.blocks, 'fallback is byte-identical to the sync core');
  assert.deepEqual(result.warnings, [
    { code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'error', adapter: 'probe-r2-async-throw' },
  ]);
});

test('P1-2: compilePrReviewInputAsync returns a thenable even without an adapter (uniform async contract)', async () => {
  const result = compilePrReviewInputAsync(baseInput());
  assert.equal(typeof result.then, 'function', 'the async entry is always a thenable');
  const resolved = await result;
  assert.equal(resolved.ok, true);
  assert.deepEqual(resolved.warnings ?? [], []);
});

test('P2-3a: compilePrReviewInputAsync rejects an invalid layoutHint with ComposerError (uniform async error contract)', async () => {
  registerComposerAdapter({
    name: 'probe-r2-bogus-layout',
    compose: () => [{ type: 'summary', markdown: 'X' }],
  });
  await assert.rejects(
    compilePrReviewInputAsync(baseInput(), {
      adapter: 'probe-r2-bogus-layout',
      layoutHint: 'bogus',
    }),
    (error) => error?.code === 'INVALID_LAYOUT_HINT',
    'invalid layoutHint must reject with ComposerError, not a structured envelope',
  );
});
