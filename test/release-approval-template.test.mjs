import test from 'node:test';
import assert from 'node:assert/strict';

import { validateBlocks, renderBlocksToElements } from '../src/blocks.mjs';
import { validateDecisionRequest } from '../src/hitl-protocol.mjs';
import {
  TemplateValidationError,
  assertValidReleaseApprovalInput,
  compileReleaseApprovalInput,
  releaseApprovalTemplate,
  RELEASE_APPROVAL_JSON_SCHEMA,
  RELEASE_APPROVAL_MINIMAL_EXAMPLE,
  RELEASE_APPROVAL_SCHEMA_VERSION,
  RELEASE_APPROVAL_TEMPLATE,
  DEFAULT_RELEASE_APPROVAL_OPTIONS,
  getReleaseApprovalSchema,
  validateReleaseApprovalInput,
} from '../src/index.mjs';

function example(overrides = {}) {
  return JSON.parse(JSON.stringify({ ...RELEASE_APPROVAL_MINIMAL_EXAMPLE, ...overrides }));
}

function rawExample() {
  return JSON.parse(JSON.stringify(RELEASE_APPROVAL_MINIMAL_EXAMPLE));
}

test('release-approval exports, defaults, schema and minimal example', () => {
  assert.equal(RELEASE_APPROVAL_TEMPLATE, 'release-approval');
  assert.equal(RELEASE_APPROVAL_SCHEMA_VERSION, '1.0');
  assert.equal(releaseApprovalTemplate.name, 'release-approval');
  assert.equal(releaseApprovalTemplate.version, '1.0');
  assert.equal(Object.isFrozen(releaseApprovalTemplate), true);
  assert.equal(Object.isFrozen(DEFAULT_RELEASE_APPROVAL_OPTIONS), true);
  assert.deepEqual(DEFAULT_RELEASE_APPROVAL_OPTIONS, [
    { id: 'approve_release', label: '✅ 放行发布', style: 'primary' },
    { id: 'hold_release', label: '⏸️ 暂缓发布', style: 'default' },
    { id: 'rollback_release', label: '⏪ 回滚版本', style: 'danger' },
  ]);
  assert.equal(Object.isFrozen(RELEASE_APPROVAL_JSON_SCHEMA), true);
  assert.equal(
    RELEASE_APPROVAL_JSON_SCHEMA.$schema,
    'https://json-schema.org/draft/2020-12/schema',
  );
  assert.equal(RELEASE_APPROVAL_JSON_SCHEMA.type, 'object');
  assert.equal(RELEASE_APPROVAL_JSON_SCHEMA.additionalProperties, false);
  assert.deepEqual(RELEASE_APPROVAL_JSON_SCHEMA.required, [
    'request_id',
    'release',
    'verification_gates',
    'rollout_plan',
    'breaking_changes',
  ]);
  assert.deepEqual(RELEASE_APPROVAL_JSON_SCHEMA.anyOf, [
    { required: ['source_bot'] },
    { required: ['source_agent'] },
  ]);
  assert.equal(
    RELEASE_APPROVAL_JSON_SCHEMA.properties.release.additionalProperties,
    false,
  );
  assert.equal(
    RELEASE_APPROVAL_JSON_SCHEMA.properties.verification_gates.minItems,
    2,
  );
  assert.equal(
    RELEASE_APPROVAL_JSON_SCHEMA.properties.verification_gates.maxItems,
    8,
  );
  assert.deepEqual(
    RELEASE_APPROVAL_JSON_SCHEMA.properties.verification_gates.items.enum ?? [],
    [],
  );

  const schema = getReleaseApprovalSchema();
  assert.equal(schema.template, 'release-approval');
  assert.equal(schema.schema_version, '1.0');
  assert.deepEqual(validateReleaseApprovalInput(schema.minimal_example), {
    ok: true,
    template: 'release-approval',
    schema_version: '1.0',
  });
  assert.equal(compileReleaseApprovalInput(schema.minimal_example).ok, true);

  schema.json_schema.title = 'hacked';
  schema.minimal_example.release.title = 'hacked';
  assert.notEqual(getReleaseApprovalSchema().json_schema.title, 'hacked');
  assert.notEqual(
    getReleaseApprovalSchema().minimal_example.release.title,
    'hacked',
  );
});

test('release-approval required evidence self-heals', () => {
  const empty = validateReleaseApprovalInput({});
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.equal(empty.template, 'release-approval');
  const fields = empty.missing.map((entry) => entry.field);
  for (const field of [
    'request_id',
    'source_bot',
    'release',
    'release.project',
    'release.version',
    'release.title',
    'verification_gates',
    'rollout_plan',
    'breaking_changes',
  ]) {
    assert.ok(fields.includes(field), field);
  }
  for (const entry of empty.missing) {
    assert.equal(typeof entry.why, 'string');
    assert.equal(typeof entry.hint, 'string');
  }

  const blank = validateReleaseApprovalInput(
    example({
      request_id: '  ',
      rollout_plan: ' ',
      release: {
        ...RELEASE_APPROVAL_MINIMAL_EXAMPLE.release,
        project: ' bad project',
      },
    }),
  );
  assert.equal(blank.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(blank.missing.some((e) => e.field === 'request_id'));
  assert.ok(blank.missing.some((e) => e.field === 'rollout_plan'));
  assert.ok(blank.missing.some((e) => e.field === 'release.project'));

  const tooFewGates = validateReleaseApprovalInput(
    example({ verification_gates: [RELEASE_APPROVAL_MINIMAL_EXAMPLE.verification_gates[0]] }),
  );
  assert.equal(tooFewGates.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(tooFewGates.missing.some((e) => e.field === 'verification_gates'));

  const tooManyGates = validateReleaseApprovalInput(
    example({
      verification_gates: Array.from({ length: 9 }, (_, i) => ({
        name: `Gate ${i}`,
        status: 'pass',
      })),
    }),
  );
  assert.equal(tooManyGates.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(tooManyGates.missing.some((e) => e.field === 'verification_gates'));

  const missingName = rawExample();
  delete missingName.verification_gates[0].name;
  const noName = validateReleaseApprovalInput(missingName);
  assert.equal(noName.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(
    noName.missing.some((e) => e.field === 'verification_gates[0].name'),
  );

  const badStatus = validateReleaseApprovalInput(
    example({ verification_gates: [{ name: 'G', status: 'maybe' }] }),
  );
  assert.equal(badStatus.code, 'MISSING_REQUIRED_EVIDENCE');
  const statusEntry = badStatus.missing.find((e) => e.field === 'verification_gates');
  assert.equal(
    statusEntry.why,
    'must contain 2-8 gates',
  );
  assert.match(statusEntry.hint, /status pass\|fail\|pending/);
});

test('release-approval duplicate gate error and structural errors', () => {
  const duplicate = rawExample();
  duplicate.verification_gates[1].name = ` ${duplicate.verification_gates[0].name} `;
  const dup = validateReleaseApprovalInput(duplicate);
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'INVALID_TEMPLATE_INPUT');
  assert.deepEqual(
    dup.errors.find((e) => e.code === 'DUPLICATE_GATE_NAME'),
    {
      field: 'verification_gates[1].name',
      code: 'DUPLICATE_GATE_NAME',
      why: 'gate names must be unique',
      hint: 'Give each verification gate a unique name.',
    },
  );

  const unknown = compileReleaseApprovalInput({
    ...example(),
    hiddenSecretKey: 'secret-value',
  });
  assert.equal(unknown.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(unknown.errors.some((e) => e.field === '$' && e.code === 'UNKNOWN_FIELD'));
  assert.equal(JSON.stringify(unknown).includes('hiddenSecretKey'), false);

  const nestedRelease = compileReleaseApprovalInput(
    example({
      release: { ...RELEASE_APPROVAL_MINIMAL_EXAMPLE.release, nestedSecretKey: 'x' },
    }),
  );
  assert.equal(nestedRelease.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(
    nestedRelease.errors.some(
      (e) => e.field === 'release' && e.code === 'UNKNOWN_FIELD',
    ),
  );
  assert.equal(JSON.stringify(nestedRelease).includes('nestedSecretKey'), false);

  const forbidden = JSON.parse(
    JSON.stringify(example()).replace(
      '"source_bot"',
      '"__proto__":{"polluted":true},"source_bot"',
    ),
  );
  const forbiddenResult = validateReleaseApprovalInput(forbidden);
  assert.equal(forbiddenResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(forbiddenResult.errors.some((e) => e.code === 'FORBIDDEN_KEY'));
  assert.equal({}.polluted, undefined);

  const sparseGates = rawExample();
  sparseGates.verification_gates = Array(2);
  sparseGates.verification_gates[0] = example().verification_gates[0];
  const sparseResult = validateReleaseApprovalInput(sparseGates);
  assert.equal(sparseResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(sparseResult.errors.some((e) => e.code === 'SPARSE_ARRAY'));

  const badTypes = rawExample();
  badTypes.breaking_changes = 'not-array';
  badTypes.unresolved_issues = 'not-array';
  badTypes.release.url = 'javascript:alert(1)';
  badTypes.evidence_markdown = 'x'.repeat(20001);
  const badTypesResult = compileReleaseApprovalInput(badTypes);
  assert.equal(badTypesResult.ok, false);
  assert.equal(badTypesResult.code, 'MISSING_REQUIRED_EVIDENCE');
  for (const field of [
    'breaking_changes',
    'unresolved_issues',
    'release.url',
    'evidence_markdown',
  ]) {
    assert.ok(
      [...(badTypesResult.missing ?? []), ...(badTypesResult.errors ?? [])].some(
        (e) => e.field === field,
      ),
      field,
    );
  }

  const badItem = rawExample();
  badItem.breaking_changes = ['bad\u0007change'];
  const badItemResult = compileReleaseApprovalInput(badItem);
  assert.equal(badItemResult.ok, false);
  // Item-level failures on a required array stay INVALID_TEMPLATE_INPUT errors
  // (only the field-level wrong-type mapping is MISSING_REQUIRED_EVIDENCE).
  assert.ok(
    [...(badItemResult.missing ?? []), ...(badItemResult.errors ?? [])].some(
      (e) => e.field === 'breaking_changes[0]',
    ),
  );

  const overLimit = rawExample();
  overLimit.breaking_changes = Array(21).fill('x');
  const overLimitResult = compileReleaseApprovalInput(overLimit);
  assert.equal(overLimitResult.ok, false);
  assert.equal(overLimitResult.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(overLimitResult.missing.some((e) => e.field === 'breaking_changes'));

  const blankItem = rawExample();
  blankItem.breaking_changes = [''];
  const blankItemResult = compileReleaseApprovalInput(blankItem);
  assert.equal(blankItemResult.ok, false);
  assert.equal(blankItemResult.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(
    blankItemResult.missing.some((e) => e.field === 'breaking_changes[0]'),
  );

  const nonStringItem = rawExample();
  nonStringItem.breaking_changes = [123];
  const nonStringItemResult = compileReleaseApprovalInput(nonStringItem);
  assert.equal(nonStringItemResult.ok, false);
  assert.equal(nonStringItemResult.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(
    nonStringItemResult.missing.some((e) => e.field === 'breaking_changes[0]'),
  );
});

test('release-approval compile/card mapping and block order', () => {
  const input = example({
    request_id: 'req_release_scrub_1',
    goal_id: 'goal-release',
    item_id: 11,
    urgency: 'critical',
    expires_at: '2026-12-31T12:00:00Z',
    allow_input: true,
    evidence_markdown: 'Evidence body',
    images: [{ img_key: 'img_rel123', alt: 'graph' }],
    tables: [
      {
        title: 'Extra',
        columns: [{ name: 'k', display_name: 'K' }],
        rows: [{ k: 'v' }],
      },
    ],
  });
  const snapshot = JSON.parse(JSON.stringify(input));
  const compiled = compileReleaseApprovalInput(input);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.template, 'release-approval');
  assert.equal(compiled.schema_version, '1.0');
  assert.deepEqual(input, snapshot);

  assert.equal(compiled.request.kind, 'approval');
  assert.equal(
    compiled.request.subject_id,
    `release:${RELEASE_APPROVAL_MINIMAL_EXAMPLE.release.project}@${RELEASE_APPROVAL_MINIMAL_EXAMPLE.release.version}`,
  );
  assert.equal(
    compiled.request.subject_revision,
    RELEASE_APPROVAL_MINIMAL_EXAMPLE.release.revision,
  );
  assert.equal(
    compiled.request.title,
    `${RELEASE_APPROVAL_MINIMAL_EXAMPLE.release.project}@${RELEASE_APPROVAL_MINIMAL_EXAMPLE.release.version}: ${RELEASE_APPROVAL_MINIMAL_EXAMPLE.release.title}`,
  );
  assert.equal(
    compiled.request.summary,
    RELEASE_APPROVAL_MINIMAL_EXAMPLE.release.summary,
  );
  assert.deepEqual(compiled.request.options, DEFAULT_RELEASE_APPROVAL_OPTIONS);
  assert.equal(compiled.request.allow_input, true);
  assert.equal(compiled.request.goal_id, 'goal-release');
  assert.equal(validateDecisionRequest(compiled.request).ok, true);
  assert.equal(validateBlocks(compiled.blocks).ok, true);
  assert.doesNotThrow(() => renderBlocksToElements(compiled.blocks));
  assert.deepEqual(compiled.elements, compiled.card.body.elements);

  assert.equal(compiled.card.schema, '2.0');
  assert.equal(compiled.card.config.wide_screen_mode, true);
  assert.equal(compiled.card.config.update_multi, true);
  assert.equal(
    compiled.card.header.title.content,
    `[Release Approval · release-bot] ${compiled.request.title}`,
  );
  assert.equal(compiled.card.header.title.content.length <= 200, true);

  const blocks = compiled.blocks;
  assert.equal(blocks[0].type, 'summary');
  assert.match(blocks[0].markdown, /\*\*Release · agent-lark-ui@0\.8\.0\*\* — Add/);
  assert.match(blocks[0].markdown, /`a1b2c3d4e5f6`/);
  assert.match(blocks[0].markdown, /\[查看发布\]\(https:\/\/github\.com\//);
  const gates = blocks.find((b) => b.type === 'table' && b.table.title === '验证门禁');
  assert.equal(gates.table.columns.length, 3);
  assert.deepEqual(
    gates.table.columns.map((c) => [c.name, c.display_name]),
    [
      ['gate', '门禁'],
      ['status', '状态'],
      ['evidence', '证据'],
    ],
  );
  assert.deepEqual(gates.table.rows[0], {
    gate: RELEASE_APPROVAL_MINIMAL_EXAMPLE.verification_gates[0].name,
    status: '通过',
    evidence: RELEASE_APPROVAL_MINIMAL_EXAMPLE.verification_gates[0].evidence ?? '',
  });
  const failRow = gates.table.rows.find((row) => row.gate === 'Security scan');
  assert.equal(failRow.status, '通过');
  const pendingRow = gates.table.rows.find((row) => row.gate === 'Packaging check');
  assert.equal(pendingRow.status, '待验证');
  const unresolved = blocks.find((b) => b.title === '未解决问题');
  assert.equal(unresolved.tone, 'warning');
  assert.equal(
    unresolved.markdown,
    '- External template collision list grows from 3 to 6 reserved names',
  );
  const breaking = blocks.find((b) => b.title === '破坏性变更 / 披露');
  assert.equal(breaking, undefined);
  const plan = blocks.find((b) => b.title === '发布计划');
  assert.equal(plan.tone, 'info');
  assert.equal(plan.markdown, RELEASE_APPROVAL_MINIMAL_EXAMPLE.rollout_plan);
  const rollback = blocks.find((b) => b.title === '回滚方案');
  assert.equal(rollback.tone, 'info');
  assert.equal(rollback.markdown, RELEASE_APPROVAL_MINIMAL_EXAMPLE.rollback_plan);
  const acceptance = blocks.find((b) => b.title === '验收证据');
  assert.equal(acceptance.tone, 'success');
  assert.equal(
    acceptance.markdown,
    RELEASE_APPROVAL_MINIMAL_EXAMPLE.acceptance_evidence,
  );
  const riskBlock = blocks.filter((b) => b.title === '风险提示');
  assert.equal(riskBlock.length, 1);
  assert.equal(riskBlock[0].tone, 'warning');
  assert.equal(
    riskBlock[0].markdown,
    '- A stale hardcoded test list could fail full npm test',
  );
  assert.ok(blocks.some((b) => b.type === 'collapsible' && b.markdown === 'Evidence body'));
  assert.ok(blocks.some((b) => b.type === 'image' && b.img_key === 'img_rel123'));
  assert.ok(blocks.some((b) => b.type === 'table' && b.table.title === 'Extra'));
  const actions = blocks[blocks.length - 1];
  assert.equal(actions.type, 'actions');
  assert.deepEqual(actions.request, compiled.request);

  const minimal = compileReleaseApprovalInput(example());
  assert.equal(minimal.ok, true);
  const minimalUnresolved = minimal.blocks.filter((b) => b.title === '未解决问题');
  assert.equal(minimalUnresolved.length, 1);
  assert.equal(
    minimalUnresolved[0].markdown,
    '- External template collision list grows from 3 to 6 reserved names',
  );
  assert.equal(minimal.blocks.some((b) => b.title === '破坏性变更 / 披露'), false);
  assert.equal(minimal.blocks.some((b) => b.title === '回滚方案'), true);
  assert.equal(minimal.blocks.some((b) => b.title === '验收证据'), true);
  assert.equal(minimal.blocks.some((b) => b.type === 'collapsible'), false);
});

test('release-approval assert, determinism, controls and CRLF normalization', () => {
  assert.deepEqual(assertValidReleaseApprovalInput(example()), {
    ok: true,
    template: 'release-approval',
    schema_version: '1.0',
  });
  assert.throws(
    () => assertValidReleaseApprovalInput({}),
    (error) => {
      assert.ok(error instanceof TemplateValidationError);
      assert.equal(error.template, 'release-approval');
      assert.equal(error.code, 'MISSING_REQUIRED_EVIDENCE');
      assert.ok(error.result && error.result.ok === false);
      return true;
    },
  );
  assert.deepEqual(
    compileReleaseApprovalInput(example()),
    compileReleaseApprovalInput(example()),
  );

  const normalized = compileReleaseApprovalInput(
    example({
      release: {
        ...RELEASE_APPROVAL_MINIMAL_EXAMPLE.release,
        summary: 'a\r\nb\rc\td',
      },
      rollout_plan: 'r1\r\nr2',
    }),
  );
  assert.equal(normalized.ok, true);
  assert.equal(normalized.request.summary, 'a\nb\nc\td');

  const controls = [];
  const badTitle = rawExample();
  badTitle.release.title = 'T\u0007itle';
  controls.push(['release.title', badTitle]);
  const badPlan = rawExample();
  badPlan.rollout_plan = 'P\u0007lan';
  controls.push(['rollout_plan', badPlan]);
  for (const [field, bad] of controls) {
    const result = validateReleaseApprovalInput(bad);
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
  assert.equal(validateReleaseApprovalInput(nullProto).ok, true);

  const overLong = rawExample();
  overLong.release.title = 'T'.repeat(301);
  const overLongResult = validateReleaseApprovalInput(overLong);
  assert.equal(overLongResult.ok, false);
  assert.equal(overLongResult.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(overLongResult.missing.some((e) => e.field === 'release.title'));
});

test('release-approval sanitizes outputs, diagnostics and preserves clean URLs', () => {
  const secret = 'release-secret-value';
  const input = example({
    request_id: 'req_release_scrub_2',
    source_bot: 'release-bot',
    release: {
      ...RELEASE_APPROVAL_MINIMAL_EXAMPLE.release,
      title: `Release ${secret}`,
      url: 'https://user:pass@x.test/release?token=abc#frag',
    },
    rollout_plan: `Plan token=inline Bearer bearer-secret ${secret}`,
    verification_gates: [
      { ...RELEASE_APPROVAL_MINIMAL_EXAMPLE.verification_gates[0], evidence: `evidence ${secret}` },
      RELEASE_APPROVAL_MINIMAL_EXAMPLE.verification_gates[1],
    ],
  });
  const result = compileReleaseApprovalInput(input, { secrets: [secret] });
  assert.equal(result.ok, true);
  const text = JSON.stringify(result);
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes('inline'), false);
  assert.equal(text.includes('bearer-secret'), false);
  assert.equal(text.includes('user:pass'), false);
  assert.equal(text.includes('token=abc'), false);
  assert.match(result.request.title, /\[REDACTED\]/);

  const clean = compileReleaseApprovalInput(
    example({
      release: {
        ...RELEASE_APPROVAL_MINIMAL_EXAMPLE.release,
        url: 'https://github.com/acme/repo/releases/tag/v0.8.0?view=full#section',
      },
    }),
  );
  assert.equal(clean.ok, true);
  assert.ok(
    clean.blocks[0].markdown.includes(
      'https://github.com/acme/repo/releases/tag/v0.8.0?view=full#section',
    ),
  );

  const secretDiag = 'prefixSecret token=abc suffixSecret';
  const invalid = validateReleaseApprovalInput(
    { rollout_plan: `leak ${secretDiag} Bearer tok` },
    { secrets: [secretDiag] },
  );
  assert.equal(invalid.ok, false);
  const diagText = JSON.stringify(invalid);
  assert.equal(diagText.includes('prefixSecret'), false);
  assert.equal(diagText.includes('suffixSecret'), false);
  assert.equal(diagText.includes('Bearer tok'), false);
  assert.equal(diagText.includes('\n'), false);
});

test('release-approval direct helpers scrub configured secrets from fixed template fields', () => {
  const secret = 'release';
  const validateResult = validateReleaseApprovalInput(
    example({ request_id: 'req_direct_helper_scrub_1' }),
    { secrets: [secret] },
  );
  assert.equal(validateResult.ok, true);
  assert.equal(JSON.stringify(validateResult).includes(secret), false);
  assert.equal(validateResult.template, '[REDACTED]-approval');
  assert.equal(validateResult.schema_version, '1.0');

  const compileError = compileReleaseApprovalInput({}, { secrets: [secret] });
  assert.equal(compileError.ok, false);
  assert.equal(JSON.stringify(compileError).includes(secret), false);
});
