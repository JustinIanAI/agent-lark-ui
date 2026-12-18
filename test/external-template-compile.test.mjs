import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateExternalTemplateDefinition,
  buildExternalTemplate,
  MAX_EXTERNAL_INPUT_CHARS,
  MAX_EXTERNAL_RENDERED_CHARS,
} from '../src/templates/external-template.mjs';
import { validateBlocks, renderBlocksToElements } from '../src/blocks.mjs';
import { DEFAULT_APPROVAL_OPTIONS } from '../src/hitl-protocol.mjs';

function baseDefinition() {
  return {
    template_schema_version: '1.0',
    template: 'release-readiness',
    version: '1.0',
    description: 'Release readiness approval card for a service version.',
    kind: 'approval',
    title_template: 'Release {{service}} {{version}}',
    summary_template: '**{{service}} {{version}}**\n\n{{release_summary}}',
    fields: [
      {
        name: 'service',
        type: 'string',
        required: true,
        max_length: 100,
        single_line: true,
        hint: 'Service name, e.g. "lark-bridge".',
      },
      {
        name: 'version',
        type: 'string',
        required: true,
        max_length: 64,
        single_line: true,
        hint: 'Release version, e.g. "v1.4.0".',
      },
      {
        name: 'release_summary',
        type: 'string',
        required: true,
        max_length: 4000,
        hint: 'Concise change summary.',
      },
      {
        name: 'risks',
        type: 'string_list',
        required: false,
        max_length: 500,
        hint: 'Optional risk bullets.',
      },
    ],
    subject: { id_template: 'release:{{service}}@{{version}}' },
    blocks: [
      {
        type: 'summary',
        markdown: '**{{service}} {{version}}**\n\n{{release_summary}}',
      },
      {
        type: 'callout',
        when_field: 'risks',
        tone: 'warning',
        title: 'Risks',
        markdown: '{{risks}}',
      },
    ],
    minimal_example: {
      request_id: 'req_release_example_001',
      source_bot: 'release-bot',
      service: 'lark-bridge',
      version: 'v1.4.0',
      release_summary: 'Adds external template loading.',
    },
  };
}

function exampleInput(overrides = {}) {
  return {
    request_id: 'req_release_001',
    source_bot: 'release-bot',
    service: 'lark-bridge',
    version: 'v1.4.0',
    release_summary: 'Adds external template loading.',
    ...overrides,
  };
}

function build(raw, options) {
  const validated = validateExternalTemplateDefinition(raw, options);
  assert.equal(validated.ok, true, JSON.stringify(validated));
  return buildExternalTemplate(validated.definition, options);
}

function makeTemplate(mutator) {
  const raw = baseDefinition();
  if (mutator) mutator(raw);
  return build(raw);
}

test('valid compile produces normalized request, blocks, elements and card', () => {
  const template = makeTemplate();
  const result = template.compile(exampleInput());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.template, 'release-readiness');
  assert.equal(result.schema_version, '1.0');
  assert.equal(result.source, 'external');
  assert.equal(result.request.request_id, 'req_release_001');
  assert.equal(result.request.source_bot, 'release-bot');
  assert.equal(result.request.kind, 'approval');
  assert.equal(result.request.title, 'Release lark-bridge v1.4.0');
  assert.equal(
    result.request.summary,
    '**lark-bridge v1.4.0**\n\nAdds external template loading.',
  );
  assert.equal(result.request.subject_id, 'release:lark-bridge@v1.4.0');
  assert.equal(result.request.allow_input, false);
  assert.equal(result.request.goal_id, null);
  assert.equal(result.request.item_id, null);
  assert.equal(result.request.urgency, 'normal');
  assert.equal(result.request.expires_at, null);
  assert.deepEqual(result.request.options, DEFAULT_APPROVAL_OPTIONS.map((o) => ({ ...o })));
  assert.deepEqual(result.request.images, []);
  assert.deepEqual(result.request.tables, []);

  assert.equal(result.blocks.length, 2);
  assert.deepEqual(result.blocks[0], {
    type: 'summary',
    markdown: '**lark-bridge v1.4.0**\n\nAdds external template loading.',
  });
  assert.equal(result.blocks[1].type, 'actions');
  assert.deepEqual(result.blocks[1].request, result.request);
  assert.equal(validateBlocks(result.blocks).ok, true);
  assert.deepEqual(renderBlocksToElements(result.blocks), result.elements);
  assert.equal(result.card.schema, '2.0');
  assert.equal(result.card.config.wide_screen_mode, true);
  assert.equal(result.card.config.update_multi, true);
  assert.equal(
    result.card.header.title.content,
    '[release-readiness · release-bot] Release lark-bridge v1.4.0',
  );
  assert.equal(result.card.header.title.tag, 'plain_text');
  assert.ok(result.card.header.title.content.length <= 200);
  assert.deepEqual(result.card.body.elements, result.elements);
});

test('validate() success omits output fields and failures match compile', () => {
  const template = makeTemplate();
  const ok = template.validate(exampleInput());
  assert.equal(ok.ok, true);
  assert.deepEqual(ok, {
    ok: true,
    template: 'release-readiness',
    schema_version: '1.0',
    source: 'external',
  });
  assert.equal('request' in ok, false);
  assert.equal('blocks' in ok, false);
  assert.equal('elements' in ok, false);
  assert.equal('card' in ok, false);

  for (const input of [
    { request_id: 'req_1', source_bot: 'bot', service: 'svc' },
    { ...exampleInput(), service: 'x'.repeat(101) },
    { ...exampleInput(), urgency: 'soon' },
  ]) {
    const validateResult = template.validate(input);
    const compileResult = template.compile(input);
    assert.equal(validateResult.ok, false);
    assert.equal(compileResult.ok, false);
    assert.deepEqual(validateResult, compileResult);
  }

  const blankTitle = makeTemplate((raw) => {
    raw.fields[0].required = false;
    raw.title_template = '{{service}}';
    raw.minimal_example.service = 'svc';
    raw.subject = {};
    raw.blocks = [{ type: 'summary', markdown: '{{release_summary}}' }];
    raw.summary_template = '{{release_summary}}';
  });
  const inputNoService = exampleInput();
  delete inputNoService.service;
  const failure = blankTitle.compile(inputNoService);
  assert.equal(failure.code, 'INVALID_TEMPLATE_INPUT');
  assert.equal(failure.errors[0].field, 'title_template');
  assert.equal(failure.errors[0].code, 'INVALID_CONTENT');
  assert.deepEqual(blankTitle.validate(inputNoService), failure);
});

test('interpolation is single-pass, literal, and handles optional fields and when_field', () => {
  const template = makeTemplate((raw) => {
    raw.title_template = 'T {{service}} {{version}}';
    raw.blocks = [
      { type: 'summary', markdown: 'S: {{service}}' },
      { type: 'callout', when_field: 'risks', title: 'R', markdown: '{{risks}}' },
      { type: 'divider' },
      {
        type: 'image',
        img_key: 'img_release_1',
        alt: 'Alt {{service}}',
      },
      {
        type: 'collapsible',
        title: 'More {{version}}',
        expanded: true,
        markdown: 'Body {{release_summary}}',
      },
    ];
  });
  const tricky = "{{version}} $& $1 $' $` \\ literal";
  const result = template.compile(
    exampleInput({ service: tricky, risks: ['first risk', 'second risk'] }),
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.request.title, `T ${tricky} v1.4.0`);
  assert.equal(result.blocks[0].markdown, `S: ${tricky}`);
  assert.equal(result.blocks[1].type, 'callout');
  assert.equal(result.blocks[1].title, 'R');
  assert.equal(result.blocks[1].markdown, '- first risk\n- second risk');
  assert.equal(result.blocks[2].type, 'divider');
  assert.equal(result.blocks[3].type, 'image');
  assert.equal(result.blocks[3].img_key, 'img_release_1');
  assert.equal(result.blocks[3].alt, `Alt ${tricky}`);
  assert.equal(result.blocks[4].type, 'collapsible');
  assert.equal(result.blocks[4].title, 'More v1.4.0');
  assert.equal(result.blocks[4].expanded, true);
  assert.equal(result.blocks[5].type, 'actions');
  assert.equal(result.request.title.includes('{{version}}'), true);

  const noRisks = template.compile(exampleInput());
  assert.equal(noRisks.blocks.some((block) => block.type === 'callout'), false);
  assert.equal(noRisks.blocks.at(-1).type, 'actions');
});

test('optional fields, subject rendering, common input fields and alias precedence', () => {
  const template = makeTemplate((raw) => {
    raw.fields.push({
      name: 'notes',
      type: 'string',
      required: false,
      max_length: 50,
      single_line: true,
    });
    raw.fields.push({
      name: 'items',
      type: 'string_list',
      required: false,
      max_length: 50,
    });
    raw.subject = {
      id_template: '  {{service}}  ',
      revision_template: '{{version}}',
    };
    raw.blocks = [
      { type: 'summary', markdown: 'A {{notes}} B {{items}}' },
    ];
  });
  const aliasInput = exampleInput({
    source_agent: 'alias-bot',
    goal_id: 'goal_1',
    item_id: 'item_9',
    urgency: 'warning',
    expires_at: '2026-12-20T10:00:00+08:00',
    allow_input: true,
    notes: '  note  ',
    items: ['one', 'two'],
  });
  delete aliasInput.source_bot;
  const result = template.compile(aliasInput);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.request.source_bot, 'alias-bot');
  assert.equal(result.request.goal_id, 'goal_1');
  assert.equal(result.request.item_id, 'item_9');
  assert.equal(result.request.urgency, 'warning');
  assert.equal(result.request.expires_at, '2026-12-20T10:00:00+08:00');
  assert.equal(result.request.allow_input, true);
  assert.equal(result.request.subject_id, 'lark-bridge');
  assert.equal(result.request.subject_revision, 'v1.4.0');
  assert.equal(result.blocks[0].markdown, 'A note B - one\n- two');

  const aliasWinner = template.compile(
    exampleInput({ source_bot: 'primary-bot', source_agent: 'alias-bot' }),
  );
  assert.equal(aliasWinner.request.source_bot, 'primary-bot');

  const undefinedWinnerInput = exampleInput({ source_agent: 'alias-bot' });
  undefinedWinnerInput.source_bot = undefined;
  const undefinedWinner = template.compile(undefinedWinnerInput);
  assert.equal(undefinedWinner.ok, false);
  assert.equal(undefinedWinner.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.equal(undefinedWinner.missing.some((m) => m.field === 'source_bot'), true);

  const emptyOptional = template.compile(
    exampleInput({ notes: '   ', items: [] }),
  );
  assert.equal(emptyOptional.ok, true);
  assert.equal(emptyOptional.blocks[0].markdown, 'A  B');
  assert.equal(emptyOptional.request.subject_id, 'lark-bridge');

  const subjectOmitted = makeTemplate((raw) => {
    raw.fields[0].required = false;
    raw.title_template = 'Fixed title';
    raw.summary_template = '{{release_summary}}';
    raw.subject = { id_template: '{{service}}', revision_template: '{{version}}' };
    raw.blocks = [{ type: 'summary', markdown: '{{release_summary}}' }];
  });
  const noService = exampleInput();
  delete noService.service;
  const omitted = subjectOmitted.compile(noService);
  assert.equal(omitted.ok, true, JSON.stringify(omitted));
  assert.equal('subject_id' in omitted.request, false);
  assert.equal(omitted.request.subject_revision, 'v1.4.0');
});

test('options align with kind, static options and allow_input pass through protocol', () => {
  const approvalDefault = makeTemplate();
  const defaultCompiled = approvalDefault.compile(exampleInput());
  assert.deepEqual(
    defaultCompiled.request.options.map((o) => o.id),
    ['approve', 'reject'],
  );

  const approvalExplicit = makeTemplate((raw) => {
    raw.options = [
      { id: 'ship', label: 'Ship', style: 'primary' },
      { id: 'hold', label: 'Hold', style: 'danger', description: 'Wait.' },
    ];
  });
  const explicit = approvalExplicit.compile(exampleInput());
  assert.equal(explicit.ok, true);
  assert.equal(explicit.request.options.length, 2);
  assert.equal(explicit.request.options[0].id, 'ship');
  assert.equal(explicit.request.options[1].description, 'Wait.');

  for (const kind of ['single_choice', 'action_trigger']) {
    const template = makeTemplate((raw) => {
      raw.kind = kind;
      raw.options = [
        { id: 'go', label: 'Go', style: 'primary' },
        { id: 'stop', label: 'Stop' },
      ];
    });
    const compiled = template.compile(exampleInput());
    assert.equal(compiled.ok, true, JSON.stringify(compiled));
    assert.equal(compiled.request.kind, kind);
    assert.deepEqual(compiled.request.options.map((o) => o.id), ['go', 'stop']);
  }
});

test('required and optional field validation envelopes are self-healing', () => {
  const template = makeTemplate();

  const nonObject = template.compile(null);
  assert.equal(nonObject.ok, false);
  assert.equal(nonObject.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.equal(nonObject.missing.some((m) => m.field === 'request_id'), true);
  assert.equal(nonObject.missing.some((m) => m.field === 'service'), true);

  const missing = template.compile({ request_id: 'req_1', source_bot: 'bot' });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'MISSING_REQUIRED_EVIDENCE');
  const serviceEntry = missing.missing.find((m) => m.field === 'service');
  assert.equal(serviceEntry.why, 'is required');
  assert.equal(serviceEntry.hint, 'Service name, e.g. "lark-bridge".');
  assert.equal(missing.missing.some((m) => m.field === 'version'), true);
  assert.equal(missing.missing.some((m) => m.field === 'release_summary'), true);

  const wrongType = template.compile(exampleInput({ service: 123 }));
  assert.equal(wrongType.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.equal(
    wrongType.missing.find((m) => m.field === 'service').why,
    'must be a string',
  );

  const blank = template.compile(exampleInput({ service: '   ' }));
  assert.equal(blank.missing.find((m) => m.field === 'service').why, 'must not be blank');

  const tooLong = template.compile(exampleInput({ service: 's'.repeat(101) }));
  assert.equal(
    tooLong.missing.find((m) => m.field === 'service').why,
    'must be at most 100 characters',
  );

  const control = template.compile(exampleInput({ service: 'line\nbreak' }));
  assert.equal(
    control.missing.find((m) => m.field === 'service').why,
    'must not contain control characters',
  );

  const optionalType = template.compile(exampleInput({ risks: 'not-array' }));
  assert.equal(optionalType.code, 'INVALID_TEMPLATE_INPUT');
  assert.equal(optionalType.missing.length, 0);
  assert.equal(optionalType.errors[0].field, 'risks');
  assert.equal(optionalType.errors[0].code, 'INVALID_TYPE');

  const optionalItemType = template.compile(exampleInput({ risks: [1, 'ok'] }));
  assert.equal(optionalItemType.errors[0].field, 'risks[0]');
  assert.equal(optionalItemType.errors[0].code, 'INVALID_TYPE');

  const sparse = exampleInput();
  sparse.risks = new Array(2);
  sparse.risks[0] = 'ok';
  const sparseResult = template.compile(sparse);
  assert.equal(sparseResult.errors.some((e) => e.code === 'SPARSE_ARRAY' && e.field === 'risks[1]'), true);

  const blankItem = template.compile(exampleInput({ risks: ['  '] }));
  assert.equal(blankItem.errors[0].field, 'risks[0]');
  assert.equal(blankItem.errors[0].code, 'INVALID_CONTENT');

  const longItem = template.compile(exampleInput({ risks: ['r'.repeat(501)] }));
  assert.equal(longItem.errors[0].field, 'risks[0]');
  assert.equal(longItem.errors[0].code, 'INVALID_LENGTH');

  const manyItems = template.compile(
    exampleInput({ risks: Array.from({ length: 21 }, (_, i) => `risk-${i}`) }),
  );
  assert.equal(manyItems.errors[0].field, 'risks');
  assert.equal(manyItems.errors[0].code, 'INVALID_LENGTH');

  const twentyItems = template.compile(
    exampleInput({ risks: Array.from({ length: 20 }, (_, i) => `risk-${i}`) }),
  );
  assert.equal(twentyItems.ok, true);
  assert.equal(twentyItems.blocks[1].markdown.split('\n').length, 20);

  const both = template.compile(
    exampleInput({ service: '', risks: 'bad' }),
  );
  assert.equal(both.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.ok(both.missing.length > 0);
  assert.equal(both.errors.some((e) => e.field === 'risks'), true);
});

test('required string_list errors and common protocol errors map to structured envelopes', () => {
  const template = makeTemplate((raw) => {
    raw.fields.push({
      name: 'required_list',
      type: 'string_list',
      required: true,
      max_length: 50,
    });
    raw.minimal_example.required_list = ['one'];
  });
  const valid = exampleInput({ required_list: ['one'] });
  assert.equal(template.compile(valid).ok, true);

  const absent = template.compile(exampleInput());
  const entry = absent.missing.find((m) => m.field === 'required_list');
  assert.equal(entry.why, 'is required');

  const wrong = template.compile(exampleInput({ required_list: 'x' }));
  assert.equal(
    wrong.missing.find((m) => m.field === 'required_list').why,
    'must be an array of strings',
  );

  const empty = template.compile(exampleInput({ required_list: [] }));
  assert.equal(
    empty.missing.find((m) => m.field === 'required_list').why,
    'must contain at least one item',
  );

  const tooMany = template.compile(
    exampleInput({ required_list: Array.from({ length: 21 }, (_, i) => `x${i}`) }),
  );
  assert.equal(
    tooMany.missing.find((m) => m.field === 'required_list').why,
    'must contain at most 20 items',
  );

  const includingList = (overrides) => exampleInput({ required_list: ['one'], ...overrides });
  const badUrgency = template.compile(includingList({ urgency: 'soon' }));
  assert.equal(badUrgency.code, 'INVALID_TEMPLATE_INPUT');
  const urgencyError = badUrgency.errors.find((e) => e.field === 'urgency');
  assert.equal(urgencyError.code, 'INVALID_URGENCY');
  assert.equal(typeof urgencyError.hint, 'string');

  const badExpiry = template.compile(includingList({ expires_at: 'tomorrow' }));
  assert.equal(badExpiry.errors.some((e) => e.field === 'expires_at'), true);

  const badAllow = template.compile(includingList({ allow_input: 'yes' }));
  assert.equal(badAllow.errors.some((e) => e.field === 'allow_input'), true);

  const badGoal = template.compile(includingList({ goal_id: '' }));
  assert.equal(badGoal.errors.some((e) => e.field === 'goal_id'), true);
});

test('unknown input keys, forbidden keys and flat-input rules are fail-closed', () => {
  const template = makeTemplate();
  const unknownKey = 'sk-live/UNKNOWN_INPUT_KEY';
  const unknown = template.compile(exampleInput({ [unknownKey]: 'secret-value' }));
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'INVALID_TEMPLATE_INPUT');
  assert.equal(unknown.errors.length, 1);
  assert.equal(unknown.errors[0].field, '$');
  assert.equal(unknown.errors[0].code, 'UNKNOWN_FIELD');
  assert.equal(JSON.stringify(unknown).includes('UNKNOWN_INPUT_KEY'), false);
  assert.equal(JSON.stringify(unknown).includes('secret-value'), false);

  for (const key of ['options', 'images', 'tables', 'kind', 'title', 'summary']) {
    const result = template.compile(exampleInput({ [key]: 'x' }));
    assert.equal(result.ok, false);
    assert.equal(result.errors[0].field, '$');
    assert.equal(result.errors[0].code, 'UNKNOWN_FIELD');
  }

  const withForbidden = exampleInput();
  Object.defineProperty(withForbidden, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  const forbidden = template.compile(withForbidden);
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.code, 'INVALID_TEMPLATE_INPUT');
  assert.equal(forbidden.errors.some((e) => e.code === 'FORBIDDEN_KEY'), true);
  assert.equal(({}).polluted, undefined);

  const nested = exampleInput({ risks: ['ok'] });
  const forbiddenNested = exampleInput();
  Object.defineProperty(forbiddenNested, 'constructor', {
    value: { x: 1 },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  const nestedForbidden = template.compile(forbiddenNested);
  assert.equal(nestedForbidden.errors.some((e) => e.code === 'FORBIDDEN_KEY'), true);
  assert.equal(nested.code, undefined);
});

test('pre-join budgets, amplification controls and post-scrub growth fail closed', () => {
  const template = makeTemplate((raw) => {
    raw.fields[0].required = false;
    raw.fields[0].max_length = 20000;
    raw.fields[1].required = false;
    raw.summary_template = '{{release_summary}}';
    raw.title_template = 'Title {{service}}';
    raw.subject = { id_template: '{{service}}' };
    raw.blocks = [
      { type: 'summary', markdown: '{{release_summary}}' },
    ];
    raw.minimal_example.service = 'svc';
  });

  // Title exactly 200 accepted, over 200 rejected.
  const title200 = template.compile(exampleInput({ service: 's'.repeat(194) }));
  assert.equal(title200.ok, true, JSON.stringify(title200));
  const title201 = template.compile(exampleInput({ service: 's'.repeat(195) }));
  assert.equal(title201.code, 'INVALID_TEMPLATE_INPUT');
  assert.equal(title201.errors[0].field, 'title_template');
  assert.equal(title201.errors[0].code, 'INVALID_LENGTH');

  // Subject over 200 rejected.
  // Use a dedicated subject-bound template so title bounds do not mask subject bounds.
  const subjectTemplate = makeTemplate((raw) => {
    raw.fields[0].max_length = 20000;
    raw.title_template = 'Fixed title';
    raw.subject = { id_template: '{{service}}' };
    raw.blocks = [{ type: 'summary', markdown: 'Body' }];
  });
  const subjectOver = subjectTemplate.compile(exampleInput({ service: 's'.repeat(201) }));
  assert.equal(subjectOver.code, 'INVALID_TEMPLATE_INPUT');
  assert.equal(subjectOver.errors[0].field, 'subject.id_template');
  assert.equal(subjectOver.errors[0].code, 'INVALID_LENGTH');

  // Summary over 4000 rejected.
  const summaryTemplate = makeTemplate((raw) => {
    raw.summary_template = 'x{{release_summary}}';
    raw.blocks = [{ type: 'summary', markdown: 'Body' }];
  });
  const summaryOver = summaryTemplate.compile(
    exampleInput({ release_summary: 's'.repeat(4000) }),
  );
  assert.equal(summaryOver.code, 'INVALID_TEMPLATE_INPUT');
  assert.equal(summaryOver.errors[0].field, 'summary_template');
  assert.equal(summaryOver.errors[0].code, 'INVALID_LENGTH');

  // Markdown leaf over 20000 rejected before allocation.
  const markdownTemplate = makeTemplate((raw) => {
    raw.fields[0].required = false;
    raw.fields[0].max_length = 20000;
    raw.title_template = 'Fixed title';
    raw.summary_template = '{{release_summary}}';
    raw.subject = {};
    raw.blocks = [
      { type: 'summary', when_field: 'service', markdown: '{{service}}' },
    ];
  });
  const markdownOver = markdownTemplate.compile(
    exampleInput({ service: 's'.repeat(20001) }),
  );
  assert.equal(markdownOver.ok, false);
  // Input string max_length 20000 rejects at input validation first; use list amplification.
  assert.equal(markdownOver.code, 'INVALID_TEMPLATE_INPUT');

  const listMarkdownTemplate = makeTemplate((raw) => {
    raw.fields[3].max_length = 2000;
    raw.title_template = 'Fixed title';
    raw.summary_template = '{{release_summary}}';
    raw.subject = {};
    raw.blocks = [
      { type: 'summary', when_field: 'risks', markdown: '{{risks}}' },
    ];
  });
  const listOver = listMarkdownTemplate.compile(
    exampleInput({ risks: Array.from({ length: 20 }, () => 'r'.repeat(2000)) }),
  );
  assert.equal(listOver.ok, false);

  // 64 repeated max-length placeholders rejected before joining.
  const repeatedTemplate = makeTemplate((raw) => {
    raw.fields[0].required = false;
    raw.fields[0].max_length = 20000;
    raw.title_template = 'Fixed title';
    raw.summary_template = '{{release_summary}}';
    raw.subject = {};
    raw.blocks = [
      {
        type: 'summary',
        markdown: '{{service}}'.repeat(64),
      },
    ];
    raw.minimal_example.service = 'x';
  });
  const repeated = repeatedTemplate.compile(
    exampleInput({ service: 's'.repeat(2000) }),
  );
  assert.equal(repeated.code, 'INVALID_TEMPLATE_INPUT');
  assert.equal(repeated.errors[0].field, 'blocks[0].markdown');
  assert.equal(repeated.errors[0].code, 'INVALID_LENGTH');

  // Block title and image alt bounds.
  const blockTitleTemplate = makeTemplate((raw) => {
    raw.fields[0].max_length = 20000;
    raw.title_template = 'Fixed title';
    raw.summary_template = '{{release_summary}}';
    raw.subject = {};
    raw.blocks = [
      { type: 'callout', title: '{{service}}', markdown: 'Body' },
    ];
  });
  const blockTitleOver = blockTitleTemplate.compile(
    exampleInput({ service: 's'.repeat(201) }),
  );
  assert.equal(blockTitleOver.errors[0].field, 'blocks[0].title');
  assert.equal(blockTitleOver.errors[0].code, 'INVALID_LENGTH');

  const altTemplate = makeTemplate((raw) => {
    raw.fields[0].max_length = 20000;
    raw.title_template = 'Fixed title';
    raw.summary_template = '{{release_summary}}';
    raw.subject = {};
    raw.blocks = [
      { type: 'image', img_key: 'img_x', alt: '{{service}}' },
    ];
  });
  const altOver = altTemplate.compile(exampleInput({ service: 's'.repeat(201) }));
  assert.equal(altOver.errors[0].field, 'blocks[0].alt');
  assert.equal(altOver.errors[0].code, 'INVALID_LENGTH');

  // Cumulative rendered budget across blocks.
  const cumulativeTemplate = makeTemplate((raw) => {
    raw.title_template = 'Fixed title';
    raw.summary_template = '{{release_summary}}';
    raw.subject = {};
    raw.blocks = Array.from({ length: 32 }, () => ({
      type: 'summary',
      when_field: 'risks',
      markdown: 'z'.repeat(9000),
    }));
  });
  const cumulative = cumulativeTemplate.compile(
    exampleInput({ risks: ['render'] }),
  );
  assert.equal(cumulative.code, 'INVALID_TEMPLATE_INPUT');
  assert.equal(cumulative.errors[0].code, 'INVALID_LENGTH');
  assert.ok(cumulative.errors[0].field.startsWith('blocks['));

  // Post-scrub growth across placeholder boundaries fails closed.
  const secret = 'ABCDEFGHI';
  const growthTemplate = makeTemplate((raw) => {
    raw.fields[0].required = false;
    raw.fields[0].max_length = 20000;
    raw.title_template = `${'x'.repeat(191)}ABCDEFGH{{service}}`;
    raw.summary_template = '{{release_summary}}';
    raw.subject = {};
    raw.blocks = [{ type: 'summary', markdown: 'Body' }];
    raw.minimal_example.service = 'x';
  });
  const growth = growthTemplate.compile(
    { ...exampleInput(), service: 'I' },
    { secrets: [secret] },
  );
  assert.equal(growth.ok, false);
  assert.equal(growth.code, 'INVALID_TEMPLATE_INPUT');
  assert.equal(growth.errors[0].field, 'title_template');
  assert.equal(growth.errors[0].code, 'INVALID_LENGTH');
});

test('raw input character budget is enforced before scrubbing', () => {
  const fields = Array.from({ length: 14 }, (_, i) => ({
    name: `f_${i}`,
    type: 'string',
    required: false,
    max_length: i === 13 ? 2144 : 20000,
  }));
  const raw = baseDefinition();
  raw.template = 'budget-test';
  raw.title_template = 'Fixed title';
  raw.summary_template = '{{release_summary}}';
  raw.subject = {};
  raw.fields = raw.fields.filter((f) => ['release_summary'].includes(f.name));
  raw.fields.push(...fields);
  raw.blocks = [{ type: 'summary', markdown: 'Body' }];
  raw.minimal_example = {
    request_id: 'r',
    source_bot: 'b',
    release_summary: 'ok',
  };
  const template = build(raw);

  const makeInput = (lastLength) => {
    const input = {
      request_id: 'r',
      source_bot: 'b',
      release_summary: 'ok',
    };
    for (let i = 0; i < 14; i += 1) {
      input[`f_${i}`] = 'x'.repeat(i === 13 ? lastLength : 20000);
    }
    return input;
  };
  // request_id(1) + source_bot(1) + release_summary(2) + 13*20000 = 260004;
  // max total is 262144, so lastLength 2140 fits and 2141 exceeds.
  const fits = template.compile(makeInput(2140));
  assert.equal(fits.ok, true, JSON.stringify(fits).slice(0, 500));
  const exceeds = template.compile(makeInput(2141));
  assert.equal(exceeds.ok, false);
  assert.equal(exceeds.code, 'INVALID_TEMPLATE_INPUT');
  assert.equal(exceeds.errors[0].field, '$');
  assert.equal(exceeds.errors[0].code, 'INVALID_LENGTH');
  assert.equal(MAX_EXTERNAL_INPUT_CHARS, 262144);
  assert.equal(MAX_EXTERNAL_RENDERED_CHARS, 262144);

  const scrubbedExceeds = template.compile(makeInput(2139), {
    secrets: ['x'],
  });
  assert.equal(scrubbedExceeds.ok, false);
  assert.equal(scrubbedExceeds.code, 'INVALID_TEMPLATE_INPUT');
  assert.equal(scrubbedExceeds.errors[0].field, '$');
  assert.equal(scrubbedExceeds.errors[0].code, 'INVALID_LENGTH');
});

test('compiled output blank/control failures and block bounds are structured', () => {
  const blankSummaryTemplate = makeTemplate((raw) => {
    raw.fields[0].required = false;
    raw.fields[0].single_line = false;
    raw.summary_template = '{{service}}';
    raw.title_template = 'Fixed title';
    raw.subject = {};
    raw.blocks = [{ type: 'summary', markdown: '{{service}}' }];
  });
  const noService = exampleInput();
  delete noService.service;
  const blankSummary = blankSummaryTemplate.compile(noService);
  assert.equal(blankSummary.code, 'INVALID_TEMPLATE_INPUT');
  assert.equal(blankSummary.errors[0].field, 'summary_template');
  assert.equal(blankSummary.errors[0].code, 'INVALID_CONTENT');

  const blankBlockTemplate = makeTemplate((raw) => {
    raw.fields[0].required = false;
    raw.title_template = 'Fixed title';
    raw.summary_template = '{{release_summary}}';
    raw.subject = {};
    raw.blocks = [{ type: 'summary', markdown: '{{service}}' }];
  });
  const blankBlock = blankBlockTemplate.compile(noService);
  assert.equal(blankBlock.errors[0].field, 'blocks[0].markdown');
  assert.equal(blankBlock.errors[0].code, 'INVALID_CONTENT');

  const multilineTemplate = makeTemplate((raw) => {
    raw.fields[2].required = false;
    raw.summary_template = '{{release_summary}}';
    raw.blocks = [{ type: 'summary', markdown: '{{release_summary}}' }];
  });
  const withCrlf = multilineTemplate.compile(
    exampleInput({ release_summary: 'line1\r\nline2\rline3\tend' }),
  );
  assert.equal(withCrlf.ok, true, JSON.stringify(withCrlf));
  assert.equal(withCrlf.request.summary, 'line1\nline2\nline3\tend');
  assert.equal(withCrlf.blocks[0].markdown, 'line1\nline2\nline3\tend');

  for (const badControl of ['\u0000', '\u0008', '\u000b', '\u000c', '\u001f', '\u007f', '\u009f']) {
    const result = multilineTemplate.compile(
      exampleInput({ release_summary: `ok${badControl}bad` }),
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INVALID_TEMPLATE_INPUT');
    assert.equal(result.errors[0].field, 'release_summary');
    assert.equal(result.errors[0].code, 'INVALID_CONTENT');
    assert.equal(JSON.stringify(result).includes(badControl), false);
  }

  for (const badControl of ['\t', '\n', '\r', '\u0000', '\u007f']) {
    const result = makeTemplate().compile(
      exampleInput({ service: `svc${badControl}x` }),
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, 'MISSING_REQUIRED_EVIDENCE');
    assert.equal(
      JSON.stringify(result).includes(badControl),
      false,
    );
  }
});

test('configured secrets and built-in patterns are scrubbed everywhere on compile', () => {
  const secret = 'sk-live/RUNTIME_SECRET';
  const template = makeTemplate((raw) => {
    raw.fields[0].max_length = 200;
    raw.fields[3].max_length = 600;
  });
  const clean = template.compile(exampleInput());
  const unrelated = template.compile(exampleInput(), { secrets: ['UNRELATED_SECRET_XYZ'] });
  assert.deepEqual(JSON.parse(JSON.stringify(unrelated)), JSON.parse(JSON.stringify(clean)));
  assert.deepEqual(JSON.parse(JSON.stringify(template.compile(exampleInput(), { secrets: [] }))), JSON.parse(JSON.stringify(clean)));

  const secrets = [secret];
  const input = exampleInput({
    service: `svc-${secret}`,
    release_summary: `Bearer tok123 ${secret} ${secret.toUpperCase()} https://example.com/docs#section token=literal-secret`,
    risks: [`risk ${secret}`, 'https://example.com/ok#stable'],
  });
  const result = template.compile(input, { secrets });
  assert.equal(result.ok, true, JSON.stringify(result));
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes('tok123'), false);
  assert.equal(serialized.includes('literal-secret'), false);
  assert.equal(result.request.title.includes('[REDACTED]'), true);
  assert.equal(result.request.summary.includes('https://example.com/docs#section'), true);
  assert.equal(result.blocks[1].markdown.includes('https://example.com/ok#stable'), true);
  assert.equal(result.card.header.title.content.includes(secret), false);
  assert.equal(Array.isArray(secrets), true);
  assert.deepEqual(secrets, [secret]);

  const failing = template.compile(
    exampleInput({ service: `x ${secret}`, version: 'v1\nbad' }),
    { secrets },
  );
  assert.equal(failing.ok, false);
  assert.equal(JSON.stringify(failing).includes(secret), false);

  const redactedOnly = template.compile(
    exampleInput({ service: secret, risks: [secret] }),
    { secrets: [secret] },
  );
  assert.equal(redactedOnly.ok, true, JSON.stringify(redactedOnly));
  assert.equal(JSON.stringify(redactedOnly).includes(secret), false);
});

test('getSchema generates draft 2020-12 schema, preserves literals and is mutation-safe', () => {
  const template = makeTemplate((raw) => {
    raw.description = 'Release readiness schema description.';
    raw.fields[0].description = 'Service identifier.';
  });
  const schema = template.getSchema();
  assert.equal(schema.template, 'release-readiness');
  assert.equal(schema.schema_version, '1.0');
  assert.equal(
    schema.json_schema.$schema,
    'https://json-schema.org/draft/2020-12/schema',
  );
  assert.equal(schema.json_schema.title, 'agent-lark-ui release-readiness external template input');
  assert.equal(schema.json_schema.description, 'Release readiness schema description.');
  assert.equal(schema.json_schema.type, 'object');
  assert.equal(schema.json_schema.additionalProperties, false);
  assert.deepEqual(schema.json_schema.required, [
    'request_id',
    'service',
    'version',
    'release_summary',
  ]);
  assert.deepEqual(schema.json_schema.anyOf, [
    { required: ['source_bot'] },
    { required: ['source_agent'] },
  ]);
  const props = schema.json_schema.properties;
  assert.equal(props.request_id.pattern, '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$');
  assert.equal(props.source_bot.maxLength, 64);
  assert.equal(props.source_agent.description, 'Alias for source_bot.');
  assert.equal(props.allow_input.type, 'boolean');
  assert.equal(props.allow_input.default, false);
  assert.deepEqual(props.urgency.enum, ['normal', 'warning', 'critical']);
  assert.equal(props.service.maxLength, 100);
  assert.equal(props.service.minLength, 1);
  assert.equal(props.service.description, 'Service identifier.');
  assert.equal(props.risks.type, 'array');
  assert.equal(props.risks.maxItems, 20);
  assert.equal(props.risks.minItems, 0);
  assert.equal(props.risks.items.maxLength, 500);
  assert.equal('options' in props, false);
  assert.equal('kind' in props, false);
  assert.deepEqual(schema.minimal_example, baseDefinition().minimal_example);

  // Example from schema compiles.
  const compiled = template.compile(schema.minimal_example);
  assert.equal(compiled.ok, true, JSON.stringify(compiled));

  schema.json_schema.properties.service.maxLength = 1;
  schema.json_schema.required.push('evil');
  schema.minimal_example.service = 'mutated';
  const again = template.getSchema();
  assert.equal(again.json_schema.properties.service.maxLength, 100);
  assert.equal(again.json_schema.required.includes('evil'), false);
  assert.equal(again.minimal_example.service, 'lark-bridge');
  assert.deepEqual(template.getSchema(), template.getSchema());

  const secret = 'lark-bridge';
  const scrubbed = template.getSchema({ secrets: [secret] });
  assert.equal(
    scrubbed.json_schema.$schema,
    'https://json-schema.org/draft/2020-12/schema',
  );
  assert.equal(JSON.stringify(scrubbed).includes(secret), false);
  assert.equal(scrubbed.minimal_example.service.includes('[REDACTED]'), true);
  assert.equal(template.compile(scrubbed.minimal_example, { secrets: [secret] }).ok, true);

  const cleanSchema = template.getSchema({ secrets: [] });
  assert.equal(
    cleanSchema.json_schema.$schema,
    'https://json-schema.org/draft/2020-12/schema',
  );
  assert.deepEqual(
    template.compile(cleanSchema.minimal_example).request,
    compiled.request,
  );
});

test('input, definition, secrets and compiled outputs are not mutated', () => {
  const template = makeTemplate();
  const input = exampleInput({ risks: ['a', 'b'] });
  const beforeInput = JSON.stringify(input);
  const secrets = ['SECRET_UNUSED'];
  const beforeSecrets = [...secrets];
  const result = template.compile(input, { secrets });
  assert.equal(result.ok, true);
  assert.equal(JSON.stringify(input), beforeInput);
  assert.deepEqual(secrets, beforeSecrets);
  assert.equal(Object.isFrozen(template), true);
  const validated = validateExternalTemplateDefinition(baseDefinition());
  assert.equal(Object.isFrozen(validated.definition), true);
  assert.equal(Object.isFrozen(validated.definition.fields), true);
  assert.equal(Object.isFrozen(validated.definition.blocks), true);
  assert.equal(Object.isFrozen(validated.definition.minimal_example), true);
  assert.equal(Object.isFrozen(template.getSchema()), false);
});


test('string_list omitted max_length defaults to 200 in validation and schema; explicit 2000 accepted', () => {
  const defaultList = makeTemplate((raw) => {
    delete raw.fields[3].max_length;
  });
  const schema = defaultList.getSchema();
  assert.equal(schema.json_schema.properties.risks.items.maxLength, 200);
  const ok = defaultList.compile(exampleInput({ risks: ['r'.repeat(200)] }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const tooLong = defaultList.compile(exampleInput({ risks: ['r'.repeat(201)] }));
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.code, 'INVALID_TEMPLATE_INPUT');
  assert.equal(tooLong.errors[0].field, 'risks[0]');
  assert.equal(tooLong.errors[0].code, 'INVALID_LENGTH');
  assert.equal(tooLong.errors[0].why, 'must be at most 200 characters');

  const defaultString = makeTemplate((raw) => {
    delete raw.fields[0].max_length;
  });
  assert.equal(defaultString.getSchema().json_schema.properties.service.maxLength, 2000);

  const explicitList = makeTemplate((raw) => {
    raw.fields[3].max_length = 2000;
  });
  assert.equal(explicitList.getSchema().json_schema.properties.risks.items.maxLength, 2000);
  assert.equal(explicitList.compile(exampleInput({ risks: ['r'.repeat(500)] })).ok, true);
  const explicitTooLong = explicitList.compile(exampleInput({ risks: ['r'.repeat(2001)] }));
  assert.equal(explicitTooLong.ok, false);
  assert.equal(explicitTooLong.errors[0].code, 'INVALID_LENGTH');
  assert.equal(explicitTooLong.errors[0].why, 'must be at most 2000 characters');
});

test('post-sanitization protocol failure fails closed as TEMPLATE_COMPILE_ERROR', () => {
  const template = makeTemplate();
  const result = template.compile(exampleInput(), { secrets: ['approval'] });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(result.template, 'release-readiness');
  assert.equal(result.errors[0].field, '$');
  assert.equal(result.errors[0].code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(JSON.stringify(result).includes('approval'), false);
});
