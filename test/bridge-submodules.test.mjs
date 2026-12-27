import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildBatchPayload, createInboxDispatcher } from '../src/bridge/dispatch.mjs';
import {
  createBridgeRedactors,
  dedupeKeysForEvent,
  evaluateInboundGate,
  normalizeSweepListItem,
  parseRecallEvent,
} from '../src/bridge/gating.mjs';
import { createInboundInbox } from '../src/inbound-inbox.mjs';

function makeSilentLogger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
}

function makeConfig(overrides = {}) {
  return {
    appId: 'cli_test',
    appSecret: 'secret-token-value',
    webhookUrl: 'https://agent.example.com/hooks/secret-hook',
    webhookDisplay: 'https://agent.example.com/...',
    webhookFormat: 'generic',
    webhookTimeoutMs: 5_000,
    allowedOpenIds: ['ou_allowed'],
    allowedChatIds: [],
    groupRequireMention: true,
    inboundCoalesceMs: 0,
    inboundAckTimeoutMs: 60_000,
    ...overrides,
  };
}

test('evaluateInboundGate enforces sender type, message_id, allowlists, mention, and inboundDisabled', () => {
  const logger = makeSilentLogger();
  const baseEvent = {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_allowed' } },
    message: { message_id: 'om_1', chat_id: 'oc_1', chat_type: 'p2p', content: '{"text":"hi"}' },
  };

  assert.deepEqual(
    evaluateInboundGate({
      data: { ...baseEvent, sender: { sender_type: 'app', sender_id: { open_id: 'ou_allowed' } } },
      config: makeConfig(),
      logger,
    }),
    { ok: false, result: { status: 'ignored_non_user' } },
  );

  assert.deepEqual(
    evaluateInboundGate({
      data: { ...baseEvent, message: { chat_id: 'oc_1' } },
      config: makeConfig(),
      logger,
    }),
    { ok: false, result: { status: 'ignored_missing_message' } },
  );

  assert.deepEqual(
    evaluateInboundGate({
      data: baseEvent,
      config: makeConfig({ allowedOpenIds: [] }),
      logger,
    }),
    { ok: false, result: { status: 'rejected_no_allowlist', senderOpenId: 'ou_allowed' } },
  );

  assert.deepEqual(
    evaluateInboundGate({
      data: baseEvent,
      config: makeConfig({ allowedOpenIds: ['ou_other'] }),
      logger,
    }),
    { ok: false, result: { status: 'rejected_not_allowlisted', senderOpenId: 'ou_allowed' } },
  );

  assert.deepEqual(
    evaluateInboundGate({
      data: baseEvent,
      config: makeConfig({ allowedChatIds: ['oc_other'] }),
      logger,
    }),
    { ok: false, result: { status: 'rejected_chat_not_allowlisted' } },
  );

  assert.deepEqual(
    evaluateInboundGate({
      data: {
        ...baseEvent,
        message: { ...baseEvent.message, chat_type: 'group', mentions: [] },
      },
      config: makeConfig({ groupRequireMention: true }),
      logger,
    }),
    { ok: false, result: { status: 'ignored_no_mention' } },
  );

  assert.deepEqual(
    evaluateInboundGate({
      data: baseEvent,
      config: makeConfig(),
      logger,
      inboundDisabled: true,
    }),
    { ok: false, result: { status: 'skipped_inbound_disabled', messageId: 'om_1' } },
  );

  const accepted = evaluateInboundGate({ data: baseEvent, config: makeConfig(), logger });
  assert.equal(accepted.ok, true);
  if (accepted.ok) {
    assert.equal(accepted.senderOpenId, 'ou_allowed');
    assert.equal(accepted.message.message_id, 'om_1');
  }
});

test('parseRecallEvent, dedupeKeysForEvent, and normalizeSweepListItem parse inputs deterministically', () => {
  assert.deepEqual(parseRecallEvent({ message_id: 'bad\u0000id' }, 1000), {
    ok: false,
    reason: 'invalid_message_id',
  });
  assert.deepEqual(
    parseRecallEvent(
      { message_id: 'om_9', recall_type: 'message_owner', recall_time: '1700000000', chat_id: 'oc_1' },
      1000,
    ),
    {
      ok: true,
      messageId: 'om_9',
      recallType: 'message_owner',
      at: 1_700_000_000,
      chatId: 'oc_1',
    },
  );
  assert.deepEqual(dedupeKeysForEvent({ event_id: 'ev_1', message: { message_id: 'om_1' } }), [
    'event:ev_1',
    'message:om_1',
  ]);
  const normalized = normalizeSweepListItem(
    { message_id: 'om_2', sender: { sender_type: 'user', id: 'ou_1' }, body: { content: '{"text":"ok"}' } },
    { chatId: 'oc_2', chatType: 'p2p' },
  );
  assert.equal(normalized.event_id, 'sweep:om_2');
  assert.equal(normalized.sender.sender_id.open_id, 'ou_1');
  assert.equal(normalized.message.chat_id, 'oc_2');
});

test('buildBatchPayload orders records by (received_at, message_id) and formats enrichment failure notes', () => {
  const payload = buildBatchPayload([
    {
      message_id: 'om_b',
      chat_id: 'oc_1',
      chat_type: 'p2p',
      sender_open_id: 'ou_allowed',
      message_type: 'text',
      text: 'second',
      received_at: 2_000,
      root_id: '',
      parent_id: '',
      enrichment: 'failed',
      enrichment_error: 'download timed out',
    },
    {
      message_id: 'om_a',
      chat_id: 'oc_1',
      chat_type: 'p2p',
      sender_open_id: 'ou_allowed',
      message_type: 'text',
      text: 'first',
      received_at: 1_000,
      root_id: '',
      parent_id: '',
      enrichment: 'done',
    },
  ]);
  assert.equal(payload.message_id, 'om_a');
  assert.equal(payload.text, 'first');
  assert.equal(payload.messages.length, 2);
  assert.equal(payload.messages[1].text, 'second\n[enrichment failed: download timed out]');
});

test('createInboxDispatcher dispatches claimed batches and handles recalls without a WebSocket client', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-dispatch-unit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const nowValue = 1_700_000_000_000;
  const inbox = createInboundInbox({
    dir,
    now: () => nowValue,
    scrubber: (text) => text,
    coalesceMs: 0,
  });

  const posted = [];
  const config = makeConfig({ inboundCoalesceMs: 0 });
  const { redactError } = createBridgeRedactors(config);
  const dispatcher = createInboxDispatcher({
    config,
    logger: makeSilentLogger(),
    inbox,
    fetchImpl: async (url, init) => {
      posted.push({ url, body: JSON.parse(String(init.body)), headers: init.headers });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    nowMs: () => nowValue,
    startEnrichment: async (record) => {
      inbox.claimEnrichment(record.message_id, { at: nowValue });
      return inbox.completeEnrichment(record.message_id, { text: record.text, attachments: [], at: nowValue });
    },
    redactError,
  });

  const rec = inbox.enqueue({
    message_id: 'om_dispatch_1',
    chat_id: 'oc_unit',
    chat_type: 'p2p',
    sender_open_id: 'ou_allowed',
    message_type: 'text',
    text: 'hello dispatcher',
    root_id: '',
    parent_id: '',
    raw_content: '{"text":"hello dispatcher"}',
    mentions: [],
  });
  dispatcher.schedule(rec);
  await dispatcher.flush();

  assert.equal(posted.length, 1);
  assert.equal(posted[0].body.message_id, 'om_dispatch_1');
  assert.equal(inbox.recordFor('om_dispatch_1').state, 'dispatched');

  const recallResult = await dispatcher.handleRecallEvent({
    message_id: 'om_dispatch_1',
    chat_id: 'oc_unit',
    recall_type: 'message_owner',
    recall_time: nowValue + 100,
  });
  assert.equal(recallResult.status, 'recalled');
  assert.equal(recallResult.recalled_after_dispatch, true);
  dispatcher.stop();
});
