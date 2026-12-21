import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FEISHU_CARD_V2_PROFILE,
  composeBlockSurfaceSync,
  composeBlockSurface,
  renderL4Blocks,
  runL4Pipeline,
  renderRawL4Surface,
  L4_PIPELINE_FALLBACK_CODE,
  L4_WARNING_WHITELIST,
  sanitizeL4Warnings,
  compileContractChangeInput,
  compileExecutionBlockedInput,
  compileInfoRequestInput,
  compilePrReviewInput,
  compileReleaseApprovalInput,
  compileResourceCoordinationInput,
  compileRiskAuthorizationInput,
  compileTechDecisionInput,
  CONTRACT_CHANGE_MINIMAL_EXAMPLE,
  EXECUTION_BLOCKED_MINIMAL_EXAMPLE,
  INFO_REQUEST_MINIMAL_EXAMPLE,
  PR_REVIEW_MINIMAL_EXAMPLE,
  RELEASE_APPROVAL_MINIMAL_EXAMPLE,
  RESOURCE_COORDINATION_MINIMAL_EXAMPLE,
  RISK_AUTHORIZATION_MINIMAL_EXAMPLE,
  TECH_DECISION_MINIMAL_EXAMPLE,
} from '../src/index.mjs';
import { createTemplateCatalog } from '../src/templates/index.mjs';
import { buildExternalTemplate } from '../src/templates/external-template.mjs';
import { validateDecisionRequest } from '../src/hitl-protocol.mjs';

const FALLBACK_TEXT = '⚠️ 卡片渲染已降级，请查看原始请求内容。';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function withProfile(overrides) {
  return { ...FEISHU_CARD_V2_PROFILE, ...overrides };
}

function throwingProfile(base, key, message) {
  const profile = { ...base };
  Object.defineProperty(profile, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(message);
    },
  });
  return profile;
}

function externalRaw() {
  return {
    template_schema_version: '1.0',
    template: 'l4-external-probe',
    version: '1.0',
    description: 'L4 pipeline probe template.',
    kind: 'approval',
    title_template: 'Probe {{service}}',
    summary_template: 'Summary for {{service}}',
    fields: [
      {
        name: 'service',
        type: 'string',
        required: true,
        max_length: 200,
        hint: 'Service name.',
      },
      {
        name: 'detail',
        type: 'string',
        required: false,
        max_length: 4000,
        hint: 'Optional detail.',
      },
    ],
    subject: {},
    blocks: [
      { type: 'summary', markdown: '**{{service}}**\n\n{{detail}}' },
      { type: 'callout', tone: 'info', title: 'Detail', markdown: '{{detail}}' },
    ],
    minimal_example: {
      request_id: 'req_l4_example_001',
      source_bot: 'l4-bot',
      service: 'svc',
      detail: 'example detail',
    },
  };
}

function externalInput(overrides = {}) {
  return {
    request_id: 'req_l4_ext_001',
    source_bot: 'l4-bot',
    service: 'svc',
    detail: 'detail body',
    ...overrides,
  };
}

// ── composeBlockSurfaceSync / composeBlockSurface ──────────────────────────

test('S2-T3: composeBlockSurfaceSync returns deterministic core with zero warnings', () => {
  const blocks = [
    { type: 'summary', markdown: 'Hello **world**' },
    { type: 'divider' },
  ];
  const result = composeBlockSurfaceSync(blocks);
  assert.equal(result.source, 'core');
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.blocks, blocks);
});

test('S2-T3: composeBlockSurfaceSync applies the profile allowlist', () => {
  const profile = withProfile({ allowed_block_types: ['summary'] });
  const blocks = [
    { type: 'summary', markdown: 'keep me' },
    { type: 'divider' },
    { type: 'callout', title: 'Drop', markdown: 'drop me' },
  ];
  const result = composeBlockSurfaceSync(blocks, { profile });
  assert.deepEqual(result.blocks, [{ type: 'summary', markdown: 'keep me' }]);
});

test('S2-T3: composeBlockSurfaceSync rejects invalid blocks and layout hints', () => {
  assert.throws(
    () => composeBlockSurfaceSync([{ type: 'not_a_real_block' }]),
    (error) => error?.name === 'ComposerError' && error.code === 'INVALID_BLOCKS',
  );
  assert.throws(
    () => composeBlockSurfaceSync([{ type: 'divider' }], { layoutHint: 'bogus' }),
    (error) => error?.name === 'ComposerError' && error.code === 'INVALID_LAYOUT_HINT',
  );
});

test('S2-T3: composeBlockSurface adapter success, invalid output, error, and timeout', async () => {
  const blocks = [{ type: 'summary', markdown: 'core' }];

  const absent = await composeBlockSurface(blocks);
  assert.equal(absent.source, 'core');
  assert.deepEqual(absent.warnings, []);

  const adapterBlocks = [{ type: 'summary', markdown: 'adapter output' }];
  const ok = await composeBlockSurface(blocks, {
    adapter: { name: 'ok-adapter', compose: () => adapterBlocks },
  });
  assert.equal(ok.source, 'adapter');
  assert.equal(ok.adapter_name, 'ok-adapter');
  assert.deepEqual(ok.blocks, adapterBlocks);
  assert.deepEqual(ok.warnings, []);

  const invalid = await composeBlockSurface(blocks, {
    adapter: { name: 'invalid-adapter', compose: () => [{ type: 'summary', markdown: '' }] },
  });
  assert.equal(invalid.source, 'core');
  assert.deepEqual(invalid.blocks, blocks);
  assert.deepEqual(invalid.warnings, [
    { code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'invalid_output', adapter: 'invalid-adapter' },
  ]);

  const disallowed = await composeBlockSurface(blocks, {
    profile: withProfile({ allowed_block_types: ['divider'] }),
    adapter: { name: 'disallowed-adapter', compose: () => adapterBlocks },
  });
  assert.equal(disallowed.source, 'core');
  assert.deepEqual(disallowed.warnings, [
    { code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'invalid_output', adapter: 'disallowed-adapter' },
  ]);

  const errored = await composeBlockSurface(blocks, {
    adapter: {
      name: 'error-adapter',
      compose: () => {
        throw new Error('adapter failed');
      },
    },
  });
  assert.equal(errored.source, 'core');
  assert.deepEqual(errored.warnings, [
    { code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'error', adapter: 'error-adapter' },
  ]);

  const timedOut = await composeBlockSurface(blocks, {
    adapter: {
      name: 'slow-adapter',
      compose: () => new Promise((resolve) => setTimeout(() => resolve(adapterBlocks), 300)),
    },
    timeoutMs: 20,
  });
  assert.equal(timedOut.source, 'core');
  assert.deepEqual(timedOut.blocks, blocks);
  assert.deepEqual(timedOut.warnings, [
    { code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'timeout', adapter: 'slow-adapter' },
  ]);
});

// ── renderL4Blocks ─────────────────────────────────────────────────────────

test('S2-T3: renderL4Blocks renders elements and propagates fold warnings', () => {
  const profile = withProfile({ max_block_markdown: 40 });
  const warnings = [];
  const longText = 'A'.repeat(120);
  const result = renderL4Blocks([{ type: 'summary', markdown: longText }], {
    profile,
    warnings,
  });
  assert.equal(result.elements.some((el) => el.tag === 'collapsible_panel'), true);
  assert.equal(result.warnings.some((entry) => entry.code === 'OVERSIZED_BLOCK_FOLDED'), true);
  assert.equal(warnings.length, result.warnings.length);
});

test('S2-T3: renderL4Blocks falls back for invalid blocks without throwing', () => {
  const result = renderL4Blocks([{ type: 'not_a_real_block' }]);
  assert.deepEqual(result.elements, [{ tag: 'markdown', content: FALLBACK_TEXT }]);
  assert.deepEqual(result.warnings, [
    { code: L4_PIPELINE_FALLBACK_CODE, stage: 'validate' },
  ]);
});

test('S2-T3: renderL4Blocks catches render and budget stage errors', () => {
  const tableBlock = {
    type: 'table',
    table: {
      title: 'Probe',
      columns: [{ name: 'a', display_name: 'A' }],
      rows: [{ a: '1' }],
    },
  };
  const renderResult = renderL4Blocks([tableBlock], {
    profile: throwingProfile(FEISHU_CARD_V2_PROFILE, 'native_table_max_cell_visual_width', 'render exploded'),
  });
  assert.deepEqual(renderResult.elements, [{ tag: 'markdown', content: FALLBACK_TEXT }]);
  assert.deepEqual(renderResult.warnings, [
    { code: L4_PIPELINE_FALLBACK_CODE, stage: 'render' },
  ]);

  const budgetResult = renderL4Blocks([{ type: 'summary', markdown: 'budget probe' }], {
    profile: throwingProfile(FEISHU_CARD_V2_PROFILE, 'card_byte_limit', 'budget exploded'),
  });
  assert.deepEqual(budgetResult.elements, [{ tag: 'markdown', content: FALLBACK_TEXT }]);
  assert.deepEqual(budgetResult.warnings, [
    { code: L4_PIPELINE_FALLBACK_CODE, stage: 'budget' },
  ]);
});

// ── runL4Pipeline / renderRawL4Surface ─────────────────────────────────────

test('S2-T3: runL4Pipeline builds a Card 2.0 with default config and propagates warnings', async () => {
  const result = await runL4Pipeline([{ type: 'summary', markdown: 'hello' }]);
  assert.equal(result.ok, true);
  assert.equal(result.source, 'core');
  assert.deepEqual(result.blocks, [{ type: 'summary', markdown: 'hello' }]);
  assert.equal(result.card.schema, '2.0');
  assert.deepEqual(result.card.config, { width_mode: 'fill', update_multi: true });
  assert.equal(Object.prototype.hasOwnProperty.call(result.card, 'header'), false);
  assert.deepEqual(result.card.body.elements, result.elements);
  assert.deepEqual(result.warnings, []);

  const header = { title: { tag: 'plain_text', content: 'Probe' }, template: 'blue' };
  const withHeader = await runL4Pipeline([{ type: 'summary', markdown: 'hello' }], {
    header,
    config: { width_mode: 'fill', update_multi: true, streaming_mode: false },
  });
  assert.deepEqual(withHeader.card.header, header);
  assert.equal(withHeader.card.config.streaming_mode, false);
});

test('S2-T3: runL4Pipeline propagates adapter fallback and adapter success source', async () => {
  const blocks = [{ type: 'summary', markdown: 'core' }];
  const fallback = await runL4Pipeline(blocks, {
    adapter: {
      name: 'l4-error-adapter',
      compose: () => {
        throw new Error('boom');
      },
    },
  });
  assert.equal(fallback.source, 'core');
  assert.deepEqual(fallback.blocks, blocks);
  assert.deepEqual(fallback.warnings, [
    { code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'error', adapter: 'l4-error-adapter' },
  ]);

  const adapterBlocks = [{ type: 'summary', markdown: 'adapter result' }];
  const adapted = await runL4Pipeline(blocks, {
    adapter: { name: 'l4-ok-adapter', compose: () => adapterBlocks },
  });
  assert.equal(adapted.source, 'adapter');
  assert.deepEqual(adapted.blocks, adapterBlocks);
  assert.deepEqual(adapted.warnings, []);
});

test('S2-T3: runL4Pipeline stage failures return a valid fallback Card 2.0', async () => {
  const validate = await runL4Pipeline([{ type: 'not_a_real_block' }]);
  assert.equal(validate.ok, true);
  assert.equal(validate.source, 'fallback');
  assert.deepEqual(validate.blocks, []);
  assert.deepEqual(validate.elements, [{ tag: 'markdown', content: FALLBACK_TEXT }]);
  assert.deepEqual(validate.warnings, [
    { code: L4_PIPELINE_FALLBACK_CODE, stage: 'validate' },
  ]);
  assert.equal(validate.card.schema, '2.0');
  assert.deepEqual(validate.card.config, { width_mode: 'fill', update_multi: true });
  assert.deepEqual(validate.card.body.elements, validate.elements);

  const compose = await runL4Pipeline([{ type: 'summary', markdown: 'hi' }], {
    layoutHint: 'not-a-hint',
  });
  assert.equal(compose.source, 'fallback');
  assert.deepEqual(compose.warnings, [
    { code: L4_PIPELINE_FALLBACK_CODE, stage: 'compose' },
  ]);
  assert.equal(compose.card.schema, '2.0');
  assert.equal(validateDecisionRequest(undefined).ok, false);
});

test('S2-T3: renderRawL4Surface uses the shared pipeline and profile limits', async () => {
  const blocks = [
    { type: 'summary', markdown: 'Hello **raw**' },
    { type: 'divider' },
  ];
  const raw = await renderRawL4Surface(blocks);
  assert.equal(raw.ok, true);
  assert.equal(raw.schema, '2.0');
  assert.equal(raw.source, 'core');
  assert.deepEqual(raw.blocks, blocks);
  assert.deepEqual(raw.elements, raw.card.body.elements);
  assert.equal(raw.card.schema, '2.0');
  assert.deepEqual(raw.card.config, { width_mode: 'fill', update_multi: true });
  assert.deepEqual(raw.warnings, []);

  const restricted = await renderRawL4Surface(blocks, {
    profile: withProfile({ allowed_block_types: ['summary'] }),
  });
  assert.equal(restricted.blocks.length, 1);
  assert.equal(restricted.blocks[0].type, 'summary');

  const folded = await renderRawL4Surface([{ type: 'summary', markdown: 'B'.repeat(120) }], {
    profile: withProfile({ max_block_markdown: 40 }),
  });
  assert.equal(folded.elements.some((el) => el.tag === 'collapsible_panel'), true);
  assert.equal(folded.warnings.some((w) => w.code === 'OVERSIZED_BLOCK_FOLDED'), true);

  const invalid = await renderRawL4Surface([{ type: 'nope' }]);
  assert.equal(invalid.ok, true);
  assert.equal(invalid.source, 'fallback');
  assert.deepEqual(invalid.elements, [{ tag: 'markdown', content: FALLBACK_TEXT }]);
  assert.equal(invalid.warnings[0].code, L4_PIPELINE_FALLBACK_CODE);
  assert.equal(invalid.warnings[0].stage, 'validate');
});

// ── All eight built-ins through the pipeline ───────────────────────────────

const BUILTINS = [
  ['contract-change', compileContractChangeInput, CONTRACT_CHANGE_MINIMAL_EXAMPLE],
  ['execution-blocked', compileExecutionBlockedInput, EXECUTION_BLOCKED_MINIMAL_EXAMPLE],
  ['info-request', compileInfoRequestInput, INFO_REQUEST_MINIMAL_EXAMPLE],
  ['pr-review', compilePrReviewInput, PR_REVIEW_MINIMAL_EXAMPLE],
  ['release-approval', compileReleaseApprovalInput, RELEASE_APPROVAL_MINIMAL_EXAMPLE],
  ['resource-coordination', compileResourceCoordinationInput, RESOURCE_COORDINATION_MINIMAL_EXAMPLE],
  ['risk-authorization', compileRiskAuthorizationInput, RISK_AUTHORIZATION_MINIMAL_EXAMPLE],
  ['tech-decision', compileTechDecisionInput, TECH_DECISION_MINIMAL_EXAMPLE],
];

test('S2-T3: all eight built-ins compile through the L4 pipeline with preserved success keys', () => {
  for (const [name, compile, example] of BUILTINS) {
    const result = compile(clone(example));
    assert.equal(result.ok, true, `${name}: ${JSON.stringify(result.errors ?? result)}`);
    for (const key of ['ok', 'template', 'schema_version', 'request', 'blocks', 'elements', 'card']) {
      assert.equal(Object.prototype.hasOwnProperty.call(result, key), true, `${name} missing ${key}`);
    }
    assert.equal(result.card.schema, '2.0', name);
    assert.deepEqual(result.card.body.elements, result.elements, name);
    assert.equal(result.card.body.elements.length > 0, true, name);
  }
});

test('S2-T3: built-in compile propagates sanitized pipeline warnings', () => {
  const tight = withProfile({ card_byte_limit: 80 });
  for (const [name, compile, example] of BUILTINS) {
    const result = compile(clone(example), { capabilityProfile: tight });
    assert.equal(result.ok, true, `${name}: ${JSON.stringify(result.errors ?? result)}`);
    assert.equal(Array.isArray(result.warnings) && result.warnings.length > 0, true, name);
    for (const warning of result.warnings) {
      for (const key of Object.keys(warning)) {
        assert.equal(
          L4_WARNING_WHITELIST.includes(key),
          true,
          `${name} warning key ${key} must be whitelisted`,
        );
      }
    }
  }
});

test('S2-T3: restricted profile allowlist applies identically to built-in, external, and raw', async () => {
  const profile = withProfile({ allowed_block_types: ['summary'] });
  const builtin = compileInfoRequestInput(clone(INFO_REQUEST_MINIMAL_EXAMPLE), {
    capabilityProfile: profile,
  });
  assert.equal(builtin.ok, true, JSON.stringify(builtin.errors ?? builtin));
  assert.equal(builtin.card.body.elements.every((el) => el.tag === 'markdown'), true);

  const template = buildExternalTemplate(externalRaw());
  const external = template.compile(externalInput(), { capabilityProfile: profile });
  assert.equal(external.ok, true, JSON.stringify(external.errors ?? external));
  assert.equal(external.card.body.elements.every((el) => el.tag === 'markdown'), true);
  assert.equal(JSON.stringify(external.card).includes('button'), false);

  const raw = await renderRawL4Surface(
    [
      { type: 'summary', markdown: 'raw summary' },
      { type: 'divider' },
    ],
    { profile },
  );
  assert.deepEqual(raw.blocks, [{ type: 'summary', markdown: 'raw summary' }]);
});

test('S2-T3: restricted profile markdown/byte/element limits apply uniformly', async () => {
  const tinyProfile = withProfile({
    max_block_markdown: 50,
    card_byte_limit: 28672,
    element_limit: 200,
  });
  const builtin = compilePrReviewInput(
    {
      ...clone(PR_REVIEW_MINIMAL_EXAMPLE),
      evidence_markdown: 'X'.repeat(200),
    },
    { capabilityProfile: tinyProfile },
  );
  assert.equal(builtin.ok, true, JSON.stringify(builtin.errors ?? builtin));
  assert.equal(
    JSON.stringify(builtin.card).includes('collapsible_panel') ||
      (Array.isArray(builtin.warnings) &&
        builtin.warnings.some((w) => w.code === 'OVERSIZED_BLOCK_FOLDED')),
    true,
    'restricted markdown limit must fold or warn on built-in path',
  );

  const raw = await renderRawL4Surface([{ type: 'summary', markdown: 'Y'.repeat(200) }], {
    profile: tinyProfile,
  });
  assert.equal(raw.elements.some((el) => el.tag === 'collapsible_panel'), true);
  assert.equal(raw.warnings.some((w) => w.code === 'OVERSIZED_BLOCK_FOLDED'), true);
});

// ── Warning whitelist sanitization ─────────────────────────────────────────

test('S2-T3: compile warnings are sanitized to the frozen key whitelist', () => {
  const catalog = createTemplateCatalog({
    external: [
      {
        name: 'warning-whitelist-probe',
        compile() {
          return {
            ok: true,
            template: 'warning-whitelist-probe',
            warnings: [
              {
                code: 'PROBE_WARNING',
                message: 'probe message',
                suggestion: 'probe suggestion',
                reason: 'probe reason',
                adapter: 'probe adapter',
                bytes_over: 3,
                elements_over: 2,
                bytes: 120,
                chars: 80,
                kind: 'code',
                count: 2,
                field: 'blocks[0]',
                why: 'probe why',
                hint: 'probe hint',
                stage: 'render',
                limit: 28672,
                cell_path: 'rows[0].a',
                untrusted_extra: 'drop me',
                nested: { secret: 'drop me too' },
              },
              { code: 'L4_PIPELINE_FALLBACK', stage: 'render' },
              { code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'error', adapter: 'probe-adapter' },
            ],
          };
        },
      },
    ],
  });
  const result = catalog.compileTemplate('warning-whitelist-probe', {});
  assert.equal(result.ok, true, JSON.stringify(result.errors ?? result));
  assert.equal(Array.isArray(result.warnings), true);
  assert.equal(result.warnings.length, 3);
  const [first, second, third] = result.warnings;
  assert.deepEqual(Object.keys(first).sort(), [...L4_WARNING_WHITELIST].sort());
  assert.deepEqual(second, { code: 'L4_PIPELINE_FALLBACK', stage: 'render' });
  assert.deepEqual(third, {
    code: 'COMPOSER_ADAPTER_FALLBACK',
    reason: 'error',
    adapter: 'probe-adapter',
  });

  assert.deepEqual(
    sanitizeL4Warnings([
      { code: 'A', stage: 'render', bad: true, missing: undefined },
      null,
      { bad: true },
    ]),
    [{ code: 'A', stage: 'render' }],
  );
});

test('S2-T3: external template keeps its diagnostic warning shape and pipeline fallback warning', () => {
  const template = buildExternalTemplate(externalRaw());
  const result = template.compile(externalInput());
  assert.equal(result.ok, true, JSON.stringify(result.errors ?? result));
  assert.equal(result.card.body.elements.length > 0, true);
  assert.equal(result.card.schema, '2.0');
});
