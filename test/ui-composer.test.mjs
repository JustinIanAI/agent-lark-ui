import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  BLOCK_TYPES,
  validateBlocks,
} from '../src/blocks.mjs';
import {
  FEISHU_CARD_V2_PROFILE,
} from '../src/im-capability.mjs';
import {
  composeDecisionSurface,
  composeDecisionSurfaceSync,
} from '../src/ui-composer.mjs';

const modulePath = fileURLToPath(new URL('../src/ui-composer.mjs', import.meta.url));

function representativeInput(overrides = {}) {
  return {
    pr: {
      repo: 'acme/service',
      number: 7,
      title: 'Fix race condition',
      url: 'https://github.com/acme/service/pull/7',
      headSha: 'abcdef1234567890',
    },
    verdictSummary: '建议合并：已修复竞态，测试通过。',
    ciStatus: { state: 'passed', summary: 'All checks passed.' },
    review: {
      status: 'approved',
      reviewer: 'codex',
      summary: 'Review 通过。',
      url: 'https://github.com/acme/service/pull/7#review-1',
    },
    checks: [
      { name: 'unit', status: 'passed', detail: '128 tests' },
      { name: 'lint', status: 'passed' },
    ],
    risks: ['需要观察灰度指标', '回滚脚本尚未演练'],
    diffSummary: '- 修改 src/a.mjs',
    evidenceMarkdown: '### 证据\n\n日志片段',
    metrics: [
      { label: '通过率', value: '98%', delta: '+2pt', tone: 'success' },
      { label: 'P95', value: '120ms', tone: 'info' },
    ],
    request: {
      request_id: 'req_pr_test_1',
      source_bot: 'pr-reviewer',
      kind: 'approval',
      title: 'acme/service#7: Fix race condition',
      summary: '建议合并：已修复竞态，测试通过。',
      subject_id: 'pr:acme/service#7',
      subject_revision: 'abcdef1234567890',
      options: [
        { id: 'approve_merge', label: '✅ 批准合并', style: 'primary' },
        { id: 'hold', label: '⏸️ 暂缓合并', style: 'danger' },
      ],
      allow_input: false,
    },
    ...overrides,
  };
}

test('S2-T1: composeDecisionSurface with no options returns the detailed rule-table blocks', async () => {
  const result = await composeDecisionSurface(representativeInput());
  assert.equal(result.source, 'core');
  assert.deepEqual(result.warnings, []);
  assert.ok(Array.isArray(result.blocks));
  assert.deepEqual(
    result.blocks.map((block) => block.type),
    [
      'summary',
      'callout',
      'callout',
      'table',
      'callout',
      'metric_row',
      'collapsible',
      'actions',
    ],
  );
});

test('S2-T1: detailed reproduces today pr-review buildBlocks order exactly', async () => {
  const input = representativeInput();
  const result = await composeDecisionSurface(input, { layoutHint: 'detailed' });
  assert.deepEqual(
    result.blocks.map((block) => block.type),
    [
      'summary',
      'callout',
      'callout',
      'table',
      'callout',
      'metric_row',
      'collapsible',
      'actions',
    ],
  );
});

test('S2-T1: compact folds passive evidence and keeps summary/metric_row/actions', async () => {
  const result = await composeDecisionSurface(representativeInput(), {
    layoutHint: 'compact',
  });
  assert.deepEqual(
    result.blocks.map((block) => block.type),
    ['summary', 'metric_row', 'actions'],
    'compact = summary → metric_row → actions, CI callout folded away',
  );
});

test('S2-T1: compact without KPI evidence keeps summary and actions only', async () => {
  const input = representativeInput();
  delete input.metrics;
  const result = await composeDecisionSurface(input, { layoutHint: 'compact' });
  assert.deepEqual(
    result.blocks.map((block) => block.type),
    ['summary', 'actions'],
    'no KPI evidence → summary → actions, still no CI callout',
  );
});

test('S2-T1: executive keeps summary, CI callout, metric_row and actions with one collapsible', async () => {
  const result = await composeDecisionSurface(representativeInput(), {
    layoutHint: 'executive',
  });
  assert.deepEqual(
    result.blocks.map((block) => block.type),
    [
      'summary',
      'callout',
      'metric_row',
      'collapsible',
      'actions',
    ],
  );
  assert.equal(result.blocks.filter((block) => block.type === 'callout').length, 1);
  const panels = result.blocks.filter((block) => block.type === 'collapsible');
  assert.equal(panels.length, 1);
  assert.match(panels[0].title, /Review/);
  assert.match(panels[0].title, /风险/);
  assert.match(panels[0].title, /证据/);
});

test('S2-T1: invalid layoutHint fails closed with INVALID_LAYOUT_HINT', async () => {
  // `undefined` is absent → the default 'detailed' applies (not an error).
  for (const hint of ['bogus', '', 'COMPACT', null]) {
    await assert.rejects(
      () => composeDecisionSurface(representativeInput(), { layoutHint: hint }),
      (error) => {
        assert.equal(error.code, 'INVALID_LAYOUT_HINT');
        return true;
      },
      `layoutHint ${JSON.stringify(hint)} must fail closed`,
    );
  }
});

test('S2-T1: core is deterministic — double compose is deep-equal', async () => {
  const input = representativeInput();
  const first = await composeDecisionSurface(input, { layoutHint: 'executive' });
  const second = await composeDecisionSurface(input, { layoutHint: 'executive' });
  assert.deepEqual(first, second);
});

test('S2-T1: core output passes validateBlocks and the profile allowlist', async () => {
  for (const hint of ['compact', 'executive', 'detailed']) {
    const result = await composeDecisionSurface(representativeInput(), {
      layoutHint: hint,
    });
    const validation = validateBlocks(result.blocks);
    assert.equal(validation.ok, true, `${hint}: ${JSON.stringify(validation.errors)}`);
    for (const block of result.blocks) {
      assert.ok(
        FEISHU_CARD_V2_PROFILE.allowed_block_types.includes(block.type),
        `disallowed block type ${block.type}`,
      );
    }
  }
});

test('S2-T1: core output is stable across object identity (no input mutation, no aliasing)', async () => {
  const input = representativeInput();
  const snapshot = JSON.stringify(input);
  await composeDecisionSurface(input, { layoutHint: 'detailed' });
  assert.equal(JSON.stringify(input), snapshot);
});

test('S2-T1: composer core module has zero LLM/network/random/wall-clock', async () => {
  const source = readFileSync(modulePath, 'utf8');
  // Strip comments so prose like "zero Math.random" cannot false-positive.
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  assert.equal(/fetch\s*\(/.test(code), false, 'no fetch calls');
  assert.equal(/Math\.random/.test(code), false, 'no Math.random');
  assert.equal(/new Date|Date\.now|performance\.now/.test(code), false, 'no wall-clock reads');
  assert.equal(/import\s+.*from\s+['"]https?:/.test(code), false, 'no network imports');
  assert.equal(/\bllm\b|openai|anthropic|gpt-/.test(code), false, 'no LLM references');
});

// ── Slice 2 (S2-T5b): public barrel re-exports ──

test('public barrel re-exports the compositional-UI runtime surface', async () => {
  const barrel = await import('../src/index.mjs');
  assert.equal(typeof barrel.FEISHU_CARD_V2_PROFILE, 'object');
  assert.equal(typeof barrel.createImCapabilityProfile, 'function');
  assert.equal(typeof barrel.ImCapabilityProfile, 'function');
  assert.equal(typeof barrel.measureCardBudget, 'function');
  assert.equal(typeof barrel.fitsCardBudget, 'function');
  assert.equal(typeof barrel.degradeCardBudget, 'function');
  assert.equal(typeof barrel.normalizeMarkdownForCard, 'function');
  assert.equal(typeof barrel.composeDecisionSurface, 'function');
  assert.equal(typeof barrel.composeDecisionSurfaceSync, 'function');
  assert.equal(typeof barrel.registerComposerAdapter, 'function');
  assert.equal(typeof barrel.getRegisteredComposerAdapter, 'function');
  // Existing surface stays intact (backward compatibility).
  assert.equal(typeof barrel.validateDecisionRequest, 'function');
  assert.equal(typeof barrel.HitlRequestStore, 'function');
  assert.equal(typeof barrel.compilePrReviewInput, 'function');
});

// ── Codex Round 1 review probes (P1-2..P1-5, P1-7) ──

test('P1-2: timeoutMs null disables the guard for that invocation (a 330 ms adapter is adopted)', async () => {
  const { registerComposerAdapter } = await import('../src/ui-composer.mjs');
  registerComposerAdapter({
    name: 'probe-null-timeout',
    compose: () => new Promise((resolve) => setTimeout(() => {
      resolve([{ type: 'summary', markdown: 'ADAPTER-OK' }]);
    }, 330)),
  });
  const result = await composeDecisionSurface(representativeInput(), {
    adapter: 'probe-null-timeout',
    timeoutMs: null,
  });
  assert.equal(result.source, 'adapter', 'guard disabled by explicit null');
  assert.equal(result.warnings.length, 0, 'no fallback warning');
});

test('P1-3: compact emits summary → metric_row (KPI) → actions with NO CI callout', async () => {
  const result = await composeDecisionSurface(representativeInput(), {
    layoutHint: 'compact',
  });
  assert.deepEqual(
    result.blocks.map((block) => block.type),
    ['summary', 'metric_row', 'actions'],
    'compact must not emit a CI callout (ADR-CU-007 rule table)',
  );
});

test('P1-3: compact without KPI evidence emits summary → actions only', async () => {
  const input = representativeInput();
  delete input.metrics;
  const result = await composeDecisionSurface(input, { layoutHint: 'compact' });
  assert.deepEqual(
    result.blocks.map((block) => block.type),
    ['summary', 'actions'],
  );
});

test('P1-4: executive preserves ALL evidence chunks (20k diff + 20k evidence)', async () => {
  const input = representativeInput({
    diffSummary: 'D'.repeat(20_000),
    evidenceMarkdown: 'E'.repeat(20_000),
    review: null,
  });
  const result = await composeDecisionSurface(input, { layoutHint: 'executive' });
  assert.equal(result.ok !== false, true);
  const allMarkdown = result.blocks
    .filter((block) => block.type === 'collapsible')
    .map((block) => block.markdown)
    .join('\n');
  assert.ok(
    allMarkdown.includes('D'.repeat(1000)),
    'diff content preserved',
  );
  assert.ok(
    allMarkdown.includes('E'.repeat(1000)),
    'evidence content preserved (never silently dropped)',
  );
});

test('P1-5: core composition respects profile.allowed_block_types (restricted profile)', async () => {
  const { createImCapabilityProfile } = await import('../src/im-capability.mjs');
  const restricted = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    allowed_block_types: ['summary'],
  });
  const result = await composeDecisionSurface(representativeInput(), {
    profile: restricted,
    layoutHint: 'detailed',
  });
  assert.ok(
    result.blocks.every((block) => restricted.allowed_block_types.includes(block.type)),
    'every emitted block must be allowlisted by the injected profile',
  );
});

test('P1-3: adapter fallback output is filtered by profile.allowed_block_types and byte-identical to no-adapter core', async () => {
  const { createImCapabilityProfile } = await import('../src/im-capability.mjs');
  const { registerComposerAdapter } = await import('../src/ui-composer.mjs');
  const restricted = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    allowed_block_types: ['summary'],
  });
  registerComposerAdapter({
    name: 'probe-r2-restricted-throw',
    compose: () => { throw new Error('boom'); },
  });
  const noAdapter = await composeDecisionSurface(representativeInput(), {
    profile: restricted,
    layoutHint: 'detailed',
  });
  const fallback = await composeDecisionSurface(representativeInput(), {
    profile: restricted,
    layoutHint: 'detailed',
    adapter: 'probe-r2-restricted-throw',
  });
  assert.equal(fallback.source, 'core');
  assert.deepEqual(
    fallback.blocks,
    noAdapter.blocks,
    'fallback must be byte-identical to the no-adapter core under a restricted profile',
  );
  assert.deepEqual(
    fallback.blocks.map((block) => block.type),
    ['summary'],
    'fallback blocks must be allowlisted (no callout/actions smuggled in)',
  );
  assert.deepEqual(fallback.warnings, [
    { code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'error', adapter: 'probe-r2-restricted-throw' },
  ]);
});

test('P1-4: max_block_markdown: 100 core output passes validateBlocks (never 305 invalid blocks)', async () => {
  const { createImCapabilityProfile } = await import('../src/im-capability.mjs');
  const tiny = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    max_block_markdown: 100,
  });
  const input = representativeInput({ risks: ['x'.repeat(300)] });
  const worker = composeDecisionSurface(input, {
    profile: tiny,
    layoutHint: 'detailed',
  });
  const result = await Promise.race([
    worker,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('P1-7: composer hung > 2s')), 2000),
    ),
  ]);
  assert.ok(Array.isArray(result.blocks), 'composer returned blocks without hanging');
  const validation = validateBlocks(result.blocks);
  assert.equal(validation.ok, true, `tiny-profile blocks must be valid: ${JSON.stringify(validation.errors)}`);
  assert.ok(
    result.blocks.length <= 64,
    `at most ${64} blocks (got ${result.blocks.length})`,
  );
  for (const block of result.blocks) {
    if (typeof block.markdown === 'string') {
      assert.ok(block.markdown.length > 0, 'no empty markdown blocks');
    }
  }
  // A 100-char limit cannot hold even the minimal summary (CJK verdict) or a
  // 300-char risk line; the composer merges them into valid non-empty blocks
  // and the renderer truncates — content stays visible, output stays valid.
});

// ── Codex Round 3 review probes (P1-1: small max_block_markdown + long evidence) ──

test('P1-1: max_block_markdown 100 + 20k diff produces blocks within the schema limit', async () => {
  const { createImCapabilityProfile } = await import('../src/im-capability.mjs');
  const tiny = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    max_block_markdown: 100,
  });
  const input = representativeInput({
    diffSummary: 'D'.repeat(20_000),
    evidenceMarkdown: null,
    review: null,
    risks: [],
    checks: [],
    metrics: undefined,
  });
  const result = await composeDecisionSurface(input, {
    profile: tiny,
    layoutHint: 'detailed',
  });
  assert.equal(result.source, 'core');
  const validation = validateBlocks(result.blocks);
  assert.equal(validation.ok, true, `tiny-profile blocks must be valid: ${JSON.stringify(validation.errors)}`);
  assert.ok(result.blocks.length <= 64, `at most 64 blocks (got ${result.blocks.length})`);
  assert.ok(
    result.blocks.some((block) => block.type === 'actions'),
    'the actions decision block must survive',
  );
  for (const block of result.blocks) {
    if (typeof block.markdown === 'string') {
      assert.ok(
        block.markdown.length <= Math.min(tiny.max_block_markdown, 20_000),
        `block markdown must fit the profile limit (got ${block.markdown.length})`,
      );
    }
  }
});

test('P1-1: max_block_markdown 100 + 20k diff + 20k evidence stays valid', async () => {
  const { createImCapabilityProfile } = await import('../src/im-capability.mjs');
  const tiny = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    max_block_markdown: 100,
  });
  const input = representativeInput({
    diffSummary: 'D'.repeat(20_000),
    evidenceMarkdown: 'E'.repeat(20_000),
    review: null,
    risks: [],
    checks: [],
    metrics: undefined,
  });
  const result = await composeDecisionSurface(input, {
    profile: tiny,
    layoutHint: 'detailed',
  });
  assert.equal(result.source, 'core');
  const validation = validateBlocks(result.blocks);
  assert.equal(validation.ok, true, `tiny-profile blocks must be valid: ${JSON.stringify(validation.errors)}`);
  assert.ok(result.blocks.length <= 64, `at most 64 blocks (got ${result.blocks.length})`);
  assert.ok(
    result.blocks.some((block) => block.type === 'actions'),
    'the actions decision block must survive',
  );
  for (const block of result.blocks) {
    if (typeof block.markdown === 'string') {
      assert.ok(
        block.markdown.length <= Math.min(tiny.max_block_markdown, 20_000),
        `block markdown must fit the profile limit (got ${block.markdown.length})`,
      );
    }
  }
});

test('P1-1: max_block_markdown 300/500 + 20k diff + 20k evidence never drops actions and stays valid', async () => {
  const { createImCapabilityProfile } = await import('../src/im-capability.mjs');
  for (const maxBlockMarkdown of [300, 500]) {
    const profile = createImCapabilityProfile({
      ...FEISHU_CARD_V2_PROFILE,
      max_block_markdown: maxBlockMarkdown,
    });
    const input = representativeInput({
      diffSummary: 'D'.repeat(20_000),
      evidenceMarkdown: 'E'.repeat(20_000),
      review: null,
      risks: [],
      checks: [],
      metrics: undefined,
    });
    const result = await composeDecisionSurface(input, {
      profile,
      layoutHint: 'detailed',
    });
    assert.equal(result.source, 'core');
    const validation = validateBlocks(result.blocks);
    assert.equal(
      validation.ok,
      true,
      `max_block_markdown ${maxBlockMarkdown}: ${JSON.stringify(validation.errors)}`,
    );
    assert.ok(result.blocks.length <= 64, `at most 64 blocks (got ${result.blocks.length})`);
    assert.ok(
      result.blocks.some((block) => block.type === 'actions'),
      `max_block_markdown ${maxBlockMarkdown}: actions must never be dropped`,
    );
    for (const block of result.blocks) {
      if (typeof block.markdown === 'string') {
        assert.ok(
          block.markdown.length <= Math.min(profile.max_block_markdown, 20_000),
          `max_block_markdown ${maxBlockMarkdown}: block markdown must fit the profile limit (got ${block.markdown.length})`,
        );
      }
    }
  }
});

test('P1-1: sync core entry enforces the same limits for a tiny profile', async () => {
  const { createImCapabilityProfile } = await import('../src/im-capability.mjs');
  const tiny = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    max_block_markdown: 100,
  });
  const input = representativeInput({
    diffSummary: 'D'.repeat(20_000),
    evidenceMarkdown: 'E'.repeat(20_000),
    review: null,
    risks: [],
    checks: [],
    metrics: undefined,
  });
  const result = composeDecisionSurfaceSync(input, {
    profile: tiny,
    layoutHint: 'detailed',
  });
  const validation = validateBlocks(result.blocks);
  assert.equal(validation.ok, true, `sync tiny-profile blocks must be valid: ${JSON.stringify(validation.errors)}`);
  assert.ok(result.blocks.length <= 64);
  assert.ok(result.blocks.some((block) => block.type === 'actions'));
    for (const block of result.blocks) {
      if (typeof block.markdown === 'string') {
        assert.ok(
          block.markdown.length <= Math.min(tiny.max_block_markdown, 20_000),
          `sync block markdown must fit the profile limit (got ${block.markdown.length})`,
        );
      }
    }
  });

test('executiveFoldBlock passes maxMarkdown to riskCalloutBlocks and avoids inflating executive chunks to 64 blocks under max_block_markdown: 300', async () => {
  const { createImCapabilityProfile } = await import('../src/im-capability.mjs');
  const profile = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    max_block_markdown: 300,
  });
  // Long risk lines (> chunkLimit = 44) that previously went uncapped when
  // executiveFoldBlock omitted the 3rd maxMarkdown argument to riskCalloutBlocks,
  // inflating executive collapsible chunks all the way to the 64-block cap.
  const longRisks = Array.from(
    { length: 20 },
    (_, i) => `Risk ${i + 1}: ${'R'.repeat(200)}`,
  );
  const input = representativeInput({
    risks: longRisks,
    review: null,
    diffSummary: null,
    evidenceMarkdown: null,
    checks: [],
    metrics: undefined,
  });
  const result = await composeDecisionSurface(input, {
    profile,
    layoutHint: 'executive',
  });
  assert.equal(result.source, 'core');
  assert.deepEqual(result.warnings, []);
  const validation = validateBlocks(result.blocks);
  assert.equal(
    validation.ok,
    true,
    `executive blocks must be valid: ${JSON.stringify(validation.errors)}`,
  );
  const collapsibles = result.blocks.filter((b) => b.type === 'collapsible');
  // With maxMarkdown (300) passed into riskCalloutBlocks, the merged risk text
  // is capped at 300 chars before folding into executive chunks (~8 chunks
  // instead of inflating to the 64-block schema cap).
  assert.ok(
    result.blocks.length < 20,
    `expected compact executive block count well below 64 (got ${result.blocks.length})`,
  );
  assert.ok(
    collapsibles.length >= 1 && collapsibles.length < 16,
    `expected bounded executive collapsible chunks (got ${collapsibles.length})`,
  );
  for (const block of result.blocks) {
    if (typeof block.markdown === 'string') {
      assert.ok(
        block.markdown.length <= profile.max_block_markdown,
        `block markdown must fit max_block_markdown 300 (got ${block.markdown.length})`,
      );
    }
  }
});
