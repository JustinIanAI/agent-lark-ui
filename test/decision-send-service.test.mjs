import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import {
  ACK_LEASE_ID_MAX_CHARS,
  ACK_MESSAGE_ID_MAX_CHARS,
  LAYOUT_HINTS,
  MAX_ALLOWED_APPROVERS,
  buildCompileFailureEnvelope,
  buildSanitizedCompileFailureEnvelope,
  buildUnknownTemplateEnvelope,
  executeLiveDecisionSend,
  isValidAckLeaseId,
  isValidAckMessageId,
  parseAllowedApprovers,
  sanitizeReactionOutcome,
  validateAckPair,
  validateAllowedApproversList,
} from '../src/decision-send-service.mjs';

test('decision-send-service: approver allowlist validation shares bounds and deduplication', () => {
  assert.deepEqual(parseAllowedApprovers('ou_abcdef1, ou_123456, ou_abcdef1'), {
    ok: true,
    value: ['ou_abcdef1', 'ou_123456'],
  });
  assert.equal(parseAllowedApprovers('ou_abcdef1,,ou_123456').ok, false);
  assert.equal(parseAllowedApprovers('bad_id').ok, false);

  const tooMany = Array.from({ length: MAX_ALLOWED_APPROVERS + 1 }, (_, i) => `ou_user_${String(i).padStart(4, '0')}`);
  assert.equal(parseAllowedApprovers(tooMany.join(',')).ok, false);
  assert.equal(validateAllowedApproversList(tooMany).ok, false);
  assert.equal(validateAllowedApproversList([]).ok, false);
  assert.equal(validateAllowedApproversList('not-an-array').ok, false);
  assert.deepEqual(validateAllowedApproversList(undefined), { ok: true, value: null });
  assert.deepEqual(validateAllowedApproversList([' ou_abcdef1 ', 'ou_abcdef1']), {
    ok: true,
    value: ['ou_abcdef1'],
  });
});

test('decision-send-service: ACK message/lease ID validators enforce lengths and control chars', () => {
  assert.equal(isValidAckMessageId('om_12345'), true);
  assert.equal(isValidAckMessageId(''), false);
  assert.equal(isValidAckMessageId('   '), false);
  assert.equal(isValidAckMessageId('om_bad\nline'), false);
  assert.equal(isValidAckMessageId('a'.repeat(ACK_MESSAGE_ID_MAX_CHARS + 1)), false);

  assert.equal(isValidAckLeaseId('lease-1'), true);
  assert.equal(isValidAckLeaseId(''), false);
  assert.equal(isValidAckLeaseId('lease\x00bad'), false);
  assert.equal(isValidAckLeaseId('l'.repeat(ACK_LEASE_ID_MAX_CHARS + 1)), false);

  assert.deepEqual(validateAckPair({ ackMessageId: undefined, ackLeaseId: 'lease-1' }), {
    ok: false,
    field: 'ack_lease_id',
    why: 'is allowed only together with ack_message_id',
  });
  assert.deepEqual(validateAckPair({ ackMessageId: 'om_1', dryRun: true }), {
    ok: false,
    field: 'ack_message_id',
    why: 'is not allowed with dry_run: true',
  });
  assert.deepEqual(validateAckPair({ ackMessageId: 'om_1', ackLeaseId: 'lease_1', dryRun: false }), {
    ok: true,
    ackMessageId: 'om_1',
    ackLeaseId: 'lease_1',
  });
});

test('decision-send-service: LAYOUT_HINTS and compile failure envelopes sanitize secrets', () => {
  assert.deepEqual(LAYOUT_HINTS, ['compact', 'executive', 'detailed']);

  const secret = 'cli_super_secret_token_999';
  const compiled = buildCompileFailureEnvelope({
    template: `tpl_${secret}`,
    error: new Error(`boom ${secret}\nsecond line`),
    secrets: [secret],
    sanitizePayload: true,
  });
  assert.equal(compiled.ok, false);
  assert.equal(compiled.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(JSON.stringify(compiled).includes(secret), false);

  const bounded = buildSanitizedCompileFailureEnvelope({
    template: 'pr-review',
    secrets: [secret],
    code: 'SANITIZED_BOUNDS_ERROR',
    why: `leaked ${secret}`,
    sanitizePayload: true,
  });
  assert.equal(bounded.errors[0].code, 'SANITIZED_BOUNDS_ERROR');
  assert.equal(JSON.stringify(bounded).includes(secret), false);

  const unknown = buildUnknownTemplateEnvelope({
    template: `missing_${secret}`,
    secrets: [secret],
    available: ['pr-review'],
  });
  assert.equal(unknown.code, 'UNKNOWN_TEMPLATE');
  assert.equal(JSON.stringify(unknown).includes(secret), false);
});

test('decision-send-service: sanitizeReactionOutcome normalizes and scrubs secrets', () => {
  assert.deepEqual(sanitizeReactionOutcome(null), { ok: false, removed: 0, added: 0, errors: [] });
  const secret = 'app_secret_xyz_12345';
  const cleaned = sanitizeReactionOutcome(
    {
      ok: false,
      removed: 1,
      added: Number.NaN,
      errors: [{ step: 'add', error: `failed with ${secret}` }, `raw ${secret}`],
    },
    { secrets: [secret] },
  );
  assert.equal(cleaned.ok, false);
  assert.equal(cleaned.removed, 1);
  assert.equal(cleaned.added, 0);
  assert.equal(JSON.stringify(cleaned).includes(secret), false);
});

test('decision-send-service: executeLiveDecisionSend handles failure, suppression, and delivered stages', async () => {
  const baseRequest = { request_id: 'req_1', kind: 'decision', title: 'Test' };

  // Stage 2: delivery failure skips ACK
  const failed = await executeLiveDecisionSend({
    channel: {
      async sendDecisionCard() {
        return { ok: false, persisted: false, request_id: 'req_1', error: { code: 'FEISHU_ERR', message: 'boom' } };
      },
    },
    request: baseRequest,
    chatId: 'oc_123',
    storePath: '/tmp/store.json',
    ackMessageId: 'om_1',
  });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.ack, { ok: false, skipped: true, reason: 'send_failed' });

  // Stage 3 + 4: feed suppression merges compiled warnings and skips ACK
  const suppressed = await executeLiveDecisionSend({
    channel: {
      async sendDecisionCard() {
        return {
          ok: true,
          request_id: 'req_1',
          warnings: [{ code: 'FEED_SUPPRESSED', reason: 'cooldown', suppressed_count: 1, next_allowed_at: null }],
        };
      },
    },
    request: baseRequest,
    chatId: 'oc_123',
    storePath: '/tmp/store.json',
    compiledWarnings: [{ code: 'LOW_SIGNAL_SUMMARY', message: 'short' }],
    ackMessageId: 'om_1',
  });
  assert.equal(suppressed.ok, true);
  assert.equal(suppressed.suppressed, true);
  assert.equal(suppressed.feedWarning.code, 'FEED_SUPPRESSED');
  assert.deepEqual(suppressed.ack, { ok: false, skipped: true, reason: 'feed_suppressed' });
  assert.equal(suppressed.warnings.length, 2);
  assert.equal(suppressed.warnings[0].code, 'LOW_SIGNAL_SUMMARY');

  // Stage 5: delivered card merges warnings
  const delivered = await executeLiveDecisionSend({
    channel: {
      async sendDecisionCard() {
        return {
          ok: true,
          request_id: 'req_1',
          message_id: 'om_delivered',
          warnings: [{ code: 'TRANSPORT_NOTE', message: 'ok' }],
        };
      },
    },
    request: baseRequest,
    chatId: 'oc_123',
    storePath: '/tmp/store.json',
    compiledWarnings: [{ code: 'COMPILED_NOTE', message: 'warn' }],
  });
  assert.equal(delivered.ok, true);
  assert.equal(delivered.suppressed, false);
  assert.equal(delivered.result.message_id, 'om_delivered');
  assert.deepEqual(
    delivered.warnings.map((w) => w.code),
    ['COMPILED_NOTE', 'TRANSPORT_NOTE'],
  );
});

test('decision-send-cli: contains zero inline loadSdk or createFeishuClient calls', () => {
  const cliSource = fs.readFileSync(new URL('../src/decision-send-cli.mjs', import.meta.url), 'utf8');
  const modesSource = fs.readFileSync(new URL('../src/decision-send-modes.mjs', import.meta.url), 'utf8');
  assert.equal(cliSource.includes('loadSdk'), false);
  assert.equal(cliSource.includes('createFeishuClient'), false);
  assert.equal(modesSource.includes('loadSdk'), false);
  assert.equal(modesSource.includes('createFeishuClient'), false);
  assert.equal(modesSource.includes('./channels/feishu-runtime.mjs'), true);
});
