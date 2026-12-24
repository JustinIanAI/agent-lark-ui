import test from 'node:test';
import assert from 'node:assert/strict';

import { validateBlocks, renderBlocksToElements } from '../src/blocks.mjs';
import { validateDecisionRequest } from '../src/hitl-protocol.mjs';
import {
  TemplateValidationError,
  assertValidResourceCoordinationInput,
  compileResourceCoordinationInput,
  resourceCoordinationTemplate,
  RESOURCE_COORDINATION_JSON_SCHEMA,
  RESOURCE_COORDINATION_MINIMAL_EXAMPLE,
  RESOURCE_COORDINATION_SCHEMA_VERSION,
  RESOURCE_COORDINATION_TEMPLATE,
  DEFAULT_RESOURCE_COORDINATION_OPTIONS,
  getResourceCoordinationSchema,
  validateResourceCoordinationInput,
} from '../src/index.mjs';

function example(overrides = {}) {
  return JSON.parse(JSON.stringify({ ...RESOURCE_COORDINATION_MINIMAL_EXAMPLE, ...overrides }));
}

function rawExample() {
  return JSON.parse(JSON.stringify(RESOURCE_COORDINATION_MINIMAL_EXAMPLE));
}

test('resource-coordination exports, defaults, schema and minimal example', () => {
  assert.equal(RESOURCE_COORDINATION_TEMPLATE, 'resource-coordination');
  assert.equal(RESOURCE_COORDINATION_SCHEMA_VERSION, '1.0');
  assert.equal(resourceCoordinationTemplate.name, 'resource-coordination');
  assert.equal(resourceCoordinationTemplate.version, '1.0');
  assert.equal(Object.isFrozen(resourceCoordinationTemplate), true);
  assert.equal(Object.isFrozen(DEFAULT_RESOURCE_COORDINATION_OPTIONS), true);
  assert.deepEqual(DEFAULT_RESOURCE_COORDINATION_OPTIONS, [
    { id: 'approve_allocation', label: '✅ 批准资源分配', style: 'primary' },
    { id: 'propose_alternative', label: '🔁 提出替代方案', style: 'default' },
    { id: 'defer_allocation', label: '⏸️ 暂缓分配', style: 'default' },
  ]);
  assert.equal(Object.isFrozen(RESOURCE_COORDINATION_JSON_SCHEMA), true);
  assert.equal(
    RESOURCE_COORDINATION_JSON_SCHEMA.$schema,
    'https://json-schema.org/draft/2020-12/schema',
  );
  assert.equal(RESOURCE_COORDINATION_JSON_SCHEMA.type, 'object');
  assert.equal(RESOURCE_COORDINATION_JSON_SCHEMA.additionalProperties, false);
  assert.deepEqual(RESOURCE_COORDINATION_JSON_SCHEMA.required, [
    'request_id',
    'decision',
    'requested_resource',
    'owning_team',
    'urgency_note',
    'impact_scope',
    'allocation_options',
  ]);
  assert.deepEqual(RESOURCE_COORDINATION_JSON_SCHEMA.anyOf, [
    { required: ['source_bot'] },
    { required: ['source_agent'] },
  ]);
  assert.equal(
    RESOURCE_COORDINATION_JSON_SCHEMA.properties.decision.additionalProperties,
    false,
  );
  assert.equal(
    RESOURCE_COORDINATION_JSON_SCHEMA.properties.decision.required.includes('id'),
    true,
  );
  assert.equal(
    RESOURCE_COORDINATION_JSON_SCHEMA.properties.allocation_options.minItems,
    2,
  );
  assert.equal(
    RESOURCE_COORDINATION_JSON_SCHEMA.properties.allocation_options.maxItems,
    8,
  );
  assert.equal(
    RESOURCE_COORDINATION_JSON_SCHEMA.properties.allocation_options.items.additionalProperties,
    false,
  );
  assert.deepEqual(
    Object.keys(
      RESOURCE_COORDINATION_JSON_SCHEMA.properties.allocation_options.items.properties,
    ).sort(),
    ['cons', 'name', 'pros', 'risk', 'summary'],
  );
  assert.deepEqual(
    RESOURCE_COORDINATION_JSON_SCHEMA.properties.allocation_options.items.required,
    ['name', 'pros', 'cons'],
  );

  const schema = getResourceCoordinationSchema();
  assert.equal(schema.template, 'resource-coordination');
  assert.equal(schema.schema_version, '1.0');
  assert.deepEqual(validateResourceCoordinationInput(schema.minimal_example), {
    ok: true,
    template: 'resource-coordination',
    schema_version: '1.0',
  });
  assert.equal(compileResourceCoordinationInput(schema.minimal_example).ok, true);

  schema.json_schema.title = 'hacked';
  schema.minimal_example.decision.title = 'hacked';
  assert.notEqual(getResourceCoordinationSchema().json_schema.title, 'hacked');
  assert.notEqual(
    getResourceCoordinationSchema().minimal_example.decision.title,
    'hacked',
  );
});

test('resource-coordination required evidence self-heals', () => {
  const empty = validateResourceCoordinationInput({});
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.equal(empty.template, 'resource-coordination');
  const fields = empty.missing.map((entry) => entry.field);
  for (const field of [
    'request_id',
    'source_bot',
    'decision',
    'decision.id',
    'decision.title',
    'requested_resource',
    'owning_team',
    'urgency_note',
    'impact_scope',
    'allocation_options',
  ]) {
    assert.ok(fields.includes(field), field);
  }
  for (const entry of empty.missing) {
    assert.equal(typeof entry.why, 'string');
    assert.equal(typeof entry.hint, 'string');
  }

  const blank = validateResourceCoordinationInput(
    example({
      request_id: '  ',
      requested_resource: ' ',
      urgency_note: '',
      decision: { ...RESOURCE_COORDINATION_MINIMAL_EXAMPLE.decision, id: 'bad id' },
    }),
  );
  assert.equal(blank.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(blank.missing.some((e) => e.field === 'request_id'));
  assert.ok(blank.missing.some((e) => e.field === 'requested_resource'));
  assert.ok(blank.missing.some((e) => e.field === 'urgency_note'));
  assert.ok(blank.missing.some((e) => e.field === 'decision.id'));

  const shortOptions = validateResourceCoordinationInput(
    example({ allocation_options: [{ name: 'A', pros: ['p'], cons: ['c'] }] }),
  );
  assert.equal(shortOptions.code, 'MISSING_REQUIRED_EVIDENCE');
  const optionEntry = shortOptions.missing.find(
    (e) => e.field === 'allocation_options',
  );
  assert.ok(optionEntry, 'allocation_options range entry');
});

test('resource-coordination structural, unknown, forbidden and sparse errors', () => {
  const unknown = compileResourceCoordinationInput({
    ...example(),
    hiddenSecretKey: 'secret-value',
  });
  assert.equal(unknown.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(unknown.errors.some((e) => e.field === '$' && e.code === 'UNKNOWN_FIELD'));
  assert.equal(JSON.stringify(unknown).includes('hiddenSecretKey'), false);

  const nestedDecision = compileResourceCoordinationInput(
    example({
      decision: { ...RESOURCE_COORDINATION_MINIMAL_EXAMPLE.decision, nestedSecretKey: 'x' },
    }),
  );
  assert.equal(nestedDecision.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(
    nestedDecision.errors.some(
      (e) => e.field === 'decision' && e.code === 'UNKNOWN_FIELD',
    ),
  );
  assert.equal(JSON.stringify(nestedDecision).includes('nestedSecretKey'), false);

  const nestedOption = compileResourceCoordinationInput(
    example({
      allocation_options: [
        { ...RESOURCE_COORDINATION_MINIMAL_EXAMPLE.allocation_options[0], extra: 'x' },
        { ...RESOURCE_COORDINATION_MINIMAL_EXAMPLE.allocation_options[1] },
      ],
    }),
  );
  assert.equal(nestedOption.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(
    nestedOption.errors.some(
      (e) => e.field === 'allocation_options[0]' && e.code === 'UNKNOWN_FIELD',
    ),
  );

  const forbidden = JSON.parse(
    JSON.stringify(example()).replace(
      '"source_bot"',
      '"__proto__":{"polluted":true},"source_bot"',
    ),
  );
  const forbiddenResult = validateResourceCoordinationInput(forbidden);
  assert.equal(forbiddenResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(forbiddenResult.errors.some((e) => e.code === 'FORBIDDEN_KEY'));
  assert.equal({}.polluted, undefined);

  const sparseOptions = rawExample();
  sparseOptions.allocation_options = [
    { name: 'A', pros: ['p'], cons: ['c'] },
  ];
  sparseOptions.allocation_options[2] = { name: 'C', pros: ['p'], cons: ['c'] };
  const sparseResult = validateResourceCoordinationInput(sparseOptions);
  assert.equal(sparseResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(sparseResult.errors.some((e) => e.code === 'SPARSE_ARRAY'));

  const badTypes = rawExample();
  badTypes.decision.url = 'javascript:alert(1)';
  badTypes.evidence_markdown = 'x'.repeat(20001);
  badTypes.requested_resource = 'bad\u0000control';
  const badTypesResult = compileResourceCoordinationInput(badTypes);
  assert.equal(badTypesResult.ok, false);
  assert.ok(
    badTypesResult.errors.some((e) => e.field === 'decision.url'),
    'decision.url',
  );
  assert.ok(
    badTypesResult.errors.some((e) => e.field === 'evidence_markdown'),
    'evidence_markdown',
  );
  assert.ok(
    badTypesResult.missing.some((e) => e.field === 'requested_resource') ||
      badTypesResult.errors.some((e) => e.field === 'requested_resource'),
    'requested_resource',
  );
});

test('resource-coordination duplicate name, item-level evidence and aggregate table limit', () => {
  const duplicate = compileResourceCoordinationInput(
    example({
      allocation_options: [
        { name: 'Same', pros: ['p'], cons: ['c'] },
        { name: 'Same', pros: ['p2'], cons: ['c2'] },
      ],
    }),
  );
  assert.equal(duplicate.code, 'INVALID_TEMPLATE_INPUT');
  const dupEntry = duplicate.errors.find(
    (e) => e.code === 'DUPLICATE_ALLOCATION_NAME',
  );
  assert.ok(dupEntry, 'DUPLICATE_ALLOCATION_NAME entry');
  assert.equal(dupEntry.field, 'allocation_options[1].name');

  const blankName = compileResourceCoordinationInput(
    example({
      allocation_options: [
        { name: '   ', pros: ['p'], cons: ['c'] },
        { name: 'B', pros: ['p'], cons: ['c'] },
      ],
    }),
  );
  assert.equal(blankName.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(
    blankName.missing.some((e) => e.field === 'allocation_options[0].name'),
  );

  const nonStringPros = compileResourceCoordinationInput(
    example({
      allocation_options: [
        { name: 'A', pros: [42], cons: ['c'] },
        { name: 'B', pros: ['p'], cons: ['c'] },
      ],
    }),
  );
  assert.equal(nonStringPros.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(
    nonStringPros.missing.some(
      (e) => e.field === 'allocation_options[0].pros[0]',
    ),
  );

  const longPros = compileResourceCoordinationInput(
    example({
      allocation_options: [
        { name: 'A', pros: ['x'.repeat(501)], cons: ['c'] },
        { name: 'B', pros: ['p'], cons: ['c'] },
      ],
    }),
  );
  assert.equal(longPros.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(
    longPros.missing.some(
      (e) => e.field === 'allocation_options[0].pros[0]',
    ),
  );

  // Locked aggregate limit: per option, prosCell + consCell > 10_000 must
  // fail at INPUT VALIDATION with INVALID_LENGTH on allocation_options —
  // never at compile stage, never silently truncated. Per-cell ~5,029
  // chars stays below MAX_CELL_TEXT_LENGTH = 10_000 so TableSpec per-cell
  // validation does not fire.
  const longItems = Array.from(
    { length: 10 },
    () => 'y'.repeat(499),
  );
  const aggregate = compileResourceCoordinationInput(
    example({
      allocation_options: [
        { name: 'A', pros: longItems, cons: longItems },
        { name: 'B', pros: ['p'], cons: ['c'] },
      ],
    }),
  );
  assert.equal(aggregate.ok, false);
  assert.equal(aggregate.code, 'INVALID_TEMPLATE_INPUT');
  const aggregateEntry = aggregate.errors.find(
    (e) => e.field === 'allocation_options' && e.code === 'INVALID_LENGTH',
  );
  assert.ok(aggregateEntry, 'aggregate INVALID_LENGTH entry');
  assert.equal(
    aggregateEntry.why,
    'comparison table cells exceed safe table limits',
  );
  assert.equal(aggregateEntry.hint.includes('allocation_options[].pros/cons'), true);
});

test('resource-coordination compile/card mapping and block order', () => {
  const input = example({
    request_id: 'req_rc_scrub_1',
    goal_id: 'goal-rc',
    item_id: 3,
    urgency: 'critical',
    expires_at: '2026-12-31T12:00:00Z',
    allow_input: true,
    fallback_plan: 'Degrade to regional quota first.',
    wait_queue: ['Team X', 'Team Y'],
    evidence_markdown: 'Evidence body',
    images: [{ img_key: 'img_rc123', alt: 'arch' }],
    tables: [
      {
        title: 'Extra',
        columns: [{ name: 'k', display_name: 'K' }],
        rows: [{ k: 'v' }],
      },
    ],
  });
  const snapshot = JSON.parse(JSON.stringify(input));
  const compiled = compileResourceCoordinationInput(input);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.template, 'resource-coordination');
  assert.equal(compiled.schema_version, '1.0');
  assert.deepEqual(input, snapshot);

  assert.equal(compiled.request.kind, 'approval');
  assert.equal(
    compiled.request.subject_id,
    `resource-coordination:${RESOURCE_COORDINATION_MINIMAL_EXAMPLE.decision.id}`,
  );
  assert.equal(
    compiled.request.subject_revision,
    RESOURCE_COORDINATION_MINIMAL_EXAMPLE.decision.revision,
  );
  assert.equal(
    compiled.request.title,
    `${RESOURCE_COORDINATION_MINIMAL_EXAMPLE.decision.id}: ${RESOURCE_COORDINATION_MINIMAL_EXAMPLE.decision.title}`,
  );
  assert.equal(
    compiled.request.summary,
    RESOURCE_COORDINATION_MINIMAL_EXAMPLE.impact_scope,
  );
  assert.deepEqual(compiled.request.options, DEFAULT_RESOURCE_COORDINATION_OPTIONS);
  assert.equal(compiled.request.allow_input, true);
  assert.equal(compiled.request.goal_id, 'goal-rc');
  assert.equal(validateDecisionRequest(compiled.request).ok, true);
  assert.equal(validateBlocks(compiled.blocks).ok, true);
  assert.doesNotThrow(() => renderBlocksToElements(compiled.blocks));
  assert.deepEqual(compiled.elements, compiled.card.body.elements);

  assert.equal(compiled.card.schema, '2.0');
  assert.equal(compiled.card.config.width_mode, 'fill');
  assert.equal(compiled.card.config.update_multi, true);
  assert.equal(
    compiled.card.header.title.content,
    `[Resource Coordination · ops-lead] ${compiled.request.title}`,
  );
  assert.equal(compiled.card.header.title.content.length <= 200, true);

  const blocks = compiled.blocks;
  assert.equal(blocks[0].type, 'summary');
  assert.match(
    blocks[0].markdown,
    /\*\*Resource Coordination · RC-001\*\* —/,
  );
  const resource = blocks.find((b) => b.title === '资源与归属');
  assert.equal(resource.tone, 'info');
  assert.equal(
    resource.markdown,
    `${RESOURCE_COORDINATION_MINIMAL_EXAMPLE.requested_resource}\n\n归属团队/服务：${RESOURCE_COORDINATION_MINIMAL_EXAMPLE.owning_team}\n\n紧急度：${RESOURCE_COORDINATION_MINIMAL_EXAMPLE.urgency_note}`,
  );
  const wait = blocks.find((b) => b.title === '等待队列');
  assert.equal(wait.tone, 'warning');
  assert.equal(wait.markdown, '- Team X\n- Team Y');
  const tableBlock = blocks.find((b) => b.type === 'table' && b.table.title === '分配方案对比');
  assert.ok(tableBlock, 'allocation comparison table');
  assert.deepEqual(
    tableBlock.table.columns.map((column) => column.name),
    ['option', 'summary', 'pros', 'cons', 'risk'],
  );
  assert.deepEqual(
    tableBlock.table.columns.map((column) => column.display_name),
    ['方案', '概述', '优点', '缺点', '风险'],
  );
  assert.equal(tableBlock.table.rows.length, 3);
  assert.equal(
    tableBlock.table.rows[0].option,
    RESOURCE_COORDINATION_MINIMAL_EXAMPLE.allocation_options[0].name,
  );
  const fallback = blocks.find((b) => b.title === '降级与备选方案');
  assert.equal(fallback.tone, 'info');
  assert.equal(fallback.markdown, 'Degrade to regional quota first.');
  assert.ok(blocks.some((b) => b.type === 'collapsible' && b.markdown === 'Evidence body'));
  assert.ok(blocks.some((b) => b.type === 'image' && b.img_key === 'img_rc123'));
  assert.ok(blocks.some((b) => b.type === 'table' && b.table.title === 'Extra'));
  const actions = blocks[blocks.length - 1];
  assert.equal(actions.type, 'actions');
  assert.deepEqual(actions.request, compiled.request);

  const minimal = compileResourceCoordinationInput(example());
  assert.equal(minimal.ok, true);
  assert.equal(minimal.request.allow_input, false);
  assert.equal(minimal.blocks.some((b) => b.title === '等待队列'), true);
  assert.equal(minimal.blocks.some((b) => b.title === '降级与备选方案'), true);
  assert.equal(minimal.blocks.some((b) => b.type === 'collapsible'), false);
});

test('resource-coordination assert, determinism, controls and CRLF normalization', () => {
  assert.deepEqual(assertValidResourceCoordinationInput(example()), {
    ok: true,
    template: 'resource-coordination',
    schema_version: '1.0',
  });
  assert.throws(
    () => assertValidResourceCoordinationInput({}),
    (error) => {
      assert.ok(error instanceof TemplateValidationError);
      assert.equal(error.template, 'resource-coordination');
      assert.equal(error.code, 'MISSING_REQUIRED_EVIDENCE');
      assert.ok(error.result && error.result.ok === false);
      return true;
    },
  );
  assert.deepEqual(
    compileResourceCoordinationInput(example()),
    compileResourceCoordinationInput(example()),
  );

  const normalized = compileResourceCoordinationInput(
    example({
      impact_scope: 'a\r\nb\rc\td',
    }),
  );
  assert.equal(normalized.request.summary, 'a\nb\nc\td');

  const controls = [];
  const badTitle = rawExample();
  badTitle.decision.title = 'T\u0007itle';
  controls.push(['decision.title', badTitle]);
  const badResource = rawExample();
  badResource.requested_resource = 'R\u0007esource';
  controls.push(['requested_resource', badResource]);
  const badName = rawExample();
  badName.allocation_options = [
    { name: 'N\u0007ame', pros: ['p'], cons: ['c'] },
    { name: 'B', pros: ['p'], cons: ['c'] },
  ];
  controls.push(['allocation_options[0].name', badName]);
  for (const [field, bad] of controls) {
    const result = validateResourceCoordinationInput(bad);
    assert.equal(result.ok, false, field);
    const entries = [...(result.missing ?? []), ...(result.errors ?? [])];
    assert.ok(entries.some((e) => e.field === field), field);
    assert.equal(JSON.stringify(result).includes('\u0007'), false);
  }

  const nullProto = Object.create(null);
  for (const [key, value] of Object.entries(rawExample())) {
    Object.defineProperty(nullProto, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  assert.equal(validateResourceCoordinationInput(nullProto).ok, true);
});

test('resource-coordination sanitizes outputs, diagnostics and preserves clean URLs', () => {
  const secret = 'rc-secret-value';
  const input = example({
    request_id: 'req_rc_scrub_2',
    source_bot: 'ops-lead',
    decision: {
      ...RESOURCE_COORDINATION_MINIMAL_EXAMPLE.decision,
      title: `Allocate ${secret}`,
      url: 'https://user:pass@x.test/ops?token=abc#frag',
    },
    requested_resource: `Cluster quota token=inline Bearer bearer-secret ${secret}`,
    allocation_options: [
      {
        name: `Option ${secret}`,
        pros: ['Fast'],
        cons: ['Costly'],
      },
      { name: 'Clean', pros: ['p'], cons: ['c'] },
    ],
  });
  const result = compileResourceCoordinationInput(input, { secrets: [secret] });
  assert.equal(result.ok, true);
  const text = JSON.stringify(result);
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes('inline'), false);
  assert.equal(text.includes('bearer-secret'), false);
  assert.equal(text.includes('user:pass'), false);
  assert.equal(text.includes('token=abc'), false);
  assert.match(result.request.title, /\[REDACTED\]/);
  assert.equal(
    result.request.subject_id,
    `resource-coordination:${RESOURCE_COORDINATION_MINIMAL_EXAMPLE.decision.id}`,
  );

  const clean = compileResourceCoordinationInput(
    example({
      decision: {
        ...RESOURCE_COORDINATION_MINIMAL_EXAMPLE.decision,
        url: 'https://github.com/acme/repo/pull/9?view=full#section',
      },
    }),
  );
  assert.equal(clean.ok, true);
  assert.ok(
    clean.blocks[0].markdown.includes(
      'https://github.com/acme/repo/pull/9?view=full#section',
    ),
  );

  const secretDiag = 'prefixSecret token=abc suffixSecret';
  const invalid = validateResourceCoordinationInput(
    { requested_resource: `leak ${secretDiag} Bearer tok` },
    { secrets: [secretDiag] },
  );
  assert.equal(invalid.ok, false);
  const diagText = JSON.stringify(invalid);
  assert.equal(diagText.includes('prefixSecret'), false);
  assert.equal(diagText.includes('suffixSecret'), false);
  assert.equal(diagText.includes('Bearer tok'), false);
  assert.equal(diagText.includes('\n'), false);
});

test('resource-coordination direct helpers scrub configured secrets from fixed template fields', () => {
  const secret = 'resource-coordination';
  const validateResult = validateResourceCoordinationInput(
    example({ request_id: 'req_direct_helper_scrub_1' }),
    { secrets: [secret] },
  );
  assert.equal(validateResult.ok, true);
  assert.equal(JSON.stringify(validateResult).includes(secret), false);
  assert.equal(validateResult.template, 'resource-coordination'.replace('resource-coordination', '[REDACTED]'));
  assert.equal(validateResult.schema_version, '1.0');

  const compileError = compileResourceCoordinationInput({}, { secrets: [secret] });
  assert.equal(compileError.ok, false);
  assert.equal(JSON.stringify(compileError).includes(secret), false);
});

test('resource-coordination minimal example compiles under secrets overlapping http, https and [REDACTED]', () => {
  for (const secret of ['http', 'https', '[REDACTED]']) {
    const schema = getResourceCoordinationSchema({ secrets: [secret] });
    assert.equal(schema.template.includes(secret), false, secret);
    assert.equal(JSON.stringify(schema).includes(secret), false, secret);
    assert.equal(
      compileResourceCoordinationInput(schema.minimal_example, { secrets: [secret] }).ok,
      true,
      secret,
    );
  }
});

test('Round 1 regression: truncateText appends a real ellipsis and keeps titles within bounds', () => {
  const long = compileResourceCoordinationInput(
    example({
      decision: { id: 'RC-1', title: 'T'.repeat(200) },
    }),
  );
  assert.equal(long.ok, true, JSON.stringify(long.errors));
  assert.ok(long.request.title.length <= 200, `title=${long.request.title.length}`);
  assert.equal(long.request.title.endsWith('…'), true);
  assert.ok(!long.request.title.includes('\\u2026'), 'no literal \\u2026');

  const near = compileResourceCoordinationInput(
    example({
      decision: { id: 'RC-1', title: 'T'.repeat(190) },
    }),
  );
  assert.equal(near.ok, true);
  assert.ok(near.request.title.length <= 200, `title=${near.request.title.length}`);
  assert.ok(!near.request.title.includes('\\u2026'), 'no literal \\u2026');
  assert.ok(near.card.header.title.content.length <= 200);
});

test('Round 1 regression: normalizeMultiline collapses real CRLF/CR to LF', () => {
  const compiled = compileResourceCoordinationInput(
    example({
      impact_scope: 'a\r\n'.repeat(400),
    }),
  );
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  assert.ok(!compiled.request.summary.includes('\r'), 'summary must not contain CR');
  assert.equal(compiled.request.summary.split('\n').length, 400);
  assert.ok(!compiled.blocks.some((b) => b.markdown && b.markdown.includes('\r')));
});

test('Round 1 regression: chunkMarkdown splits on real newlines', () => {
  const compiled = compileResourceCoordinationInput(
    example({
      wait_queue: Array(20).fill('x'.repeat(990)),
    }),
  );
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  const chunks = compiled.blocks.filter((b) =>
    String(b.title).startsWith('等待队列'),
  );
  assert.ok(chunks.length > 1, 'long wait_queue must split into multiple chunks');
  for (const block of chunks) {
    assert.ok(!block.markdown.includes('\r'), 'chunk must not contain CR');
    assert.ok(block.markdown.length <= 20000, 'chunk respects BLOCK_MARKDOWN_CHUNK');
  }
});

test('Round 1 regression: UNSAFE_MARKDOWN_URL_RE rejects markdown-injection URLs', () => {
  const injectionCases = [
    'http://host.test/a) [click](https://evil.test)',
    'http://host.test/a b',
    'http://host.test/a`b',
    'http://host.test/a(b',
    'http://host.test/a[b',
    'http://host.test/a<b',
    'http://host.test/a>b',
    'http://host.test/a\\b',
  ];
  for (const url of injectionCases) {
    const result = compileResourceCoordinationInput(
      example({ decision: { id: 'RC-1', title: 'T', url } }),
    );
    assert.equal(result.ok, false, `url=${url} must be rejected`);
    assert.ok(
      result.errors.some((e) => e.field === 'decision.url'),
      `url=${url} must report decision.url error`,
    );
  }
  const safe = compileResourceCoordinationInput(
    example({
      decision: { id: 'RC-1', title: 'T', url: 'https://github.com/JustinIanAI/agent-lark-ui/pull/42' },
    }),
  );
  assert.equal(safe.ok, true, JSON.stringify(safe.errors));
});

test('Round 1 regression: summary markdown renders real revision interpolation', () => {
  const compiled = compileResourceCoordinationInput(
    example({
      decision: { id: 'RC-1', title: 'T', revision: 'v2.0', url: 'https://github.com/JustinIanAI/agent-lark-ui/pull/42' },
    }),
  );
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  const summary = compiled.blocks[0].markdown;
  assert.ok(summary.includes('v2.0'), 'summary must render the real revision');
  assert.ok(summary.includes('[查看决策]'), 'summary must render the decision link');
  assert.ok(!summary.includes('${decision.revision}'), 'no literal template placeholder');
});

test('Round 1 hardening: subject_id overlapping a configured secret fails closed SECRET_IN_SUBJECT', () => {
  const secret = 'resource-coordination:RC-77';
  const result = compileResourceCoordinationInput(
    example({ decision: { id: 'RC-77', title: 'T' } }),
    { secrets: [secret] },
  );
  assert.equal(result.ok, false);
  assert.equal(result.errors.find((e) => e.field === 'subject_id')?.code, 'SECRET_IN_SUBJECT');
  assert.equal(
    JSON.stringify(result).includes('[REDACTED]RC-77'),
    false,
    'must fail closed, never degrade to [REDACTED]RC-77',
  );
});

test('resource-coordination syncs actions block request.subject_id on re-binding', () => {
  const compiled = compileResourceCoordinationInput(
    example({ decision: { id: 'RC-SYNC-1', title: 'Sync test' } }),
  );
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  assert.equal(compiled.request.subject_id, 'resource-coordination:RC-SYNC-1');
  const actionsBlock = compiled.blocks.find((b) => b.type === 'actions');
  assert.ok(actionsBlock, 'expected actions block');
  assert.equal(
    actionsBlock.request.subject_id,
    'resource-coordination:RC-SYNC-1',
    'actions block must reflect re-bound subject_id',
  );
});

