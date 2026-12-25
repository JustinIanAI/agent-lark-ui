import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { composeDecisionSurface, composeDecisionSurfaceSync, registerComposerAdapter } from '../src/ui-composer.mjs';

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
    risks: ['需要观察灰度指标'],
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

async function coreBlocks(input, options = {}) {
  return (await composeDecisionSurface(input, options)).blocks;
}

test('S2-T2: absent adapter is the normal path — core verbatim, zero warnings', async () => {
  const input = representativeInput();
  const core = await coreBlocks(input);
  const result = await composeDecisionSurface(input);
  assert.equal(result.source, 'core');
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.blocks, core);
  assert.equal('adapter' in result, false);
});

test('S2-T2: valid sync adapter output is used verbatim', async () => {
  const input = representativeInput();
  const core = await coreBlocks(input);
  const adapterBlocks = [
    { type: 'summary', markdown: 'Adapter summary' },
    { type: 'actions', request: input.request },
  ];
  const result = await composeDecisionSurface(input, {
    adapter: { name: 'sync-ok', compose: () => adapterBlocks },
  });
  assert.equal(result.source, 'adapter');
  assert.equal(result.adapter_name, 'sync-ok');
  assert.deepEqual(result.blocks, adapterBlocks);
  assert.deepEqual(result.warnings, []);
  assert.notDeepEqual(result.blocks, core);
});

test('S2-T2: valid async adapter that resolves fast wins', async () => {
  const input = representativeInput();
  const adapterBlocks = [
    { type: 'summary', markdown: 'Async adapter summary' },
    { type: 'actions', request: input.request },
  ];
  const result = await composeDecisionSurface(input, {
    adapter: {
      name: 'async-ok',
      compose: async () => adapterBlocks,
    },
    timeoutMs: 500,
  });
  assert.equal(result.source, 'adapter');
  assert.deepEqual(result.blocks, adapterBlocks);
  assert.deepEqual(result.warnings, []);
});

test('S2-T2: slow async adapter falls back with reason timeout', async () => {
  const input = representativeInput();
  const core = await coreBlocks(input);
  const result = await composeDecisionSurface(input, {
    adapter: {
      name: 'async-slow',
      compose: () => new Promise((resolve) => setTimeout(resolve, 400)),
    },
    timeoutMs: 20,
  });
  assert.equal(result.source, 'core');
  assert.deepEqual(result.blocks, core);
  assert.deepEqual(result.warnings, [
    {
      code: 'COMPOSER_ADAPTER_FALLBACK',
      reason: 'timeout',
      adapter: 'async-slow',
    },
  ]);
});

test('S2-T2: adapter that throws falls back with reason error', async () => {
  const input = representativeInput();
  const core = await coreBlocks(input);
  const result = await composeDecisionSurface(input, {
    adapter: {
      name: 'async-throw',
      compose: () => {
        throw new Error('adapter exploded');
      },
    },
  });
  assert.equal(result.source, 'core');
  assert.deepEqual(result.blocks, core);
  assert.deepEqual(result.warnings, [
    {
      code: 'COMPOSER_ADAPTER_FALLBACK',
      reason: 'error',
      adapter: 'async-throw',
    },
  ]);
});

test('S2-T2: async adapter that rejects falls back with reason error', async () => {
  const input = representativeInput();
  const core = await coreBlocks(input);
  const result = await composeDecisionSurface(input, {
    adapter: {
      name: 'async-reject',
      compose: async () => {
        throw new Error('rejected');
      },
    },
    timeoutMs: 500,
  });
  assert.equal(result.source, 'core');
  assert.deepEqual(result.blocks, core);
  assert.deepEqual(result.warnings, [
    {
      code: 'COMPOSER_ADAPTER_FALLBACK',
      reason: 'error',
      adapter: 'async-reject',
    },
  ]);
});

test('S2-T2: invalid adapter output fails closed with reason invalid_output', async () => {
  const input = representativeInput();
  const core = await coreBlocks(input);
  const cases = [
    { name: 'unknown-type', blocks: [{ type: 'nope', markdown: 'x' }] },
    { name: 'empty', blocks: [] },
    { name: 'null', blocks: null },
    { name: 'not-array', blocks: { type: 'summary' } },
    {
      name: 'invalid-block',
      blocks: [{ type: 'summary', markdown: 'x', extra: 'field' }],
    },
    {
      name: 'bad-request',
      blocks: [{ type: 'actions', request: { request_id: 1 } }],
    },
  ];
  for (const entry of cases) {
    const result = await composeDecisionSurface(input, {
      adapter: { name: entry.name, compose: () => entry.blocks },
    });
    assert.equal(result.source, 'core', entry.name);
    assert.deepEqual(result.blocks, core, entry.name);
    assert.deepEqual(
      result.warnings,
      [
        {
          code: 'COMPOSER_ADAPTER_FALLBACK',
          reason: 'invalid_output',
          adapter: entry.name,
        },
      ],
      entry.name,
    );
  }
});

test('S2-T2: disallowed block type (not in profile allowlist) falls back', async () => {
  const input = representativeInput();
  // 'actions' is allowlisted, but a profile that disallows it must reject it.
  const result = await composeDecisionSurface(input, {
    profile: {
      ...requireProfile(),
      allowed_block_types: ['summary'],
    },
    adapter: {
      name: 'disallowed-type',
      compose: () => [
        { type: 'summary', markdown: 'ok' },
        { type: 'actions', request: input.request },
      ],
    },
  });
  assert.equal(result.source, 'core');
  assert.deepEqual(result.warnings, [
    {
      code: 'COMPOSER_ADAPTER_FALLBACK',
      reason: 'invalid_output',
      adapter: 'disallowed-type',
    },
  ]);
});

test('S2-T2: timeoutMs 0 with a sync adapter still runs it inline (sync untimed)', async () => {
  const input = representativeInput();
  const adapterBlocks = [
    { type: 'summary', markdown: 'Sync under zero budget' },
    { type: 'actions', request: input.request },
  ];
  const result = await composeDecisionSurface(input, {
    adapter: { name: 'sync-zero', compose: () => adapterBlocks },
    timeoutMs: 0,
  });
  assert.equal(result.source, 'adapter');
  assert.deepEqual(result.blocks, adapterBlocks);
  assert.deepEqual(result.warnings, []);
});

test('S2-T2: async adapter with timeoutMs 0 / negative / NaN uses the default 250ms', async () => {
  const input = representativeInput();
  const core = await coreBlocks(input);
  for (const timeoutMs of [0, -5, Number.NaN]) {
    const result = await composeDecisionSurface(input, {
      adapter: {
        name: 'async-wedged',
        compose: () => new Promise((resolve) => setTimeout(resolve, 400)),
      },
      timeoutMs,
    });
    assert.equal(result.source, 'core', `timeoutMs=${timeoutMs}`);
    assert.deepEqual(result.blocks, core, `timeoutMs=${timeoutMs}`);
    assert.deepEqual(
      result.warnings,
      [
        {
          code: 'COMPOSER_ADAPTER_FALLBACK',
          reason: 'timeout',
          adapter: 'async-wedged',
        },
      ],
      `timeoutMs=${timeoutMs}`,
    );
  }
});

test('S2-T2: timeoutMs null disables the guard for that invocation', async () => {
  const input = representativeInput();
  const adapterBlocks = [
    { type: 'summary', markdown: 'Slow but allowed' },
    { type: 'actions', request: input.request },
  ];
  const result = await composeDecisionSurface(input, {
    adapter: {
      name: 'async-null-budget',
      compose: () => new Promise((resolve) => setTimeout(() => resolve(adapterBlocks), 30)),
    },
    timeoutMs: null,
  });
  assert.equal(result.source, 'adapter');
  assert.deepEqual(result.blocks, adapterBlocks);
  assert.deepEqual(result.warnings, []);
});

test('S2-T2: timeoutMs above the 10000ms hard cap clamps to the cap', async () => {
  const input = representativeInput();
  const core = await coreBlocks(input);
  const t0 = Date.now();
  // A never-settling adapter can only be cut off by the guard; with
  // timeoutMs 999_999 the composer must clamp to the 10 000 ms cap and fall
  // back instead of holding the send open indefinitely.
  const result = await composeDecisionSurface(input, {
    adapter: {
      name: 'async-over-cap',
      compose: () => new Promise(() => {}),
    },
    timeoutMs: 999_999,
  });
  const elapsed = Date.now() - t0;
  assert.equal(result.source, 'core');
  assert.deepEqual(result.blocks, core);
  assert.deepEqual(result.warnings, [
    {
      code: 'COMPOSER_ADAPTER_FALLBACK',
      reason: 'timeout',
      adapter: 'async-over-cap',
    },
  ]);
  assert.ok(elapsed >= 9900 && elapsed < 15_000, `elapsed=${elapsed} must reflect the 10000ms clamped cap`);
});

test('S2-T2: fallback output is byte-identical to the no-adapter output', async () => {
  const input = representativeInput();
  const noAdapter = await composeDecisionSurface(input, { layoutHint: 'compact' });
  const fallback = await composeDecisionSurface(input, {
    layoutHint: 'compact',
    adapter: {
      name: 'boom',
      compose: () => {
        throw new Error('x');
      },
    },
  });
  assert.deepEqual(fallback.blocks, noAdapter.blocks);
  assert.deepEqual(noAdapter.warnings, []);
  assert.equal(fallback.warnings.length, 1);
});

test('S2-T2: registerComposerAdapter resolves names and duplicate names fail closed', async () => {
  const input = representativeInput();
  const adapterBlocks = [
    { type: 'summary', markdown: 'Registered adapter summary' },
    { type: 'actions', request: input.request },
  ];
  registerComposerAdapter({
    name: 'registered-ok',
    compose: () => adapterBlocks,
  });
  // The wire carries the NAME only; the composer resolves it against the
  // programmatic registry and uses the adapter output verbatim.
  const result = await composeDecisionSurface(input, {
    adapter: 'registered-ok',
  });
  assert.equal(result.source, 'adapter');
  assert.equal(result.adapter_name, 'registered-ok');
  assert.deepEqual(result.blocks, adapterBlocks);
  assert.deepEqual(result.warnings, []);
  assert.throws(
    () => registerComposerAdapter({ name: 'registered-ok', compose: () => adapterBlocks }),
    /** @type {(error: any) => any} */ ((error) => error.code === 'DUPLICATE_COMPOSER_ADAPTER'),
  );
  // An unknown registered name is NOT an adapter — it is the absent-adapter
  // normal path (core, zero warnings), never a fallback warning.
  const unknown = await composeDecisionSurface(input, {
    adapter: 'not-registered-anywhere',
  });
  assert.equal(unknown.source, 'core');
  assert.deepEqual(unknown.warnings, []);
});

test('S2-T2: composer module source keeps zero LLM/network/random/wall-clock', async () => {
  const source = readFileSync(modulePath, 'utf8');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.equal(/fetch\s*\(/.test(code), false);
  assert.equal(/Math\.random/.test(code), false);
  assert.equal(/new Date|Date\.now|performance\.now/.test(code), false);
  assert.equal(/import\s+.*from\s+['"]https?:/.test(code), false);
});

function requireProfile() {
  // Lazy require via dynamic import would break sync test flow; the composer
  // defaults to FEISHU_CARD_V2_PROFILE so a minimal valid profile suffices.
  return {
    profile_id: 'test',
    card_byte_limit: 28672,
    element_limit: 200,
    native_table_max_columns: 5,
    native_table_max_rows: 100,
    native_table_max_cell_visual_width: 32,
    max_block_markdown: 20000,
    max_blocks: 64,
    max_block_depth: 2,
    allowed_block_types: [
      'summary',
      'table',
      'callout',
      'collapsible',
      'image',
      'divider',
      'actions',
      'metric_row',
      'checklist',
      'diff_summary',
      'review_bug_matrix',
    ],
  };
}

// ── Codex Round 1 review probes (P1-1, P1-2) ──

test('P1-1: the adapter seam is live — an explicit adapter is invoked, not silently dropped', async () => {
  const { registerComposerAdapter, composeDecisionSurface } = await import('../src/ui-composer.mjs');
  registerComposerAdapter({
    name: 'probe-live-seam',
    compose: () => [{ type: 'summary', markdown: 'ADAPTER-PROBE-MARKER' }],
  });
  const result = await composeDecisionSurface(representativeInput(), {
    adapter: 'probe-live-seam',
  });
  assert.equal(result.source, 'adapter');
  assert.equal(result.blocks[0].markdown, 'ADAPTER-PROBE-MARKER');
  assert.deepEqual(result.warnings, []);
});

test('P1-1: a throwing adapter falls back to core with exactly one COMPOSER_ADAPTER_FALLBACK warning', async () => {
  const { registerComposerAdapter, composeDecisionSurface } = await import('../src/ui-composer.mjs');
  registerComposerAdapter({
    name: 'probe-throwing-seam',
    compose: () => {
      throw new Error('adapter exploded');
    },
  });
  const expected = composeDecisionSurfaceSync(representativeInput(), {
    layoutHint: 'detailed',
  }).blocks;
  const result = await composeDecisionSurface(representativeInput(), {
    adapter: 'probe-throwing-seam',
  });
  assert.equal(result.source, 'core');
  assert.deepEqual(result.blocks, expected, 'fallback is byte-identical to core');
  assert.deepEqual(result.warnings, [
    { code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'error', adapter: 'probe-throwing-seam' },
  ]);
});

test('P1-2: timeoutMs 0 / negative / NaN fall back to the default 250 ms guard (never a zero budget)', async () => {
  const { registerComposerAdapter, composeDecisionSurface } = await import('../src/ui-composer.mjs');
  registerComposerAdapter({
    name: 'probe-slow-seam',
    compose: () => new Promise((resolve) => setTimeout(() => resolve([{ type: 'summary', markdown: 'LATE' }]), 330)),
  });
  for (const bad of [0, -5, NaN]) {
    const result = await composeDecisionSurface(representativeInput(), {
      adapter: 'probe-slow-seam',
      timeoutMs: bad,
    });
    assert.equal(result.source, 'core', `timeoutMs ${bad} must not race a zero/negative budget`);
    assert.equal(result.warnings[0]?.reason, 'timeout');
  }
});
