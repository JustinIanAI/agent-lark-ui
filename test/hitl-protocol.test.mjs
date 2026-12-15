import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_APPROVAL_OPTIONS,
  HITL_PROTOCOL,
  LEGACY_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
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

test('approval defaults to two buttons and remark input enabled', () => {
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
  assert.equal(request.allow_input, true);
  assert.equal(request.urgency, 'normal');
  assert.equal(request.detail_markdown, null);
  assert.equal(request.goal_id, null);
  assert.equal(request.item_id, null);
  assert.equal(request.expires_at, null);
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
    assert.equal(
      validateDecisionRequest({ ...base, kind, options: [{ id: 'a', label: '方案 A' }] }).ok,
      true,
    );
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

  const badStyle = validateDecisionRequest(
    approval({ options: [{ id: 'go', label: 'Go', style: 'glow' }] }),
  );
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
    (error) => {
      assert.equal(error.name, 'HitlProtocolError');
      assert.ok(Array.isArray(error.errors));
      assert.ok(error.errors.some((entry) => entry.path === '$.kind'));
      return true;
    },
  );
});

test('buildActionValue emits agent_hitl_v1 by default', () => {
  const request = normalizeDecisionRequest(
    approval({ item_id: 17, goal_id: 'goal_1' }),
  );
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
  assert.equal(parseActionValue({ ...value, choice_id: '' }), null);
  assert.equal(parseActionValue(null), null);
});
