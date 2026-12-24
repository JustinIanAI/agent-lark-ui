import test from 'node:test';
import assert from 'node:assert/strict';

import { validateBlocks, renderBlocksToElements } from '../src/blocks.mjs';
import { validateDecisionRequest } from '../src/hitl-protocol.mjs';
import {
  TemplateValidationError,
  assertValidTechDecisionInput,
  compileTechDecisionInput,
  techDecisionTemplate,
  TECH_DECISION_JSON_SCHEMA,
  TECH_DECISION_MINIMAL_EXAMPLE,
  TECH_DECISION_SCHEMA_VERSION,
  TECH_DECISION_TEMPLATE,
  DEFAULT_TECH_DECISION_OPTIONS,
  getTechDecisionSchema,
  validateTechDecisionInput,
} from '../src/index.mjs';

function example(overrides = {}) {
  return JSON.parse(JSON.stringify({ ...TECH_DECISION_MINIMAL_EXAMPLE, ...overrides }));
}

function rawExample() {
  return JSON.parse(JSON.stringify(TECH_DECISION_MINIMAL_EXAMPLE));
}

test('tech-decision exports, defaults, schema and minimal example', () => {
  assert.equal(TECH_DECISION_TEMPLATE, 'tech-decision');
  assert.equal(TECH_DECISION_SCHEMA_VERSION, '1.0');
  assert.equal(techDecisionTemplate.name, 'tech-decision');
  assert.equal(techDecisionTemplate.version, '1.0');
  assert.equal(Object.isFrozen(techDecisionTemplate), true);
  assert.equal(Object.isFrozen(DEFAULT_TECH_DECISION_OPTIONS), true);
  assert.deepEqual(DEFAULT_TECH_DECISION_OPTIONS, [
    { id: 'approve_decision', label: '✅ 采纳推荐方案', style: 'primary' },
    { id: 'revise_decision', label: '✏️ 补充论证', style: 'default' },
    { id: 'reject_decision', label: '❌ 否决重选', style: 'danger' },
  ]);
  assert.equal(Object.isFrozen(TECH_DECISION_JSON_SCHEMA), true);
  assert.equal(
    TECH_DECISION_JSON_SCHEMA.$schema,
    'https://json-schema.org/draft/2020-12/schema',
  );
  assert.equal(TECH_DECISION_JSON_SCHEMA.type, 'object');
  assert.equal(TECH_DECISION_JSON_SCHEMA.additionalProperties, false);
  assert.deepEqual(TECH_DECISION_JSON_SCHEMA.required, [
    'request_id',
    'decision',
    'problem_statement',
    'alternatives',
    'recommended_option',
    'recommendation_rationale',
    'reversibility',
  ]);
  assert.deepEqual(TECH_DECISION_JSON_SCHEMA.anyOf, [
    { required: ['source_bot'] },
    { required: ['source_agent'] },
  ]);
  assert.equal(TECH_DECISION_JSON_SCHEMA.properties.alternatives.minItems, 2);
  assert.equal(TECH_DECISION_JSON_SCHEMA.properties.alternatives.maxItems, 8);
  assert.equal(
    TECH_DECISION_JSON_SCHEMA.properties.alternatives.items.properties.pros.minItems,
    1,
  );
  assert.equal(
    TECH_DECISION_JSON_SCHEMA.properties.alternatives.items.properties.cons.maxItems,
    10,
  );
  assert.equal(
    TECH_DECISION_JSON_SCHEMA.properties.alternatives.items.additionalProperties,
    false,
  );
  assert.equal(
    TECH_DECISION_JSON_SCHEMA.properties.decision.additionalProperties,
    false,
  );

  const schema = getTechDecisionSchema();
  assert.equal(schema.template, 'tech-decision');
  assert.equal(schema.schema_version, '1.0');
  assert.equal(schema.json_schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.deepEqual(validateTechDecisionInput(schema.minimal_example), {
    ok: true,
    template: 'tech-decision',
    schema_version: '1.0',
  });
  assert.equal(compileTechDecisionInput(schema.minimal_example).ok, true);

  schema.json_schema.title = 'hacked';
  schema.minimal_example.decision.title = 'hacked';
  assert.notEqual(getTechDecisionSchema().json_schema.title, 'hacked');
  assert.notEqual(
    getTechDecisionSchema().minimal_example.decision.title,
    'hacked',
  );
});

test('tech-decision required evidence self-heals', () => {
  const empty = validateTechDecisionInput({});
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.equal(empty.template, 'tech-decision');
  const fields = empty.missing.map((entry) => entry.field);
  for (const field of [
    'request_id',
    'source_bot',
    'decision',
    'decision.id',
    'decision.title',
    'problem_statement',
    'alternatives',
    'recommended_option',
    'recommendation_rationale',
    'reversibility',
  ]) {
    assert.ok(fields.includes(field), field);
  }
  for (const entry of empty.missing) {
    assert.equal(typeof entry.why, 'string');
    assert.equal(typeof entry.hint, 'string');
  }

  const blank = validateTechDecisionInput(
    example({
      request_id: '  ',
      problem_statement: ' ',
      recommendation_rationale: '\n\t ',
      reversibility: '',
      decision: { ...TECH_DECISION_MINIMAL_EXAMPLE.decision, id: 'bad id', revision: 'bad revision' },
    }),
  );
  assert.equal(blank.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(blank.missing.some((e) => e.field === 'request_id'));
  assert.ok(blank.missing.some((e) => e.field === 'problem_statement'));
  assert.ok(blank.missing.some((e) => e.field === 'recommendation_rationale'));
  assert.ok(blank.missing.some((e) => e.field === 'reversibility'));
  assert.ok(blank.missing.some((e) => e.field === 'decision.id'));

  const tooFew = validateTechDecisionInput(
    example({ alternatives: [TECH_DECISION_MINIMAL_EXAMPLE.alternatives[0]] }),
  );
  assert.equal(tooFew.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(tooFew.missing.some((e) => e.field === 'alternatives'));

  const manyAlts = Array.from({ length: 9 }, (_, i) => ({
    name: `Option ${i}`,
    pros: ['p'],
    cons: ['c'],
  }));
  const tooMany = validateTechDecisionInput(example({ alternatives: manyAlts }));
  assert.equal(tooMany.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(tooMany.missing.some((e) => e.field === 'alternatives'));

  const missingPros = rawExample();
  delete missingPros.alternatives[0].pros;
  const noPros = validateTechDecisionInput(missingPros);
  assert.equal(noPros.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(noPros.missing.some((e) => e.field === 'alternatives[0].pros'));
  assert.ok(noPros.missing.some((e) => e.field === 'alternatives[0].cons') === false);

  const emptyCons = rawExample();
  emptyCons.alternatives[1].cons = [];
  const noCons = validateTechDecisionInput(emptyCons);
  assert.equal(noCons.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(
    noCons.missing.some(
      (e) => e.field === 'alternatives[1].cons' && /at least one/.test(e.why),
    ),
  );
});

test('tech-decision locked duplicate alternative error and recommendation hints', () => {
  const duplicate = rawExample();
  duplicate.alternatives[1].name = ` ${duplicate.alternatives[0].name} `;
  const dup = validateTechDecisionInput(duplicate);
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'INVALID_TEMPLATE_INPUT');
  assert.deepEqual(
    dup.errors.find((e) => e.code === 'DUPLICATE_ALTERNATIVE_NAME'),
    {
      field: 'alternatives[1].name',
      code: 'DUPLICATE_ALTERNATIVE_NAME',
      why: 'alternative names must be unique',
      hint: 'Give each alternative a unique name.',
    },
  );

  const mismatch = validateTechDecisionInput(
    example({ recommended_option: 'Nonexistent option' }),
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'MISSING_REQUIRED_EVIDENCE');
  const entry = mismatch.missing.find((e) => e.field === 'recommended_option');
  assert.deepEqual(entry, {
    field: 'recommended_option',
    why: 'must exactly match one alternatives[].name',
    hint: 'Set recommended_option to one of the 2-8 alternative names.',
  });
  assert.equal(JSON.stringify(mismatch).includes('Nonexistent option'), false);

  const absent = rawExample();
  delete absent.recommended_option;
  const missingRec = validateTechDecisionInput(absent);
  assert.equal(missingRec.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(missingRec.missing.some((e) => e.field === 'recommended_option'));

  const trimmed = compileTechDecisionInput(
    example({ recommended_option: `  ${TECH_DECISION_MINIMAL_EXAMPLE.recommended_option}  ` }),
  );
  assert.equal(trimmed.ok, true);
  assert.equal(
    trimmed.blocks[1].markdown.startsWith(
      `**${TECH_DECISION_MINIMAL_EXAMPLE.recommended_option}**`,
    ),
    true,
  );
});

test('tech-decision structural, unknown, forbidden and sparse errors', () => {
  const sparseAlts = rawExample();
  sparseAlts.alternatives = Array(2);
  sparseAlts.alternatives[0] = example().alternatives[0];
  const sparseAltResult = validateTechDecisionInput(sparseAlts);
  assert.equal(sparseAltResult.ok, false);
  assert.equal(sparseAltResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(sparseAltResult.errors.some((e) => e.code === 'SPARSE_ARRAY'));

  const sparsePros = rawExample();
  sparsePros.alternatives[0].pros = ['ok'];
  sparsePros.alternatives[0].pros[2] = 'hole';
  const sparseProsResult = validateTechDecisionInput(sparsePros);
  assert.equal(sparseProsResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(sparseProsResult.errors.some((e) => e.code === 'SPARSE_ARRAY'));

  const sparseConstraints = rawExample();
  sparseConstraints.constraints = ['ok'];
  sparseConstraints.constraints[2] = 'hole';
  const sparseConstraintsResult = validateTechDecisionInput(sparseConstraints);
  assert.equal(sparseConstraintsResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(sparseConstraintsResult.errors.some((e) => e.code === 'SPARSE_ARRAY'));

  const unknown = compileTechDecisionInput({
    ...example(),
    hiddenSecretKey: 'secret-value',
  });
  assert.equal(unknown.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(unknown.errors.some((e) => e.field === '$' && e.code === 'UNKNOWN_FIELD'));
  assert.equal(JSON.stringify(unknown).includes('hiddenSecretKey'), false);

  const nestedDecision = compileTechDecisionInput(
    example({
      decision: { ...TECH_DECISION_MINIMAL_EXAMPLE.decision, nestedSecretKey: 'x' },
    }),
  );
  assert.equal(nestedDecision.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(
    nestedDecision.errors.some(
      (e) => e.field === 'decision' && e.code === 'UNKNOWN_FIELD',
    ),
  );
  assert.equal(JSON.stringify(nestedDecision).includes('nestedSecretKey'), false);

  const nestedAlt = compileTechDecisionInput(
    example({
      alternatives: [
        { ...TECH_DECISION_MINIMAL_EXAMPLE.alternatives[0], altSecretKey: 'x' },
        TECH_DECISION_MINIMAL_EXAMPLE.alternatives[1],
      ],
    }),
  );
  assert.equal(nestedAlt.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(
    nestedAlt.errors.some(
      (e) => e.field === 'alternatives[0]' && e.code === 'UNKNOWN_FIELD',
    ),
  );
  assert.equal(JSON.stringify(nestedAlt).includes('altSecretKey'), false);

  const forbidden = JSON.parse(
    JSON.stringify(example()).replace(
      '"source_bot"',
      '"__proto__":{"polluted":true},"source_bot"',
    ),
  );
  const forbiddenResult = validateTechDecisionInput(forbidden);
  assert.equal(forbiddenResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(forbiddenResult.errors.some((e) => e.code === 'FORBIDDEN_KEY'));
  assert.equal({}.polluted, undefined);

  const badTypes = rawExample();
  badTypes.alternatives[0].pros = ['x', '   ', 'bad\u0000control'];
  badTypes.constraints = 'not-array';
  badTypes.risks = ['bad\u0007risk'];
  badTypes.decision.url = 'javascript:alert(1)';
  badTypes.evidence_markdown = 'x'.repeat(20001);
  const badTypesResult = compileTechDecisionInput(badTypes);
  assert.equal(badTypesResult.ok, false);
  assert.equal(badTypesResult.code, 'INVALID_TEMPLATE_INPUT');
  for (const field of [
    'alternatives[0].pros[1]',
    'alternatives[0].pros[2]',
    'constraints',
    'risks[0]',
    'decision.url',
    'evidence_markdown',
  ]) {
    assert.ok(badTypesResult.errors.some((e) => e.field === field), field);
  }
});

test('tech-decision source alias precedence and compile/card mapping', () => {
  const alias = rawExample();
  delete alias.source_bot;
  alias.source_agent = 'architecture-bot';
  const aliasResult = compileTechDecisionInput(alias);
  assert.equal(aliasResult.ok, true);
  assert.equal(aliasResult.request.source_bot, 'architecture-bot');

  const both = compileTechDecisionInput(
    example({ source_bot: 'primary-bot', source_agent: 'alias-bot' }),
  );
  assert.equal(both.request.source_bot, 'primary-bot');

  const blankOwn = rawExample();
  blankOwn.source_bot = '  ';
  blankOwn.source_agent = 'alias-bot';
  const blankOwnResult = validateTechDecisionInput(blankOwn);
  assert.equal(blankOwnResult.ok, false);
  assert.ok(blankOwnResult.missing.some((e) => e.field === 'source_bot'));
  assert.equal(blankOwnResult.missing.some((e) => e.field === 'source_agent'), false);

  const undefinedOwn = rawExample();
  undefinedOwn.source_bot = undefined;
  undefinedOwn.source_agent = 'alias-bot';
  const undefinedOwnResult = validateTechDecisionInput(undefinedOwn);
  assert.equal(undefinedOwnResult.ok, false);
  assert.ok(undefinedOwnResult.missing.some((e) => e.field === 'source_bot'));

  const input = example({
    goal_id: 'goal-tech',
    item_id: 7,
    urgency: 'critical',
    expires_at: '2026-12-31T12:00:00Z',
    allow_input: true,
    constraints: ['Keep protocol stable'],
    risks: ['Migration cost'],
    evidence_markdown: 'Evidence body',
    images: [{ img_key: 'img_tech123', alt: 'arch' }],
    tables: [
      {
        title: 'Extra',
        columns: [{ name: 'k', display_name: 'K' }],
        rows: [{ k: 'v' }],
      },
    ],
  });
  const snapshot = JSON.parse(JSON.stringify(input));
  const compiled = compileTechDecisionInput(input);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.template, 'tech-decision');
  assert.equal(compiled.schema_version, '1.0');
  assert.deepEqual(compiled.card.config, { width_mode: 'fill', update_multi: true });
  assert.deepEqual(input, snapshot);

  assert.equal(compiled.request.kind, 'approval');
  assert.equal(compiled.request.subject_id, `tech-decision:${TECH_DECISION_MINIMAL_EXAMPLE.decision.id}`);
  assert.equal(
    compiled.request.subject_revision,
    TECH_DECISION_MINIMAL_EXAMPLE.decision.revision,
  );
  assert.equal(
    compiled.request.title,
    `${TECH_DECISION_MINIMAL_EXAMPLE.decision.id}: ${TECH_DECISION_MINIMAL_EXAMPLE.decision.title}`,
  );
  assert.equal(compiled.request.summary, TECH_DECISION_MINIMAL_EXAMPLE.problem_statement);
  assert.deepEqual(compiled.request.options, DEFAULT_TECH_DECISION_OPTIONS);
  assert.equal(compiled.request.allow_input, true);
  assert.equal(compiled.request.goal_id, 'goal-tech');
  assert.equal(compiled.request.item_id, 7);
  assert.equal(compiled.request.urgency, 'critical');
  assert.equal(validateDecisionRequest(compiled.request).ok, true);
  assert.equal(validateBlocks(compiled.blocks).ok, true);
  assert.doesNotThrow(() => renderBlocksToElements(compiled.blocks));
  assert.deepEqual(compiled.elements, compiled.card.body.elements);

  assert.equal(compiled.card.schema, '2.0');
  assert.equal(compiled.card.header.template, 'red');
  assert.equal(
    compiled.card.header.title.content,
    `[Tech Decision · tech-lead] ${compiled.request.title}`,
  );
  assert.equal(compiled.card.header.title.content.length <= 200, true);

  const blocks = compiled.blocks;
  assert.equal(blocks[0].type, 'summary');
  assert.match(blocks[0].markdown, /\*\*Tech Decision · TD-001\*\* — Adopt/);
  assert.match(blocks[0].markdown, /\[查看决策\]\(https:\/\/github.com\//);
  assert.equal(blocks[1].type, 'callout');
  assert.equal(blocks[1].tone, 'success');
  assert.equal(blocks[1].title, '推荐方案');
  assert.equal(blocks[2].type, 'table');
  assert.equal(blocks[2].table.title, '方案对比');
  assert.deepEqual(
    blocks[2].table.columns.map((c) => [c.name, c.display_name]),
    [
      ['option', '方案'],
      ['summary', '概述'],
      ['pros', '优点'],
      ['cons', '缺点'],
      ['risk_cost', '风险 / 成本'],
    ],
  );
  assert.deepEqual(blocks[2].table.rows[0], {
    option: 'Domain-separated sanitizer',
    summary: 'Separate free-text, URL, schema-literal and diagnostic domains.',
    pros: '- Preserves clean URLs and $schema literals byte-identical\n- Scrubs configured secrets before built-in patterns',
    cons: '- Requires every template and external boundary to pass active secrets',
    risk_cost: '风险：A missed call site could emit an unsanitized payload\n成本：One shared module plus wiring across templates, CLI and MCP',
  });
  assert.equal(blocks[3].type, 'callout');
  assert.equal(blocks[3].tone, 'info');
  assert.equal(blocks[3].title, '可逆性与约束');
  assert.match(blocks[3].markdown, /\n\n约束：\n- Keep protocol stable$/);
  const riskBlock = blocks.find((b) => b.tone === 'warning');
  assert.equal(riskBlock.title, '风险提示');
  assert.equal(riskBlock.markdown, '- Migration cost');
  assert.ok(blocks.some((b) => b.type === 'collapsible' && b.markdown === 'Evidence body'));
  assert.ok(blocks.some((b) => b.type === 'image' && b.img_key === 'img_tech123'));
  assert.ok(blocks.some((b) => b.type === 'table' && b.table.title === 'Extra'));
  const actions = blocks[blocks.length - 1];
  assert.equal(actions.type, 'actions');
  assert.deepEqual(actions.request, compiled.request);

  const simple = compileTechDecisionInput(
    example({
      alternatives: [
        { name: 'A', pros: ['pa'], cons: ['ca'] },
        { name: 'B', pros: ['pb'], cons: ['cb'] },
      ],
      recommended_option: 'B',
      decision: { id: 'TD-2', title: 'Simple' },
    }),
  );
  assert.equal(simple.ok, true);
  assert.equal(simple.request.subject_revision, undefined);
  assert.equal(simple.card.header.template, 'orange');
  assert.deepEqual(
    simple.blocks[2].table.columns.map((c) => c.name),
    ['option', 'pros', 'cons'],
  );
  assert.deepEqual(simple.blocks[2].table.rows, [
    { option: 'A', pros: '- pa', cons: '- ca' },
    { option: 'B', pros: '- pb', cons: '- cb' },
  ]);
  assert.equal(simple.blocks.some((b) => b.type === 'collapsible'), false);

  const costRiskOnly = compileTechDecisionInput(
    example({
      alternatives: [
        { name: 'A', pros: ['p'], cons: ['c'], cost: 'low' },
        { name: 'B', pros: ['p'], cons: ['c'], risk: 'high' },
      ],
      recommended_option: 'A',
    }),
  );
  assert.equal(costRiskOnly.ok, true);
  assert.equal(costRiskOnly.blocks[2].table.rows[0].risk_cost, '成本：low');
  assert.equal(costRiskOnly.blocks[2].table.rows[1].risk_cost, '风险：high');
});

test('tech-decision table overflow and long markdown fail closed safely', () => {
  const longPros = Array.from({ length: 10 }, () => '好'.repeat(500));
  const longCons = Array.from({ length: 10 }, () => '坏'.repeat(500));
  const overflowing = compileTechDecisionInput(
    example({
      alternatives: [
        { name: 'Heavy', pros: longPros, cons: longCons },
        { name: 'Light', pros: ['p'], cons: ['c'] },
      ],
      recommended_option: 'Heavy',
    }),
  );
  assert.equal(overflowing.ok, false);
  assert.equal(overflowing.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(
    overflowing.errors.some(
      (e) =>
        e.field === 'alternatives' &&
        /table/i.test(e.why) &&
        /Shorten/.test(e.hint),
    ),
  );

  const evidence = `${'x'.repeat(19798)}😀${'y'.repeat(200)}`;
  assert.equal(evidence.length, 20000);
  const chunked = compileTechDecisionInput(example({ evidence_markdown: evidence }));
  assert.equal(chunked.ok, true);
  const evidenceBlocks = chunked.blocks.filter((b) => b.type === 'collapsible');
  assert.ok(evidenceBlocks.length >= 2);
  assert.equal(evidenceBlocks[0].title, `查看完整证据 (1/${evidenceBlocks.length})`);
  assert.equal(evidenceBlocks.map((b) => b.markdown).join(''), evidence);
  for (const block of chunked.blocks) {
    if (block.markdown) {
      assert.ok(block.markdown.length <= 20000);
      assert.equal(/[\ud800-\udbff]$/.test(block.markdown), false);
    }
  }
  assert.equal(validateBlocks(chunked.blocks).ok, true);

  const manyRisks = compileTechDecisionInput(
    example({ risks: Array.from({ length: 20 }, () => 'r'.repeat(1000)) }),
  );
  assert.equal(manyRisks.ok, true);
  assert.ok(
    manyRisks.blocks.filter((b) => String(b.title).startsWith('风险提示')).length > 1,
  );
});

test('tech-decision assert, determinism, controls and CRLF normalization', () => {
  assert.deepEqual(assertValidTechDecisionInput(example()), {
    ok: true,
    template: 'tech-decision',
    schema_version: '1.0',
  });
  assert.throws(
    () => assertValidTechDecisionInput({}),
    (error) => {
      assert.ok(error instanceof TemplateValidationError);
      assert.equal(error.template, 'tech-decision');
      assert.equal(error.code, 'MISSING_REQUIRED_EVIDENCE');
      assert.ok(error.result && error.result.ok === false);
      return true;
    },
  );
  assert.deepEqual(
    compileTechDecisionInput(example()),
    compileTechDecisionInput(example()),
  );

  const normalized = compileTechDecisionInput(
    example({
      problem_statement: 'a\r\nb\rc\td',
      reversibility: 'r1\r\nr2',
      recommendation_rationale: 'why\rhere',
    }),
  );
  assert.equal(normalized.ok, true);
  assert.equal(normalized.request.summary, 'a\nb\nc\td');
  assert.match(normalized.blocks[3].markdown, /^r1\nr2/);

  const controls = [];
  const badTitle = rawExample();
  badTitle.decision.title = 'T\u0007itle';
  controls.push(['decision.title', badTitle]);
  const badAltName = rawExample();
  badAltName.alternatives[0].name = 'A\u0007';
  controls.push(['alternatives[0].name', badAltName]);
  const badPros = rawExample();
  badPros.alternatives[0].pros = ['p\u0007'];
  controls.push(['alternatives[0].pros[0]', badPros]);
  for (const [field, bad] of controls) {
    const result = validateTechDecisionInput(bad);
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
  assert.equal(validateTechDecisionInput(nullProto).ok, true);

  const overLong = rawExample();
  overLong.decision.title = 'T'.repeat(301);
  const overLongResult = validateTechDecisionInput(overLong);
  assert.equal(overLongResult.ok, false);
  assert.equal(overLongResult.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(overLongResult.missing.some((e) => e.field === 'decision.title'));
});

test('tech-decision sanitizes outputs, diagnostics and preserves clean URLs', () => {
  const secret = 'tech-secret-value';
  const input = example({
    request_id: 'req_tech_scrub_1',
    source_bot: 'tech-lead',
    decision: {
      ...TECH_DECISION_MINIMAL_EXAMPLE.decision,
      title: `Decision ${secret}`,
      url: 'https://user:pass@x.test/decision?token=abc#frag',
    },
    problem_statement: `Problem token=inline Bearer bearer-secret ${secret}`,
    alternatives: [
      {
        ...TECH_DECISION_MINIMAL_EXAMPLE.alternatives[0],
        pros: [`pros ${secret}`, 'clean item'],
        risk: `risk Bearer field-bearer ${secret}`,
      },
      TECH_DECISION_MINIMAL_EXAMPLE.alternatives[1],
    ],
    recommendation_rationale: `Why ${secret}`,
  });
  const result = compileTechDecisionInput(input, { secrets: [secret] });
  assert.equal(result.ok, true);
  const text = JSON.stringify(result);
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes('inline'), false);
  assert.equal(text.includes('bearer-secret'), false);
  assert.equal(text.includes('field-bearer'), false);
  assert.equal(text.includes('user:pass'), false);
  assert.equal(text.includes('token=abc'), false);
  assert.match(result.request.summary, /\[REDACTED\]/);

  const clean = compileTechDecisionInput(
    example({
      decision: {
        ...TECH_DECISION_MINIMAL_EXAMPLE.decision,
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
  const invalid = validateTechDecisionInput(
    { problem_statement: `leak ${secretDiag} Bearer tok` },
    { secrets: [secretDiag] },
  );
  assert.equal(invalid.ok, false);
  const diagText = JSON.stringify(invalid);
  assert.equal(diagText.includes('prefixSecret'), false);
  assert.equal(diagText.includes('suffixSecret'), false);
  assert.equal(diagText.includes('Bearer tok'), false);
  assert.equal(diagText.includes('\n'), false);
});

test('tech-decision redacts template name on error paths and maps alternatives table errors', () => {
  const invalid = validateTechDecisionInput(
    {},
    { secrets: ['tech-decision'] },
  );
  assert.equal(invalid.ok, false);
  assert.equal(invalid.template, '[REDACTED]');
  assert.equal(JSON.stringify(invalid).includes('tech-decision'), false);

  const compileInvalid = compileTechDecisionInput(
    {},
    { secrets: ['tech-decision'] },
  );
  assert.equal(compileInvalid.ok, false);
  assert.equal(compileInvalid.template, '[REDACTED]');
  assert.equal(JSON.stringify(compileInvalid).includes('tech-decision'), false);

  // Trigger alternatives table overflow and verify redaction + field mapping
  const hugeAlts = Array.from({ length: 2 }, (_, i) => ({
    name: `Option ${i + 1}`,
    summary: 'S'.repeat(900),
    pros: Array.from({ length: 10 }, () => 'P'.repeat(500)),
    cons: Array.from({ length: 10 }, () => 'C'.repeat(500)),
    cost: 'K'.repeat(450),
    risk: 'R'.repeat(450),
  }));
  const tableErr = compileTechDecisionInput(
    example({
      alternatives: hugeAlts,
      recommended_option: 'Option 1',
    }),
    { secrets: ['tech-decision'] },
  );
  assert.equal(tableErr.ok, false);
  assert.equal(tableErr.template, '[REDACTED]');
  assert.equal(JSON.stringify(tableErr).includes('tech-decision'), false);
  assert.ok(
    tableErr.errors.some((e) => e.field === 'alternatives'),
    `expected alternatives field error, got ${JSON.stringify(tableErr.errors)}`,
  );
});

