import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_APPROVAL_OPTIONS,
  HITL_PROTOCOL,
  LEGACY_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  REQUEST_ID_RE,
  SUPPORTED_PROTOCOLS,
  assertValidDecisionRequest,
  buildActionValue,
  normalizeDecisionRequest,
  parseActionValue,
  validateDecisionRequest,
} from '../src/hitl-protocol.mjs';

function approval(overrides = {}) {
  return {
    request_id: 'req_approval_1',
    source_bot: 'router',
    kind: 'approval',
    title: '是否合并 feat/hitl-card-protocol',
    summary: '工程轨道已完成，等待人工 Gate 批准。',
    ...overrides,
  };
}

test('protocol constants: agent_hitl_v1 primary with orca_hitl_v1 legacy alias', () => {
  assert.equal(PROTOCOL_VERSION, 'agent_hitl_v1');
  assert.equal(HITL_PROTOCOL, 'agent_hitl_v1');
  assert.equal(LEGACY_PROTOCOL_VERSION, 'orca_hitl_v1');
  assert.equal(SUPPORTED_PROTOCOLS.has('agent_hitl_v1'), true);
  assert.equal(SUPPORTED_PROTOCOLS.has('orca_hitl_v1'), true);
  assert.equal(SUPPORTED_PROTOCOLS.has('legacy_v0'), false);
});

test('approval defaults to two buttons and allow_input=false (plain mobile buttons)', () => {
  const result = validateDecisionRequest(approval());
  assert.equal(result.ok, true);
  const request = result.request;
  assert.deepEqual(
    request.options.map((option) => option.id),
    ['approve', 'reject'],
  );
  assert.deepEqual(
    request.options.map((option) => option.label),
    DEFAULT_APPROVAL_OPTIONS.map((option) => option.label),
  );
  assert.equal(request.allow_input, false);
  assert.equal(request.urgency, 'normal');
  assert.equal(request.detail_markdown, null);
  assert.equal(request.goal_id, null);
  assert.equal(request.item_id, null);
  assert.equal(request.expires_at, null);
});

test('approval honors explicit allow_input=true for the desktop remark form', () => {
  const result = validateDecisionRequest(approval({ allow_input: true }));
  assert.equal(result.ok, true);
  assert.equal(result.request.allow_input, true);
});

test('approval keeps a provided third option and explicit allow_input=false', () => {
  const result = validateDecisionRequest(
    approval({
      allow_input: false,
      options: [
        { id: 'approve', label: '✅ 批准', style: 'primary' },
        { id: 'reject', label: '❌ 拒绝', style: 'danger' },
        { id: 'revise', label: '✏️ 需修改', style: 'default', payload: { mode: 'edit' } },
      ],
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.request.options.length, 3);
  assert.deepEqual(result.request.options[2].payload, { mode: 'edit' });
  assert.equal(result.request.allow_input, false);
});

test('validateDecisionRequest rejects malformed and unknown fields', () => {
  assert.equal(validateDecisionRequest(approval({ request_id: '' })).ok, false);
  assert.equal(validateDecisionRequest(approval({ source_bot: '  ' })).ok, false);
  assert.equal(validateDecisionRequest(approval({ kind: 'vote' })).ok, false);
  assert.equal(validateDecisionRequest(approval({ title: '' })).ok, false);
  assert.equal(validateDecisionRequest(approval({ summary: '   ' })).ok, false);
  assert.equal(validateDecisionRequest(approval({ urgency: 'urgent' })).ok, false);
  assert.equal(validateDecisionRequest(approval({ expires_at: 'tomorrow' })).ok, false);
  assert.equal(validateDecisionRequest(approval({ extra: true })).ok, false);
  assert.equal(validateDecisionRequest(null).ok, false);
});

test('single_choice and action_trigger require a non-empty options array', () => {
  const base = {
    request_id: 'req_choice_1',
    source_bot: 'reporter',
    title: '选择发布方案',
    summary: '请选择本周发布方案。',
  };
  for (const kind of ['single_choice', 'action_trigger']) {
    assert.equal(validateDecisionRequest({ ...base, kind }).ok, false);
    assert.equal(validateDecisionRequest({ ...base, kind, options: [] }).ok, false);
    assert.equal(validateDecisionRequest({ ...base, kind, options: [{ id: 'a', label: '方案 A' }] }).ok, true);
  }
});

test('option ids must be unique and styles restricted', () => {
  const result = validateDecisionRequest(
    approval({
      options: [
        { id: 'same', label: 'A', style: 'primary' },
        { id: 'same', label: 'B' },
      ],
    }),
  );
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === 'DUPLICATE_OPTION_ID'));

  const badStyle = validateDecisionRequest(approval({ options: [{ id: 'go', label: 'Go', style: 'glow' }] }));
  assert.equal(badStyle.ok, false);
  assert.ok(badStyle.errors.some((entry) => entry.code === 'INVALID_OPTION_STYLE'));
});

test('normalizeDecisionRequest never mutates its input', () => {
  const input = approval();
  const snapshot = JSON.stringify(input);
  const request = normalizeDecisionRequest(input);
  assert.equal(JSON.stringify(input), snapshot);
  assert.equal(request.request_id, 'req_approval_1');
  assert.equal(request.options.length, 2);
});

test('assertValidDecisionRequest throws HitlProtocolError with paths', () => {
  assert.throws(
    () => assertValidDecisionRequest(approval({ kind: 'vote' })),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.equal(error.name, 'HitlProtocolError');
        assert.ok(Array.isArray(error.errors));
        assert.ok(error.errors.some((entry) => entry.path === '$.kind'));
        return true;
      }
    ),
  );
});

test('buildActionValue emits agent_hitl_v1 by default', () => {
  const request = normalizeDecisionRequest(approval({ item_id: 17, goal_id: 'goal_1' }));
  assert.deepEqual(buildActionValue(request, 'approve'), {
    protocol: 'agent_hitl_v1',
    request_id: 'req_approval_1',
    choice_id: 'approve',
    source_bot: 'router',
    item_id: 17,
    goal_id: 'goal_1',
  });

  const bare = normalizeDecisionRequest(approval());
  assert.deepEqual(buildActionValue(bare, 'reject'), {
    protocol: 'agent_hitl_v1',
    request_id: 'req_approval_1',
    choice_id: 'reject',
    source_bot: 'router',
  });
});

test('parseActionValue accepts both agent_hitl_v1 and legacy orca_hitl_v1', () => {
  const value = {
    protocol: 'agent_hitl_v1',
    request_id: 'req_1',
    choice_id: 'approve',
    source_bot: 'router',
    item_id: 17,
  };
  assert.deepEqual(parseActionValue(value), {
    protocol: 'agent_hitl_v1',
    request_id: 'req_1',
    choice_id: 'approve',
    source_bot: 'router',
    item_id: 17,
    goal_id: null,
  });
  assert.deepEqual(parseActionValue({ ...value, protocol: 'orca_hitl_v1' }), {
    protocol: 'orca_hitl_v1',
    request_id: 'req_1',
    choice_id: 'approve',
    source_bot: 'router',
    item_id: 17,
    goal_id: null,
  });
  assert.equal(parseActionValue({ ...value, protocol: 'other' }), null);
  assert.equal(parseActionValue({ ...value, request_id: '' }), null);
  assert.equal(parseActionValue({ ...value, request_id: '__proto__' }), null);
  assert.equal(parseActionValue({ ...value, request_id: ' req_1' }), null);
  assert.equal(parseActionValue({ ...value, request_id: 'req 1' }), null);
  assert.equal(parseActionValue({ ...value, request_id: 'a'.repeat(129) }), null);
  assert.equal(REQUEST_ID_RE.test('req_1'), true);
  assert.equal(REQUEST_ID_RE.test('__proto__'), false);
  assert.equal(parseActionValue({ ...value, choice_id: '' }), null);
  assert.equal(parseActionValue(null), null);
});

test('parseActionValue parses select_static form payloads for agent_hitl_v1 and orca_hitl_v1', () => {
  const formValue = {
    protocol: 'agent_hitl_v1',
    request_id: 'req_form_1',
    source_bot: 'router',
    kind: 'single_choice',
    select_field: 'selected_choice',
    item_id: 42,
    goal_id: 'goal_form',
    subject_revision: '  rev-2  ',
  };
  assert.deepEqual(parseActionValue(formValue), {
    protocol: 'agent_hitl_v1',
    request_id: 'req_form_1',
    source_bot: 'router',
    item_id: 42,
    goal_id: 'goal_form',
    select_field: 'selected_choice',
    kind: 'single_choice',
    subject_revision: 'rev-2',
  });
  assert.deepEqual(parseActionValue({ ...formValue, protocol: 'orca_hitl_v1' }), {
    protocol: 'orca_hitl_v1',
    request_id: 'req_form_1',
    source_bot: 'router',
    item_id: 42,
    goal_id: 'goal_form',
    select_field: 'selected_choice',
    kind: 'single_choice',
    subject_revision: 'rev-2',
  });

  const minimalForm = parseActionValue({
    protocol: 'orca_hitl_v1',
    request_id: 'req_form_min',
    source_bot: 'reporter',
    select_field: '  custom_select  ',
    subject_revision: '   ',
  });
  assert.deepEqual(minimalForm, {
    protocol: 'orca_hitl_v1',
    request_id: 'req_form_min',
    source_bot: 'reporter',
    item_id: null,
    goal_id: null,
    select_field: 'custom_select',
  });
  assert.equal('choice_id' in minimalForm, false);
  assert.equal('kind' in minimalForm, false);
  assert.equal('subject_revision' in minimalForm, false);

  // Reject payloads missing both choice_id and select_field, or with invalid values.
  assert.equal(
    parseActionValue({
      protocol: 'agent_hitl_v1',
      request_id: 'req_missing',
      source_bot: 'router',
    }),
    null,
  );
  assert.equal(parseActionValue({ ...formValue, select_field: '' }), null);
  assert.equal(parseActionValue({ ...formValue, select_field: '   ' }), null);
  assert.equal(parseActionValue({ ...formValue, select_field: null }), null);
  assert.equal(parseActionValue({ ...formValue, select_field: 123 }), null);
  assert.equal(parseActionValue({ ...formValue, choice_id: '' }), null);
  assert.equal(parseActionValue({ ...formValue, choice_id: '   ' }), null);
  assert.equal(parseActionValue({ ...formValue, choice_id: null }), null);
  assert.equal(parseActionValue({ ...formValue, protocol: 'unknown_v1' }), null);
  assert.equal(parseActionValue({ ...formValue, request_id: '__proto__' }), null);
});

test('protocol accepts optional option description and button_label fields', () => {
  const result = validateDecisionRequest(
    approval({
      allow_input: false,
      options: [
        {
          id: 'opt_a',
          label: '⭐ 方案 1：合入 #223 并停在中期 Gate 发 v1.2.2',
          style: 'primary',
          description: '第一行说明\n第二行说明',
          button_label: '选 ①',
        },
        { id: 'opt_b', label: '方案 2' },
      ],
    }),
  );
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.request.options[0].description, '第一行说明\n第二行说明');
  assert.equal(result.request.options[0].button_label, '选 ①');
  assert.equal('description' in result.request.options[1], false);
  assert.equal('button_label' in result.request.options[1], false);

  const normalized = normalizeDecisionRequest(
    approval({
      options: [
        { id: 'a', label: 'A', description: '详情' },
        { id: 'b', label: 'B', button_label: '选 B' },
      ],
    }),
  );
  assert.equal(normalized.options[0].description, '详情');
  assert.equal(normalized.options[1].button_label, '选 B');
});

test('protocol rejects invalid option description and button_label values', () => {
  const withOption = (patch) =>
    approval({
      options: [
        { id: 'a', label: 'A', ...patch },
        { id: 'b', label: 'B' },
      ],
    });

  for (const patch of [
    { description: 123 },
    { description: null },
    { description: {} },
    { description: ['line'] },
    { button_label: 42 },
    { button_label: null },
    { button_label: ['x'] },
  ]) {
    const result = validateDecisionRequest(withOption(patch));
    assert.equal(result.ok, false, JSON.stringify(patch));
    assert.ok(
      result.errors.some((entry) => entry.code === 'INVALID_TYPE'),
      JSON.stringify(result.errors),
    );
  }

  for (const patch of [
    { description: '' },
    { description: '   ' },
    { description: '\n\t' },
    { description: ' 详情 ' },
    { button_label: '' },
    { button_label: '  ' },
    { button_label: ' 选 A ' },
  ]) {
    const result = validateDecisionRequest(withOption(patch));
    assert.equal(result.ok, false, JSON.stringify(patch));
    assert.ok(
      result.errors.some((entry) => entry.code === 'INVALID_CONTENT'),
      JSON.stringify(result.errors),
    );
  }

  const longDescription = validateDecisionRequest(withOption({ description: 'a'.repeat(1001) }));
  assert.equal(longDescription.ok, false);
  assert.ok(longDescription.errors.some((entry) => entry.code === 'INVALID_LENGTH'));
  assert.equal(validateDecisionRequest(withOption({ description: 'a'.repeat(1000) })).ok, true);

  const longButtonLabel = validateDecisionRequest(withOption({ button_label: 'a'.repeat(33) }));
  assert.equal(longButtonLabel.ok, false);
  assert.ok(longButtonLabel.errors.some((entry) => entry.code === 'INVALID_LENGTH'));
  assert.equal(validateDecisionRequest(withOption({ button_label: 'a'.repeat(32) })).ok, true);

  const unknown = validateDecisionRequest(withOption({ description: 'ok', extra: true }));
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((entry) => entry.code === 'UNKNOWN_FIELD' && entry.path === '$.options[0].extra'));
});

test('DecisionRequest images are validated, normalized and default to []', () => {
  const bare = normalizeDecisionRequest(approval());
  assert.deepEqual(bare.images, []);

  const withImages = normalizeDecisionRequest(
    approval({
      images: [{ img_key: 'img_v2_shot_1' }, { img_key: 'img_v2_shot_2', alt: 'Release dashboard' }],
    }),
  );
  assert.deepEqual(withImages.images, [
    { img_key: 'img_v2_shot_1' },
    { img_key: 'img_v2_shot_2', alt: 'Release dashboard' },
  ]);
  assert.deepEqual(normalizeDecisionRequest(approval({ images: [] })).images, []);
});

test('DecisionRequest images fail closed on bad keys, unknown fields and limits', () => {
  const make = (images) => validateDecisionRequest(approval({ images }));

  const notArray = make('img_v2_shot');
  assert.equal(notArray.ok, false);
  assert.ok(notArray.errors.some((entry) => entry.path === '$.images'));

  const tooMany = make(Array.from({ length: 6 }, (_, index) => ({ img_key: `img_${index}` })));
  assert.equal(tooMany.ok, false);
  assert.ok(tooMany.errors.some((entry) => entry.code === 'INVALID_LENGTH' && entry.path === '$.images'));
  assert.equal(make(Array.from({ length: 5 }, (_, index) => ({ img_key: `img_${index}` }))).ok, true);

  for (const badKey of [
    '',
    'img_',
    'pic_123',
    'img_v2_/etc/passwd',
    'img_v2_..',
    'img v2',
    'img_' + 'a'.repeat(256),
    42,
  ]) {
    const result = make([{ img_key: badKey }]);
    assert.equal(result.ok, false, `img_key=${JSON.stringify(badKey)}`);
  }

  const missingKey = make([{}]);
  assert.equal(missingKey.ok, false);
  assert.ok(missingKey.errors.some((entry) => entry.path === '$.images[0].img_key'));

  const unknownField = make([{ img_key: 'img_ok', caption: 'nope' }]);
  assert.equal(unknownField.ok, false);
  assert.ok(
    unknownField.errors.some((entry) => entry.code === 'UNKNOWN_FIELD' && entry.path === '$.images[0].caption'),
  );

  assert.equal(make([{ img_key: 'img_ok', alt: '' }]).ok, false);
  assert.equal(make([{ img_key: 'img_ok', alt: 'a'.repeat(201) }]).ok, false);
  assert.equal(make([{ img_key: 'img_ok', alt: 'bad\u0007alt' }]).ok, false);
  assert.equal(make([null]).ok, false);
});

test('image alt is trimmed before validation and storage', () => {
  const request = normalizeDecisionRequest(approval({ images: [{ img_key: 'img_ok', alt: '  Chart  ' }] }));
  assert.equal(request.images[0].alt, 'Chart');

  const padded199 = `  ${'a'.repeat(199)}  `;
  const padded = normalizeDecisionRequest(approval({ images: [{ img_key: 'img_ok', alt: padded199 }] }));
  assert.equal(padded.images[0].alt, 'a'.repeat(199));
  assert.equal(padded.images[0].alt.length, 199);

  // The 200-character limit applies to the trimmed value.
  const atLimit = normalizeDecisionRequest(
    approval({ images: [{ img_key: 'img_ok', alt: `  ${'a'.repeat(200)}  ` }] }),
  );
  assert.equal(atLimit.images[0].alt.length, 200);

  const overLimit = validateDecisionRequest(
    approval({ images: [{ img_key: 'img_ok', alt: `  ${'a'.repeat(201)}  ` }] }),
  );
  assert.equal(overLimit.ok, false);
  assert.ok(overLimit.errors.some((entry) => entry.code === 'INVALID_LENGTH' && entry.path === '$.images[0].alt'));

  const whitespaceOnly = validateDecisionRequest(approval({ images: [{ img_key: 'img_ok', alt: '   ' }] }));
  assert.equal(whitespaceOnly.ok, false);
  assert.ok(
    whitespaceOnly.errors.some((entry) => entry.code === 'INVALID_CONTENT' && entry.path === '$.images[0].alt'),
  );
});

function tableSpec(overrides = {}) {
  return {
    title: '本周指标',
    columns: [
      { name: 'service', display_name: '服务' },
      { name: 'status', display_name: '状态', data_type: 'options' },
    ],
    rows: [
      {
        service: 'api',
        status: { text: '正常', color: 'green' },
      },
    ],
    ...overrides,
  };
}

test('DecisionRequest tables default to [] and normalize up to three TableSpecs', () => {
  assert.deepEqual(normalizeDecisionRequest(approval()).tables, []);
  assert.deepEqual(normalizeDecisionRequest(approval({ tables: [] })).tables, []);

  const request = normalizeDecisionRequest(
    approval({
      tables: [tableSpec(), tableSpec({ title: undefined, mode: 'kv_cards' }), tableSpec({ title: '第三张表' })],
    }),
  );
  assert.equal(request.tables.length, 3);
  assert.equal(request.tables[0].page_size, 10);
  assert.equal(request.tables[0].row_height, 'auto');
  assert.equal('row_max_height' in request.tables[0], false);
  assert.equal(request.tables[0].mode, 'auto');
  assert.deepEqual(request.tables[0].rows[0].status, [{ text: '正常', color: 'green' }]);
  assert.equal(request.tables[1].mode, 'kv_cards');
  assert.equal('title' in request.tables[1], false);
  assert.equal(request.tables[2].title, '第三张表');
});

test('DecisionRequest tables fail closed on bad shapes and remap error paths', () => {
  const notArray = validateDecisionRequest(approval({ tables: 'nope' }));
  assert.equal(notArray.ok, false);
  assert.ok(notArray.errors.some((entry) => entry.code === 'INVALID_TYPE' && entry.path === '$.tables'));

  const tooMany = validateDecisionRequest(approval({ tables: [tableSpec(), tableSpec(), tableSpec(), tableSpec()] }));
  assert.equal(tooMany.ok, false);
  assert.ok(tooMany.errors.some((entry) => entry.code === 'INVALID_LENGTH' && entry.path === '$.tables'));

  const badTable = validateDecisionRequest(
    approval({
      tables: [
        tableSpec({
          columns: [{ name: '', display_name: '服务' }],
          mode: 'grid',
        }),
      ],
    }),
  );
  assert.equal(badTable.ok, false);
  const paths = badTable.errors.map((entry) => entry.path);
  assert.ok(paths.includes('$.tables[0].mode'));
  assert.ok(paths.includes('$.tables[0].columns[0].name'));

  const unknownTable = validateDecisionRequest(approval({ tables: [tableSpec({ extra: true })] }));
  assert.equal(unknownTable.ok, false);
  assert.ok(unknownTable.errors.some((entry) => entry.code === 'UNKNOWN_FIELD' && entry.path === '$.tables[0].extra'));

  // An empty rows array is valid for a TableSpec; a malformed row must throw.
  assert.equal(validateDecisionRequest(approval({ tables: [tableSpec({ rows: [] })] })).ok, true);
  assert.throws(
    () => assertValidDecisionRequest(approval({ tables: [tableSpec({ rows: [{ service: 'api' }] })] })),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.equal(error.name, 'HitlProtocolError');
        assert.ok(
          error.errors.some((entry) => entry.code === 'MISSING_FIELD' && entry.path === '$.tables[0].rows[0].status'),
        );
        return true;
      }
    ),
  );
});
