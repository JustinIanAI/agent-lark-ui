import test from 'node:test';
import assert from 'node:assert/strict';

import { validateBlocks, renderBlocksToElements } from '../src/blocks.mjs';
import { validateDecisionRequest } from '../src/hitl-protocol.mjs';
import {
  TemplateValidationError,
  assertValidInfoRequestInput,
  compileInfoRequestInput,
  infoRequestTemplate,
  INFO_REQUEST_JSON_SCHEMA,
  INFO_REQUEST_MINIMAL_EXAMPLE,
  INFO_REQUEST_SCHEMA_VERSION,
  INFO_REQUEST_TEMPLATE,
  DEFAULT_INFO_REQUEST_OPTIONS,
  getInfoRequestSchema,
  validateInfoRequestInput,
} from '../src/index.mjs';

function example(overrides = {}) {
  return JSON.parse(JSON.stringify({ ...INFO_REQUEST_MINIMAL_EXAMPLE, ...overrides }));
}

function rawExample() {
  return JSON.parse(JSON.stringify(INFO_REQUEST_MINIMAL_EXAMPLE));
}

test('info-request exports, defaults, schema and minimal example', () => {
  assert.equal(INFO_REQUEST_TEMPLATE, 'info-request');
  assert.equal(INFO_REQUEST_SCHEMA_VERSION, '1.0');
  assert.equal(infoRequestTemplate.name, 'info-request');
  assert.equal(infoRequestTemplate.version, '1.0');
  assert.equal(Object.isFrozen(infoRequestTemplate), true);
  assert.equal(Object.isFrozen(DEFAULT_INFO_REQUEST_OPTIONS), true);
  assert.deepEqual(DEFAULT_INFO_REQUEST_OPTIONS, [
    { id: 'choose_option_1', label: '💡 选择候选 1', style: 'primary' },
    { id: 'choose_option_2', label: '💡 选择候选 2', style: 'default' },
    { id: 'reply_in_chat', label: '💬 直接在聊天/语音回复', style: 'default' },
  ]);
  assert.equal(Object.isFrozen(INFO_REQUEST_JSON_SCHEMA), true);
  assert.equal(
    INFO_REQUEST_JSON_SCHEMA.$schema,
    'https://json-schema.org/draft/2020-12/schema',
  );
  assert.equal(INFO_REQUEST_JSON_SCHEMA.type, 'object');
  assert.equal(INFO_REQUEST_JSON_SCHEMA.additionalProperties, false);
  assert.deepEqual(INFO_REQUEST_JSON_SCHEMA.required, [
    'request_id',
    'decision',
    'question',
    'missing_context',
    'usage_purpose',
    'candidate_choices',
  ]);
  assert.deepEqual(INFO_REQUEST_JSON_SCHEMA.anyOf, [
    { required: ['source_bot'] },
    { required: ['source_agent'] },
  ]);
  assert.equal(
    INFO_REQUEST_JSON_SCHEMA.properties.decision.additionalProperties,
    false,
  );
  assert.equal(
    INFO_REQUEST_JSON_SCHEMA.properties.decision.required.includes('id'),
    true,
  );
  assert.equal(
    INFO_REQUEST_JSON_SCHEMA.properties.candidate_choices.minItems,
    2,
  );
  assert.equal(
    INFO_REQUEST_JSON_SCHEMA.properties.candidate_choices.maxItems,
    8,
  );
  assert.equal(
    INFO_REQUEST_JSON_SCHEMA.properties.candidate_choices.items.additionalProperties,
    false,
  );
  assert.deepEqual(
    Object.keys(INFO_REQUEST_JSON_SCHEMA.properties.candidate_choices.items.properties).sort(),
    ['label', 'when'],
  );
  assert.equal(
    INFO_REQUEST_JSON_SCHEMA.properties.allow_input.description.includes('false'),
    true,
  );

  const schema = getInfoRequestSchema();
  assert.equal(schema.template, 'info-request');
  assert.equal(schema.schema_version, '1.0');
  assert.deepEqual(validateInfoRequestInput(schema.minimal_example), {
    ok: true,
    template: 'info-request',
    schema_version: '1.0',
  });
  assert.equal(compileInfoRequestInput(schema.minimal_example).ok, true);

  schema.json_schema.title = 'hacked';
  schema.minimal_example.decision.title = 'hacked';
  assert.notEqual(getInfoRequestSchema().json_schema.title, 'hacked');
  assert.notEqual(
    getInfoRequestSchema().minimal_example.decision.title,
    'hacked',
  );
});

test('info-request required evidence self-heals', () => {
  const empty = validateInfoRequestInput({});
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.equal(empty.template, 'info-request');
  const fields = empty.missing.map((entry) => entry.field);
  for (const field of [
    'request_id',
    'source_bot',
    'decision',
    'decision.id',
    'decision.title',
    'question',
    'missing_context',
    'usage_purpose',
    'candidate_choices',
  ]) {
    assert.ok(fields.includes(field), field);
  }
  for (const entry of empty.missing) {
    assert.equal(typeof entry.why, 'string');
    assert.equal(typeof entry.hint, 'string');
  }

  const blank = validateInfoRequestInput(
    example({
      request_id: '  ',
      question: ' ',
      missing_context: '',
      decision: { ...INFO_REQUEST_MINIMAL_EXAMPLE.decision, id: 'bad id' },
    }),
  );
  assert.equal(blank.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(blank.missing.some((e) => e.field === 'request_id'));
  assert.ok(blank.missing.some((e) => e.field === 'question'));
  assert.ok(blank.missing.some((e) => e.field === 'missing_context'));
  assert.ok(blank.missing.some((e) => e.field === 'decision.id'));

  const shortChoices = validateInfoRequestInput(
    example({ candidate_choices: [{ label: 'A', when: 'w' }] }),
  );
  assert.equal(shortChoices.code, 'MISSING_REQUIRED_EVIDENCE');
  const choiceEntry = shortChoices.missing.find((e) => e.field === 'candidate_choices');
  assert.ok(choiceEntry, 'candidate_choices range entry');
});

test('info-request structural, unknown, forbidden and sparse errors', () => {
  const unknown = compileInfoRequestInput({
    ...example(),
    hiddenSecretKey: 'secret-value',
  });
  assert.equal(unknown.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(unknown.errors.some((e) => e.field === '$' && e.code === 'UNKNOWN_FIELD'));
  assert.equal(JSON.stringify(unknown).includes('hiddenSecretKey'), false);

  const nestedDecision = compileInfoRequestInput(
    example({
      decision: { ...INFO_REQUEST_MINIMAL_EXAMPLE.decision, nestedSecretKey: 'x' },
    }),
  );
  assert.equal(nestedDecision.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(
    nestedDecision.errors.some(
      (e) => e.field === 'decision' && e.code === 'UNKNOWN_FIELD',
    ),
  );
  assert.equal(JSON.stringify(nestedDecision).includes('nestedSecretKey'), false);

  const nestedChoice = compileInfoRequestInput(
    example({
      candidate_choices: [
        { ...INFO_REQUEST_MINIMAL_EXAMPLE.candidate_choices[0], extra: 'x' },
        { ...INFO_REQUEST_MINIMAL_EXAMPLE.candidate_choices[1] },
      ],
    }),
  );
  assert.equal(nestedChoice.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(
    nestedChoice.errors.some(
      (e) =>
        e.field === 'candidate_choices[0]' && e.code === 'UNKNOWN_FIELD',
    ),
  );

  const forbidden = JSON.parse(
    JSON.stringify(example()).replace(
      '"source_bot"',
      '"__proto__":{"polluted":true},"source_bot"',
    ),
  );
  const forbiddenResult = validateInfoRequestInput(forbidden);
  assert.equal(forbiddenResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(forbiddenResult.errors.some((e) => e.code === 'FORBIDDEN_KEY'));
  assert.equal({}.polluted, undefined);

  const sparseChoices = rawExample();
  sparseChoices.candidate_choices = [{ label: 'A', when: 'w' }];
  sparseChoices.candidate_choices[2] = { label: 'C', when: 'w2' };
  const sparseResult = validateInfoRequestInput(sparseChoices);
  assert.equal(sparseResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(sparseResult.errors.some((e) => e.code === 'SPARSE_ARRAY'));

  const badTypes = rawExample();
  badTypes.decision.url = 'javascript:alert(1)';
  badTypes.evidence_markdown = 'x'.repeat(20001);
  badTypes.question = 'bad\u0000control';
  const badTypesResult = compileInfoRequestInput(badTypes);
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
    badTypesResult.missing.some((e) => e.field === 'question') ||
      badTypesResult.errors.some((e) => e.field === 'question'),
    'question',
  );
});

test('info-request candidate_choices duplicate label and item-level evidence', () => {
  const duplicate = compileInfoRequestInput(
    example({
      candidate_choices: [
        { label: 'same', when: 'w1' },
        { label: 'same', when: 'w2' },
      ],
    }),
  );
  assert.equal(duplicate.code, 'INVALID_TEMPLATE_INPUT');
  const dupEntry = duplicate.errors.find(
    (e) => e.code === 'DUPLICATE_CHOICE_LABEL',
  );
  assert.ok(dupEntry, 'DUPLICATE_CHOICE_LABEL entry');
  assert.equal(dupEntry.field, 'candidate_choices[1].label');

  const overLimit = compileInfoRequestInput(
    example({ candidate_choices: Array(9).fill({ label: 'L', when: 'w' }) }),
  );
  // Over-limit is a required-evidence failure per the frozen contract
  // (missing/blank/wrong-type/over-limit required evidence -> missing[]).
  assert.equal(overLimit.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(
    overLimit.missing.some((e) => e.field === 'candidate_choices'),
    'candidate_choices over-limit missing entry',
  );

  const blankLabel = compileInfoRequestInput(
    example({ candidate_choices: [{ label: '   ', when: 'w' }, { label: 'B', when: 'w' }] }),
  );
  assert.equal(blankLabel.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(
    blankLabel.missing.some((e) => e.field === 'candidate_choices[0].label'),
  );

  const nonStringWhen = compileInfoRequestInput(
    example({ candidate_choices: [{ label: 'A', when: 42 }, { label: 'B', when: 'w' }] }),
  );
  assert.equal(nonStringWhen.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(
    nonStringWhen.missing.some((e) => e.field === 'candidate_choices[0].when'),
  );

  const longWhen = compileInfoRequestInput(
    example({
      candidate_choices: [
        { label: 'A', when: 'x'.repeat(1001) },
        { label: 'B', when: 'w' },
      ],
    }),
  );
  assert.equal(longWhen.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(
    longWhen.missing.some((e) => e.field === 'candidate_choices[0].when'),
  );
});

test('info-request compile/card mapping, Path 1 lock and block order', () => {
  const input = example({
    request_id: 'req_ir_scrub_1',
    goal_id: 'goal-ir',
    item_id: 3,
    urgency: 'critical',
    expires_at: '2026-12-31T12:00:00Z',
    allow_input: true,
    existing_info: ['Doc A', 'Doc B'],
    default_assumption: 'Assume the environment is prod.',
    evidence_markdown: 'Evidence body',
    images: [{ img_key: 'img_ir123', alt: 'arch' }],
    tables: [
      {
        title: 'Extra',
        columns: [{ name: 'k', display_name: 'K' }],
        rows: [{ k: 'v' }],
      },
    ],
  });
  const snapshot = JSON.parse(JSON.stringify(input));
  const compiled = compileInfoRequestInput(input);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.template, 'info-request');
  assert.equal(compiled.schema_version, '1.0');
  assert.deepEqual(input, snapshot);

  assert.equal(compiled.request.kind, 'approval');
  assert.equal(
    compiled.request.subject_id,
    `info-request:${INFO_REQUEST_MINIMAL_EXAMPLE.decision.id}`,
  );
  assert.equal(
    compiled.request.subject_revision,
    INFO_REQUEST_MINIMAL_EXAMPLE.decision.revision,
  );
  assert.equal(
    compiled.request.title,
    `${INFO_REQUEST_MINIMAL_EXAMPLE.decision.id}: ${INFO_REQUEST_MINIMAL_EXAMPLE.decision.title}`,
  );
  assert.equal(
    compiled.request.summary,
    INFO_REQUEST_MINIMAL_EXAMPLE.question,
  );
  assert.deepEqual(compiled.request.options, DEFAULT_INFO_REQUEST_OPTIONS);
  assert.equal(compiled.request.allow_input, true);
  assert.equal(compiled.request.goal_id, 'goal-ir');
  assert.equal(validateDecisionRequest(compiled.request).ok, true);
  assert.equal(validateBlocks(compiled.blocks).ok, true);
  assert.doesNotThrow(() => renderBlocksToElements(compiled.blocks));
  assert.deepEqual(compiled.elements, compiled.card.body.elements);

  assert.equal(compiled.card.schema, '2.0');
  assert.equal(compiled.card.config.wide_screen_mode, true);
  assert.equal(compiled.card.config.update_multi, true);
  assert.equal(
    compiled.card.header.title.content,
    `[Info Request · ops-lead] ${compiled.request.title}`,
  );
  assert.equal(compiled.card.header.title.content.length <= 200, true);

  const blocks = compiled.blocks;
  assert.equal(blocks[0].type, 'summary');
  assert.match(
    blocks[0].markdown,
    /\*\*Info Request · IR-001\*\* —/,
  );
  const missing = blocks.find((b) => b.title === '缺失信息');
  assert.equal(missing.tone, 'warning');
  assert.equal(missing.markdown, INFO_REQUEST_MINIMAL_EXAMPLE.missing_context);
  const purpose = blocks.find((b) => b.title === '信息用途');
  assert.equal(purpose.tone, 'info');
  assert.equal(purpose.markdown, INFO_REQUEST_MINIMAL_EXAMPLE.usage_purpose);
  const existing = blocks.find((b) => b.title === '已有信息');
  assert.equal(existing.tone, 'info');
  assert.equal(
    existing.markdown,
    '- Doc A\n- Doc B',
  );
  const choices = blocks.find((b) => b.title === '候选选择');
  assert.equal(choices.tone, 'success');
  assert.equal(
    choices.markdown,
    INFO_REQUEST_MINIMAL_EXAMPLE.candidate_choices
      .map((choice) => `- **${choice.label}**：${choice.when}`)
      .join('\n'),
  );
  const assumption = blocks.find((b) => b.title === '默认假设');
  assert.equal(assumption.tone, 'info');
  assert.equal(assumption.markdown, 'Assume the environment is prod.');
  assert.ok(blocks.some((b) => b.type === 'collapsible' && b.markdown === 'Evidence body'));
  assert.ok(blocks.some((b) => b.type === 'image' && b.img_key === 'img_ir123'));
  assert.ok(blocks.some((b) => b.type === 'table' && b.table.title === 'Extra'));
  const actions = blocks[blocks.length - 1];
  assert.equal(actions.type, 'actions');
  assert.deepEqual(actions.request, compiled.request);

  // Path 1 lock: default allow_input is false and no remark form renders.
  const minimal = compileInfoRequestInput(example());
  assert.equal(minimal.ok, true);
  assert.equal(minimal.request.allow_input, false);
  const minimalText = JSON.stringify(minimal.card);
  assert.equal(minimalText.includes('"tag":"form"'), false);
  assert.equal(minimalText.includes('"tag":"input"'), false);
  assert.equal(minimal.blocks.some((b) => b.title === '已有信息'), true);
  assert.equal(minimal.blocks.some((b) => b.title === '默认假设'), true);
  assert.equal(minimal.blocks.some((b) => b.type === 'collapsible'), false);

  const explicitInput = example({ allow_input: true });
  const explicit = compileInfoRequestInput(explicitInput);
  assert.equal(explicit.ok, true);
  assert.equal(explicit.request.allow_input, true);
  assert.equal(JSON.stringify(explicit.card).includes('"tag":"form"'), true);
});

test('info-request assert, determinism, controls and CRLF normalization', () => {
  assert.deepEqual(assertValidInfoRequestInput(example()), {
    ok: true,
    template: 'info-request',
    schema_version: '1.0',
  });
  assert.throws(
    () => assertValidInfoRequestInput({}),
    (error) => {
      assert.ok(error instanceof TemplateValidationError);
      assert.equal(error.template, 'info-request');
      assert.equal(error.code, 'MISSING_REQUIRED_EVIDENCE');
      assert.ok(error.result && error.result.ok === false);
      return true;
    },
  );
  assert.deepEqual(
    compileInfoRequestInput(example()),
    compileInfoRequestInput(example()),
  );

  const normalized = compileInfoRequestInput(
    example({
      question: 'a\r\nb\rc\td',
      missing_context: 'r1\r\nr2',
    }),
  );
  assert.equal(normalized.ok, true);
  assert.equal(normalized.request.summary, 'a\nb\nc\td');

  const controls = [];
  const badTitle = rawExample();
  badTitle.decision.title = 'T\u0007itle';
  controls.push(['decision.title', badTitle]);
  const badQuestion = rawExample();
  badQuestion.question = 'Q\u0007uestion';
  controls.push(['question', badQuestion]);
  const badLabel = rawExample();
  badLabel.candidate_choices = [
    { label: 'L\u0007abel', when: 'w' },
    { label: 'B', when: 'w' },
  ];
  controls.push(['candidate_choices[0].label', badLabel]);
  for (const [field, bad] of controls) {
    const result = validateInfoRequestInput(bad);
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
  assert.equal(validateInfoRequestInput(nullProto).ok, true);
});

test('info-request sanitizes outputs, diagnostics and preserves clean URLs', () => {
  const secret = 'ir-secret-value';
  const input = example({
    request_id: 'req_ir_scrub_2',
    source_bot: 'ops-lead',
    decision: {
      ...INFO_REQUEST_MINIMAL_EXAMPLE.decision,
      title: `Request ${secret}`,
      url: 'https://user:pass@x.test/ops?token=abc#frag',
    },
    missing_context: `All teams token=inline Bearer bearer-secret ${secret}`,
    candidate_choices: [
      { label: `Choice ${secret}`, when: 'w1' },
      { label: 'Clean', when: 'w2' },
    ],
  });
  const result = compileInfoRequestInput(input, { secrets: [secret] });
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
    `info-request:${INFO_REQUEST_MINIMAL_EXAMPLE.decision.id}`,
  );

  const clean = compileInfoRequestInput(
    example({
      decision: {
        ...INFO_REQUEST_MINIMAL_EXAMPLE.decision,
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
  const invalid = validateInfoRequestInput(
    { question: `leak ${secretDiag} Bearer tok` },
    { secrets: [secretDiag] },
  );
  assert.equal(invalid.ok, false);
  const diagText = JSON.stringify(invalid);
  assert.equal(diagText.includes('prefixSecret'), false);
  assert.equal(diagText.includes('suffixSecret'), false);
  assert.equal(diagText.includes('Bearer tok'), false);
  assert.equal(diagText.includes('\n'), false);
});

test('info-request direct helpers scrub configured secrets from fixed template fields', () => {
  const secret = 'info-request';
  const validateResult = validateInfoRequestInput(
    example({ request_id: 'req_direct_helper_scrub_1' }),
    { secrets: [secret] },
  );
  assert.equal(validateResult.ok, true);
  assert.equal(JSON.stringify(validateResult).includes(secret), false);
  assert.equal(validateResult.template, 'info-request'.replace('info-request', '[REDACTED]'));
  assert.equal(validateResult.schema_version, '1.0');

  const compileError = compileInfoRequestInput({}, { secrets: [secret] });
  assert.equal(compileError.ok, false);
  assert.equal(JSON.stringify(compileError).includes(secret), false);
});

test('info-request minimal example compiles under secrets overlapping http, https and [REDACTED]', () => {
  for (const secret of ['http', 'https', '[REDACTED]']) {
    const schema = getInfoRequestSchema({ secrets: [secret] });
    assert.equal(schema.template.includes(secret), false, secret);
    assert.equal(
      JSON.stringify(schema).includes(secret),
      false,
      secret,
    );
    assert.equal(
      compileInfoRequestInput(schema.minimal_example, { secrets: [secret] }).ok,
      true,
      secret,
    );
  }
});

test('Round 1 regression: truncateText appends a real ellipsis and keeps titles within bounds', () => {
  const long = compileInfoRequestInput(
    example({
      decision: { id: 'IR-1', title: 'T'.repeat(200) },
    }),
  );
  assert.equal(long.ok, true, JSON.stringify(long.errors));
  assert.ok(long.request.title.length <= 200, `title=${long.request.title.length}`);
  assert.equal(long.request.title.endsWith('…'), true);
  assert.ok(long.request.title.length === 200, 'truncated to exactly 200 with single ellipsis');
  assert.equal(long.request.title.slice(0, 199).endsWith('T'), true, '199 real chars + ellipsis');
  assert.ok(!long.request.title.includes('\\u2026'), 'no literal \\u2026');

  const near = compileInfoRequestInput(
    example({
      decision: { id: 'IR-1', title: 'T'.repeat(190) },
    }),
  );
  assert.equal(near.ok, true);
  assert.ok(near.request.title.length <= 200, `title=${near.request.title.length}`);
  assert.ok(near.request.title.includes('IR-1:'), 'title keeps the decision id prefix');
  assert.ok(!near.request.title.includes('\\u2026'), 'no literal \\u2026');
  assert.ok(near.card.header.title.content.length <= 200);
});

test('Round 1 regression: normalizeMultiline collapses real CRLF/CR to LF', () => {
  const compiled = compileInfoRequestInput(
    example({
      question: 'a\r\n'.repeat(400),
      missing_context: 'x\r'.repeat(400),
    }),
  );
  assert.ok(compiled.request.summary.length <= 2000, 'question within MAX_QUESTION after CRLF->LF');
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  assert.ok(!compiled.request.summary.includes('\r'), 'question must not contain CR');
  assert.equal(compiled.request.summary.split('\n').length, 400);
  assert.ok(!compiled.blocks.some((b) => b.markdown && b.markdown.includes('\r')));
});

test('Round 1 regression: chunkMarkdown splits on real newlines', () => {
  const compiled = compileInfoRequestInput(
    example({ existing_info: Array(20).fill('x'.repeat(990)) }),
  );
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  const chunks = compiled.blocks.filter((b) =>
    String(b.title).startsWith('已有信息'),
  );
  assert.ok(chunks.length > 1, 'long existing_info must split into multiple chunks');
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
    const result = compileInfoRequestInput(
      example({ decision: { id: 'IR-1', title: 'T', url } }),
    );
    assert.equal(result.ok, false, `url=${url} must be rejected`);
    assert.ok(
      result.errors.some((e) => e.field === 'decision.url'),
      `url=${url} must report decision.url error`,
    );
  }
  const safe = compileInfoRequestInput(
    example({ decision: { id: 'IR-1', title: 'T', url: 'https://github.com/JustinIanAI/agent-lark-ui/pull/42' } }),
  );
  assert.equal(safe.ok, true, JSON.stringify(safe.errors));
});

test('Round 1 hardening: subject_id overlapping a configured secret fails closed SECRET_IN_SUBJECT', () => {
  const secret = 'info-request:IR-77';
  const result = compileInfoRequestInput(
    example({ decision: { id: 'IR-77', title: 'T' } }),
    { secrets: [secret] },
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(
    result.errors.find((e) => e.field === 'subject_id')?.code,
    'SECRET_IN_SUBJECT',
  );
  assert.equal(
    JSON.stringify(result).includes('[REDACTED]IR-77'),
    false,
    'must fail closed, never degrade to [REDACTED]IR-77',
  );
});
