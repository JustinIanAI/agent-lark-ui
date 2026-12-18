import test from 'node:test';
import assert from 'node:assert/strict';

import { validateBlocks, renderBlocksToElements } from '../src/blocks.mjs';
import { validateDecisionRequest } from '../src/hitl-protocol.mjs';
import {
  TemplateValidationError,
  assertValidExecutionBlockedInput,
  compileExecutionBlockedInput,
  executionBlockedTemplate,
  EXECUTION_BLOCKED_JSON_SCHEMA,
  EXECUTION_BLOCKED_MINIMAL_EXAMPLE,
  EXECUTION_BLOCKED_SCHEMA_VERSION,
  EXECUTION_BLOCKED_TEMPLATE,
  DEFAULT_EXECUTION_BLOCKED_OPTIONS,
  getExecutionBlockedSchema,
  validateExecutionBlockedInput,
} from '../src/index.mjs';

function example(overrides = {}) {
  return JSON.parse(JSON.stringify({ ...EXECUTION_BLOCKED_MINIMAL_EXAMPLE, ...overrides }));
}

function rawExample() {
  return JSON.parse(JSON.stringify(EXECUTION_BLOCKED_MINIMAL_EXAMPLE));
}

test('execution-blocked exports, defaults, schema and minimal example', () => {
  assert.equal(EXECUTION_BLOCKED_TEMPLATE, 'execution-blocked');
  assert.equal(EXECUTION_BLOCKED_SCHEMA_VERSION, '1.0');
  assert.equal(executionBlockedTemplate.name, 'execution-blocked');
  assert.equal(executionBlockedTemplate.version, '1.0');
  assert.equal(Object.isFrozen(executionBlockedTemplate), true);
  assert.equal(Object.isFrozen(DEFAULT_EXECUTION_BLOCKED_OPTIONS), true);
  assert.deepEqual(DEFAULT_EXECUTION_BLOCKED_OPTIONS, [
    { id: 'retry_execution', label: '🔁 重试执行', style: 'primary' },
    { id: 'switch_approach', label: '🔀 更换方案', style: 'default' },
    { id: 'escalate_manual', label: '📞 转人工处理', style: 'danger' },
    { id: 'abort_operation', label: '⏹️ 终止当前操作', style: 'default' },
  ]);
  assert.equal(Object.isFrozen(EXECUTION_BLOCKED_JSON_SCHEMA), true);
  assert.equal(
    EXECUTION_BLOCKED_JSON_SCHEMA.$schema,
    'https://json-schema.org/draft/2020-12/schema',
  );
  assert.equal(EXECUTION_BLOCKED_JSON_SCHEMA.type, 'object');
  assert.equal(EXECUTION_BLOCKED_JSON_SCHEMA.additionalProperties, false);
  assert.deepEqual(EXECUTION_BLOCKED_JSON_SCHEMA.required, [
    'request_id',
    'decision',
    'blocker_summary',
    'blocked_stage',
    'root_cause',
    'impact',
    'attempted_steps',
    'unblock_options',
    'recommended_option',
  ]);
  assert.deepEqual(EXECUTION_BLOCKED_JSON_SCHEMA.anyOf, [
    { required: ['source_bot'] },
    { required: ['source_agent'] },
  ]);
  assert.equal(
    EXECUTION_BLOCKED_JSON_SCHEMA.properties.unblock_options.minItems,
    2,
  );
  assert.equal(
    EXECUTION_BLOCKED_JSON_SCHEMA.properties.unblock_options.maxItems,
    8,
  );
  assert.equal(
    EXECUTION_BLOCKED_JSON_SCHEMA.properties.unblock_options.items.additionalProperties,
    false,
  );
  assert.equal(
    EXECUTION_BLOCKED_JSON_SCHEMA.properties.decision.additionalProperties,
    false,
  );

  const schema = getExecutionBlockedSchema();
  assert.equal(schema.template, 'execution-blocked');
  assert.equal(schema.schema_version, '1.0');
  assert.equal(
    schema.json_schema.$schema,
    'https://json-schema.org/draft/2020-12/schema',
  );
  assert.deepEqual(validateExecutionBlockedInput(schema.minimal_example), {
    ok: true,
    template: 'execution-blocked',
    schema_version: '1.0',
  });
  assert.equal(compileExecutionBlockedInput(schema.minimal_example).ok, true);

  schema.json_schema.title = 'hacked';
  schema.minimal_example.decision.title = 'hacked';
  assert.notEqual(getExecutionBlockedSchema().json_schema.title, 'hacked');
  assert.notEqual(
    getExecutionBlockedSchema().minimal_example.decision.title,
    'hacked',
  );
});

test('execution-blocked required evidence self-heals', () => {
  const empty = validateExecutionBlockedInput({});
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.equal(empty.template, 'execution-blocked');
  const fields = empty.missing.map((entry) => entry.field);
  for (const field of [
    'request_id',
    'source_bot',
    'decision',
    'decision.id',
    'decision.title',
    'blocker_summary',
    'blocked_stage',
    'root_cause',
    'impact',
    'attempted_steps',
    'unblock_options',
    'recommended_option',
  ]) {
    assert.ok(fields.includes(field), field);
  }
  for (const entry of empty.missing) {
    assert.equal(typeof entry.why, 'string');
    assert.equal(typeof entry.hint, 'string');
  }

  const blank = validateExecutionBlockedInput(
    example({
      request_id: '  ',
      blocker_summary: ' ',
      root_cause: '\n\t ',
      impact: '',
      decision: { ...EXECUTION_BLOCKED_MINIMAL_EXAMPLE.decision, id: 'bad id' },
    }),
  );
  assert.equal(blank.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(blank.missing.some((e) => e.field === 'request_id'));
  assert.ok(blank.missing.some((e) => e.field === 'blocker_summary'));
  assert.ok(blank.missing.some((e) => e.field === 'root_cause'));
  assert.ok(blank.missing.some((e) => e.field === 'impact'));
  assert.ok(blank.missing.some((e) => e.field === 'decision.id'));

  const tooFew = validateExecutionBlockedInput(
    example({ unblock_options: [EXECUTION_BLOCKED_MINIMAL_EXAMPLE.unblock_options[0]] }),
  );
  assert.equal(tooFew.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(tooFew.missing.some((e) => e.field === 'unblock_options'));

  const manyOptions = Array.from({ length: 9 }, (_, i) => ({
    name: `Option ${i}`,
    pros: ['p'],
    cons: ['c'],
  }));
  const tooMany = validateExecutionBlockedInput(
    example({ unblock_options: manyOptions }),
  );
  assert.equal(tooMany.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(tooMany.missing.some((e) => e.field === 'unblock_options'));

  const missingPros = rawExample();
  delete missingPros.unblock_options[0].pros;
  const noPros = validateExecutionBlockedInput(missingPros);
  assert.equal(noPros.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(
    noPros.missing.some((e) => e.field === 'unblock_options[0].pros'),
  );
  assert.ok(
    noPros.missing.some((e) => e.field === 'unblock_options[0].cons') === false,
  );

  const emptyCons = rawExample();
  emptyCons.unblock_options[1].cons = [];
  const noCons = validateExecutionBlockedInput(emptyCons);
  assert.equal(noCons.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(
    noCons.missing.some(
      (e) => e.field === 'unblock_options[1].cons' && /at least one/.test(e.why),
    ),
  );

  const noSteps = rawExample();
  delete noSteps.attempted_steps;
  const noStepsResult = validateExecutionBlockedInput(noSteps);
  assert.equal(noStepsResult.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(noStepsResult.missing.some((e) => e.field === 'attempted_steps'));
});

test('execution-blocked locked duplicate option error and recommendation hints', () => {
  const duplicate = rawExample();
  duplicate.unblock_options[1].name = ` ${duplicate.unblock_options[0].name} `;
  const dup = validateExecutionBlockedInput(duplicate);
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'INVALID_TEMPLATE_INPUT');
  assert.deepEqual(
    dup.errors.find((e) => e.code === 'DUPLICATE_ALTERNATIVE_NAME'),
    {
      field: 'unblock_options[1].name',
      code: 'DUPLICATE_ALTERNATIVE_NAME',
      why: 'unblock option names must be unique',
      hint: 'Give each unblock option a unique name.',
    },
  );

  const mismatch = validateExecutionBlockedInput(
    example({ recommended_option: 'Nonexistent option' }),
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'MISSING_REQUIRED_EVIDENCE');
  const entry = mismatch.missing.find((e) => e.field === 'recommended_option');
  assert.deepEqual(entry, {
    field: 'recommended_option',
    why: 'must exactly match one unblock_options[].name',
    hint: 'Set recommended_option to one of the 2-8 unblock option names.',
  });
  assert.equal(JSON.stringify(mismatch).includes('Nonexistent option'), false);

  const absent = rawExample();
  delete absent.recommended_option;
  const missingRec = validateExecutionBlockedInput(absent);
  assert.equal(missingRec.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(missingRec.missing.some((e) => e.field === 'recommended_option'));

  const trimmed = compileExecutionBlockedInput(
    example({
      recommended_option: `  ${EXECUTION_BLOCKED_MINIMAL_EXAMPLE.recommended_option}  `,
    }),
  );
  assert.equal(trimmed.ok, true);
});

test('execution-blocked structural, unknown, forbidden and sparse errors', () => {
  const sparseOptions = rawExample();
  sparseOptions.unblock_options = Array(2);
  sparseOptions.unblock_options[0] = example().unblock_options[0];
  const sparseOptionResult = validateExecutionBlockedInput(sparseOptions);
  assert.equal(sparseOptionResult.ok, false);
  assert.equal(sparseOptionResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(sparseOptionResult.errors.some((e) => e.code === 'SPARSE_ARRAY'));

  const sparseSteps = rawExample();
  sparseSteps.attempted_steps = ['ok'];
  sparseSteps.attempted_steps[2] = 'hole';
  const sparseStepsResult = validateExecutionBlockedInput(sparseSteps);
  assert.equal(sparseStepsResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(sparseStepsResult.errors.some((e) => e.code === 'SPARSE_ARRAY'));

  const sparseConstraints = rawExample();
  sparseConstraints.constraints = ['ok'];
  sparseConstraints.constraints[2] = 'hole';
  const sparseConstraintsResult = validateExecutionBlockedInput(sparseConstraints);
  assert.equal(sparseConstraintsResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(sparseConstraintsResult.errors.some((e) => e.code === 'SPARSE_ARRAY'));

  const unknown = compileExecutionBlockedInput({
    ...example(),
    hiddenSecretKey: 'secret-value',
  });
  assert.equal(unknown.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(unknown.errors.some((e) => e.field === '$' && e.code === 'UNKNOWN_FIELD'));
  assert.equal(JSON.stringify(unknown).includes('hiddenSecretKey'), false);

  const nestedDecision = compileExecutionBlockedInput(
    example({
      decision: { ...EXECUTION_BLOCKED_MINIMAL_EXAMPLE.decision, nestedSecretKey: 'x' },
    }),
  );
  assert.equal(nestedDecision.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(
    nestedDecision.errors.some(
      (e) => e.field === 'decision' && e.code === 'UNKNOWN_FIELD',
    ),
  );
  assert.equal(JSON.stringify(nestedDecision).includes('nestedSecretKey'), false);

  const nestedOption = compileExecutionBlockedInput(
    example({
      unblock_options: [
        { ...EXECUTION_BLOCKED_MINIMAL_EXAMPLE.unblock_options[0], altSecretKey: 'x' },
        EXECUTION_BLOCKED_MINIMAL_EXAMPLE.unblock_options[1],
      ],
    }),
  );
  assert.equal(nestedOption.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(
    nestedOption.errors.some(
      (e) => e.field === 'unblock_options[0]' && e.code === 'UNKNOWN_FIELD',
    ),
  );
  assert.equal(JSON.stringify(nestedOption).includes('altSecretKey'), false);

  const forbidden = JSON.parse(
    JSON.stringify(example()).replace(
      '"source_bot"',
      '"__proto__":{"polluted":true},"source_bot"',
    ),
  );
  const forbiddenResult = validateExecutionBlockedInput(forbidden);
  assert.equal(forbiddenResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(forbiddenResult.errors.some((e) => e.code === 'FORBIDDEN_KEY'));
  assert.equal({}.polluted, undefined);

  const badTypes = rawExample();
  badTypes.unblock_options[0].pros = ['x', '   ', 'bad\u0000control'];
  badTypes.attempted_steps = 'not-array';
  badTypes.risks = ['bad\u0007risk'];
  badTypes.decision.url = 'javascript:alert(1)';
  badTypes.evidence_markdown = 'x'.repeat(20001);
  const badTypesResult = compileExecutionBlockedInput(badTypes);
  assert.equal(badTypesResult.ok, false);
  assert.equal(badTypesResult.code, 'MISSING_REQUIRED_EVIDENCE');
  for (const field of [
    'unblock_options[0].pros[1]',
    'unblock_options[0].pros[2]',
    'attempted_steps',
    'risks[0]',
    'decision.url',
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
  badItem.attempted_steps = ['bad\u0007step'];
  const badItemResult = compileExecutionBlockedInput(badItem);
  assert.equal(badItemResult.ok, false);
  // Item-level failures on a required array stay INVALID_TEMPLATE_INPUT errors
  // (only the field-level wrong-type mapping is MISSING_REQUIRED_EVIDENCE).
  assert.ok(
    [...(badItemResult.missing ?? []), ...(badItemResult.errors ?? [])].some(
      (e) => e.field === 'attempted_steps[0]',
    ),
  );

  const overLimit = rawExample();
  overLimit.attempted_steps = Array(21).fill('x');
  const overLimitResult = compileExecutionBlockedInput(overLimit);
  assert.equal(overLimitResult.ok, false);
  assert.equal(overLimitResult.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(overLimitResult.missing.some((e) => e.field === 'attempted_steps'));

  const blankItem = rawExample();
  blankItem.attempted_steps = [''];
  const blankItemResult = compileExecutionBlockedInput(blankItem);
  assert.equal(blankItemResult.ok, false);
  assert.equal(blankItemResult.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(blankItemResult.missing.some((e) => e.field === 'attempted_steps[0]'));

  const nonStringItem = rawExample();
  nonStringItem.attempted_steps = [123];
  const nonStringItemResult = compileExecutionBlockedInput(nonStringItem);
  assert.equal(nonStringItemResult.ok, false);
  assert.equal(nonStringItemResult.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(
    nonStringItemResult.missing.some((e) => e.field === 'attempted_steps[0]'),
  );
});

test('execution-blocked comparison table aggregate limit fails closed at input validation', () => {
  const longPros = Array.from({ length: 10 }, () => '好'.repeat(500));
  const longCons = Array.from({ length: 10 }, () => '坏'.repeat(500));
  const heavy = example({
    unblock_options: [
      { name: 'Heavy', pros: longPros, cons: longCons },
      { name: 'Light', pros: ['p'], cons: ['c'] },
    ],
    recommended_option: 'Heavy',
  });
  const cell = longPros.map((item) => `- ${item}`).join('\n');
  assert.ok(cell.length + longCons.map((item) => `- ${item}`).join('\n').length > 10_000);
  const overflowing = compileExecutionBlockedInput(heavy);
  assert.equal(overflowing.ok, false);
  assert.equal(overflowing.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(
    overflowing.errors.some(
      (e) =>
        e.field === 'unblock_options' &&
        e.code === 'INVALID_LENGTH' &&
        /table/i.test(e.why) &&
        /Shorten/.test(e.hint),
    ),
  );
});

test('execution-blocked source alias precedence and compile/card mapping', () => {
  const alias = rawExample();
  delete alias.source_bot;
  alias.source_agent = 'ops-bot';
  const aliasResult = compileExecutionBlockedInput(alias);
  assert.equal(aliasResult.ok, true);
  assert.equal(aliasResult.request.source_bot, 'ops-bot');

  const both = compileExecutionBlockedInput(
    example({ source_bot: 'primary-bot', source_agent: 'alias-bot' }),
  );
  assert.equal(both.request.source_bot, 'primary-bot');

  const blankOwn = rawExample();
  blankOwn.source_bot = '  ';
  blankOwn.source_agent = 'alias-bot';
  const blankOwnResult = validateExecutionBlockedInput(blankOwn);
  assert.equal(blankOwnResult.ok, false);
  assert.ok(blankOwnResult.missing.some((e) => e.field === 'source_bot'));
  assert.equal(blankOwnResult.missing.some((e) => e.field === 'source_agent'), false);

  const input = example({
    goal_id: 'goal-eb',
    item_id: 7,
    urgency: 'critical',
    expires_at: '2026-12-31T12:00:00Z',
    allow_input: true,
    reversibility: 'Rolling back is fully reversible.',
    constraints: ['Keep protocol stable'],
    risks: ['Migration cost'],
    evidence_markdown: 'Evidence body',
    images: [{ img_key: 'img_eb123', alt: 'arch' }],
    tables: [
      {
        title: 'Extra',
        columns: [{ name: 'k', display_name: 'K' }],
        rows: [{ k: 'v' }],
      },
    ],
  });
  const snapshot = JSON.parse(JSON.stringify(input));
  const compiled = compileExecutionBlockedInput(input);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.template, 'execution-blocked');
  assert.equal(compiled.schema_version, '1.0');
  assert.deepEqual(input, snapshot);

  assert.equal(compiled.request.kind, 'approval');
  assert.equal(
    compiled.request.subject_id,
    `execution-blocked:${EXECUTION_BLOCKED_MINIMAL_EXAMPLE.decision.id}`,
  );
  assert.equal(
    compiled.request.subject_revision,
    EXECUTION_BLOCKED_MINIMAL_EXAMPLE.decision.revision,
  );
  assert.equal(
    compiled.request.title,
    `${EXECUTION_BLOCKED_MINIMAL_EXAMPLE.decision.id}: ${EXECUTION_BLOCKED_MINIMAL_EXAMPLE.decision.title}`,
  );
  assert.equal(
    compiled.request.summary,
    EXECUTION_BLOCKED_MINIMAL_EXAMPLE.blocker_summary,
  );
  assert.deepEqual(compiled.request.options, DEFAULT_EXECUTION_BLOCKED_OPTIONS);
  assert.equal(compiled.request.allow_input, true);
  assert.equal(compiled.request.goal_id, 'goal-eb');
  assert.equal(compiled.request.item_id, 7);
  assert.equal(compiled.request.urgency, 'critical');
  assert.equal(validateDecisionRequest(compiled.request).ok, true);
  assert.equal(validateBlocks(compiled.blocks).ok, true);
  assert.doesNotThrow(() => renderBlocksToElements(compiled.blocks));
  assert.deepEqual(compiled.elements, compiled.card.body.elements);

  assert.equal(compiled.card.schema, '2.0');
  assert.equal(compiled.card.config.wide_screen_mode, true);
  assert.equal(compiled.card.config.update_multi, true);
  assert.equal(
    compiled.card.header.title.content,
    `[Execution Blocked · deploy-bot] ${compiled.request.title}`,
  );
  assert.equal(compiled.card.header.title.content.length <= 200, true);

  const blocks = compiled.blocks;
  assert.equal(blocks[0].type, 'summary');
  assert.match(blocks[0].markdown, /\*\*Execution Blocked · EB-001\*\* — Deploy/);
  assert.match(blocks[0].markdown, /\[查看决策\]\(https:\/\/github.com\//);
  assert.equal(blocks[1].type, 'callout');
  assert.equal(blocks[1].tone, 'warning');
  assert.equal(blocks[1].title, '阻塞环节');
  assert.equal(blocks[1].markdown, EXECUTION_BLOCKED_MINIMAL_EXAMPLE.blocked_stage);
  assert.equal(blocks[2].type, 'callout');
  assert.equal(blocks[2].tone, 'danger');
  assert.equal(blocks[2].title, '根因与错误证据');
  assert.equal(blocks[3].type, 'callout');
  assert.equal(blocks[3].tone, 'warning');
  assert.equal(blocks[3].title, '影响与超时风险');
  const attempted = blocks.filter((b) => b.title === '已尝试的恢复步骤');
  assert.equal(attempted.length, 1);
  assert.equal(
    attempted[0].markdown,
    `- Re-ran the build twice and reproduced the same failure\n- Verified the migration file exists in the source tree but is absent from the artifact`,
  );
  const reversibility = blocks.find((b) => b.title === '可逆性');
  assert.equal(reversibility.tone, 'info');
  assert.match(reversibility.markdown, /Rolling back is fully reversible\./);
  assert.match(reversibility.markdown, /\n\n约束：\n- Keep protocol stable$/);
  const table = blocks.find((b) => b.type === 'table' && b.table.title === '解除阻塞方案对比');
  assert.equal(table.table.columns.length, 5);
  assert.deepEqual(
    table.table.columns.map((c) => [c.name, c.display_name]),
    [
      ['option', '方案'],
      ['summary', '概述'],
      ['pros', '优点'],
      ['cons', '缺点'],
      ['risk', '风险'],
    ],
  );
  assert.deepEqual(table.table.rows[0], {
    option: 'Rebuild artifact with migration',
    summary: 'Fix the build script and rerun the pipeline',
    pros: '- Restores the release in this window\n- Keeps the schema evolving on schedule',
    cons: '- Needs a build-script fix and re-verification',
    risk: 'New build may surface other missing files',
  });
  const riskBlock = blocks.filter((b) => b.title === '风险提示');
  assert.equal(riskBlock.length, 1);
  assert.equal(riskBlock[0].markdown, '- Migration cost');
  assert.ok(blocks.some((b) => b.type === 'collapsible' && b.markdown === 'Evidence body'));
  assert.ok(blocks.some((b) => b.type === 'image' && b.img_key === 'img_eb123'));
  assert.ok(blocks.some((b) => b.type === 'table' && b.table.title === 'Extra'));
  const actions = blocks[blocks.length - 1];
  assert.equal(actions.type, 'actions');
  assert.deepEqual(actions.request, compiled.request);

  const simple = compileExecutionBlockedInput({
    ...example(),
    unblock_options: [
      { name: 'A', pros: ['pa'], cons: ['ca'] },
      { name: 'B', pros: ['pb'], cons: ['cb'] },
    ],
    recommended_option: 'B',
    reversibility: undefined,
    decision: { id: 'EB-2', title: 'Simple' },
  });
  assert.equal(simple.ok, true);
  assert.equal(simple.request.subject_revision, undefined);
  assert.equal(simple.blocks.some((b) => b.title === '可逆性'), false);
  assert.deepEqual(
    simple.blocks
      .filter((b) => b.type === 'table')[0]
      .table.columns.map((c) => c.name),
    ['option', 'pros', 'cons'],
  );
});

test('execution-blocked assert, determinism, controls and CRLF normalization', () => {
  assert.deepEqual(assertValidExecutionBlockedInput(example()), {
    ok: true,
    template: 'execution-blocked',
    schema_version: '1.0',
  });
  assert.throws(
    () => assertValidExecutionBlockedInput({}),
    (error) => {
      assert.ok(error instanceof TemplateValidationError);
      assert.equal(error.template, 'execution-blocked');
      assert.equal(error.code, 'MISSING_REQUIRED_EVIDENCE');
      assert.ok(error.result && error.result.ok === false);
      return true;
    },
  );
  assert.deepEqual(
    compileExecutionBlockedInput(example()),
    compileExecutionBlockedInput(example()),
  );

  const normalized = compileExecutionBlockedInput(
    example({
      blocker_summary: 'a\r\nb\rc\td',
      root_cause: 'r1\r\nr2',
      impact: 'i\rhere',
    }),
  );
  assert.equal(normalized.ok, true);
  assert.equal(normalized.request.summary, 'a\nb\nc\td');
  assert.match(normalized.blocks[0].markdown, /a\nb\nc\td$/);

  const controls = [];
  const badTitle = rawExample();
  badTitle.decision.title = 'T\u0007itle';
  controls.push(['decision.title', badTitle]);
  const badStage = rawExample();
  badStage.blocked_stage = 'S\u0007tage';
  controls.push(['blocked_stage', badStage]);
  const badPros = rawExample();
  badPros.unblock_options[0].pros = ['p\u0007'];
  controls.push(['unblock_options[0].pros[0]', badPros]);
  for (const [field, bad] of controls) {
    const result = validateExecutionBlockedInput(bad);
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
  assert.equal(validateExecutionBlockedInput(nullProto).ok, true);

  const overLong = rawExample();
  overLong.decision.title = 'T'.repeat(301);
  const overLongResult = validateExecutionBlockedInput(overLong);
  assert.equal(overLongResult.ok, false);
  assert.equal(overLongResult.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(overLongResult.missing.some((e) => e.field === 'decision.title'));
});

test('execution-blocked sanitizes outputs, diagnostics and preserves clean URLs', () => {
  const secret = 'eb-secret-value';
  const input = example({
    request_id: 'req_eb_scrub_1',
    source_bot: 'deploy-bot',
    decision: {
      ...EXECUTION_BLOCKED_MINIMAL_EXAMPLE.decision,
      title: `Blocked ${secret}`,
      url: 'https://user:pass@x.test/deploy?token=abc#frag',
    },
    blocker_summary: `Blocker token=inline Bearer bearer-secret ${secret}`,
    unblock_options: [
      {
        ...EXECUTION_BLOCKED_MINIMAL_EXAMPLE.unblock_options[0],
        pros: [`pros ${secret}`, 'clean item'],
        risk: `risk Bearer field-bearer ${secret}`,
      },
      EXECUTION_BLOCKED_MINIMAL_EXAMPLE.unblock_options[1],
    ],
  });
  const result = compileExecutionBlockedInput(input, { secrets: [secret] });
  assert.equal(result.ok, true);
  const text = JSON.stringify(result);
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes('inline'), false);
  assert.equal(text.includes('bearer-secret'), false);
  assert.equal(text.includes('field-bearer'), false);
  assert.equal(text.includes('user:pass'), false);
  assert.equal(text.includes('token=abc'), false);
  assert.match(result.request.summary, /\[REDACTED\]/);

  const clean = compileExecutionBlockedInput(
    example({
      decision: {
        ...EXECUTION_BLOCKED_MINIMAL_EXAMPLE.decision,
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
  const invalid = validateExecutionBlockedInput(
    { blocker_summary: `leak ${secretDiag} Bearer tok` },
    { secrets: [secretDiag] },
  );
  assert.equal(invalid.ok, false);
  const diagText = JSON.stringify(invalid);
  assert.equal(diagText.includes('prefixSecret'), false);
  assert.equal(diagText.includes('suffixSecret'), false);
  assert.equal(diagText.includes('Bearer tok'), false);
  assert.equal(diagText.includes('\n'), false);
});

test('execution-blocked direct helpers scrub configured secrets from fixed template fields', () => {
  const secret = 'execution';
  const validateResult = validateExecutionBlockedInput(
    example({ request_id: 'req_direct_helper_scrub_1' }),
    { secrets: [secret] },
  );
  assert.equal(validateResult.ok, true);
  assert.equal(JSON.stringify(validateResult).includes(secret), false);
  assert.equal(validateResult.template, '[REDACTED]-blocked');
  assert.equal(validateResult.schema_version, '1.0');

  const compileError = compileExecutionBlockedInput({}, { secrets: [secret] });
  assert.equal(compileError.ok, false);
  assert.equal(JSON.stringify(compileError).includes(secret), false);
});
