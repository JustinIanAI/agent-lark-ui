import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CHANNEL_INTERFACE_VERSION,
  CHANNEL_OPTIONAL_METHODS,
  CHANNEL_REQUIRED_METHODS,
  CHANNEL_SLOTS,
  ChannelAdapterError,
  assertChannelAdapter,
  createChannelRegistry,
  createFeishuChannel,
  defineChannelAdapter,
  listChannelSlots,
} from '../src/channels/index.mjs';
import { sendDecisionRequest, updateDecisionExecution, updateDecisionLifecycle } from '../src/decision-delivery.mjs';
import { HitlProtocolError } from '../src/hitl-protocol.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';

function makeDefinition(id = 'demo') {
  return {
    id,
    capabilities: {
      channel: id,
      display_name: 'Demo Channel',
      interface_version: CHANNEL_INTERFACE_VERSION,
      card_schema: '2.0',
      protocols: ['demo_v1'],
      features: {
        send_card: true,
        patch_card: true,
        reply: true,
        reactions: true,
        decision_cards: false,
        images: false,
        tables: false,
        forms: false,
      },
    },
    async sendCard() {},
    async patchCard() {},
    async reply() {},
    async addReaction() {},
    async removeReaction() {},
    async completeReaction() {},
  };
}

function makeFakeFeishuClient() {
  const calls = {
    create: [],
    patch: [],
    reply: [],
    delete: [],
    reactionCreate: [],
    reactionDelete: [],
  };
  const client = {
    im: {
      message: {
        async create(args) {
          calls.create.push(args);
          return {
            code: 0,
            data: { message_id: `om_create_${calls.create.length}` },
          };
        },
        async patch(args) {
          calls.patch.push(args);
          return { code: 0, data: { message_id: args.path.message_id } };
        },
        async reply(args) {
          calls.reply.push(args);
          return {
            code: 0,
            data: { message_id: `om_reply_${calls.reply.length}` },
          };
        },
        async delete(args) {
          calls.delete.push(args);
          return { code: 0, data: {} };
        },
      },
      messageReaction: {
        async create(args) {
          calls.reactionCreate.push(args);
          return { code: 0, data: { reaction_id: 'reaction_1' } };
        },
        async delete(args) {
          calls.reactionDelete.push(args);
          return { code: 0, data: {} };
        },
      },
    },
  };
  return { client, calls };
}

test('channel contract validates capabilities, freezes descriptors and reserves future slots', () => {
  assert.equal(CHANNEL_INTERFACE_VERSION, '1.0');
  assert.deepEqual(CHANNEL_REQUIRED_METHODS, [
    'sendCard',
    'patchCard',
    'reply',
    'addReaction',
    'removeReaction',
    'completeReaction',
  ]);
  assert.deepEqual(CHANNEL_OPTIONAL_METHODS, [
    'sendDecisionCard',
    'recallMessage',
    'validateChatId',
    'validateApproverId',
  ]);
  assert.equal(Object.isFrozen(CHANNEL_SLOTS), true);
  assert.equal(CHANNEL_SLOTS.feishu.implemented, true);
  assert.equal(CHANNEL_SLOTS.wecom.implemented, false);
  assert.equal(CHANNEL_SLOTS.dingtalk.implemented, false);
  const slots = listChannelSlots();
  assert.deepEqual(
    slots.map((slot) => slot.id),
    ['feishu', 'wecom', 'dingtalk'],
  );
  /** @type {any} */ (slots[0]).id = 'tampered';
  assert.equal(CHANNEL_SLOTS.feishu.id, 'feishu');

  const defined = defineChannelAdapter(makeDefinition('demo'));
  assert.equal(Object.isFrozen(defined), true);
  assert.equal(Object.isFrozen(defined.capabilities), true);
  assert.equal(Object.isFrozen(defined.capabilities.features), true);
  assert.equal(Object.isFrozen(defined.capabilities.protocols), true);
  assert.equal(assertChannelAdapter(defined), defined);

  const definedWithValidators = defineChannelAdapter({
    ...makeDefinition('custom-id'),
    validateChatId: (chatId) => typeof chatId === 'string' && chatId.startsWith('wc_'),
    validateApproverId: (approverId) => typeof approverId === 'string' && approverId.startsWith('wm_'),
  });
  assert.equal(Object.isFrozen(definedWithValidators.validateChatId), true);
  assert.equal(Object.isFrozen(definedWithValidators.validateApproverId), true);
  assert.equal(definedWithValidators.validateChatId('wc_room_1'), true);
  assert.equal(definedWithValidators.validateChatId('oc_room_1'), false);
  assert.equal(definedWithValidators.validateApproverId('wm_user_1'), true);
  assert.equal(definedWithValidators.validateApproverId('ou_user_1'), false);

  assert.throws(
    () => defineChannelAdapter({ ...makeDefinition('bad-chat-val'), validateChatId: 'not-a-fn' }),
    ChannelAdapterError,
  );
  assert.throws(
    () => defineChannelAdapter({ ...makeDefinition('bad-approver-val'), validateApproverId: 123 }),
    ChannelAdapterError,
  );

  assert.throws(() => defineChannelAdapter(null), ChannelAdapterError);
  assert.throws(
    () => defineChannelAdapter({ ...makeDefinition(), compile: undefined, sendCard: undefined }),
    ChannelAdapterError,
  );
  assert.throws(
    () =>
      defineChannelAdapter({
        ...makeDefinition(),
        capabilities: {
          ...makeDefinition().capabilities,
          channel: 'other',
        },
      }),
    ChannelAdapterError,
  );
  assert.throws(
    () =>
      defineChannelAdapter({
        ...makeDefinition(),
        capabilities: {
          ...makeDefinition().capabilities,
          features: {
            ...makeDefinition().capabilities.features,
            reply: 'yes',
          },
        },
      }),
    ChannelAdapterError,
  );
});

test('channel registry isolates adapters and lists deterministic capabilities', () => {
  const registry = createChannelRegistry();
  const raw = makeDefinition('demo');
  const registered = registry.register(raw);
  assert.equal(Object.isFrozen(registered), true);
  assert.equal(registry.has('demo'), true);
  assert.equal(registry.get('demo'), registered);
  assert.equal(registry.get('missing'), null);
  assert.deepEqual(registry.list(), ['demo']);
  assert.equal(registry.capabilities('demo').channel, 'demo');
  assert.equal(registry.capabilities('missing'), null);

  registry.register(makeDefinition('alpha'));
  assert.deepEqual(registry.list(), ['alpha', 'demo']);
  assert.throws(() => registry.register(makeDefinition('demo')), ChannelAdapterError);
  assert.throws(() => registry.register({ id: 'bad' }), ChannelAdapterError);
});

test('createFeishuChannel wraps send, patch, reply and reaction capabilities', async () => {
  const { client, calls } = makeFakeFeishuClient();
  const channel = createFeishuChannel({
    client,
    secrets: ['s3cr3t-value'],
  });
  assert.equal(channel.id, 'feishu');
  assert.equal(channel.capabilities.channel, 'feishu');
  assert.equal(channel.capabilities.display_name, 'Feishu/Lark');
  assert.equal(channel.capabilities.interface_version, '1.0');
  assert.equal(channel.capabilities.card_schema, '2.0');
  assert.deepEqual(channel.capabilities.protocols, ['agent_hitl_v1', 'orca_hitl_v1']);
  assert.equal(channel.capabilities.features.send_card, true);
  assert.equal(channel.capabilities.features.patch_card, true);
  assert.equal(channel.capabilities.features.reply, true);
  assert.equal(channel.capabilities.features.reactions, true);
  assert.equal(channel.capabilities.features.decision_cards, true);
  assert.equal(channel.capabilities.features.images, true);
  assert.equal(channel.capabilities.features.tables, true);
  assert.equal(channel.capabilities.features.forms, true);
  assert.equal(Object.isFrozen(channel), true);
  assert.equal(Object.isFrozen(channel.capabilities), true);
  assert.equal(assertChannelAdapter(channel), channel);

  const card = { schema: '2.0', body: { elements: [] } };
  const sent = await channel.sendCard({ chatId: 'oc_test_chat', card });
  assert.deepEqual(sent, {
    ok: true,
    channel: 'feishu',
    message_id: 'om_create_1',
  });
  assert.deepEqual(calls.create[0], {
    params: { receive_id_type: 'chat_id' },
    data: {
      receive_id: 'oc_test_chat',
      msg_type: 'interactive',
      content: JSON.stringify(card),
    },
  });

  const patched = await channel.patchCard({
    messageId: 'om_create_1',
    card,
  });
  assert.deepEqual(patched, {
    ok: true,
    channel: 'feishu',
    message_id: 'om_create_1',
  });
  assert.deepEqual(calls.patch[0], {
    path: { message_id: 'om_create_1' },
    data: { content: JSON.stringify(card) },
  });

  const replied = await channel.reply({
    target: { type: 'chat', id: 'oc_test_chat' },
    text: 'hello',
  });
  assert.equal(replied.ok, true);
  assert.equal(replied.chunks, 1);
  assert.equal(calls.create[1].data.receive_id, 'oc_test_chat');
  assert.equal(calls.create[1].data.msg_type, 'text');
  assert.equal(calls.create[1].data.content, JSON.stringify({ text: 'hello' }));

  const repliedMessage = await channel.reply({
    target: { type: 'message', id: 'om_parent' },
    text: 'thread reply',
  });
  assert.equal(repliedMessage.ok, true);
  assert.equal(calls.reply[0].path.message_id, 'om_parent');

  const added = await channel.addReaction('om_create_1', 'OnIt');
  assert.equal(added.code, 0);
  assert.deepEqual(calls.reactionCreate[0], {
    path: { message_id: 'om_create_1' },
    data: { reaction_type: { emoji_type: 'OnIt' } },
  });

  const removed = await channel.removeReaction('om_create_1', 'reaction_1');
  assert.equal(removed.code, 0);
  assert.deepEqual(calls.reactionDelete[0], {
    path: { message_id: 'om_create_1', reaction_id: 'reaction_1' },
  });

  const completed = await channel.completeReaction({
    messageId: 'om_create_1',
    workingEmoji: '',
    doneEmoji: 'DONE',
  });
  assert.equal(completed.ok, true);
  assert.equal(completed.added, 1);
  assert.equal(calls.reactionCreate[1].data.reaction_type.emoji_type, 'DONE');

  assert.equal(channel.capabilities.features.recall, true);
  assert.equal(channel.validateChatId('oc_test_chat'), true);
  assert.equal(channel.validateChatId('wc_other_chat'), false);
  assert.equal(channel.validateApproverId('ou_abcdef1'), true);
  assert.equal(channel.validateApproverId('wm_user_1'), false);
  assert.equal(channel.validateApproverId('ou_abcdef1\n'), false);
  const recalled = await channel.recallMessage({ messageId: 'om_create_1' });
  assert.deepEqual(recalled, { ok: true, message_id: 'om_create_1' });
  assert.deepEqual(calls.delete[0], { path: { message_id: 'om_create_1' } });
});

test('createFeishuChannel fails closed and scrubs secrets from errors', async () => {
  assert.throws(() => createFeishuChannel(), ChannelAdapterError);
  const { client, calls } = makeFakeFeishuClient();
  const channel = createFeishuChannel({ client });
  await assert.rejects(() => channel.sendCard({ chatId: '', card: {} }), ChannelAdapterError);
  await assert.rejects(() => channel.patchCard({ messageId: '', card: {} }), ChannelAdapterError);
  await assert.rejects(() => channel.recallMessage({ messageId: '' }), ChannelAdapterError);
  await assert.rejects(() => channel.recallMessage({ messageId: 'om_1', extra: true }), ChannelAdapterError);
  assert.equal(calls.create.length, 0);
  assert.equal(calls.patch.length, 0);
  assert.equal(calls.delete.length, 0);

  const secret = 's3cr3t-channel-value';
  const failing = createFeishuChannel({
    client: {
      im: {
        message: {
          async create() {
            throw new Error(`network boom with ${secret}`);
          },
          async patch() {
            return { code: 999, msg: `rejected with ${secret}` };
          },
          async reply() {
            return { code: 999, msg: `reply rejected with ${secret}` };
          },
        },
      },
    },
    secrets: [secret],
  });

  await assert.rejects(
    () => failing.sendCard({ chatId: 'oc_test_chat', card: { schema: '2.0' } }),
    (error) => {
      assert.ok(error instanceof ChannelAdapterError);
      assert.match(error.message, /\[REDACTED\]/);
      assert.equal(error.message.includes(secret), false);
      return true;
    },
  );
  await assert.rejects(
    () => failing.patchCard({ messageId: 'om_1', card: { schema: '2.0' } }),
    (error) => {
      assert.ok(error instanceof ChannelAdapterError);
      assert.equal(error.message.includes(secret), false);
      return true;
    },
  );
  await assert.rejects(
    () =>
      failing.reply({
        target: { type: 'chat', id: 'oc_test_chat' },
        text: 'hello',
      }),
    (error) => {
      assert.ok(error instanceof ChannelAdapterError);
      assert.equal(error.message.includes(secret), false);
      return true;
    },
  );
});

test('non-Feishu ChannelAdapter works end-to-end across send, concurrent self-supersede, lifecycle, and execution receipts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-non-feishu-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const storePath = path.join(dir, 'store.json');
  const slackApproverRe = /^U[A-Z0-9]{8,12}$/;
  const slackValidateApproverId = (id) => typeof id === 'string' && slackApproverRe.test(id);
  const calls = { sendCard: [], patchCard: [] };
  const slackChannel = defineChannelAdapter({
    id: 'slack',
    capabilities: {
      channel: 'slack',
      display_name: 'Slack',
      interface_version: CHANNEL_INTERFACE_VERSION,
      card_schema: '2.0',
      protocols: ['agent_hitl_v1'],
      features: {
        send_card: true,
        patch_card: true,
        reply: true,
        reactions: true,
        decision_cards: true,
        images: false,
        tables: false,
        forms: false,
      },
    },
    async sendCard(options) {
      calls.sendCard.push(options);
      return { ok: true, channel: 'slack', message_id: `sl_msg_${calls.sendCard.length}` };
    },
    async patchCard(options) {
      calls.patchCard.push(options);
      return { ok: true, channel: 'slack', message_id: options.messageId };
    },
    async reply() {
      return { ok: true, chunks: 1, message_ids: ['sl_reply_1'] };
    },
    async addReaction() {
      return { code: 0 };
    },
    async removeReaction() {
      return { code: 0 };
    },
    async completeReaction() {
      return { ok: true, removed: 0, added: 0, errors: [] };
    },
    validateChatId: (id) => typeof id === 'string' && /^C[A-Z0-9]{8,12}$/.test(id),
    validateApproverId: slackValidateApproverId,
  });

  const makeRequest = (requestId, extra = {}) => ({
    request_id: requestId,
    source_bot: 'router',
    kind: 'approval',
    title: `Deploy ${requestId}`,
    summary: `Approve ${requestId}`,
    ...extra,
  });

  // 1. sendDecisionRequest with non-Feishu allowed_approvers
  const sentCancel = await sendDecisionRequest({
    channel: slackChannel,
    request: makeRequest('req_slack_cancel'),
    chatId: 'C0123456789',
    storePath,
    allowedApprovers: ['U0123456789'],
    now: () => '2026-12-20T03:00:00.000Z',
  });
  assert.equal(sentCancel.ok, true, JSON.stringify(sentCancel));

  const sentInv = await sendDecisionRequest({
    channel: slackChannel,
    request: makeRequest('req_slack_inv'),
    chatId: 'C0123456789',
    storePath,
    allowedApprovers: ['U0123456789'],
    now: () => '2026-12-20T03:00:01.000Z',
  });
  assert.equal(sentInv.ok, true, JSON.stringify(sentInv));

  // 2. Concurrent self-supersede patch renders with channel.validateApproverId and dispatches via channel.patchCard
  const selfSupRes = await sendDecisionRequest({
    channel: slackChannel,
    request: makeRequest('req_slack_self_sup', {
      subject_id: 'deploy:prod',
      subject_revision: 'rev-1',
    }),
    chatId: 'C0123456789',
    storePath,
    allowedApprovers: ['U0123456789'],
    now: () => '2026-12-20T03:00:02.000Z',
    readbackStore: {
      getStatus(requestId) {
        return {
          found: true,
          status: 'invalidated',
          message_id: 'sl_msg_3',
          chat_id: 'C0123456789',
          request_id: requestId,
        };
      },
      get(requestId) {
        return {
          request_id: requestId,
          status: 'invalidated',
          message_id: 'sl_msg_3',
          chat_id: 'C0123456789',
          invalidated_reason: 'Superseded concurrently',
          superseded_by: 'req_slack_newer',
          invalidated_at: '2026-12-20T03:00:02.500Z',
          request: { request_id: requestId },
        };
      },
    },
  });
  assert.equal(selfSupRes.ok, true, JSON.stringify(selfSupRes));
  assert.equal(calls.patchCard.length, 1);
  assert.equal(calls.patchCard[0].messageId, 'sl_msg_3');
  assert.match(JSON.stringify(calls.patchCard[0].card), /req\\+_slack\\+_newer/);

  // 3. updateDecisionLifecycle (cancel & invalidate): dry-run (explicit validator) and live (via channel)
  const dryCancel = await updateDecisionLifecycle({
    storePath,
    requestId: 'req_slack_cancel',
    action: 'cancel',
    reason: 'Preview cancel',
    dryRun: true,
    validateApproverId: slackValidateApproverId,
    now: () => '2026-12-20T03:01:00.000Z',
  });
  assert.equal(dryCancel.ok, true);
  assert.equal(dryCancel.dry_run, true);
  assert.equal(dryCancel.card.schema, '2.0');

  const dryInv = await updateDecisionLifecycle({
    channel: slackChannel,
    storePath,
    requestId: 'req_slack_inv',
    action: 'invalidate',
    reason: 'Preview invalidate',
    dryRun: true,
    now: () => '2026-12-20T03:01:01.000Z',
  });
  assert.equal(dryInv.ok, true);
  assert.equal(dryInv.dry_run, true);
  assert.equal(dryInv.card.schema, '2.0');
  assert.equal(calls.patchCard.length, 1, 'dryRun must not call channel.patchCard');

  // Default Feishu validation still rejects non-Feishu allowed_approvers when no channel/validator is supplied
  await assert.rejects(
    () =>
      updateDecisionLifecycle({
        storePath,
        requestId: 'req_slack_cancel',
        action: 'cancel',
        reason: 'Missing validator',
        dryRun: true,
        now: () => '2026-12-20T03:01:02.000Z',
      }),
    HitlProtocolError,
  );

  const auditEvents = [];
  const auditStore = { record: (event) => auditEvents.push(event) };

  const liveCancel = await updateDecisionLifecycle({
    channel: slackChannel,
    storePath,
    requestId: 'req_slack_cancel',
    action: 'cancel',
    reason: 'Withdrawn by operator',
    auditStore,
    now: () => '2026-12-20T03:02:00.000Z',
  });
  assert.equal(liveCancel.ok, true);
  assert.equal(liveCancel.status, 'cancelled');
  assert.equal(liveCancel.patched, true);

  const liveInv = await updateDecisionLifecycle({
    channel: slackChannel,
    storePath,
    requestId: 'req_slack_inv',
    action: 'invalidate',
    reason: 'Plan superseded',
    auditStore,
    now: () => '2026-12-20T03:02:01.000Z',
  });
  assert.equal(liveInv.ok, true);
  assert.equal(liveInv.status, 'invalidated');
  assert.equal(liveInv.patched, true);

  // 4. updateDecisionExecution (apply & fail): dry-run and live
  for (const reqId of ['req_slack_apply', 'req_slack_fail']) {
    const sent = await sendDecisionRequest({
      channel: slackChannel,
      request: makeRequest(reqId),
      chatId: 'C0123456789',
      storePath,
      allowedApprovers: ['U0123456789'],
      now: () => '2026-12-20T03:03:00.000Z',
    });
    assert.equal(sent.ok, true);
    const store = new HitlRequestStore({ filePath: storePath, now: () => '2026-12-20T03:03:10.000Z' });
    const begun = store.beginProcessing(reqId, {
      operator_id: 'U0123456789',
      choice_id: 'approve',
      choice_label: 'Approve',
      started_at: '2026-12-20T03:03:10.000Z',
    });
    assert.equal(begun.ok, true);
    const committed = store.commitResolved(
      reqId,
      {
        choice_id: 'approve',
        choice_label: 'Approve',
        operator_id: 'U0123456789',
        resolved_at: '2026-12-20T03:03:11.000Z',
      },
      { lease_id: begun.record.processing.lease_id },
    );
    assert.equal(committed.ok, true);
  }

  const dryApply = await updateDecisionExecution({
    storePath,
    requestId: 'req_slack_apply',
    action: 'apply',
    summary: 'Preview apply',
    executionId: 'exec-slack-1',
    reportedBy: 'deploy-bot',
    dryRun: true,
    validateApproverId: slackValidateApproverId,
    now: () => '2026-12-20T03:04:00.000Z',
  });
  assert.equal(dryApply.ok, true);
  assert.equal(dryApply.dry_run, true);
  assert.equal(dryApply.card.schema, '2.0');

  const dryFail = await updateDecisionExecution({
    channel: slackChannel,
    storePath,
    requestId: 'req_slack_fail',
    action: 'fail',
    summary: 'Preview fail',
    executionId: 'exec-slack-2',
    reportedBy: 'deploy-bot',
    dryRun: true,
    now: () => '2026-12-20T03:04:01.000Z',
  });
  assert.equal(dryFail.ok, true);
  assert.equal(dryFail.dry_run, true);
  assert.equal(dryFail.card.schema, '2.0');

  // Default Feishu validation still rejects non-Feishu allowed_approvers on dry-run execution preview
  await assert.rejects(
    () =>
      updateDecisionExecution({
        storePath,
        requestId: 'req_slack_apply',
        action: 'apply',
        summary: 'Missing validator',
        dryRun: true,
        now: () => '2026-12-20T03:04:02.000Z',
      }),
    HitlProtocolError,
  );

  const liveApply = await updateDecisionExecution({
    channel: slackChannel,
    storePath,
    requestId: 'req_slack_apply',
    action: 'apply',
    summary: 'Applied release v2.0.0',
    executionId: 'exec-slack-1',
    reportedBy: 'deploy-bot',
    auditStore,
    now: () => '2026-12-20T03:05:00.000Z',
  });
  assert.equal(liveApply.ok, true);
  assert.equal(liveApply.status, 'applied');
  assert.equal(liveApply.patched, true);

  const liveFail = await updateDecisionExecution({
    channel: slackChannel,
    storePath,
    requestId: 'req_slack_fail',
    action: 'fail',
    summary: 'Health check failed',
    executionId: 'exec-slack-2',
    reportedBy: 'deploy-bot',
    auditStore,
    now: () => '2026-12-20T03:05:01.000Z',
  });
  assert.equal(liveFail.ok, true);
  assert.equal(liveFail.status, 'failed');
  assert.equal(liveFail.patched, true);

  assert.deepEqual(
    auditEvents.map((e) => e.event),
    ['decision_cancelled', 'decision_invalidated', 'decision_applied', 'decision_failed'],
  );
  assert.equal(calls.patchCard.length, 5);
});
