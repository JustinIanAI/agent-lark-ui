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
import { createDecisionCardSender } from '../src/decision-delivery.mjs';
import { validateDecisionRequest } from '../src/hitl-protocol.mjs';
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
    async sendDecisionCard() {},
    async patchCard() {},
    async reply() {},
    async addReaction() {},
    async removeReaction() {},
    async completeReaction() {},
    validateChatId(value) {
      return typeof value === 'string' && value.length > 0;
    },
    validateApproverId(value) {
      return typeof value === 'string' && value.length > 0;
    },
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
  assert.equal(CHANNEL_INTERFACE_VERSION, '1.1');
  assert.deepEqual(CHANNEL_REQUIRED_METHODS, [
    'sendCard',
    'sendDecisionCard',
    'patchCard',
    'reply',
    'addReaction',
    'removeReaction',
    'completeReaction',
    'validateChatId',
    'validateApproverId',
  ]);
  assert.deepEqual(CHANNEL_OPTIONAL_METHODS, ['recallMessage']);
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

  assert.throws(() => defineChannelAdapter(null), ChannelAdapterError);
  assert.throws(
    () => defineChannelAdapter({ ...makeDefinition(), compile: undefined, sendCard: undefined }),
    ChannelAdapterError,
  );
  for (const requiredMethod of ['sendDecisionCard', 'validateChatId', 'validateApproverId']) {
    assert.throws(
      () => defineChannelAdapter({ ...makeDefinition(), [requiredMethod]: undefined }),
      ChannelAdapterError,
      `missing ${requiredMethod} must throw ChannelAdapterError`,
    );
  }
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
  assert.equal(channel.capabilities.interface_version, '1.1');
  assert.equal(channel.capabilities.card_schema, '2.0');
  assert.equal(channel.validateChatId('oc_test_chat'), true);
  assert.equal(channel.validateChatId('wc_room_1'), false);
  assert.equal(channel.validateApproverId('ou_abcdef1234'), true);
  assert.equal(channel.validateApproverId('wm_alice_01'), false);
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

test('createDecisionCardSender composes sendCard and patchCard for persistence, superseding, and orphan locking', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-sender-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl-store.json');

  assert.throws(() => createDecisionCardSender({ channel: 'wecom' }), /sendCard/);
  assert.throws(
    () => createDecisionCardSender({ channel: 'wecom', sendCard: async () => ({ ok: true, message_id: 'm1' }) }),
    /patchCard/,
  );

  const sentCards = [];
  const patchedCards = [];
  const sendDecisionCard = createDecisionCardSender({
    channel: 'wecom',
    async sendCard({ chatId, card }) {
      sentCards.push({ chatId, card });
      return { ok: true, channel: 'wecom', message_id: `wm_msg_${sentCards.length}` };
    },
    async patchCard({ messageId, card }) {
      patchedCards.push({ messageId, card });
      return { ok: true, channel: 'wecom', message_id: messageId };
    },
    validateApproverId: (value) => /^wm_[a-z0-9_]{3,32}$/.test(value),
  });

  const baseReq = {
    request_id: 'req_wecom_rev1',
    source_bot: 'router',
    kind: 'approval',
    title: 'WeCom Release Gate',
    summary: 'Approve v2.0 deployment',
    subject_id: 'release/v2.0',
    subject_revision: 'rev1',
    options: [
      { id: 'approve', label: 'Approve', style: 'primary' },
      { id: 'reject', label: 'Reject', style: 'danger' },
    ],
  };

  const first = await sendDecisionCard({
    request: baseReq,
    chatId: 'wc_room_42',
    storePath,
    allowedApprovers: ['wm_alice_01', 'wm_bob_02'],
    now: () => '2026-12-20T00:00:00.000Z',
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.message_id, 'wm_msg_1');
  assert.equal(sentCards.length, 1);
  assert.equal(sentCards[0].chatId, 'wc_room_42');

  const store = new HitlRequestStore({ filePath: storePath });
  const stored = store.get('req_wecom_rev1');
  assert.equal(stored?.status, 'pending');
  assert.equal(stored?.chat_id, 'wc_room_42');
  assert.deepEqual(stored?.request?.allowed_approvers, ['wm_alice_01', 'wm_bob_02']);

  // Superseding revision patches the previous card via patchCard.
  const second = await sendDecisionCard({
    request: {
      ...baseReq,
      request_id: 'req_wecom_rev2',
      subject_revision: 'rev2',
    },
    chatId: 'wc_room_42',
    storePath,
    now: () => '2026-12-20T00:01:00.000Z',
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.deepEqual(second.superseded_request_ids, ['req_wecom_rev1']);
  assert.deepEqual(second.superseded_patch_errors, []);
  assert.equal(patchedCards.length, 1);
  assert.equal(patchedCards[0].messageId, 'wm_msg_1');

  // Store persistence failure locks the orphan card via patchCard.
  const orphan = await sendDecisionCard({
    request: {
      ...baseReq,
      request_id: 'req_wecom_orphan',
      subject_revision: 'rev3',
    },
    chatId: 'wc_room_42',
    storePath,
    storeFactory: {
      registerAndSupersede() {
        throw new Error('disk full');
      },
    },
    now: () => '2026-12-20T00:02:00.000Z',
  });
  assert.equal(orphan.ok, false);
  assert.equal(orphan.persisted, false);
  assert.equal(orphan.delivery, 'orphan');
  assert.equal(orphan.orphan_card_patched, true);
  assert.equal(orphan.message_id, 'wm_msg_3');
  assert.equal(patchedCards.length, 2);
  assert.equal(patchedCards[1].messageId, 'wm_msg_3');
});

test('validateDecisionRequest accepts custom validateApproverId and defaults to Feishu OPEN_ID_RE', () => {
  const base = {
    request_id: 'req_approver_check',
    source_bot: 'router',
    kind: 'approval',
    title: 'Check approvers',
    summary: 'Verify channel-scoped approver validation',
    allowed_approvers: ['wm_alice_01', ' wm_bob_02 ', 'wm_alice_01'],
  };

  // Default validation enforces Feishu open_id format.
  const defaultRes = validateDecisionRequest(base);
  assert.equal(defaultRes.ok, false);
  assert.ok(defaultRes.errors.some((e) => e.path === '$.allowed_approvers[0]' && /Feishu open_id/.test(e.message)));

  // Custom channel validator accepts WeCom IDs and rejects Feishu IDs.
  const wecomValidator = (value) => /^wm_[a-z0-9_]{3,32}$/.test(value);
  const customOk = validateDecisionRequest(base, { validateApproverId: wecomValidator });
  assert.equal(customOk.ok, true);
  assert.deepEqual(customOk.request.allowed_approvers, ['wm_alice_01', 'wm_bob_02']);

  const customReject = validateDecisionRequest(
    { ...base, allowed_approvers: ['ou_abcdef1234'] },
    { validateApproverId: wecomValidator },
  );
  assert.equal(customReject.ok, false);
  assert.ok(customReject.errors.some((e) => e.path === '$.allowed_approvers[0]'));
});
