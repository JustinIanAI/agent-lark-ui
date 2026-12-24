import test from 'node:test';
import assert from 'node:assert/strict';

import {
  validateBlocks,
  renderBlocksToElements,
} from '../src/blocks.mjs';
import { validateDecisionRequest, HITL_PROTOCOL } from '../src/hitl-protocol.mjs';
import {
  TemplateValidationError,
  assertValidContractChangeInput,
  compileContractChangeInput,
  contractChangeTemplate,
  CONTRACT_CHANGE_JSON_SCHEMA,
  CONTRACT_CHANGE_MINIMAL_EXAMPLE,
  CONTRACT_CHANGE_SCHEMA_VERSION,
  CONTRACT_CHANGE_TEMPLATE,
  DEFAULT_CONTRACT_CHANGE_OPTIONS,
  getContractChangeSchema,
  validateContractChangeInput,
} from '../src/index.mjs';

function example(overrides = {}) {
  return JSON.parse(JSON.stringify({ ...CONTRACT_CHANGE_MINIMAL_EXAMPLE, ...overrides }));
}

const fullInput = () => ({
  ...example(),
  goal_id: 'goal-1',
  item_id: 'item-1',
  urgency: 'normal',
  expires_at: '2026-12-31T12:00:00+08:00',
  allow_input: true,
  breaking_changes: ['Schema bump', 'API rename'],
  risks: ['Downstream drift'],
  rollback_notes: 'Revert commit and redeploy.',
  evidence_markdown: '## Evidence\n\nAll tests pass.',
  images: [{ img_key: 'img_abc123', alt: 'diagram' }],
  tables: [
    {
      title: 'Files',
      columns: [{ name: 'path', display_name: 'Path' }],
      rows: [{ path: 'src/a.mjs' }],
    },
  ],
});

test('contract-change exports, defaults, schema and minimal example', () => {
  assert.equal(CONTRACT_CHANGE_TEMPLATE, 'contract-change');
  assert.equal(CONTRACT_CHANGE_SCHEMA_VERSION, '1.0');
  assert.equal(contractChangeTemplate.name, 'contract-change');
  assert.equal(contractChangeTemplate.version, '1.0');
  assert.equal(Object.isFrozen(contractChangeTemplate), true);
  assert.equal(Object.isFrozen(DEFAULT_CONTRACT_CHANGE_OPTIONS), true);
  assert.deepEqual(
    DEFAULT_CONTRACT_CHANGE_OPTIONS.map((o) => [o.id, o.style]),
    [
      ['approve_contract', 'primary'],
      ['revise_contract', 'default'],
      ['reject_contract', 'danger'],
    ],
  );
  assert.equal(Object.isFrozen(CONTRACT_CHANGE_JSON_SCHEMA), true);
  assert.equal(
    CONTRACT_CHANGE_JSON_SCHEMA.$schema,
    'https://json-schema.org/draft/2020-12/schema',
  );
  assert.equal(CONTRACT_CHANGE_JSON_SCHEMA.type, 'object');
  assert.equal(CONTRACT_CHANGE_JSON_SCHEMA.additionalProperties, false);
  assert.deepEqual(CONTRACT_CHANGE_JSON_SCHEMA.required, [
    'request_id',
    'contract',
    'locked_decisions',
    'scope_impact',
  ]);
  assert.deepEqual(CONTRACT_CHANGE_JSON_SCHEMA.anyOf, [
    { required: ['source_bot'] },
    { required: ['source_agent'] },
  ]);
  assert.equal(CONTRACT_CHANGE_JSON_SCHEMA.properties.contract.additionalProperties, false);
  assert.deepEqual(CONTRACT_CHANGE_JSON_SCHEMA.properties.contract.required, [
    'project',
    'feature',
    'title',
    'revision',
  ]);

  const schema = getContractChangeSchema();
  assert.equal(schema.template, 'contract-change');
  assert.equal(schema.schema_version, '1.0');
  assert.equal(schema.json_schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.deepEqual(validateContractChangeInput(schema.minimal_example), {
    ok: true,
    template: 'contract-change',
    schema_version: '1.0',
  });
  assert.equal(compileContractChangeInput(schema.minimal_example).ok, true);

  schema.json_schema.properties.contract.title = 'hacked';
  schema.minimal_example.contract.title = 'hacked';
  assert.notEqual(
    getContractChangeSchema().json_schema.properties.contract.title,
    'hacked',
  );
});

test('contract-change required evidence self-heals with nested field paths', () => {
  const empty = validateContractChangeInput({});
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.equal(empty.template, 'contract-change');
  const fields = empty.missing.map((entry) => entry.field);
  for (const field of [
    'request_id',
    'source_bot',
    'contract',
    'contract.project',
    'contract.feature',
    'contract.title',
    'contract.revision',
    'locked_decisions',
    'scope_impact',
  ]) {
    assert.ok(fields.includes(field), field);
  }
  for (const entry of empty.missing) {
    assert.equal(typeof entry.why, 'string');
    assert.equal(typeof entry.hint, 'string');
  }

  const blank = validateContractChangeInput(
    example({
      request_id: '   ',
      contract: { ...CONTRACT_CHANGE_MINIMAL_EXAMPLE.contract, revision: 'xyz' },
      locked_decisions: '',
      scope_impact: null,
    }),
  );
  assert.equal(blank.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(blank.missing.some((e) => e.field === 'request_id' && /blank/.test(e.why)));
  assert.ok(blank.missing.some((e) => e.field === 'contract.revision'));
  assert.ok(blank.missing.some((e) => e.field === 'locked_decisions'));
  assert.ok(blank.missing.some((e) => e.field === 'scope_impact'));

  const noAlias = validateContractChangeInput(example({ source_bot: undefined }));
  assert.ok(noAlias.missing.some((e) => e.field === 'source_bot'));
});

test('contract-change source_agent alias and locked precedence', () => {
  const alias = example();
  delete alias.source_bot;
  alias.source_agent = 'contract-agent';
  const compiled = compileContractChangeInput(alias);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.request.source_bot, 'contract-agent');

  const both = compileContractChangeInput(
    example({ source_bot: 'contract-primary', source_agent: 'contract-alias' }),
  );
  assert.equal(both.ok, true);
  assert.equal(both.request.source_bot, 'contract-primary');

  const emptyWins = validateContractChangeInput(
    example({ source_bot: '   ', source_agent: 'contract-alias' }),
  );
  assert.equal(emptyWins.ok, false);
  assert.ok(emptyWins.missing.some((e) => e.field === 'source_bot'));
  assert.equal(emptyWins.missing.some((e) => e.field === 'source_agent'), false);

  const undefinedInput = example();
  undefinedInput.source_bot = undefined;
  undefinedInput.source_agent = 'contract-alias';
  const undefinedOwn = validateContractChangeInput(undefinedInput);
  assert.equal(undefinedOwn.ok, false);
  assert.ok(undefinedOwn.missing.some((e) => e.field === 'source_bot'));
});

test('contract-change optional/unknown/forbidden/sparse/protocol error mapping', () => {
  const unknownTop = compileContractChangeInput({
    ...example(),
    evilKey123: 'secret-value',
  });
  assert.equal(unknownTop.ok, false);
  assert.equal(unknownTop.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(
    unknownTop.errors.some((e) => e.field === '$' && e.code === 'UNKNOWN_FIELD'),
  );
  assert.equal(JSON.stringify(unknownTop).includes('evilKey123'), false);

  const unknownNested = compileContractChangeInput(
    example({
      contract: { ...CONTRACT_CHANGE_MINIMAL_EXAMPLE.contract, nestedEvil: 1 },
    }),
  );
  assert.equal(unknownNested.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(
    unknownNested.errors.some(
      (e) => e.field === 'contract' && e.code === 'UNKNOWN_FIELD',
    ),
  );
  assert.equal(JSON.stringify(unknownNested).includes('nestedEvil'), false);

  const forbidden = JSON.parse(
    JSON.stringify(example()).replace(
      '"source_bot"',
      '"__proto__":{"polluted":true},"source_bot"',
    ),
  );
  const forbiddenResult = validateContractChangeInput(forbidden);
  assert.equal(forbiddenResult.ok, false);
  assert.ok(
    (forbiddenResult.errors ?? []).some((e) => e.code === 'FORBIDDEN_KEY'),
  );
  assert.equal({}.polluted, undefined);

  const sparse = ['one'];
  sparse[2] = 'three';
  const sparseInput = example();
  sparseInput.breaking_changes = sparse;
  const sparseResult = compileContractChangeInput(sparseInput);
  assert.equal(sparseResult.code, 'INVALID_TEMPLATE_INPUT');
  assert.ok(sparseResult.errors.some((e) => e.code === 'SPARSE_ARRAY'));

  const badOptional = compileContractChangeInput(
    example({
      breaking_changes: ['ok', '   '],
      risks: 'not-array',
      rollback_notes: 'bad\u0000control',
      evidence_markdown: 'x'.repeat(20001),
      contract: {
        ...CONTRACT_CHANGE_MINIMAL_EXAMPLE.contract,
        url: 'ftp://example.test/x',
        path: 'bad\u0007path',
      },
      options: [{ id: 'only_one', label: 'Only' }],
    }),
  );
  assert.equal(badOptional.ok, false);
  assert.ok(badOptional.errors.some((e) => e.field === 'breaking_changes[1]'));
  assert.ok(badOptional.errors.some((e) => e.field === 'risks'));
  assert.ok(badOptional.errors.some((e) => e.field === 'rollback_notes'));
  assert.ok(badOptional.errors.some((e) => e.field === 'evidence_markdown'));
  assert.ok(badOptional.errors.some((e) => e.field === 'contract.url'));
  assert.ok(badOptional.errors.some((e) => e.field === 'contract.path'));
  assert.ok(badOptional.errors.some((e) => e.field === 'options'));

  const combined = compileContractChangeInput({
    contract: { ...CONTRACT_CHANGE_MINIMAL_EXAMPLE.contract },
    breaking_changes: 'bad',
  });
  assert.equal(combined.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(Array.isArray(combined.missing) && combined.missing.length > 0);
  assert.ok(Array.isArray(combined.errors) && combined.errors.length > 0);
});

test('contract-change compiles request, blocks, card and preserves optional fields', () => {
  const input = fullInput();
  const snapshot = JSON.parse(JSON.stringify(input));
  const compiled = compileContractChangeInput(input);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.template, 'contract-change');
  assert.equal(compiled.schema_version, '1.0');
  assert.deepEqual(input, snapshot);

  assert.equal(compiled.request.protocol, undefined);
  assert.equal(compiled.request.kind, 'approval');
  assert.equal(compiled.request.allow_input, true);
  assert.equal(
    compiled.request.subject_id,
    'contract:JustinIanAI/agent-lark-ui:scene-templates',
  );
  assert.equal(
    compiled.request.subject_revision,
    CONTRACT_CHANGE_MINIMAL_EXAMPLE.contract.revision,
  );
  assert.equal(compiled.request.source_bot, 'contract-writer');
  assert.equal(compiled.request.request_id, CONTRACT_CHANGE_MINIMAL_EXAMPLE.request_id);
  assert.equal(compiled.request.title, 'JustinIanAI/agent-lark-ui/scene-templates: Add built-in contract-change and tech-decision scene templates');
  assert.ok(compiled.request.title.length <= 200);
  assert.equal(compiled.request.summary, input.locked_decisions);
  assert.deepEqual(compiled.request.options, DEFAULT_CONTRACT_CHANGE_OPTIONS);
  assert.equal(compiled.request.goal_id, 'goal-1');
  assert.equal(compiled.request.item_id, 'item-1');
  assert.equal(compiled.request.urgency, 'normal');
  assert.equal(compiled.request.expires_at, '2026-12-31T12:00:00+08:00');
  assert.deepEqual(compiled.request.images, input.images);
  assert.equal(compiled.request.tables.length, 1);
  assert.equal(compiled.request.tables[0].title, 'Files');
  assert.deepEqual(compiled.request.tables[0].columns, [
    { name: 'path', display_name: 'Path', data_type: 'lark_md' },
  ]);
  assert.deepEqual(compiled.request.tables[0].rows, [{ path: 'src/a.mjs' }]);
  assert.equal(compiled.request.tables[0].page_size, 10);
  assert.equal(compiled.request.tables[0].row_height, 'auto');
  assert.equal('row_max_height' in compiled.request.tables[0], false);
  assert.equal(compiled.request.tables[0].mode, 'auto');
  assert.equal(validateDecisionRequest(compiled.request).ok, true);
  assert.equal(validateBlocks(compiled.blocks).ok, true);
  assert.doesNotThrow(() => renderBlocksToElements(compiled.blocks));
  assert.deepEqual(compiled.elements, compiled.card.body.elements);

  assert.equal(compiled.card.schema, '2.0');
  assert.deepEqual(compiled.card.config, {
    width_mode: 'fill',
    update_multi: true,
  });
  assert.equal(compiled.card.header.template, 'orange');
  assert.equal(compiled.card.header.title.content.length <= 200, true);
  assert.equal(
    compiled.card.header.title.content,
    '[Contract Change · contract-writer] JustinIanAI/agent-lark-ui/scene-templates: Add built-in contract-change and tech-decision scene templates',
  );

  const types = compiled.blocks.map((b) => b.type);
  assert.equal(types[0], 'summary');
  assert.equal(types[1], 'callout');
  assert.equal(types[types.length - 1], 'actions');
  assert.equal(compiled.blocks[1].title, '范围与影响');
  assert.equal(compiled.blocks[1].tone, 'info');
  const breaking = compiled.blocks.find((b) => b.title === '破坏性变更');
  assert.equal(breaking.tone, 'warning');
  assert.equal(breaking.markdown, '- Schema bump\n- API rename');
  const risks = compiled.blocks.find((b) => b.title === '风险提示');
  assert.equal(risks.tone, 'warning');
  assert.equal(risks.markdown, '- Downstream drift');
  const rollback = compiled.blocks.find((b) => b.title === '回滚预案');
  assert.equal(rollback.type, 'callout');
  const evidence = compiled.blocks.find((b) => b.type === 'collapsible');
  assert.equal(evidence.title, '查看完整证据');
  assert.equal(evidence.expanded, false);
  assert.equal(evidence.markdown, input.evidence_markdown);
  assert.ok(compiled.blocks.some((b) => b.type === 'image' && b.img_key === 'img_abc123'));
  assert.ok(compiled.blocks.some((b) => b.type === 'table' && b.table.title === 'Files'));
  const actions = compiled.blocks[compiled.blocks.length - 1];
  assert.deepEqual(actions.request, compiled.request);
  const summary = compiled.blocks[0];
  assert.match(summary.markdown, /\*\*Contract · JustinIanAI\/agent-lark-ui\/scene-templates\*\* — /);
  assert.match(summary.markdown, new RegExp('`' + CONTRACT_CHANGE_MINIMAL_EXAMPLE.contract.revision + '`'));
  assert.match(summary.markdown, /\[查看契约\]\(https:\/\/github.com\/JustinIanAI\/agent-lark-ui\/blob\/main\//);

  const cancelled = compileContractChangeInput(example({ urgency: 'critical' }));
  assert.equal(cancelled.card.header.template, 'red');
  assert.equal(cancelled.request.allow_input, false);

  const customOptions = [
    { id: 'go', label: 'Go', style: 'primary' },
    { id: 'no', label: 'No', style: 'danger' },
  ];
  const custom = compileContractChangeInput(example({ options: customOptions }));
  assert.deepEqual(custom.request.options, customOptions);

  const pathOnly = compileContractChangeInput(
    example({
      contract: {
        ...CONTRACT_CHANGE_MINIMAL_EXAMPLE.contract,
        path: 'src/a.mjs',
        url: undefined,
      },
    }),
  );
  assert.match(pathOnly.blocks[0].markdown, /`src\/a\.mjs`/);
});

test('contract-change chunks long markdown safely and validates outcomes', () => {
  const evidence = `${'x'.repeat(19798)}😀${'y'.repeat(200)}`;
  assert.equal(evidence.length, 20000);
  const compiled = compileContractChangeInput(
    example({ evidence_markdown: evidence }),
  );
  assert.equal(compiled.ok, true);
  const evidenceBlocks = compiled.blocks.filter((b) => b.type === 'collapsible');
  assert.ok(evidenceBlocks.length >= 2);
  assert.equal(evidenceBlocks[0].title, `查看完整证据 (1/${evidenceBlocks.length})`);
  assert.equal(evidenceBlocks.map((b) => b.markdown).join(''), evidence);
  for (const block of compiled.blocks) {
    if (block.markdown) {
      assert.ok(block.markdown.length <= 20000);
      assert.equal(/[\ud800-\udbff]$/.test(block.markdown), false);
    }
  }
  assert.equal(validateBlocks(compiled.blocks).ok, true);

  const longRisks = compileContractChangeInput(
    example({ risks: Array.from({ length: 20 }, () => 'r'.repeat(1000)) }),
  );
  assert.equal(longRisks.ok, true);
  assert.ok(longRisks.blocks.filter((b) => String(b.title).startsWith('风险提示')).length > 0);
  assert.equal(validateBlocks(longRisks.blocks).ok, true);
});

test('contract-change validation/assert/determinism and shared error class', () => {
  assert.deepEqual(validateContractChangeInput(example()), {
    ok: true,
    template: 'contract-change',
    schema_version: '1.0',
  });
  assert.deepEqual(assertValidContractChangeInput(example()), {
    ok: true,
    template: 'contract-change',
    schema_version: '1.0',
  });
  assert.throws(
    () => assertValidContractChangeInput({}),
    (error) => {
      assert.ok(error instanceof TemplateValidationError);
      assert.equal(error.template, 'contract-change');
      assert.equal(error.code, 'MISSING_REQUIRED_EVIDENCE');
      assert.ok(error.result && error.result.ok === false);
      return true;
    },
  );
  const first = compileContractChangeInput(example());
  const second = compileContractChangeInput(example());
  assert.deepEqual(first, second);
});

test('contract-change controls and CRLF normalization', () => {
  const normalized = compileContractChangeInput(
    example({
      locked_decisions: 'line1\r\nline2\rline3\ttab',
      scope_impact: 'scope\r\nimpact',
    }),
  );
  assert.equal(normalized.ok, true);
  assert.equal(normalized.request.summary, 'line1\nline2\nline3\ttab');
  assert.equal(normalized.blocks[1].markdown, 'scope\nimpact');

  for (const [field, value] of [
    ['contract.title', 'bad\u0007title'],
    ['contract.path', 'bad\tpath'],
    ['breaking_changes', ['bad\nitem']],
    ['risks', ['bad\u0085item']],
  ]) {
    const input = example();
    if (field === 'contract.title') input.contract.title = value;
    else if (field === 'contract.path') input.contract.path = value;
    else input[field] = value;
    const result = validateContractChangeInput(input);
    assert.equal(result.ok, false, field);
  }

  const badMultiline = validateContractChangeInput(
    example({ scope_impact: 'ok\u0000bad' }),
  );
  assert.equal(badMultiline.ok, false);
  assert.ok(badMultiline.missing.some((e) => e.field === 'scope_impact'));

  const noTabIssue = validateContractChangeInput(
    example({ scope_impact: 'ok\tallowed\nnext' }),
  );
  assert.equal(noTabIssue.ok, true);
});

test('contract-change scrub-before-validate and URL domain sanitization', () => {
  const secret = 'contract-secret-value';
  const input = example({
    request_id: 'req_contract_scrub_1',
    source_bot: 'contract-writer',
    contract: {
      ...CONTRACT_CHANGE_MINIMAL_EXAMPLE.contract,
      title: `Title ${secret}`,
      url: 'https://user:pass@x.test/contract?token=abc&ok=1#section',
    },
    locked_decisions: `Agree token=inline-token and Bearer bearer-secret ${secret}`,
    scope_impact: 'No secrets here.',
    breaking_changes: [`Bearer field-bearer ${secret}`],
  });
  const result = compileContractChangeInput(input, { secrets: [secret] });
  assert.equal(result.ok, true);
  const text = JSON.stringify(result);
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes('user:pass'), false);
  assert.equal(text.includes('token=abc'), false);
  assert.match(result.request.title, /\[REDACTED\]/);
  assert.equal(result.request.options[0].label, DEFAULT_CONTRACT_CHANGE_OPTIONS[0].label);
  assert.match(result.request.summary, /\[REDACTED\]/);
  const unconditional = compileContractChangeInput(
    example({ contract: { ...CONTRACT_CHANGE_MINIMAL_EXAMPLE.contract, url: 'https://github.com/acme/service/pull/7' } }),
  );
  assert.equal(unconditional.request.url, undefined);
  assert.ok(unconditional.blocks[0].markdown.includes('https://github.com/acme/service/pull/7'));
});

test('contract-change scrubs errors/diagnostics and configured overlap', () => {
  const secret = 'prefixSecret token=abc suffixSecret';
  const invalid = validateContractChangeInput(
    { locked_decisions: `leak ${secret} and Bearer tok` },
    { secrets: [secret] },
  );
  assert.equal(invalid.ok, false);
  const text = JSON.stringify(invalid);
  assert.equal(text.includes('prefixSecret'), false);
  assert.equal(text.includes('suffixSecret'), false);
  assert.equal(text.includes('Bearer tok'), false);
  assert.equal(text.includes('\n'), false);
});

test('contract-change redacts template name on validation and compile error paths when configured as secret', () => {
  const invalid = validateContractChangeInput(
    {},
    { secrets: ['contract-change'] },
  );
  assert.equal(invalid.ok, false);
  assert.equal(invalid.template, '[REDACTED]');
  assert.equal(JSON.stringify(invalid).includes('contract-change'), false);

  const compileInvalid = compileContractChangeInput(
    {},
    { secrets: ['contract-change'] },
  );
  assert.equal(compileInvalid.ok, false);
  assert.equal(compileInvalid.template, '[REDACTED]');
  assert.equal(JSON.stringify(compileInvalid).includes('contract-change'), false);
});

