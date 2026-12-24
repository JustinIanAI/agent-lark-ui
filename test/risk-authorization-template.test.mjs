import test from 'node:test';
import assert from 'node:assert/strict';

import { validateBlocks, renderBlocksToElements } from '../src/blocks.mjs';
import { validateDecisionRequest } from '../src/hitl-protocol.mjs';
import {
  TemplateValidationError,
  assertValidRiskAuthorizationInput,
  compileRiskAuthorizationInput,
  riskAuthorizationTemplate,
  RISK_AUTHORIZATION_JSON_SCHEMA,
  RISK_AUTHORIZATION_MINIMAL_EXAMPLE,
  RISK_AUTHORIZATION_SCHEMA_VERSION,
  RISK_AUTHORIZATION_TEMPLATE,
  DEFAULT_RISK_AUTHORIZATION_OPTIONS,
  getRiskAuthorizationSchema,
  validateRiskAuthorizationInput,
} from '../src/index.mjs';

function example(overrides = {}) {
  return JSON.parse(JSON.stringify({ ...RISK_AUTHORIZATION_MINIMAL_EXAMPLE, ...overrides }));
}

function rawExample() {
  return JSON.parse(JSON.stringify(RISK_AUTHORIZATION_MINIMAL_EXAMPLE));
}

test('risk-authorization exports, defaults, schema and minimal example', () => {
  assert.equal(RISK_AUTHORIZATION_TEMPLATE, 'risk-authorization');
  assert.equal(RISK_AUTHORIZATION_SCHEMA_VERSION, '1.0');
  assert.equal(riskAuthorizationTemplate.name, 'risk-authorization');
  assert.equal(riskAuthorizationTemplate.version, '1.0');
  assert.equal(Object.isFrozen(riskAuthorizationTemplate), true);
  assert.equal(Object.isFrozen(DEFAULT_RISK_AUTHORIZATION_OPTIONS), true);
  assert.deepEqual(DEFAULT_RISK_AUTHORIZATION_OPTIONS, [
    { id: 'approve_scoped', label: '✅ 批准（限定范围）', style: 'primary' },
    { id: 'deny_operation', label: '❌ 拒绝执行', style: 'danger' },
    { id: 'defer_decision', label: '⏸️ 暂缓决定', style: 'default' },
  ]);
  assert.equal(Object.isFrozen(RISK_AUTHORIZATION_JSON_SCHEMA), true);
  assert.equal(
    RISK_AUTHORIZATION_JSON_SCHEMA.$schema,
    'https://json-schema.org/draft/2020-12/schema',
  );
  assert.equal(RISK_AUTHORIZATION_JSON_SCHEMA.type, 'object');
  assert.equal(RISK_AUTHORIZATION_JSON_SCHEMA.additionalProperties, false);
  assert.deepEqual(RISK_AUTHORIZATION_JSON_SCHEMA.required, [
    'request_id',
    'operation',
    'target_scope',
    'risk_level',
    'blast_radius',
    'rollback_plan',
    'compliance_ref',
  ]);
  assert.deepEqual(RISK_AUTHORIZATION_JSON_SCHEMA.anyOf, [
    { required: ['source_bot'] },
    { required: ['source_agent'] },
  ]);
  assert.deepEqual(RISK_AUTHORIZATION_JSON_SCHEMA.properties.risk_level.enum, [
    'low',
    'medium',
    'high',
    'critical',
  ]);
  assert.equal(
    RISK_AUTHORIZATION_JSON_SCHEMA.properties.operation.additionalProperties,
    false,
  );
  assert.equal(
    RISK_AUTHORIZATION_JSON_SCHEMA.properties.operation.required.includes('id'),
    true,
  );

  const schema = getRiskAuthorizationSchema();
  assert.equal(schema.template, 'risk-authorization');
  assert.equal(schema.schema_version, '1.0');
  assert.deepEqual(validateRiskAuthorizationInput(schema.minimal_example), {
    ok: true,
    template: 'risk-authorization',
    schema_version: '1.0',
  });
  assert.equal(compileRiskAuthorizationInput(schema.minimal_example).ok, true);

  schema.json_schema.title = 'hacked';
  schema.minimal_example.operation.title = 'hacked';
  assert.notEqual(getRiskAuthorizationSchema().json_schema.title, 'hacked');
  assert.notEqual(
    getRiskAuthorizationSchema().minimal_example.operation.title,
    'hacked',
  );
});

test('risk-authorization required evidence self-heals', () => {
  const empty = validateRiskAuthorizationInput({});
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.equal(empty.template, 'risk-authorization');
  const fields = empty.missing.map((entry) => entry.field);
  for (const field of [
    'request_id',
    'source_bot',
    'operation',
    'operation.id',
    'operation.title',
    'target_scope',
    'risk_level',
    'blast_radius',
    'rollback_plan',
    'compliance_ref',
  ]) {
    assert.ok(fields.includes(field), field);
  }
  for (const entry of empty.missing) {
    assert.equal(typeof entry.why, 'string');
    assert.equal(typeof entry.hint, 'string');
  }

  const blank = validateRiskAuthorizationInput(
    example({
      request_id: '  ',
      target_scope: ' ',
      blast_radius: '',
      operation: { ...RISK_AUTHORIZATION_MINIMAL_EXAMPLE.operation, id: 'bad id' },
    }),
  );
  assert.equal(blank.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(blank.missing.some((e) => e.field === 'request_id'));
  assert.ok(blank.missing.some((e) => e.field === 'target_scope'));
  assert.ok(blank.missing.some((e) => e.field === 'blast_radius'));
  assert.ok(blank.missing.some((e) => e.field === 'operation.id'));

  const badLevel = validateRiskAuthorizationInput(
    example({ risk_level: 'extreme' }),
  );
  assert.equal(badLevel.code, 'MISSING_REQUIRED_EVIDENCE');
  const levelEntry = badLevel.missing.find((e) => e.field === 'risk_level');
  assert.equal(levelEntry.why, 'must be one of low, medium, high, critical');
  assert.equal(
    levelEntry.hint,
    'Use one of low, medium, high, critical.',
  );
});

test('risk-authorization structural, unknown, forbidden and sparse errors', () => {
  const unknown = compileRiskAuthorizationInput({
    ...example(),
    hiddenSecretKey: 'secret-value',
  });
  assert.equal(unknown.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(unknown.errors.some((e) => e.field === '$' && e.code === 'UNKNOWN_FIELD'));
  assert.equal(JSON.stringify(unknown).includes('hiddenSecretKey'), false);

  const nestedOperation = compileRiskAuthorizationInput(
    example({
      operation: { ...RISK_AUTHORIZATION_MINIMAL_EXAMPLE.operation, nestedSecretKey: 'x' },
    }),
  );
  assert.equal(nestedOperation.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(
    nestedOperation.errors.some(
      (e) => e.field === 'operation' && e.code === 'UNKNOWN_FIELD',
    ),
  );
  assert.equal(JSON.stringify(nestedOperation).includes('nestedSecretKey'), false);

  const forbidden = JSON.parse(
    JSON.stringify(example()).replace(
      '"source_bot"',
      '"__proto__":{"polluted":true},"source_bot"',
    ),
  );
  const forbiddenResult = validateRiskAuthorizationInput(forbidden);
  assert.equal(forbiddenResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(forbiddenResult.errors.some((e) => e.code === 'FORBIDDEN_KEY'));
  assert.equal({}.polluted, undefined);

  const sparseMitigations = rawExample();
  sparseMitigations.mitigations = ['ok'];
  sparseMitigations.mitigations[2] = 'hole';
  const sparseResult = validateRiskAuthorizationInput(sparseMitigations);
  assert.equal(sparseResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(sparseResult.errors.some((e) => e.code === 'SPARSE_ARRAY'));

  const badTypes = rawExample();
  badTypes.operation.url = 'javascript:alert(1)';
  badTypes.evidence_markdown = 'x'.repeat(20001);
  badTypes.target_scope = 'bad\u0000control';
  const badTypesResult = compileRiskAuthorizationInput(badTypes);
  assert.equal(badTypesResult.ok, false);
  assert.ok(
    badTypesResult.code === 'INVALID_TEMPLATE_INPUT' ||
      badTypesResult.code === 'MISSING_REQUIRED_EVIDENCE',
  );
  assert.ok(
    badTypesResult.errors.some((e) => e.field === 'operation.url'),
    'operation.url',
  );
  assert.ok(
    badTypesResult.errors.some((e) => e.field === 'evidence_markdown'),
    'evidence_markdown',
  );
  assert.ok(
    badTypesResult.missing.some((e) => e.field === 'target_scope') ||
      badTypesResult.errors.some((e) => e.field === 'target_scope'),
    'target_scope',
  );
});

test('risk-authorization compile/card mapping and block order', () => {
  const input = example({
    request_id: 'req_ra_scrub_1',
    goal_id: 'goal-ra',
    item_id: 3,
    urgency: 'critical',
    expires_at: '2026-12-31T12:00:00Z',
    allow_input: true,
    evidence_markdown: 'Evidence body',
    images: [{ img_key: 'img_ra123', alt: 'auth' }],
    tables: [
      {
        title: 'Extra',
        columns: [{ name: 'k', display_name: 'K' }],
        rows: [{ k: 'v' }],
      },
    ],
  });
  const snapshot = JSON.parse(JSON.stringify(input));
  const compiled = compileRiskAuthorizationInput(input);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.template, 'risk-authorization');
  assert.equal(compiled.schema_version, '1.0');
  assert.deepEqual(input, snapshot);

  assert.equal(compiled.request.kind, 'approval');
  assert.equal(
    compiled.request.subject_id,
    `risk-authorization:${RISK_AUTHORIZATION_MINIMAL_EXAMPLE.operation.id}`,
  );
  assert.equal(
    compiled.request.subject_revision,
    RISK_AUTHORIZATION_MINIMAL_EXAMPLE.operation.revision,
  );
  assert.equal(
    compiled.request.title,
    `${RISK_AUTHORIZATION_MINIMAL_EXAMPLE.operation.id}: ${RISK_AUTHORIZATION_MINIMAL_EXAMPLE.operation.title}`,
  );
  assert.equal(
    compiled.request.summary,
    RISK_AUTHORIZATION_MINIMAL_EXAMPLE.operation.summary,
  );
  assert.deepEqual(compiled.request.options, DEFAULT_RISK_AUTHORIZATION_OPTIONS);
  assert.equal(compiled.request.allow_input, true);
  assert.equal(compiled.request.goal_id, 'goal-ra');
  assert.equal(validateDecisionRequest(compiled.request).ok, true);
  assert.equal(validateBlocks(compiled.blocks).ok, true);
  assert.doesNotThrow(() => renderBlocksToElements(compiled.blocks));
  assert.deepEqual(compiled.elements, compiled.card.body.elements);

  assert.equal(compiled.card.schema, '2.0');
  assert.equal(compiled.card.config.width_mode, 'fill');
  assert.equal(compiled.card.config.update_multi, true);
  assert.equal(
    compiled.card.header.title.content,
    `[Risk Authorization · ops-lead] ${compiled.request.title}`,
  );
  assert.equal(compiled.card.header.title.content.length <= 200, true);

  const blocks = compiled.blocks;
  assert.equal(blocks[0].type, 'summary');
  assert.match(
    blocks[0].markdown,
    /\*\*Risk Authorization · RA-001\*\* — Rotate/,
  );
  const level = blocks.find((b) => b.title === '风险等级');
  assert.equal(level.tone, 'danger');
  assert.equal(level.markdown, `**high**\n\n${RISK_AUTHORIZATION_MINIMAL_EXAMPLE.blast_radius}`);
  const scope = blocks.find((b) => b.title === '目标范围');
  assert.equal(scope.tone, 'info');
  assert.equal(
    scope.markdown,
    `${RISK_AUTHORIZATION_MINIMAL_EXAMPLE.target_scope}\n\n补充说明：\n${RISK_AUTHORIZATION_MINIMAL_EXAMPLE.compliance_notes}`,
  );
  const rollback = blocks.find((b) => b.title === '回滚方案');
  assert.equal(rollback.tone, 'success');
  assert.equal(rollback.markdown, RISK_AUTHORIZATION_MINIMAL_EXAMPLE.rollback_plan);
  const mitigation = blocks.find((b) => b.title === '缓解措施');
  assert.equal(mitigation.tone, 'info');
  assert.equal(
    mitigation.markdown,
    '- Rotate one cluster at a time\n- Verify each cluster before the next',
  );
  const consequence = blocks.find((b) => b.title === '不执行的后果');
  assert.equal(consequence.tone, 'warning');
  assert.equal(
    consequence.markdown,
    RISK_AUTHORIZATION_MINIMAL_EXAMPLE.not_executing_consequence,
  );
  const compliance = blocks.find((b) => b.title === '合规与审计');
  assert.equal(compliance.tone, 'info');
  assert.equal(
    compliance.markdown,
    `${RISK_AUTHORIZATION_MINIMAL_EXAMPLE.compliance_ref}\n\n补充：\n${RISK_AUTHORIZATION_MINIMAL_EXAMPLE.compliance_notes}`,
  );
  const expected = blocks.find((b) => b.title === '预计结果');
  assert.equal(expected.tone, 'info');
  assert.equal(expected.markdown, RISK_AUTHORIZATION_MINIMAL_EXAMPLE.expected_result);
  assert.ok(blocks.some((b) => b.type === 'collapsible' && b.markdown === 'Evidence body'));
  assert.ok(blocks.some((b) => b.type === 'image' && b.img_key === 'img_ra123'));
  assert.ok(blocks.some((b) => b.type === 'table' && b.table.title === 'Extra'));
  const actions = blocks[blocks.length - 1];
  assert.equal(actions.type, 'actions');
  assert.deepEqual(actions.request, compiled.request);

  const minimal = compileRiskAuthorizationInput(example());
  assert.equal(minimal.ok, true);
  assert.equal(
    minimal.blocks.filter((b) => b.title === '缓解措施').length,
    1,
  );
  assert.equal(minimal.blocks.some((b) => b.title === '不执行的后果'), true);
  assert.equal(minimal.blocks.some((b) => b.title === '预计结果'), true);
  assert.equal(minimal.blocks.some((b) => b.type === 'collapsible'), false);
});

test('risk-authorization assert, determinism, controls and CRLF normalization', () => {
  assert.deepEqual(assertValidRiskAuthorizationInput(example()), {
    ok: true,
    template: 'risk-authorization',
    schema_version: '1.0',
  });
  assert.throws(
    () => assertValidRiskAuthorizationInput({}),
    (error) => {
      assert.ok(error instanceof TemplateValidationError);
      assert.equal(error.template, 'risk-authorization');
      assert.equal(error.code, 'MISSING_REQUIRED_EVIDENCE');
      assert.ok(error.result && error.result.ok === false);
      return true;
    },
  );
  assert.deepEqual(
    compileRiskAuthorizationInput(example()),
    compileRiskAuthorizationInput(example()),
  );

  const normalized = compileRiskAuthorizationInput(
    example({
      operation: {
        ...RISK_AUTHORIZATION_MINIMAL_EXAMPLE.operation,
        summary: 'a\r\nb\rc\td',
      },
      blast_radius: 'r1\r\nr2',
    }),
  );
  assert.equal(normalized.ok, true);
  assert.equal(normalized.request.summary, 'a\nb\nc\td');

  const controls = [];
  const badTitle = rawExample();
  badTitle.operation.title = 'T\u0007itle';
  controls.push(['operation.title', badTitle]);
  const badScope = rawExample();
  badScope.target_scope = 'S\u0007tage';
  controls.push(['target_scope', badScope]);
  for (const [field, bad] of controls) {
    const result = validateRiskAuthorizationInput(bad);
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
  assert.equal(validateRiskAuthorizationInput(nullProto).ok, true);
});

test('risk-authorization sanitizes outputs, diagnostics and preserves clean URLs', () => {
  const secret = 'ra-secret-value';
  const input = example({
    request_id: 'req_ra_scrub_2',
    source_bot: 'ops-lead',
    operation: {
      ...RISK_AUTHORIZATION_MINIMAL_EXAMPLE.operation,
      title: `Rotate ${secret}`,
      url: 'https://user:pass@x.test/ops?token=abc#frag',
    },
    blast_radius: `All services token=inline Bearer bearer-secret ${secret}`,
    mitigations: [`mitigation ${secret}`, 'clean item'],
  });
  const result = compileRiskAuthorizationInput(input, { secrets: [secret] });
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
    `risk-authorization:${RISK_AUTHORIZATION_MINIMAL_EXAMPLE.operation.id}`,
  );

  const clean = compileRiskAuthorizationInput(
    example({
      operation: {
        ...RISK_AUTHORIZATION_MINIMAL_EXAMPLE.operation,
        url: 'https://github.com/acme/repo/pull/55?view=full#section',
      },
    }),
  );
  assert.equal(clean.ok, true);
  assert.ok(
    clean.blocks[0].markdown.includes(
      'https://github.com/acme/repo/pull/55?view=full#section',
    ),
  );

  const secretDiag = 'prefixSecret token=abc suffixSecret';
  const invalid = validateRiskAuthorizationInput(
    { blast_radius: `leak ${secretDiag} Bearer tok` },
    { secrets: [secretDiag] },
  );
  assert.equal(invalid.ok, false);
  const diagText = JSON.stringify(invalid);
  assert.equal(diagText.includes('prefixSecret'), false);
  assert.equal(diagText.includes('suffixSecret'), false);
  assert.equal(diagText.includes('Bearer tok'), false);
  assert.equal(diagText.includes('\n'), false);
});

test('risk-authorization subject_id re-binding never leaks configured secrets from operation.id', () => {
  // Layer 1: an operation.id that contains a configured secret is scrubbed
  // out by input sanitization before validation, so it fails closed at
  // input validation and the secret never reaches compile or subject_id.
  const secret = 'opsecret123';
  const leaked = compileRiskAuthorizationInput(
    example({ operation: { ...RISK_AUTHORIZATION_MINIMAL_EXAMPLE.operation, id: `RA.${secret}` } }),
    { secrets: [secret] },
  );
  assert.equal(leaked.ok, false);
  assert.equal(JSON.stringify(leaked).includes(secret), false);
  assert.ok(
    [...(leaked.missing ?? []), ...(leaked.errors ?? [])].some(
      (e) => e.field === 'operation.id',
    ),
    'operation.id must be flagged',
  );

  // Layer 2: an id that survives validation (no configured secret inside it)
  // but still collides with the frozen sanitizer's built-in assignment pattern
  // inside the locked subject format "risk-authorization:<id>" re-binds cleanly.
  const clean = compileRiskAuthorizationInput(
    example({ operation: { ...RISK_AUTHORIZATION_MINIMAL_EXAMPLE.operation, id: 'RA-002' } }),
    { secrets: ['op-secret-123'] },
  );
  assert.equal(clean.ok, true);
  assert.equal(clean.request.subject_id, 'risk-authorization:RA-002');
  const actionsBlock = clean.blocks.find((b) => b.type === 'actions');
  assert.equal(actionsBlock.request.subject_id, 'risk-authorization:RA-002');
});

test('RA subject_id re-binding: prefix-overlapping secrets fail closed and marker collisions still rebind', () => {
  // Finding 1a: a configured secret overlapping the fixed prefix must never
  // reach the re-bound subject_id; compilation fails closed instead.
  for (const secret of ['risk-authorization:', 'authorization:', 'risk-', 'risk']) {
    const result = compileRiskAuthorizationInput(
      example(),
      { secrets: [secret] },
    );
    assert.equal(result.ok, false, `secret ${JSON.stringify(secret)} must fail closed`);
    assert.equal(JSON.stringify(result).includes(secret), false, `secret ${JSON.stringify(secret)} must not leak`);
  }

  // Finding 1b: marker collisions (configured secret replaces the default
  // marker) must not skip re-binding; clean ids still bind exactly.
  for (const secret of ['RED', '[REDACTED]']) {
    const result = compileRiskAuthorizationInput(
      example({ operation: { ...RISK_AUTHORIZATION_MINIMAL_EXAMPLE.operation, id: 'RA-002' } }),
      { secrets: [secret] },
    );
    assert.equal(result.ok, true, `marker collision ${JSON.stringify(secret)} must still rebind`);
    assert.equal(result.request.subject_id, 'risk-authorization:RA-002');
    const actionsBlock = result.blocks.find((b) => b.type === 'actions');
    assert.equal(actionsBlock.request.subject_id, 'risk-authorization:RA-002');
  }
});

test('RA validate success output scrubs configured secrets from fixed template fields', () => {
  const result = validateRiskAuthorizationInput(
    example(),
    { secrets: ['risk-authorization'] },
  );
  assert.equal(result.ok, true);
  const text = JSON.stringify(result);
  assert.equal(text.includes('risk-authorization'), false);
  assert.equal(result.template, 'risk-authorization'.replace('risk-authorization', '[REDACTED]'));
  assert.equal(result.schema_version, '1.0');
});

test('risk-authorization syncs actions block request.subject_id after BaseDecisionTemplate re-binding', () => {
  const compiled = compileRiskAuthorizationInput(
    example({
      operation: {
        id: 'RA-SYNC-9',
        title: 'Sync actions block subject_id',
        summary: 'Verify actions block matches re-bound request.subject_id.',
      },
    }),
  );
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  assert.equal(compiled.request.subject_id, 'risk-authorization:RA-SYNC-9');
  const actionsBlock = compiled.blocks.find((b) => b.type === 'actions');
  assert.ok(actionsBlock, 'expected actions block');
  assert.equal(actionsBlock.request.subject_id, 'risk-authorization:RA-SYNC-9');
});

