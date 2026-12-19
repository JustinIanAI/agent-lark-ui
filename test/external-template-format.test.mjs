import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateExternalTemplateDefinition,
  buildExternalTemplate,
  EXTERNAL_TEMPLATE_SCHEMA_VERSION,
  MAX_EXTERNAL_FIELDS,
  MAX_EXTERNAL_BLOCKS,
  MAX_EXTERNAL_LIST_ITEMS,
  MAX_EXTERNAL_TEMPLATE_STRING_CHARS,
  MAX_EXTERNAL_PLACEHOLDERS_PER_STRING,
  FORBIDDEN_KEYS,
  RESERVED_FIELD_NAMES,
} from '../src/templates/external-template.mjs';
import { renderBlocksToElements } from '../src/blocks.mjs';
import { fitsCardBudget } from '../src/card-budget.mjs';
import { FEISHU_CARD_V2_PROFILE } from '../src/im-capability.mjs';

export function releaseReadinessDefinition() {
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
        description: 'Service name.',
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

function validate(raw, options) {
  return validateExternalTemplateDefinition(raw, options);
}

function hasError(result, code, field) {
  assert.equal(result.ok, false, `expected failure, got ${JSON.stringify(result)}`);
  assert.equal(result.code, 'INVALID_EXTERNAL_TEMPLATE');
  assert.ok(Array.isArray(result.errors));
  const entry = result.errors.find(
    (item) => item.code === code && (field === undefined || item.field === field),
  );
  assert.ok(
    entry,
    `missing error code=${code} field=${field ?? '*'} in ${JSON.stringify(result.errors)}`,
  );
  for (const item of result.errors) {
    assert.equal(typeof item.field, 'string');
    assert.equal(typeof item.code, 'string');
    assert.equal(typeof item.why, 'string');
    assert.equal(typeof item.hint, 'string');
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(item.why), false);
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(item.hint), false);
    assert.ok(item.why.length <= 300);
    assert.ok(item.hint.length <= 300);
  }
  return entry;
}

test('valid design example validates and builds a frozen external template', () => {
  const raw = releaseReadinessDefinition();
  const result = validate(raw);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.definition);
  assert.equal(Object.isFrozen(result.definition), true);
  assert.equal(result.definition.template, 'release-readiness');
  assert.equal(result.definition.version, '1.0');
  assert.equal(result.definition.kind, 'approval');
  assert.equal(result.definition.description, raw.description);
  assert.equal(result.definition.minimal_example.service, 'lark-bridge');

  const template = buildExternalTemplate(result.definition);
  assert.equal(Object.isFrozen(template), true);
  assert.equal(template.name, 'release-readiness');
  assert.equal(template.version, '1.0');
  assert.equal(template.source, 'external');
  assert.equal(template.template_schema_version, EXTERNAL_TEMPLATE_SCHEMA_VERSION);
  assert.equal(typeof template.validate, 'function');
  assert.equal(typeof template.compile, 'function');
  assert.equal(typeof template.getSchema, 'function');
  assert.equal(template.description, raw.description);

  const builtRaw = buildExternalTemplate(raw);
  assert.equal(builtRaw.name, 'release-readiness');
});

test('exports exact locked constants', () => {
  assert.equal(EXTERNAL_TEMPLATE_SCHEMA_VERSION, '1.0');
  assert.equal(MAX_EXTERNAL_FIELDS, 32);
  assert.equal(MAX_EXTERNAL_BLOCKS, 32);
  assert.equal(MAX_EXTERNAL_LIST_ITEMS, 20);
  assert.equal(MAX_EXTERNAL_TEMPLATE_STRING_CHARS, 20000);
  assert.equal(MAX_EXTERNAL_PLACEHOLDERS_PER_STRING, 64);
  assert.deepEqual(FORBIDDEN_KEYS, ['__proto__', 'constructor', 'prototype']);
  assert.equal(Object.isFrozen(FORBIDDEN_KEYS), true);
  assert.deepEqual(RESERVED_FIELD_NAMES, [
    '__proto__',
    'constructor',
    'prototype',
    'request_id',
    'source_bot',
    'source_agent',
    'goal_id',
    'item_id',
    'kind',
    'title',
    'summary',
    'detail_markdown',
    'urgency',
    'expires_at',
    'allow_input',
    'options',
    'images',
    'tables',
    'subject_id',
    'subject_revision',
  ]);
  assert.equal(Object.isFrozen(RESERVED_FIELD_NAMES), true);
});

test('top-level shape, version and identifiers are validated', () => {
  assert.equal(validate(null).ok, false);
  assert.equal(validate([]).ok, false);
  const notObject = validate('nope');
  assert.equal(notObject.code, 'INVALID_EXTERNAL_TEMPLATE');
  assert.equal(notObject.template, null);
  hasError(notObject, 'INVALID_TYPE', '$');

  const missingVersion = releaseReadinessDefinition();
  delete missingVersion.template_schema_version;
  hasError(validate(missingVersion), 'MISSING_FIELD', 'template_schema_version');

  const wrongVersion = releaseReadinessDefinition();
  wrongVersion.template_schema_version = '2.0';
  hasError(
    validate(wrongVersion),
    'UNSUPPORTED_TEMPLATE_SCHEMA_VERSION',
    'template_schema_version',
  );

  const wrongVersionType = releaseReadinessDefinition();
  wrongVersionType.template_schema_version = 1;
  hasError(
    validate(wrongVersionType),
    'UNSUPPORTED_TEMPLATE_SCHEMA_VERSION',
    'template_schema_version',
  );

  for (const key of ['template', 'version', 'description', 'title_template', 'summary_template', 'fields', 'blocks', 'minimal_example']) {
    const raw = releaseReadinessDefinition();
    delete raw[key];
    hasError(validate(raw), 'MISSING_FIELD', key);
  }

  const extra = releaseReadinessDefinition();
  extra['sk-live/SECRET_UNKNOWN@key'] = true;
  const extraResult = validate(extra);
  const entry = hasError(extraResult, 'UNKNOWN_FIELD', '$');
  assert.equal(JSON.stringify(entry).includes('SECRET_UNKNOWN'), false);
  assert.equal(JSON.stringify(extraResult).includes('SECRET_UNKNOWN'), false);

  for (const badName of ['Bad Name', 'has_underscore', '-leading', 'a'.repeat(65), '']) {
    const raw = releaseReadinessDefinition();
    raw.template = badName;
    const res = validate(raw);
    hasError(res, badName === '' ? 'INVALID_CONTENT' : 'INVALID_CONTENT', 'template');
    assert.equal(res.template, null);
  }

  for (const badVersion of ['-1', 'with space', 'a'.repeat(33), 'v1.0!']) {
    const raw = releaseReadinessDefinition();
    raw.version = badVersion;
    hasError(validate(raw), 'INVALID_CONTENT', 'version');
  }

  const badKind = releaseReadinessDefinition();
  badKind.kind = 'poll';
  hasError(validate(badKind), 'INVALID_CONTENT', 'kind');

  const badDescription = releaseReadinessDefinition();
  badDescription.description = 'line\nbreak';
  hasError(validate(badDescription), 'INVALID_CONTENT', 'description');

  const longDescription = releaseReadinessDefinition();
  longDescription.description = 'x'.repeat(201);
  hasError(validate(longDescription), 'INVALID_LENGTH', 'description');

  const wrongDescription = releaseReadinessDefinition();
  wrongDescription.description = 42;
  hasError(validate(wrongDescription), 'INVALID_TYPE', 'description');
});

test('field definitions enforce unique names, reserved names, types and bounds', () => {
  const fieldTemplate = (field) => {
    const raw = releaseReadinessDefinition();
    raw.fields = [field];
    raw.title_template = 'Title {{value}}';
    raw.summary_template = 'Summary {{value}}';
    raw.subject = {};
    raw.blocks = [{ type: 'summary', markdown: '{{value}}' }];
    raw.minimal_example = {
      request_id: 'req_field_test_001',
      source_bot: 'external-bot',
      value: 'ok',
    };
    return raw;
  };

  assert.equal(validate(fieldTemplate({ name: 'value', type: 'string' })).ok, true);
  assert.equal(
    validate(fieldTemplate({ name: 'value', type: 'string_list' })).ok,
    true,
  );

  for (const reserved of RESERVED_FIELD_NAMES) {
    const raw = releaseReadinessDefinition();
    raw.fields[0].name = reserved;
    const result = validate(raw);
    hasError(result, 'RESERVED_FIELD_NAME', 'fields[0].name');
  }

  const duplicate = releaseReadinessDefinition();
  duplicate.fields.push({ name: 'service', type: 'string' });
  hasError(validate(duplicate), 'DUPLICATE_FIELD', 'fields[4].name');

  const badFieldName = releaseReadinessDefinition();
  badFieldName.fields[0].name = 'Bad-Name';
  hasError(validate(badFieldName), 'INVALID_CONTENT', 'fields[0].name');

  const badType = releaseReadinessDefinition();
  badType.fields[0].type = 'object';
  hasError(validate(badType), 'INVALID_CONTENT', 'fields[0].type');

  const missingType = releaseReadinessDefinition();
  delete missingType.fields[0].type;
  hasError(validate(missingType), 'MISSING_FIELD', 'fields[0].type');

  const nonBoolRequired = releaseReadinessDefinition();
  nonBoolRequired.fields[0].required = 'yes';
  hasError(validate(nonBoolRequired), 'INVALID_TYPE', 'fields[0].required');

  const singleLineOnList = releaseReadinessDefinition();
  singleLineOnList.fields[3].single_line = true;
  hasError(validate(singleLineOnList), 'INVALID_CONTENT', 'fields[3].single_line');

  const stringMaxZero = releaseReadinessDefinition();
  stringMaxZero.fields[0].max_length = 0;
  hasError(validate(stringMaxZero), 'INVALID_LENGTH', 'fields[0].max_length');

  const stringMaxTooBig = releaseReadinessDefinition();
  stringMaxTooBig.fields[0].max_length = 20001;
  hasError(validate(stringMaxTooBig), 'INVALID_LENGTH', 'fields[0].max_length');

  const stringMaxFloat = releaseReadinessDefinition();
  stringMaxFloat.fields[0].max_length = 1.5;
  hasError(validate(stringMaxFloat), 'INVALID_TYPE', 'fields[0].max_length');

  const listMaxTooBig = releaseReadinessDefinition();
  listMaxTooBig.fields[3].max_length = 2001;
  hasError(validate(listMaxTooBig), 'INVALID_LENGTH', 'fields[3].max_length');

  const unknownFieldKey = releaseReadinessDefinition();
  unknownFieldKey.fields[0]['sk-live/SECRET_KEY'] = true;
  const unknownFieldResult = validate(unknownFieldKey);
  hasError(unknownFieldResult, 'UNKNOWN_FIELD', 'fields[0]');
  assert.equal(JSON.stringify(unknownFieldResult).includes('SECRET_KEY'), false);

  const placeholderInHint = releaseReadinessDefinition();
  placeholderInHint.fields[0].hint = 'See {{service}}';
  hasError(
    validate(placeholderInHint),
    'PLACEHOLDER_NOT_ALLOWED',
    'fields[0].hint',
  );

  const longHint = releaseReadinessDefinition();
  longHint.fields[0].hint = 'h'.repeat(301);
  hasError(validate(longHint), 'INVALID_LENGTH', 'fields[0].hint');

  const longFieldDescription = releaseReadinessDefinition();
  longFieldDescription.fields[0].description = 'd'.repeat(201);
  hasError(validate(longFieldDescription), 'INVALID_LENGTH', 'fields[0].description');

  const noFields = releaseReadinessDefinition();
  noFields.fields = [];
  hasError(validate(noFields), 'INVALID_LENGTH', 'fields');

  const tooManyFields = releaseReadinessDefinition();
  tooManyFields.fields = Array.from({ length: MAX_EXTERNAL_FIELDS + 1 }, (_, i) => ({
    name: `f_${i}`,
    type: 'string',
  }));
  hasError(validate(tooManyFields), 'INVALID_LENGTH', 'fields');

  const sparseFields = releaseReadinessDefinition();
  sparseFields.fields = new Array(2);
  sparseFields.fields[0] = { name: 'a', type: 'string' };
  hasError(validate(sparseFields), 'INVALID_TYPE', 'fields');

  const badFieldObject = releaseReadinessDefinition();
  badFieldObject.fields[0] = 'not-an-object';
  hasError(validate(badFieldObject), 'INVALID_TYPE', 'fields[0]');
});

test('forbidden keys anywhere are rejected before other checks and do not pollute prototypes', () => {
  const addForbidden = (target, key) => {
    Object.defineProperty(target, key, {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
  };
  const locations = [
    (raw) => raw,
    (raw) => raw.fields[0],
    (raw) => raw.subject,
    (raw) => raw.blocks[0],
    (raw) => raw.minimal_example,
  ];
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    for (const pick of locations) {
      const raw = releaseReadinessDefinition();
      const target = pick(raw);
      if (target === raw) {
        addForbidden(raw, key);
      } else {
        target[key] = key === '__proto__' ? undefined : { polluted: true };
        if (key === '__proto__') addForbidden(target, key);
        else addForbidden(target, key);
      }
      const result = validate(raw);
      hasError(result, 'FORBIDDEN_KEY');
      assert.equal(({}).polluted, undefined);
      assert.equal(Object.getOwnPropertyNames(Object.prototype).includes('polluted'), false);
    }
  }
});

test('placeholder grammar, counts and allowed leaves are enforced', () => {
  const rawStrayOpen = releaseReadinessDefinition();
  rawStrayOpen.title_template = 'Release {{service';
  hasError(validate(rawStrayOpen), 'INVALID_PLACEHOLDER_SYNTAX', 'title_template');

  const rawSpaces = releaseReadinessDefinition();
  rawSpaces.title_template = 'Release {{ service }}';
  hasError(validate(rawSpaces), 'INVALID_PLACEHOLDER_SYNTAX', 'title_template');

  const rawStrayClose = releaseReadinessDefinition();
  rawStrayClose.summary_template = 'Summary {{service}} }}';
  hasError(validate(rawStrayClose), 'INVALID_PLACEHOLDER_SYNTAX', 'summary_template');

  const rawBadName = releaseReadinessDefinition();
  rawBadName.summary_template = 'Summary {{not-valid}}';
  hasError(validate(rawBadName), 'INVALID_PLACEHOLDER_SYNTAX', 'summary_template');

  const unknown = releaseReadinessDefinition();
  unknown.blocks[0].markdown = '{{not_declared}}';
  hasError(validate(unknown), 'UNKNOWN_PLACEHOLDER', 'blocks[0].markdown');

  const singleBrace = releaseReadinessDefinition();
  singleBrace.title_template = 'Release {{service}} {v} }';
  singleBrace.blocks[0].markdown = 'Set {x} and {{service}}';
  assert.equal(validate(singleBrace).ok, true);

  const inWhen = releaseReadinessDefinition();
  inWhen.blocks[1].when_field = '{{risks}}';
  hasError(validate(inWhen), 'INVALID_WHEN_FIELD', 'blocks[1].when_field');

  const unknownWhen = releaseReadinessDefinition();
  unknownWhen.blocks[1].when_field = 'missing_field';
  hasError(validate(unknownWhen), 'INVALID_WHEN_FIELD', 'blocks[1].when_field');

  const inTone = releaseReadinessDefinition();
  inTone.blocks[1].tone = '{{service}}';
  hasError(validate(inTone), 'PLACEHOLDER_NOT_ALLOWED', 'blocks[1].tone');

  const inImgKey = releaseReadinessDefinition();
  inImgKey.blocks[1] = { type: 'image', img_key: 'img_{{service}}' };
  hasError(validate(inImgKey), 'PLACEHOLDER_NOT_ALLOWED', 'blocks[1].img_key');

  const inExpanded = releaseReadinessDefinition();
  inExpanded.blocks[1] = {
    type: 'collapsible',
    title: 'More',
    expanded: '{{service}}',
    markdown: 'Body',
  };
  hasError(validate(inExpanded), 'PLACEHOLDER_NOT_ALLOWED', 'blocks[1].expanded');

  const inOption = releaseReadinessDefinition();
  inOption.fields.push({
    name: 'approve_label',
    type: 'string',
  });
  inOption.options = [
    { id: 'yes', label: '{{service}}' },
    { id: 'no', label: 'No' },
  ];
  inOption.minimal_example.approve_label = 'yes';
  hasError(validate(inOption), 'PLACEHOLDER_NOT_ALLOWED', 'options[0].label');

  const maxLen = releaseReadinessDefinition();
  maxLen.title_template = 'x'.repeat(MAX_EXTERNAL_TEMPLATE_STRING_CHARS);
  assert.equal(validate(maxLen).ok, true);

  const tooLong = releaseReadinessDefinition();
  tooLong.title_template = 'x'.repeat(MAX_EXTERNAL_TEMPLATE_STRING_CHARS + 1);
  hasError(validate(tooLong), 'INVALID_LENGTH', 'title_template');

  const maxPlaceholders = releaseReadinessDefinition();
  maxPlaceholders.title_template = '{{service}}'.repeat(
    MAX_EXTERNAL_PLACEHOLDERS_PER_STRING,
  );
  assert.equal(validate(maxPlaceholders).ok, true);

  const tooManyPlaceholders = releaseReadinessDefinition();
  tooManyPlaceholders.title_template = '{{service}}'.repeat(
    MAX_EXTERNAL_PLACEHOLDERS_PER_STRING + 1,
  );
  hasError(validate(tooManyPlaceholders), 'INVALID_LENGTH', 'title_template');

  const subjectTooLong = releaseReadinessDefinition();
  subjectTooLong.subject.revision_template = '{{version}}'.repeat(65);
  hasError(validate(subjectTooLong), 'INVALID_LENGTH', 'subject.revision_template');

  const subjectUnknownKey = releaseReadinessDefinition();
  subjectUnknownKey.subject.extra = 'x';
  hasError(validate(subjectUnknownKey), 'UNKNOWN_FIELD', 'subject');
});

test('options align with protocol per kind and static keys', () => {
  const withOptions = (kind, options) => {
    const raw = releaseReadinessDefinition();
    if (kind === undefined) delete raw.kind;
    else raw.kind = kind;
    if (options === undefined) delete raw.options;
    else raw.options = options;
    return raw;
  };
  const opt = (id) => ({ id, label: `Label ${id}`, style: 'default' });

  assert.equal(validate(withOptions(undefined, undefined)).ok, true);
  assert.equal(validate(withOptions('approval', undefined)).ok, true);
  assert.equal(validate(withOptions('approval', [opt('a'), opt('b')])).ok, true);
  assert.equal(
    validate(withOptions('approval', [opt('a'), opt('b'), opt('c'), opt('d')])).ok,
    true,
  );
  for (const bad of [
    [opt('a')],
    [],
    [opt('a'), opt('b'), opt('c'), opt('d'), opt('e')],
  ]) {
    hasError(validate(withOptions('approval', bad)), 'INVALID_OPTION', 'options');
  }

  for (const kind of ['single_choice', 'action_trigger']) {
    hasError(validate(withOptions(kind, undefined)), 'INVALID_OPTION', 'options');
    hasError(validate(withOptions(kind, [])), 'INVALID_OPTION', 'options');
    assert.equal(validate(withOptions(kind, [opt('only')])).ok, true);
    assert.equal(
      validate(
        withOptions(
          kind,
          Array.from({ length: 10 }, (_, i) => opt(`o${i}`)),
        ),
      ).ok,
      true,
    );
    hasError(
      validate(
        withOptions(
          kind,
          Array.from({ length: 11 }, (_, i) => opt(`o${i}`)),
        ),
      ),
      'INVALID_OPTION',
      'options',
    );
  }

  const sparse = withOptions('approval', new Array(2));
  sparse.options[0] = opt('a');
  hasError(validate(sparse), 'INVALID_OPTION');

  const payload = withOptions('approval', [
    { id: 'a', label: 'A', payload: { run: true } },
    opt('b'),
  ]);
  hasError(validate(payload), 'INVALID_OPTION', 'options[0]');

  const unknownKey = withOptions('approval', [
    { id: 'a', label: 'A', 'sk-live/SECRET': 'x' },
    opt('b'),
  ]);
  const unknownResult = validate(unknownKey);
  hasError(unknownResult, 'INVALID_OPTION', 'options[0]');
  assert.equal(JSON.stringify(unknownResult).includes('SECRET'), false);

  const badStyle = withOptions('approval', [
    { id: 'a', label: 'A', style: 'glowing' },
    opt('b'),
  ]);
  hasError(validate(badStyle), 'INVALID_OPTION');

  const badLabel = withOptions('approval', [
    { id: 'a', label: '   ' },
    opt('b'),
  ]);
  hasError(validate(badLabel), 'INVALID_OPTION');

  const duplicateId = withOptions('approval', [
    { id: 'same', label: 'A' },
    { id: 'same', label: 'B' },
  ]);
  hasError(validate(duplicateId), 'INVALID_OPTION');

  const allowed = withOptions('approval', [
    {
      id: 'a',
      label: 'A',
      style: 'primary',
      description: 'Desc',
      button_label: 'Go',
    },
    opt('b'),
  ]);
  assert.equal(validate(allowed).ok, true);
});

test('declarative block templates validate type-specific fields and bounds', () => {
  const withBlocks = (blocks) => {
    const raw = releaseReadinessDefinition();
    raw.blocks = blocks;
    return raw;
  };

  assert.equal(validate(withBlocks([{ type: 'divider' }])).ok, true);
  assert.equal(
    validate(
      withBlocks([
        { type: 'summary', markdown: 'Summary {{service}}' },
        { type: 'callout', markdown: 'Callout' },
        { type: 'callout', tone: 'success', title: 'Good', markdown: 'Body' },
        {
          type: 'collapsible',
          title: 'More',
          expanded: true,
          markdown: 'Body {{service}}',
        },
        { type: 'image', img_key: 'img_123-abc', alt: 'Alt {{service}}' },
        { type: 'divider', when_field: 'risks' },
      ]),
    ).ok,
    true,
  );

  hasError(
    validate(withBlocks([{ type: 'actions', request: {} }])),
    'FORBIDDEN_BLOCK_TYPE',
    'blocks[0].type',
  );
  hasError(
    validate(withBlocks([{ type: 'table', table: {} }])),
    'UNKNOWN_BLOCK_TYPE',
    'blocks[0].type',
  );
  hasError(
    validate(withBlocks([{ type: 'custom', markdown: 'x' }])),
    'UNKNOWN_BLOCK_TYPE',
    'blocks[0].type',
  );
  hasError(
    validate(
      withBlocks([
        { type: 'collapsible', title: 'Title', markdown: 'Body', blocks: [] },
      ]),
    ),
    'UNKNOWN_FIELD',
    'blocks[0]',
  );
  hasError(
    validate(withBlocks([{ type: 'callout', tone: 'loud', markdown: 'Body' }])),
    'INVALID_CONTENT',
    'blocks[0].tone',
  );
  hasError(
    validate(
      withBlocks([
        { type: 'collapsible', title: 'Title', expanded: 'yes', markdown: 'Body' },
      ]),
    ),
    'INVALID_TYPE',
    'blocks[0].expanded',
  );
  for (const imgKey of ['not_img', 'img_', 'img_a..b', 'img_a/b', 'img_' + 'a'.repeat(253)]) {
    hasError(
      validate(withBlocks([{ type: 'image', img_key: imgKey }])),
      'INVALID_CONTENT',
      'blocks[0].img_key',
    );
  }
  assert.equal(
    validate(withBlocks([{ type: 'image', img_key: 'img_a' }])).ok,
    true,
  );
  hasError(
    validate(withBlocks([{ type: 'summary' }])),
    'MISSING_FIELD',
    'blocks[0].markdown',
  );
  hasError(
    validate(withBlocks([{ type: 'collapsible', markdown: 'Body' }])),
    'MISSING_FIELD',
    'blocks[0].title',
  );
  hasError(
    validate(withBlocks([{ type: 'image' }])),
    'MISSING_FIELD',
    'blocks[0].img_key',
  );
  hasError(validate(withBlocks([])), 'INVALID_LENGTH', 'blocks');
  hasError(
    validate(
      withBlocks(
        Array.from({ length: MAX_EXTERNAL_BLOCKS + 1 }, () => ({
          type: 'divider',
        })),
      ),
    ),
    'INVALID_LENGTH',
    'blocks',
  );
  hasError(
    validate(withBlocks('not-an-array')),
    'INVALID_TYPE',
    'blocks',
  );
  assert.equal(
    validate(
      withBlocks(
        Array.from({ length: MAX_EXTERNAL_BLOCKS }, () => ({ type: 'divider' })),
      ),
    ).ok,
    true,
  );
});

test('minimal_example is sanitized, forbidden-scanned and shape-checked', () => {
  const secret = 'sk-live/EXAMPLESECRET';
  const raw = releaseReadinessDefinition();
  raw.minimal_example.service = `lark-bridge ${secret}`;
  raw.minimal_example.release_summary = 'Bearer abcdef token=literal-secret https://example.com/docs#section';
  raw.minimal_example.url = 'token=literal-secret';
  raw.minimal_example.clean_url = 'https://example.com/docs#section';
  const result = validate(raw, { secrets: [secret] });
  assert.equal(result.ok, true, JSON.stringify(result));
  const example = result.definition.minimal_example;
  assert.equal(JSON.stringify(example).includes(secret), false);
  assert.equal(example.url, '[REDACTED]');
  assert.equal(example.clean_url, 'https://example.com/docs#section');
  assert.equal(example.release_summary.includes('https://example.com/docs#section'), true);
  assert.equal(example.release_summary.includes('abcdef'), false);
  assert.equal(example.release_summary.includes('literal-secret'), false);
  // Definition view is frozen deeply and not the same object as input.
  assert.equal(Object.isFrozen(example), true);
  assert.notEqual(example, raw.minimal_example);

  const forbidden = releaseReadinessDefinition();
  Object.defineProperty(forbidden.minimal_example, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  hasError(validate(forbidden), 'FORBIDDEN_KEY');

  for (const bad of [[], null, 'string', 42]) {
    const rawBad = releaseReadinessDefinition();
    rawBad.minimal_example = bad;
    hasError(validate(rawBad), 'INVALID_EXAMPLE', 'minimal_example');
  }

  const failingCompile = releaseReadinessDefinition();
  failingCompile.title_template = 'Literal with no fields';
  delete failingCompile.minimal_example.service;
  delete failingCompile.minimal_example.version;
  delete failingCompile.minimal_example.release_summary;
  const validated = validate(failingCompile);
  assert.equal(validated.ok, true, JSON.stringify(validated));
  assert.throws(
    () => buildExternalTemplate(validated.definition),
    (error) => {
      assert.equal(error.name, 'TemplateValidationError');
      assert.equal(error.result.code, 'INVALID_EXTERNAL_TEMPLATE');
      assert.equal(error.result.errors[0].field, 'minimal_example');
      assert.equal(error.result.errors[0].code, 'INVALID_EXAMPLE');
      assert.equal(
        error.result.errors[0].why,
        'minimal_example did not compile (MISSING_REQUIRED_EVIDENCE)',
      );
      assert.equal(
        error.result.errors[0].hint,
        'Fix minimal_example so it compiles against this template.',
      );
      return true;
    },
  );
});

test('definition sanitizer scrubs static declaration strings without leaking secrets', () => {
  const secret = 'sk-live/STATICDECL_SECRET';
  const raw = releaseReadinessDefinition();
  raw.description = `${secret} release ${secret.toUpperCase()} https://example.com/clean#ok`;
  raw.fields[0].description = `Service ${secret}`;
  raw.fields[0].hint = `Hint Bearer tok123 token=literal-secret`;
  raw.subject.id_template = `release:{{service}}@{{version}} ${secret}`;
  raw.blocks[0].markdown = `**{{service}}** ${secret} https://example.com/clean#ok`;
  raw.blocks[1].title = `Risks ${secret}`;
  raw.options = [
    { id: 'approve', label: `Approve ${secret}` },
    { id: 'reject', label: 'Reject https://example.com/ok#frag' },
  ];
  const result = validate(raw, { secrets: [secret] });
  assert.equal(result.ok, true, `unexpected ${JSON.stringify(result)}`);
  const serialized = JSON.stringify(result.definition);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes('tok123'), false);
  assert.equal(serialized.includes('literal-secret'), false);
  assert.equal(result.definition.description.includes('https://example.com/clean#ok'), true);
  assert.equal(JSON.stringify(result.definition).includes('[REDACTED]'), true);
});

test('validation does not mutate input or prototype and returns deterministic sorted errors', () => {
  const raw = releaseReadinessDefinition();
  raw.kind = 'invalid';
  raw.description = 'x'.repeat(250);
  delete raw.blocks;
  const before = JSON.stringify(raw);
  const first = validate(raw);
  const second = validate(raw);
  assert.equal(first.ok, false);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(raw), before);
  assert.equal(({}).polluted, undefined);
  const keys = first.errors.map(
    (entry) => `${entry.field}|${entry.code}|${entry.why}|${entry.hint}`,
  );
  const sorted = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(keys, sorted);
});


test('default max_length is 200 for string_list and 2000 for string in validated definitions', () => {
  const raw = releaseReadinessDefinition();
  delete raw.fields[0].max_length;
  delete raw.fields[3].max_length;
  const result = validate(raw);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.definition.fields[0].max_length, 2000);
  assert.equal(result.definition.fields[3].max_length, 200);
});

test('the four new block types compile from external templates (Slice 1)', () => {
  const withBlocks = (blocks) => {
    const raw = releaseReadinessDefinition();
    raw.blocks = blocks;
    return raw;
  };

  const compiled = buildExternalTemplate(
    withBlocks([
      {
        type: 'metric_row',
        when_field: 'risks',
        items: [
          { label: '服务数', value: '4' },
          { label: '风险数', value: '{{#risks}}'.length ? '2' : '0' },
        ],
      },
      {
        type: 'checklist',
        when_field: 'risks',
        items: [
          { id: 'c1', label: '冒烟', state: 'pass' },
          { id: 'c2', label: '泄漏', state: 'fail' },
          { id: 'c3', label: '依赖', state: 'warn' },
          { id: 'c4', label: '文档', state: 'pending' },
          { id: 'c5', label: '性能', state: 'pass' },
        ],
      },
      {
        type: 'diff_summary',
        files: 12,
        added: 340,
        deleted: 120,
        key_files: ['src/a.mjs'],
      },
      {
        type: 'review_bug_matrix',
        categories: [{ category: '内存泄漏', p0: 1, p1: 2, p2: 3 }],
        review_links: [
          { label: 'R1', url: 'https://github.com/a/b/pull/1#review-1' },
        ],
      },
    ]),
  );

  const compiledResult = compiled.compile({
    request_id: 'req_ext_new_001',
    source_bot: 'ext-bot',
    service: 'lark-bridge',
    version: 'v1.0',
    release_summary: 'Summary',
    risks: ['内存泄漏'],
  });
  assert.equal(compiledResult.ok, true, JSON.stringify(compiledResult.errors));
  const elements = renderBlocksToElements(compiledResult.blocks);
  const tags = elements.map((el) => el.tag);
  assert.ok(tags.includes('column_set'), 'metric_row renders a column_set');
  assert.ok(tags.includes('hr'), 'checklist renders separators');
  assert.ok(tags.includes('table'), 'matrix renders a native table');
  const table = elements.find((el) => el.tag === 'table');
  assert.equal(table.rows[0].total, 6);
  assert.equal(table.rows[1].category, '合计');
});

test('new external block types honor when_field gating', () => {
  const withBlocks = (blocks) => {
    const raw = releaseReadinessDefinition();
    raw.blocks = blocks;
    return raw;
  };
  const gatedTemplate = buildExternalTemplate(
    withBlocks([
      { type: 'metric_row', when_field: 'risks', items: [{ label: 'a', value: '1' }, { label: 'b', value: '2' }] },
    ]),
  );
  const inputWithoutRisks = {
    request_id: 'req_ext_gate_001',
    source_bot: 'ext-bot',
    service: 'lark-bridge',
    version: 'v1.0',
    release_summary: 'no risks',
  };
  const withoutRisks = gatedTemplate.compile(inputWithoutRisks);
  assert.equal(withoutRisks.ok, true, JSON.stringify(withoutRisks.errors));
  assert.deepEqual(
    withoutRisks.blocks.map((block) => block.type),
    ['actions'],
  );
  assert.deepEqual(
    withoutRisks.blocks.length,
    1,
  );

  const inputWithRisks = {
    ...inputWithoutRisks,
    risks: ['内存泄漏'],
  };
  const withRisks = gatedTemplate.compile(inputWithRisks);
  assert.equal(withRisks.ok, true, JSON.stringify(withRisks.errors));
  assert.deepEqual(
    withRisks.blocks.map((block) => block.type),
    ['metric_row', 'actions'],
  );
});

test('new external block types validate identically to the built-in IR', () => {
  const withBlocks = (blocks) => {
    const raw = releaseReadinessDefinition();
    raw.blocks = blocks;
    return raw;
  };
  // Definition validation enforces the external surface (unknown keys, block
  // type allow-list); every content bound lives in the built-in IR and is
  // enforced at compile time through the same validators.
  hasError(
    validate(withBlocks([{ type: 'metric_row', items: [{ label: 'a', value: '1' }], bogus: 1 }])),
    'UNKNOWN_FIELD',
    'blocks[0]',
  );
  hasError(
    validate(withBlocks([{ type: 'review_bug_matrix', categories: [], bogus: 1 }])),
    'UNKNOWN_FIELD',
    'blocks[0]',
  );
  hasError(
    validate(withBlocks([{ type: 'checklist', items: [{ id: 'c1', label: 'x', state: 'bogus' }], bogus: 1 }])),
    'UNKNOWN_FIELD',
    'blocks[0]',
  );
  // Bounds and content rules are enforced at compile time via validateBlocks:
  // the built-in IR rejects the same content the built-in path rejects. The
  // blocks are gated on `risks` so the template's minimal_example (which omits
  // risks) still compiles and buildExternalTemplate succeeds.
  const gatedBlocks = [
    { type: 'metric_row', when_field: 'risks', items: [{ label: 'a', value: '1' }] },
    { type: 'diff_summary', when_field: 'risks', files: -1, added: 0, deleted: 0 },
    { type: 'metric_row', when_field: 'risks', items: [{ label: 'a\0', value: '1' }] },
  ];
  assert.equal(
    validate(withBlocks(gatedBlocks)).ok,
    true,
    JSON.stringify(validate(withBlocks(gatedBlocks)).errors),
  );
  const boundsTemplate = buildExternalTemplate(withBlocks(gatedBlocks));
  const compileResult = boundsTemplate.compile({
    ...releaseReadinessDefinition().minimal_example,
    risks: ['triggers gated blocks'],
  });
  assert.equal(compileResult.ok, false);
  const boundError = compileResult.errors.find(
    (entry) => entry.code === 'INVALID_LENGTH' && entry.field === 'blocks[0].items',
  );
  assert.ok(boundError, JSON.stringify(compileResult.errors));
  const contentError = compileResult.errors.find(
    (entry) => entry.code === 'INVALID_CONTENT' && entry.field === 'blocks[1].files',
  );
  assert.ok(contentError, JSON.stringify(compileResult.errors));
  const labelError = compileResult.errors.find(
    (entry) =>
      entry.code === 'INVALID_CONTENT' && entry.field === 'blocks[2].items[0].label',
  );
  assert.ok(labelError, JSON.stringify(compileResult.errors));
});

test('actions stays forbidden and unknown types stay unknown for external templates', () => {
  const withBlocks = (blocks) => {
    const raw = releaseReadinessDefinition();
    raw.blocks = blocks;
    return raw;
  };
  hasError(
    validate(withBlocks([{ type: 'actions', request: {} }])),
    'FORBIDDEN_BLOCK_TYPE',
    'blocks[0].type',
  );
  hasError(
    validate(withBlocks([{ type: 'bogus_block', markdown: 'x' }])),
    'UNKNOWN_BLOCK_TYPE',
    'blocks[0].type',
  );
});

test('external markdown fields are normalized before validation', () => {
  const withBlocks = (blocks) => {
    const raw = releaseReadinessDefinition();
    raw.blocks = blocks;
    return raw;
  };
  // The declaration-level string bound still applies to the template source
  // (a 20001-char declared string fails definition validation).
  const huge = 'x'.repeat(20_001);
  assert.equal(
    validate(withBlocks([{ type: 'summary', markdown: `intro\n\n${huge}\n\noutro` }])).ok,
    false,
  );
  // A short declaration whose RENDERED value exceeds the block budget folds
  // at compile time before validateBlocks sees it (REQ-CU-015): the summary
  // field declares the maximum 20000-char bound, the rendered block (with
  // the surrounding literals) is 20011 chars and folds whole.
  const longSummary = {
    name: 'release_summary',
    type: 'string',
    required: true,
    single_line: false,
    max_length: 20_000,
    description: '',
    hint: 'Long summary.',
  };
  const raw = releaseReadinessDefinition();
  raw.summary_template = 'S';
  raw.fields[2] = longSummary;
  // The rendered block (value + trailing literal) exceeds the 20000-char
  // block budget, so the normalizer folds the whole block at compile time
  // before validateBlocks enforces MAX_BLOCK_MARKDOWN.
  raw.blocks = [{ type: 'summary', markdown: 'intro\n\n{{release_summary}} trailing' }];
  const template = buildExternalTemplate(raw);
  const compiled = template.compile({
    request_id: 'req_ext_fold_001',
    source_bot: 'ext-bot',
    service: 'lark-bridge',
    version: 'v1.0',
    release_summary: 'r'.repeat(20_000),
  });
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  const markdown = compiled.blocks.find((block) => block.type === 'summary').markdown;
  assert.equal(markdown.includes('<!-- folded:'), true);
  assert.equal(markdown.length <= 20_000, true);
});

// ── Codex Round 1 regression tests (moved from the frozen-scope test file) ──

test('P1-5: external-template 20,004-char summary emits real collapsible_panel', () => {
  const raw = {
    template_schema_version: '1.0',
    template: 't',
    version: '1.0',
    description: 'x',
    kind: 'approval',
    title_template: 'T',
    summary_template: 'S',
    fields: [
      { name: 'body', type: 'string', required: true, single_line: false, max_length: 20_000, hint: 'x' },
    ],
    subject: {},
    blocks: [{ type: 'summary', markdown: 'PRE {{body}} trailing' }],
    minimal_example: { request_id: 'x', source_bot: 'b', body: 'd' },
  };
  const t = buildExternalTemplate(raw);
  const out = t.compile({ request_id: 'r', source_bot: 'b', body: 'Z'.repeat(20_000) });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  const cardStr = JSON.stringify(out.card);
  assert.equal(cardStr.includes('<!-- folded:'), false, 'zero literal placeholder');
  assert.equal(cardStr.includes('collapsible_panel'), true, 'real panel emitted');
  assert.equal(cardStr.includes('Z'.repeat(1000)), true, 'content preserved');
});

test('P2-7: external-template metric_row supports {{placeholder}} interpolation', () => {
  const raw = {
    template_schema_version: '1.0',
    template: 't',
    version: '1.0',
    description: 'x',
    kind: 'approval',
    title_template: 'T',
    summary_template: 'S',
    fields: [
      { name: 'label1', type: 'string', required: true, max_length: 100, hint: 'x' },
      { name: 'val1', type: 'string', required: true, max_length: 100, hint: 'x' },
    ],
    subject: {},
    blocks: [
      {
        type: 'metric_row',
        items: [
          { label: '{{label1}}', value: '{{val1}}' },
          { label: 'Fixed', value: '42' },
        ],
      },
    ],
    minimal_example: { request_id: 'x', source_bot: 'b', label1: 'L', val1: 'V' },
  };
  const t = buildExternalTemplate(raw);
  const out = t.compile({ request_id: 'r', source_bot: 'b', label1: 'MyLabel', val1: '99' });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  const block = out.blocks.find((b) => b.type === 'metric_row');
  assert.ok(block, 'metric_row block emitted');
  assert.equal(block.items[0].label, 'MyLabel', 'placeholder interpolated');
  assert.equal(block.items[0].value, '99', 'placeholder interpolated');
});

// ── Codex Round 2 regression tests ──

function panelStr(panel) {
  return JSON.stringify(panel);
}

test('R2-P1-2: two oversized external blocks produce distinct panels with zero content loss', () => {
  const raw = {
    template_schema_version: '1.0',
    template: 't',
    version: '1.0',
    description: 'x',
    kind: 'approval',
    title_template: 'T',
    summary_template: 'S',
    fields: [
      { name: 'a', type: 'string', required: true, max_length: 20_000 },
      { name: 'b', type: 'string', required: true, max_length: 20_000 },
    ],
    subject: {},
    blocks: [
      { type: 'summary', markdown: 'PA {{a}}' },
      { type: 'summary', markdown: 'PB {{b}}' },
    ],
    minimal_example: { request_id: 'x', source_bot: 'b', a: 'd', b: 'd' },
  };
  const t = buildExternalTemplate(raw);
  const out = t.compile({ request_id: 'r', source_bot: 'b', a: 'A'.repeat(20_000), b: 'B'.repeat(20_000) });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  const cardStr = JSON.stringify(out.card);
  const panels = out.card.body.elements.filter((el) => el.tag === 'collapsible_panel');
  assert.equal(panels.length, 2, 'two panels expected');
  assert.equal(panelStr(panels[0]).includes('PA ' + 'A'.repeat(100)), true, 'panel 0 holds block A');
  assert.equal(panelStr(panels[1]).includes('PB ' + 'B'.repeat(100)), true, 'panel 1 holds block B');
  assert.equal(panelStr(panels[1]).includes('PA ' + 'A'.repeat(100)), false, 'no duplicate A');
  assert.equal(cardStr.includes('<!-- folded:'), false, 'zero literal placeholders');
});

// ── Codex Round 3 regression tests ──

test('R3-P1-3: two 13,800-char external summaries compile to a card that fits the budget', () => {
  const raw = {
    template_schema_version: '1.0',
    template: 't',
    version: '1.0',
    description: 'x',
    kind: 'approval',
    title_template: 'T',
    summary_template: 'S',
    fields: [
      { name: 'a', type: 'string', required: true, max_length: 13_800 },
      { name: 'b', type: 'string', required: true, max_length: 13_800 },
    ],
    subject: {},
    blocks: [
      { type: 'summary', markdown: 'PA {{a}}' },
      { type: 'summary', markdown: 'PB {{b}}' },
    ],
    minimal_example: { request_id: 'x', source_bot: 'b', a: 'd', b: 'd' },
  };
  const t = buildExternalTemplate(raw);
  const out = t.compile({ request_id: 'r', source_bot: 'b', a: 'A'.repeat(13_800), b: 'B'.repeat(13_800) });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.equal(
    fitsCardBudget(out.card, FEISHU_CARD_V2_PROFILE),
    true,
    'compiled card with real header fits the budget (header-aware measurement)',
  );
});

test('R3-P2-2: runtime javascript: review_link is non-blocking — compile ok + warning', () => {
  const raw = {
    template_schema_version: '1.0',
    template: 't',
    version: '1.0',
    description: 'x',
    kind: 'approval',
    title_template: 'T',
    summary_template: 'S',
    fields: [{ name: 'u', type: 'string', required: true, max_length: 200 }],
    subject: {},
    blocks: [
      {
        type: 'review_bug_matrix',
        categories: [{ category: 'x', p0: 0, p1: 0, p2: 0 }],
        review_links: [{ label: 'Link', url: '{{u}}' }],
      },
    ],
    minimal_example: { request_id: 'x', source_bot: 'b', u: 'https://example.com/a' },
  };
  const t = buildExternalTemplate(raw);
  const out = t.compile({ request_id: 'r', source_bot: 'b', u: 'javascript:alert(1)' });
  assert.equal(out.ok, true, 'non-blocking Strategy B: compilation succeeds');
  assert.ok(
    Array.isArray(out.warnings) &&
      out.warnings.some((w) => w.code === 'UNSAFE_REVIEW_LINK_REJECTED'),
    'warning propagated with the successful compile',
  );
  const elementsStr = JSON.stringify(out.elements);
  assert.equal(elementsStr.includes('javascript:'), false, 'unsafe URL scrubbed');
  assert.ok(elementsStr.includes('Link'), 'label preserved');
});
