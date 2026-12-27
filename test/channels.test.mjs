import test from 'node:test';
import assert from 'node:assert/strict';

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
