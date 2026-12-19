import test from 'node:test';
import assert from 'node:assert/strict';

import {
  validateDecisionRequest,
  normalizeDecisionRequest,
  HitlProtocolError,
} from '../src/hitl-protocol.mjs';
import { renderDecisionCard } from '../src/hitl-card.mjs';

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

test('S2: omitted allowed_approvers keeps validation byte-identical (backward compatible)', () => {
  const result = validateDecisionRequest(approval());
  assert.equal(result.ok, true);
  assert.equal('allowed_approvers' in result.request, false);
  assert.equal(result.request.allowed_approvers, undefined);
  // Existing fixtures stay identical.
  assert.deepEqual(result.request.options, [
    { id: 'approve', label: '✅ 批准', style: 'primary' },
    { id: 'reject', label: '❌ 拒绝', style: 'danger' },
  ]);
});

test('S2: explicit empty allowed_approvers is rejected fail-closed as INVALID_REQUEST', () => {
  const result = validateDecisionRequest(approval({ allowed_approvers: [] }));
  assert.equal(result.ok, false);
  const entry = result.errors.find((e) => e.path === '$.allowed_approvers');
  assert.ok(entry, 'errors must point at $.allowed_approvers');
  assert.equal(entry.code, 'INVALID_REQUEST');
  assert.match(entry.message, /must not be empty/);
});

test('S2: non-array allowed_approvers is INVALID_TYPE', () => {
  const result = validateDecisionRequest(approval({ allowed_approvers: 'ou_a' }));
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].code, 'INVALID_TYPE');
  assert.equal(result.errors[0].path, '$.allowed_approvers');
});

test('S2: sparse allowed_approvers array is a density error', () => {
  const result = validateDecisionRequest(approval({ allowed_approvers: ['ou_aaaa11', , 'ou_bbbb22'] }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'SPARSE_ARRAY'));
});

test('S2: invalid allowed_approvers item is INVALID_CONTENT at $.allowed_approvers[i]', () => {
  for (const bad of ['not_an_open_id', 'ou_short', 'ou_' + 'x'.repeat(65), 'ou_aaa\x00aaa']) {
    const result = validateDecisionRequest(approval({ allowed_approvers: [bad] }));
    assert.equal(result.ok, false, `${bad} must be rejected`);
    const entry = result.errors.find((e) => e.path === '$.allowed_approvers[0]');
    assert.ok(entry, `errors must point at $.allowed_approvers[0] for ${bad}`);
    assert.equal(entry.code, 'INVALID_CONTENT');
  }
});

test('S2: allowed_approvers count over 32 is a length error', () => {
  const ids = Array.from({ length: 33 }, (_, i) => `ou_${String(i).padStart(4, '0')}aa`);
  const result = validateDecisionRequest(approval({ allowed_approvers: ids }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'INVALID_LENGTH' && e.path === '$.allowed_approvers'));
});

test('S2: allowed_approvers is trimmed and deduplicated preserving first-seen order', () => {
  const result = validateDecisionRequest(
    approval({
      allowed_approvers: ['  ou_aaaa11  ', 'ou_bbbb22', 'ou_aaaa11', 'ou_cccc33'],
    }),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.request.allowed_approvers, [
    'ou_aaaa11',
    'ou_bbbb22',
    'ou_cccc33',
  ]);
});

test('S2: assertValidDecisionRequest throws HitlProtocolError on empty allowlist', () => {
  assert.throws(
    () => normalizeDecisionRequest(approval({ allowed_approvers: [] })),
    (error) => error instanceof HitlProtocolError,
  );
});

test('S2: renderDecisionCard renders the fixed indicator and leaks no raw open_id', () => {
  const card = renderDecisionCard(
    normalizeDecisionRequest(approval({ allowed_approvers: ['ou_xxxxyyyy'] })),
  );
  const json = JSON.stringify(card);
  assert.ok(json.includes('🔒 限指定审批人操作'), `indicator missing in: ${json}`);
  assert.ok(!json.includes('ou_xxxxyyyy'), 'raw open_id leaked into card JSON');
  assert.ok(!/ou_[A-Za-z0-9_-]{6,64}/.test(json), 'any raw ou_ id leaked');
});

test('S2: renderDecisionCard without allowed_approvers renders no indicator', () => {
  const card = renderDecisionCard(normalizeDecisionRequest(approval()));
  const json = JSON.stringify(card);
  assert.ok(!json.includes('限指定审批人操作'));
});
