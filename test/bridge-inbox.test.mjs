import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createIncomingHandler,
  createSweepScheduler,
  normalizeSweepListItem,
  runInboundSweep,
  startBridge,
} from '../src/bridge.mjs';
import { DedupeCache } from '../src/dedupe.mjs';
import { createInboundInbox } from '../src/inbound-inbox.mjs';
import { createLogger } from '../src/logger.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-sweep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeInbox(t, overrides = {}) {
  return createInboundInbox({
    dir: tempDir(t),
    now: () => 1_700_000_000_000,
    scrubber: (text) => text,
    coalesceMs: 0,
    ...overrides,
  });
}

function captureLogger() {
  const lines = [];
  const logger = createLogger({
    level: 'debug',
    now: () => '2026-01-01T00:00:00.000Z',
    sink: {
      debug: (l) => lines.push(l),
      info: (l) => lines.push(l),
      warn: (l) => lines.push(l),
      error: (l) => lines.push(l),
    },
  });
  return { lines, logger };
}

function makeConfig(overrides = {}) {
  return {
    appId: 'cli_test',
    appSecret: 'app-secret-value',
    webhookUrl: 'https://agent.example.com/hook',
    webhookDisplay: 'https://agent.example.com/...',
    webhookFormat: 'generic',
    webhookTimeoutMs: 15_000,
    allowedOpenIds: ['ou_user'],
    allowedChatIds: ['oc_1'],
    groupRequireMention: true,
    ackEmoji: '',
    logLevel: 'debug',
    inboundCoalesceMs: 0,
    inboundSweepMs: 60_000,
    inboundSweepBootstrapMs: 86_400_000,
    inboundSweepMaxPages: 20,
    ...overrides,
  };
}

function listItem(overrides = {}) {
  return {
    message_id: 'om_sweep_1',
    chat_id: 'oc_1',
    msg_type: 'text',
    create_time: 1_700_000_000_100,
    sender: { id: 'ou_user', sender_type: 'user' },
    body: { content: JSON.stringify({ text: 'swept hello' }) },
    mentions: [{ key: '@_bot', id: 'ou_bot', id_type: 'open_id', name: 'bot' }],
    chat_type: 'group',
    ...overrides,
  };
}

test('S1-T7: normalizeSweepListItem maps list fields including real mentions', () => {
  const event = normalizeSweepListItem(listItem(), { chatId: 'oc_1', chatType: 'group' });
  assert.equal(event.sender.sender_type, 'user');
  assert.equal(event.sender.sender_id.open_id, 'ou_user');
  assert.equal(event.message.message_id, 'om_sweep_1');
  assert.equal(event.message.chat_id, 'oc_1');
  assert.equal(event.message.message_type, 'text');
  assert.equal(event.message.mentions.length, 1);
});

test('S1-T7: a newer list message is enqueued and the per-chat cursor advances', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
    inbox,
    sleep: async () => {},
  });
  const client = {
    im: {
      message: {
        list: async () => ({ data: { has_more: false, items: [listItem()] } }),
      },
    },
  };
  await runInboundSweep({
    inbox,
    config: makeConfig(),
    client,
    logger,
    handler,
    nowMs: () => 1_700_000_100_000,
  });
  assert.equal(inbox.recordFor('om_sweep_1').state, 'received');
  assert.equal(inbox.sweepCursor('oc_1'), 1_700_000_000_100);
});

test('S1-T7: first-cursor bootstrap uses now − inboundSweepBootstrapMs', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const params = [];
  const client = {
    im: {
      message: {
        list: async ({ params: p }) => {
          params.push(p);
          return { data: { has_more: false, items: [] } };
        },
      },
    },
  };
  const nowMs = 2_000_000_000_000;
  await runInboundSweep({
    inbox,
    config: makeConfig({ inboundSweepBootstrapMs: 86_400_000 }),
    client,
    logger,
    handler: async () => ({ status: 'ignored' }),
    nowMs: () => nowMs,
  });
  assert.equal(params[0].start_time, Math.floor((nowMs - 86_400_000) / 1000));
});

test('S1-T7: a chat in neither discovery source is never swept', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  let calls = 0;
  const client = {
    im: {
      message: {
        list: async () => {
          calls += 1;
          return { data: { has_more: false, items: [] } };
        },
      },
    },
  };
  await runInboundSweep({
    inbox,
    config: makeConfig({ allowedChatIds: [] }),
    client,
    logger,
    handler: async () => ({}),
    nowMs: () => 1,
  });
  assert.equal(calls, 0);
});

test('S1-T7: GROUP with bot-mention mentions is enqueued; without is dropped', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const handler = createIncomingHandler({
    config: makeConfig({ allowedChatIds: [] }),
    logger,
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
    inbox,
    sleep: async () => {},
  });
  const mentioned = listItem({ message_id: 'om_yes', chat_type: 'group' });
  const bare = listItem({
    message_id: 'om_no',
    mentions: [],
    chat_type: 'group',
    create_time: 1_700_000_000_200,
  });
  const client = {
    im: {
      message: {
        list: async () => ({ data: { has_more: false, items: [mentioned, bare] } }),
      },
    },
  };
  inbox.enqueue({
    message_id: 'om_seed',
    chat_id: 'oc_1',
    chat_type: 'group',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'seed',
  });
  await runInboundSweep({
    inbox,
    config: makeConfig({ allowedChatIds: [] }),
    client,
    logger,
    handler,
    nowMs: () => 1_700_000_100_000,
  });
  assert.equal(inbox.recordFor('om_yes').message_id, 'om_yes');
  assert.throws(() => inbox.recordFor('om_no'));
});

test('S1-T7: bounded paging, repeated page_token abort, page failure abort', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const tokens = [];
  const clientPages = {
    im: {
      message: {
        list: async ({ params }) => {
          tokens.push(params.page_token ?? 'first');
          return {
            data: {
              has_more: true,
              page_token: 'tok',
              items: [listItem({ message_id: `om_${tokens.length}`, create_time: 1_700_000_000_000 + tokens.length })],
            },
          };
        },
      },
    },
  };
  await runInboundSweep({
    inbox,
    config: makeConfig({ inboundSweepMaxPages: 2, allowedChatIds: ['oc_1'] }),
    client: clientPages,
    logger,
    handler: async () => ({ status: 'persisted' }),
    nowMs: () => 1_700_000_100_000,
  });
  assert.ok(tokens.length <= 2);

  const clientRepeat = {
    im: {
      message: {
        list: async () => ({
          data: { has_more: true, page_token: 'same', items: [listItem()] },
        }),
      },
    },
  };
  const inbox2 = makeInbox(t);
  await runInboundSweep({
    inbox: inbox2,
    config: makeConfig({ allowedChatIds: ['oc_1'] }),
    client: clientRepeat,
    logger,
    handler: async () => ({ status: 'persisted' }),
    nowMs: () => 1_700_000_100_000,
  });
  assert.equal(inbox2.sweepCursor('oc_1'), 0);

  const clientFail = {
    im: {
      message: {
        list: async () => {
          throw new Error('list down');
        },
      },
    },
  };
  const inbox3 = makeInbox(t);
  await runInboundSweep({
    inbox: inbox3,
    config: makeConfig({ allowedChatIds: ['oc_1'] }),
    client: clientFail,
    logger,
    handler: async () => ({ status: 'persisted' }),
    nowMs: () => 1,
  });
  assert.equal(inbox3.sweepCursor('oc_1'), 0);
});

test('S1-T7: shared gates drop bot senders, empty allowlist, sender/chat mismatches', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const handler = createIncomingHandler({
    config: makeConfig({ allowedOpenIds: ['ou_user'], allowedChatIds: ['oc_1'] }),
    logger,
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
    inbox,
    sleep: async () => {},
  });
  const items = [
    listItem({ message_id: 'om_bot', sender: { id: 'ou_bot', sender_type: 'app' } }),
    listItem({ message_id: 'om_stranger', sender: { id: 'ou_other', sender_type: 'user' } }),
    listItem({ message_id: 'om_otherchat', chat_id: 'oc_other' }),
  ];
  const client = {
    im: { message: { list: async () => ({ data: { has_more: false, items } }) } },
  };
  await runInboundSweep({
    inbox,
    config: makeConfig(),
    client,
    logger,
    handler,
    nowMs: () => 1_700_000_100_000,
  });
  for (const id of ['om_bot', 'om_stranger', 'om_otherchat']) {
    assert.throws(() => inbox.recordFor(id));
  }
});

test('S1-T7: sweepMs = 0 means zero im.message.list calls from startBridge', async () => {
  const { logger } = captureLogger();
  let listCalls = 0;
  class FakeClient {
    constructor() {
      this.im = {
        message: {
          list: async () => {
            listCalls += 1;
            return { data: { has_more: false, items: [] } };
          },
          patch: async () => ({ code: 0 }),
        },
      };
    }
  }
  class FakeEventDispatcher {
    register() {
      return this;
    }
  }
  class FakeWSClient {
    async start() {}
  }
  await startBridge({
    config: makeConfig({ inboundInboxDir: null, inboundSweepMs: 0 }),
    logger,
    sdk: {
      Client: FakeClient,
      WSClient: FakeWSClient,
      EventDispatcher: FakeEventDispatcher,
      Domain: { Feishu: 'feishu' },
      LoggerLevel: { debug: 0, info: 1, warn: 2, error: 3 },
    },
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
  });
  assert.equal(listCalls, 0);
});

test('S1-T7: has_more paging reads the next page', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const pages = [];
  const client = {
    im: {
      message: {
        list: async ({ params }) => {
          pages.push(params.page_token ?? null);
          if (!params.page_token) {
            return {
              data: {
                has_more: true,
                page_token: 'p2',
                items: [listItem({ message_id: 'om_p1', create_time: 100 })],
              },
            };
          }
          return {
            data: {
              has_more: false,
              items: [listItem({ message_id: 'om_p2', create_time: 200 })],
            },
          };
        },
      },
    },
  };
  const handler = createIncomingHandler({
    config: makeConfig({ allowedChatIds: ['oc_1'] }),
    logger,
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
    inbox,
    sleep: async () => {},
  });
  await runInboundSweep({
    inbox,
    config: makeConfig({ allowedChatIds: ['oc_1'] }),
    client,
    logger,
    handler,
    nowMs: () => 1_700_000_100_000,
  });
  assert.deepEqual(pages, [null, 'p2']);
  assert.equal(inbox.recordFor('om_p1').message_id, 'om_p1');
  assert.equal(inbox.recordFor('om_p2').message_id, 'om_p2');
});

test('S1-T7: empty allowedOpenIds rejects every sweep item fail-closed', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const handler = createIncomingHandler({
    config: makeConfig({ allowedOpenIds: [], allowedChatIds: ['oc_1'] }),
    logger,
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
    inbox,
    sleep: async () => {},
  });
  const client = {
    im: { message: { list: async () => ({ data: { has_more: false, items: [listItem()] } }) } },
  };
  await runInboundSweep({
    inbox,
    config: makeConfig({ allowedOpenIds: [] }),
    client,
    logger,
    handler,
    nowMs: () => 1_700_000_100_000,
  });
  assert.throws(() => inbox.recordFor('om_sweep_1'));
});

test('S1-T7: sweep dedups message_id already in the inbox (one revision)', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  inbox.enqueue({
    message_id: 'om_sweep_1',
    chat_id: 'oc_1',
    chat_type: 'group',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'seed',
  });
  const before = fs.readdirSync(inbox.dir).filter((name) => name.endsWith('.json'));
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
    inbox,
    sleep: async () => {},
  });
  const client = {
    im: { message: { list: async () => ({ data: { has_more: false, items: [listItem()] } }) } },
  };
  await runInboundSweep({
    inbox,
    config: makeConfig(),
    client,
    logger,
    handler,
    nowMs: () => 1_700_000_100_000,
  });
  const after = fs.readdirSync(inbox.dir).filter((name) => name.endsWith('.json'));
  assert.deepEqual(after.sort(), before.sort());
});

test('S1-T7: bootstrapMs = 0 sweeps only messages newer than start', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const params = [];
  const client = {
    im: {
      message: {
        list: async ({ params: p }) => {
          params.push(p);
          return { data: { has_more: false, items: [] } };
        },
      },
    },
  };
  const nowMs = 2_000_000_000_000;
  await runInboundSweep({
    inbox,
    config: makeConfig({ inboundSweepBootstrapMs: 0 }),
    client,
    logger,
    handler: async () => ({}),
    nowMs: () => nowMs,
  });
  assert.equal(params[0].start_time, Math.floor(nowMs / 1000));
  assert.equal(inbox.sweepCursor('oc_1'), nowMs);
});

test('S1-T7: sweep start_time floors fractional milliseconds and keeps the ms cursor', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const params = [];
  const client = {
    im: {
      message: {
        list: async ({ params: p }) => {
          params.push(p);
          return { data: { has_more: false, items: [] } };
        },
      },
    },
  };
  const nowMs = 1_700_000_000_999;
  await runInboundSweep({
    inbox,
    config: makeConfig({ inboundSweepBootstrapMs: 0 }),
    client,
    logger,
    handler: async () => ({}),
    nowMs: () => nowMs,
  });
  assert.equal(params[0].start_time, 1_700_000_000);
  assert.equal(inbox.sweepCursor('oc_1'), 1_700_000_000_999);
});

test('S1-T7: a throwing handler aborts the chat without advancing its cursor', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const client = {
    im: { message: { list: async () => ({ data: { has_more: false, items: [listItem()] } }) } },
  };
  await runInboundSweep({
    inbox,
    config: makeConfig(),
    client,
    logger,
    handler: async () => {
      throw new Error('enqueue failed');
    },
    nowMs: () => 1_700_000_100_000,
  });
  assert.equal(inbox.sweepCursor('oc_1'), 0);
});

test('S1-T7: startBridge sweeps on startup and on WS reconnect; stopBackgroundTimers clears timers', async (t) => {
  const dir = tempDir(t);
  const { logger } = captureLogger();
  let listCalls = 0;
  const instances = {};
  class FakeClient {
    constructor() {
      this.im = {
        message: {
          list: async () => {
            listCalls += 1;
            return { data: { has_more: false, items: [] } };
          },
          patch: async () => ({ code: 0 }),
          get: async () => ({ code: 0, data: { items: [] } }),
        },
        messageReaction: {
          create: async () => ({ code: 0 }),
          delete: async () => ({ code: 0 }),
          list: async () => ({ code: 0, data: { items: [] } }),
        },
      };
    }
  }
  class FakeEventDispatcher {
    register() {
      return this;
    }
  }
  class FakeWSClient {
    constructor(options) {
      this.options = options;
      instances.ws = this;
    }
    async start() {}
    close() {}
  }
  const bridge = await startBridge({
    config: makeConfig({
      inboundInboxDir: dir,
      inboundSweepMs: 60_000,
      inboundCoalesceMs: 0,
      allowedChatIds: ['oc_1'],
    }),
    logger,
    sdk: {
      Client: FakeClient,
      WSClient: FakeWSClient,
      EventDispatcher: FakeEventDispatcher,
      Domain: { Feishu: 'feishu' },
      LoggerLevel: { debug: 0, info: 1, warn: 2, error: 3 },
    },
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(listCalls >= 1, 'startup sweep ran');
  const afterStartup = listCalls;
  instances.ws.options.onReconnected();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(listCalls > afterStartup, 'reconnect sweep ran');
  assert.equal(typeof bridge.stopBackgroundTimers, 'function');
  bridge.stopBackgroundTimers();
});

test('P1: sweep fails closed on unknown chat_type without a bot mention (real SDK item, allowedChatIds-only)', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const { chat_type: _unused, ...sdkItem } = listItem({
    message_id: 'om_first_nomention',
    chat_id: 'oc_group',
    create_time: 1_700_000_000_500,
    mentions: [],
  });
  assert.equal('chat_type' in sdkItem, false);
  const handler = createIncomingHandler({
    config: makeConfig({ allowedChatIds: ['oc_group'] }),
    logger,
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
    inbox,
    sleep: async () => {},
  });
  const client = {
    im: { message: { list: async () => ({ data: { has_more: false, items: [sdkItem] } }) } },
  };
  await runInboundSweep({
    inbox,
    config: makeConfig({ allowedChatIds: ['oc_group'] }),
    client,
    logger,
    handler,
    nowMs: () => 1_700_000_100_000,
  });
  assert.throws(() => inbox.recordFor('om_first_nomention'));
  assert.equal(inbox.sweepCursor('oc_group'), 1_700_000_000_500);
});

test('P1: sweep still enqueues an unknown-chat_type message that carries a bot mention', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const { chat_type: _unused, ...sdkItem } = listItem({
    message_id: 'om_first_yes',
    chat_id: 'oc_group',
    create_time: 1_700_000_000_600,
  });
  assert.equal('chat_type' in sdkItem, false);
  const handler = createIncomingHandler({
    config: makeConfig({ allowedChatIds: ['oc_group'] }),
    logger,
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
    inbox,
    sleep: async () => {},
  });
  const client = {
    im: { message: { list: async () => ({ data: { has_more: false, items: [sdkItem] } }) } },
  };
  await runInboundSweep({
    inbox,
    config: makeConfig({ allowedChatIds: ['oc_group'] }),
    client,
    logger,
    handler,
    nowMs: () => 1_700_000_100_000,
  });
  assert.equal(inbox.recordFor('om_first_yes').state, 'received');
});

test('P1: sweep explicit chat_type=p2p bypasses the mention requirement', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const item = listItem({
    message_id: 'om_dm',
    chat_id: 'oc_dm',
    chat_type: 'p2p',
    mentions: [],
  });
  const handler = createIncomingHandler({
    config: makeConfig({ allowedChatIds: ['oc_dm'] }),
    logger,
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
    inbox,
    sleep: async () => {},
  });
  const client = {
    im: { message: { list: async () => ({ data: { has_more: false, items: [item] } }) } },
  };
  await runInboundSweep({
    inbox,
    config: makeConfig({ allowedChatIds: ['oc_dm'] }),
    client,
    logger,
    handler,
    nowMs: () => 1_700_000_100_000,
  });
  assert.equal(inbox.recordFor('om_dm').state, 'received');
});

test('P1: shared inbound gate treats unknown chat_type like group and only p2p bypasses', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const handler = createIncomingHandler({
    config: makeConfig({ allowedChatIds: [] }),
    logger,
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
    inbox,
    sleep: async () => {},
  });
  const event = (id, chatType) => ({
    event_id: `evt_${id}`,
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
    message: {
      message_id: id,
      chat_id: 'oc_any',
      chat_type: chatType,
      message_type: 'text',
      content: JSON.stringify({ text: 'hi' }),
      mentions: [],
    },
  });
  const ignored = await handler(event('om_unknown', ''));
  assert.equal(ignored.status, 'ignored_no_mention');
  assert.throws(() => inbox.recordFor('om_unknown'));
  const dm = await handler(event('om_dm', 'p2p'));
  assert.equal(dm.status, 'persisted');
  await handler.flush();
});

test('createSweepScheduler ignores overlapping ticks and runs at most one queued follow-up after settlement', async () => {
  const deferreds = [];
  let active = 0;
  let maxConcurrent = 0;
  const errors = [];

  const schedule = createSweepScheduler(
    () => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      return new Promise((resolve, reject) => {
        deferreds.push({
          resolve: () => {
            active -= 1;
            resolve();
          },
          reject: (err) => {
            active -= 1;
            reject(err);
          },
        });
      });
    },
    { onError: (err) => errors.push(err) },
  );

  // Start sweep 1.
  assert.equal(schedule(), true);
  assert.equal(deferreds.length, 1);
  assert.equal(schedule.isInFlight(), true);

  // Overlapping timer ticks are ignored without queueing a follow-up.
  assert.equal(schedule(), false);
  assert.equal(schedule(), false);
  assert.equal(schedule.hasPending(), false);
  assert.equal(deferreds.length, 1);

  // Multiple reconnect triggers during sweep 1 coalesce into one pending follow-up.
  assert.equal(schedule({ queueIfBusy: true }), false);
  assert.equal(schedule({ queueIfBusy: true }), false);
  assert.equal(schedule.hasPending(), true);
  assert.equal(deferreds.length, 1);

  // Rejecting sweep 1 still invokes onError and runs the single queued follow-up.
  deferreds[0].reject(new Error('transient sweep timeout'));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(errors.length, 1);
  assert.equal(deferreds.length, 2, 'exactly one queued follow-up sweep should start');
  assert.equal(schedule.hasPending(), false);
  assert.equal(maxConcurrent, 1);

  // Settling sweep 2 leaves no further sweeps queued.
  deferreds[1].resolve();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(deferreds.length, 2);
  assert.equal(schedule.isInFlight(), false);
  assert.equal(maxConcurrent, 1);
});

test('startBridge runSweep serializes interval ticks and coalesces reconnect sweeps', { timeout: 5000 }, async (t) => {
  const inboxDir = tempDir(t);
  const { logger } = captureLogger();
  let active = 0;
  let maxConcurrent = 0;
  const pendingLists = [];
  /** @type {any} */
  let wsOptions = null;

  const sdk = {
    Domain: { Feishu: 0, Lark: 1 },
    LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4 },
    Client: class {
      constructor() {
        this.im = {
          message: {
            list: () => {
              active += 1;
              maxConcurrent = Math.max(maxConcurrent, active);
              return new Promise((resolve) => {
                pendingLists.push(() => {
                  active -= 1;
                  resolve({ data: { has_more: false, items: [] } });
                });
              });
            },
          },
        };
      }
    },
    EventDispatcher: class {
      register() {
        return this;
      }
    },
    WSClient: class {
      constructor(options) {
        wsOptions = options;
      }
      async start() {}
    },
  };

  const bridge = await startBridge({
    config: {
      appId: 'cli_sweep',
      appSecret: 'sec_sweep',
      feishuDomain: 'feishu',
      webhookUrl: 'https://agent.example.com/hook',
      webhookDisplay: 'https://agent.example.com/...',
      webhookFormat: 'generic',
      webhookTimeoutMs: 15_000,
      allowedOpenIds: ['ou_user'],
      allowedSenderOpenIds: ['ou_user'],
      allowedChatIds: ['oc_sweep_guard'],
      groupRequireMention: true,
      ackEmoji: '',
      doneEmoji: '',
      logLevel: 'silent',
      hitlStorePath: null,
      mediaEnabled: false,
      inboundInboxDir: inboxDir,
      inboundSweepMs: 25,
      inboundSweepBootstrapMs: 60_000,
      inboundSweepMaxPages: 1,
      inboundAckTimeoutMs: 60_000,
    },
    logger,
    sdk,
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
  });
  t.after(() => bridge.stopBackgroundTimers());

  // Wait longer than 2 interval ticks while the initial sweep is still in flight.
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(pendingLists.length, 1, 'overlapping interval ticks must not start concurrent sweeps');
  assert.equal(maxConcurrent, 1);

  // Fire multiple reconnects while sweep 1 is in flight.
  wsOptions.onReconnected();
  wsOptions.onReconnected();
  assert.equal(pendingLists.length, 1);

  // Resolve sweep 1 and stop interval ticks so only the queued reconnect follow-up runs.
  pendingLists[0]();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(pendingLists.length, 2, 'exactly one follow-up sweep should run after reconnect');
  assert.equal(maxConcurrent, 1);

  bridge.stopBackgroundTimers();
  pendingLists[1]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pendingLists.length, 2);
});

// ── V11-T3: Early Flush, append payload, adapter forwarding ──────────────

const T3_T0 = 1_700_000_000_000;
const T3_STEER_MENTIONS = [{ key: '@_bot', id: 'ou_bot', id_type: 'open_id', name: 'bot' }];

function makeCustomInbox(t, options = {}) {
  const dir = tempDir(t);
  return createInboundInbox({
    dir,
    now: () => T3_T0,
    scrubber: (text) => text,
    ...options,
  });
}

function bridgeInboundEvent({
  eventId = 'evt_1',
  messageId = 'om_1',
  chatId = 'oc_1',
  chatType = 'p2p',
  content = undefined,
  mentions = [],
  rootId = '',
  parentId = '',
  messageType = 'text',
  senderOpenId = 'ou_user',
} = {}) {
  return {
    event_id: eventId,
    sender: { sender_type: 'user', sender_id: { open_id: senderOpenId } },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: chatType,
      message_type: messageType,
      content: content ?? JSON.stringify({ text: 'hello' }),
      mentions,
      root_id: rootId,
      parent_id: parentId,
    },
  };
}

async function waitForCondition(predicate, attempts = 1000) {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('waitForCondition timed out');
}

test('V11-T3 Early Flush: a steer message dispatches without waiting for the coalesce window (default on)', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  /** @type {any} */
  let releaseSleep;
  const gate = new Promise((resolve) => {
    releaseSleep = resolve;
  });
  const calls = [];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500 }),
    logger,
    inbox,
    sleep: () => gate,
    nowMs: () => T3_T0,
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body), options });
      return { ok: true, status: 202, text: async () => '' };
    },
  });
  await handler(
    bridgeInboundEvent({
      messageId: 'om_steer',
      mentions: T3_STEER_MENTIONS,
    }),
  );
  await handler.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.message_id, 'om_steer');
  assert.equal(calls[0].body.context_hint.delivery_intent, 'steer');
  assert.equal(inbox.recordFor('om_steer').state, 'dispatched');
  releaseSleep();
});

test('V11-T3 Early Flush: queue intent still waits for the coalesce window', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  /** @type {any} */
  let releaseSleep;
  const gate = new Promise((resolve) => {
    releaseSleep = resolve;
  });
  const calls = [];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500 }),
    logger,
    inbox,
    sleep: () => gate,
    nowMs: () => T3_T0,
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body), options });
      return { ok: true, status: 202, text: async () => '' };
    },
  });
  await handler(bridgeInboundEvent({ messageId: 'om_queue' }));
  await waitForCondition(() => inbox.recordFor('om_queue').enrichment === 'done');
  assert.equal(calls.length, 0);
  assert.equal(inbox.recordFor('om_queue').state, 'received');
  releaseSleep();
  await handler.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.context_hint.delivery_intent, 'queue');
  assert.equal(inbox.recordFor('om_queue').state, 'dispatched');
});

test('V11-T3 Early Flush: a legacy record missing context_hint.delivery_intent is treated as queue and coalesces', async (t) => {
  const realInbox = makeInbox(t);
  const { logger } = captureLogger();
  /** @type {any} */
  let releaseSleep;
  const gate = new Promise((resolve) => {
    releaseSleep = resolve;
  });
  const calls = [];
  const legacyInbox = {
    ...realInbox,
    enqueue(input) {
      const record = realInbox.enqueue(input);
      return {
        ...record,
        context_hint: {
          has_explicit_mention: false,
          thread_root_id: '',
          related_request_id: null,
        },
      };
    },
  };
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500 }),
    logger,
    inbox: legacyInbox,
    sleep: () => gate,
    nowMs: () => T3_T0,
    fetchImpl: async (_url, options) => {
      calls.push(JSON.parse(options.body));
      return { ok: true, status: 202, text: async () => '' };
    },
  });
  await handler(bridgeInboundEvent({ messageId: 'om_legacy' }));
  await waitForCondition(() => realInbox.recordFor('om_legacy').enrichment === 'done');
  assert.equal(calls.length, 0, 'missing delivery_intent must not early flush');
  assert.equal(realInbox.recordFor('om_legacy').state, 'received');
  releaseSleep();
  await handler.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].context_hint.delivery_intent, 'queue');
  assert.equal(realInbox.recordFor('om_legacy').state, 'dispatched');
});

test('V11-T3 Early Flush: inboundEarlyFlush:false makes steer coalesce like queue', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  /** @type {any} */
  let releaseSleep;
  const gate = new Promise((resolve) => {
    releaseSleep = resolve;
  });
  const calls = [];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500, inboundEarlyFlush: false }),
    logger,
    inbox,
    sleep: () => gate,
    nowMs: () => T3_T0,
    fetchImpl: async (_url, options) => {
      calls.push(JSON.parse(options.body));
      return { ok: true, status: 202, text: async () => '' };
    },
  });
  await handler(
    bridgeInboundEvent({
      messageId: 'om_steer_off',
      mentions: T3_STEER_MENTIONS,
    }),
  );
  await waitForCondition(() => inbox.recordFor('om_steer_off').enrichment === 'done');
  assert.equal(calls.length, 0);
  assert.equal(inbox.recordFor('om_steer_off').state, 'received');
  releaseSleep();
  await handler.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].context_hint.delivery_intent, 'steer');
  assert.equal(inbox.recordFor('om_steer_off').state, 'dispatched');
});

test('V11-T3 Early Flush: steer arriving while a dispatch is in flight chains behind single-flight without concurrency', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  /** @type {any} */
  let releaseFirstPost;
  const firstPostGate = new Promise((resolve) => {
    releaseFirstPost = resolve;
  });
  let markFirstStarted;
  const firstStarted = new Promise((resolve) => {
    markFirstStarted = resolve;
  });
  const calls = [];
  let active = 0;
  let maxActive = 0;
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (body.message_id === 'om_first') {
      markFirstStarted();
      await firstPostGate;
    }
    active -= 1;
    return { ok: true, status: 202, text: async () => '' };
  };
  /** @type {any} */
  let releaseSleep;
  const sleepGate = new Promise((resolve) => {
    releaseSleep = resolve;
  });
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500 }),
    logger,
    inbox,
    sleep: () => sleepGate,
    nowMs: () => T3_T0,
    fetchImpl,
  });
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_first',
      messageId: 'om_first',
      mentions: T3_STEER_MENTIONS,
    }),
  );
  await firstStarted;
  assert.equal(calls.length, 1);
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_second',
      messageId: 'om_second',
      mentions: T3_STEER_MENTIONS,
    }),
  );
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(calls.length, 1, 'second steer must not dispatch concurrently');
  assert.equal(maxActive, 1);
  releaseFirstPost();
  await handler.flush();
  assert.equal(calls.length, 2);
  assert.equal(maxActive, 1);
  assert.deepEqual(
    calls.map((body) => body.message_id),
    ['om_first', 'om_second'],
  );
  assert.equal(inbox.recordFor('om_first').state, 'dispatched');
  assert.equal(inbox.recordFor('om_second').state, 'dispatched');
  releaseSleep();
});

test('V11-T3 Early Flush: background enrichment is awaited before early-flush notify', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  /** @type {any} */
  let releaseImage;
  const imageGate = new Promise((resolve) => {
    releaseImage = resolve;
  });
  const calls = [];
  /** @type {any} */
  let releaseSleep;
  const sleepGate = new Promise((resolve) => {
    releaseSleep = resolve;
  });
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500 }),
    logger,
    inbox,
    sleep: () => sleepGate,
    nowMs: () => T3_T0,
    fetchImpl: async (_url, options) => {
      calls.push(JSON.parse(options.body));
      return { ok: true, status: 202, text: async () => '' };
    },
    downloadImage: async ({ imageKey }) => {
      await imageGate;
      return { type: 'image', image_key: imageKey, path: '/tmp/t3.png', bytes: 3, ext: 'png' };
    },
  });
  await handler(
    bridgeInboundEvent({
      messageId: 'om_img_steer',
      messageType: 'image',
      content: JSON.stringify({ image_key: 'img_t3' }),
      mentions: T3_STEER_MENTIONS,
    }),
  );
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(calls.length, 0, 'no dispatch before enrichment settles');
  assert.equal(inbox.recordFor('om_img_steer').state, 'received');
  releaseImage();
  await handler.flush();
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /\/tmp\/t3\.png/);
  assert.match(calls[0].messages[0].text, /image:/);
  assert.equal(inbox.recordFor('om_img_steer').enrichment, 'done');
  assert.equal(inbox.recordFor('om_img_steer').state, 'dispatched');
  releaseSleep();
});

test('V11-T3 Early Flush: batchByRoot=true leaves an open-window queue-only group received while draining the fresh steer group', async (t) => {
  const inbox = makeCustomInbox(t, { batchByRoot: true, coalesceMs: 1500 });
  const { logger } = captureLogger();
  /** @type {any} */
  let releaseWindow;
  const windowGate = new Promise((resolve) => {
    releaseWindow = resolve;
  });
  const calls = [];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500, inboundBatchByRoot: true }),
    logger,
    inbox,
    sleep: () => windowGate,
    nowMs: () => T3_T0,
    fetchImpl: async (_url, options) => {
      calls.push(JSON.parse(options.body));
      return { ok: true, status: 202, text: async () => '' };
    },
  });
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_q',
      messageId: 'om_queue_root',
      rootId: 'root_queue',
      content: JSON.stringify({ text: 'plain queue' }),
    }),
  );
  await waitForCondition(() => inbox.recordFor('om_queue_root').enrichment === 'done');
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_s',
      messageId: 'om_steer_root',
      rootId: 'root_steer',
      mentions: T3_STEER_MENTIONS,
    }),
  );
  await waitForCondition(() => inbox.recordFor('om_steer_root').state === 'dispatched');
  assert.equal(calls.length, 1);
  assert.deepEqual(
    calls[0].messages.map((message) => message.message_id),
    ['om_steer_root'],
  );
  assert.equal(inbox.recordFor('om_queue_root').state, 'received');
  assert.equal(inbox.recordFor('om_queue_root').enrichment, 'done');
  releaseWindow();
  await handler.flush();
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls[1].messages.map((message) => message.message_id),
    ['om_queue_root'],
  );
  assert.equal(inbox.recordFor('om_queue_root').state, 'dispatched');
});

test('V11-T3 Early Flush ride-along: batchByRoot=false shares the fresh chat-wide group with steer', async (t) => {
  const inbox = makeCustomInbox(t, { coalesceMs: 1500 });
  const { logger } = captureLogger();
  /** @type {any} */
  let releaseWindow;
  const windowGate = new Promise((resolve) => {
    releaseWindow = resolve;
  });
  const calls = [];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500 }),
    logger,
    inbox,
    sleep: () => windowGate,
    nowMs: () => T3_T0,
    fetchImpl: async (_url, options) => {
      calls.push(JSON.parse(options.body));
      return { ok: true, status: 202, text: async () => '' };
    },
  });
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_q',
      messageId: 'om_q_root',
      rootId: 'root_a',
      content: JSON.stringify({ text: 'plain queue' }),
    }),
  );
  await waitForCondition(() => inbox.recordFor('om_q_root').enrichment === 'done');
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_s',
      messageId: 'om_s_root',
      rootId: 'root_b',
      mentions: T3_STEER_MENTIONS,
    }),
  );
  await waitForCondition(() => inbox.recordFor('om_s_root').state === 'dispatched');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].messages.map((message) => message.message_id).sort(), ['om_q_root', 'om_s_root']);
  assert.equal(inbox.recordFor('om_q_root').state, 'dispatched');
  assert.equal(inbox.recordFor('om_s_root').state, 'dispatched');
  releaseWindow();
  await handler.flush();
  assert.equal(calls.length, 1, 'ride-along members are not moved to a second batch');
});

test('V11-T3 Early Flush ride-along: batchByRoot=true shares the same trimmed non-empty root with steer', async (t) => {
  const inbox = makeCustomInbox(t, { batchByRoot: true, coalesceMs: 1500 });
  const { logger } = captureLogger();
  /** @type {any} */
  let releaseWindow;
  const windowGate = new Promise((resolve) => {
    releaseWindow = resolve;
  });
  const calls = [];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500, inboundBatchByRoot: true }),
    logger,
    inbox,
    sleep: () => windowGate,
    nowMs: () => T3_T0,
    fetchImpl: async (_url, options) => {
      calls.push(JSON.parse(options.body));
      return { ok: true, status: 202, text: async () => '' };
    },
  });
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_q',
      messageId: 'om_ride_q',
      rootId: ' root_same ',
      content: JSON.stringify({ text: 'plain queue' }),
    }),
  );
  await waitForCondition(() => inbox.recordFor('om_ride_q').enrichment === 'done');
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_s',
      messageId: 'om_ride_s',
      rootId: 'root_same',
      mentions: T3_STEER_MENTIONS,
    }),
  );
  await waitForCondition(() => inbox.recordFor('om_ride_s').state === 'dispatched');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].messages.map((message) => message.message_id).sort(), ['om_ride_q', 'om_ride_s']);
  assert.equal(inbox.recordFor('om_ride_q').state, 'dispatched');
  releaseWindow();
  await handler.flush();
  assert.equal(calls.length, 1);
});

test('V11-T3 Early Flush ride-along: batchByRoot=true shares the empty-root group with steer', async (t) => {
  const inbox = makeCustomInbox(t, { batchByRoot: true, coalesceMs: 1500 });
  const { logger } = captureLogger();
  /** @type {any} */
  let releaseWindow;
  const windowGate = new Promise((resolve) => {
    releaseWindow = resolve;
  });
  const calls = [];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500, inboundBatchByRoot: true }),
    logger,
    inbox,
    sleep: () => windowGate,
    nowMs: () => T3_T0,
    fetchImpl: async (_url, options) => {
      calls.push(JSON.parse(options.body));
      return { ok: true, status: 202, text: async () => '' };
    },
  });
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_q',
      messageId: 'om_empty_q',
      rootId: '',
      content: JSON.stringify({ text: 'plain queue' }),
    }),
  );
  await waitForCondition(() => inbox.recordFor('om_empty_q').enrichment === 'done');
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_s',
      messageId: 'om_empty_s',
      rootId: '',
      mentions: T3_STEER_MENTIONS,
    }),
  );
  await waitForCondition(() => inbox.recordFor('om_empty_s').state === 'dispatched');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].messages.map((message) => message.message_id).sort(), ['om_empty_q', 'om_empty_s']);
  assert.equal(inbox.recordFor('om_empty_q').state, 'dispatched');
  releaseWindow();
  await handler.flush();
  assert.equal(calls.length, 1);
});

test('V11-T3 append payload: batch payload emits top-level append_of and four-field context_hint from the first record', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  let clock = T3_T0;
  const calls = [];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0 }),
    logger,
    inbox,
    sleep: async () => {},
    nowMs: () => clock,
    fetchImpl: async (_url, options) => {
      calls.push({ body: JSON.parse(options.body), options });
      return { ok: true, status: 202, text: async () => '' };
    },
  });
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_1',
      messageId: 'om_first',
      rootId: 'root_t',
      content: JSON.stringify({ text: 'first' }),
    }),
  );
  await handler.flush();
  clock = T3_T0 + 1000;
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_2',
      messageId: 'om_second',
      rootId: 'root_t',
      content: JSON.stringify({ text: 'follow' }),
    }),
  );
  await handler.flush();
  clock = T3_T0 + 2000;
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_3',
      messageId: 'om_third',
      rootId: 'root_t',
      content: JSON.stringify({ text: '/steer now' }),
    }),
  );
  await handler.flush();
  assert.equal(calls.length, 3);
  assert.equal('append_of' in calls[0].body, true);
  assert.equal(calls[0].body.append_of, null);
  assert.deepEqual(calls[0].body.context_hint, {
    has_explicit_mention: false,
    thread_root_id: 'root_t',
    related_request_id: null,
    delivery_intent: 'queue',
  });
  assert.deepEqual(calls[1].body.append_of, {
    batch_id: inbox.recordFor('om_first').batch_id,
    message_ids: ['om_first'],
    root_id: 'root_t',
  });
  assert.equal(calls[1].body.context_hint.delivery_intent, 'queue');
  assert.deepEqual(calls[2].body.append_of, {
    batch_id: inbox.recordFor('om_second').batch_id,
    message_ids: ['om_second'],
    root_id: 'root_t',
  });
  assert.equal(calls[2].body.context_hint.delivery_intent, 'steer');
  for (const call of calls) {
    assert.equal(call.body.event_type, 'im.message.receive_v1');
    assert.equal(typeof call.body.received_at, 'string');
    assert.ok(Array.isArray(call.body.messages));
    assert.equal('append_of' in call.body, true);
    assert.equal('context_hint' in call.body, true);
  }
});

test('V11-T3 append payload: orca-inbound webhook format forwards append_of and context_hint', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  let clock = T3_T0;
  const calls = [];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0, webhookFormat: 'orca-inbound' }),
    logger,
    inbox,
    sleep: async () => {},
    nowMs: () => clock,
    fetchImpl: async (_url, options) => {
      calls.push(JSON.parse(options.body));
      return { ok: true, status: 202, text: async () => '' };
    },
  });
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_1',
      messageId: 'om_a',
      rootId: 'root_orca',
      content: JSON.stringify({ text: 'first' }),
    }),
  );
  await handler.flush();
  clock = T3_T0 + 1000;
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_2',
      messageId: 'om_b',
      rootId: 'root_orca',
      content: JSON.stringify({ text: 'second' }),
    }),
  );
  await handler.flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].append_of, null);
  assert.deepEqual(calls[0].context_hint, {
    has_explicit_mention: false,
    thread_root_id: 'root_orca',
    related_request_id: null,
    delivery_intent: 'queue',
  });
  assert.deepEqual(calls[1].append_of, {
    batch_id: inbox.recordFor('om_a').batch_id,
    message_ids: ['om_a'],
    root_id: 'root_orca',
  });
  assert.equal(calls[1].context_hint.has_explicit_mention, false);
  assert.equal(calls[1].context_hint.delivery_intent, 'queue');
  assert.equal(calls[1].chat_id, 'oc_1');
  assert.deepEqual(
    calls[1].messages.map((message) => message.message_id),
    ['om_b'],
  );
});

test('V11-T3 append wiring: startBridge passes AGENT_LARK_INBOUND_APPEND_MERGE through to the inbox', async (t) => {
  const cases = [
    { label: 'default on', overrides: {}, expectObject: true },
    { label: 'explicit false', overrides: { inboundAppendMerge: false }, expectObject: false },
  ];
  for (const entry of cases) {
    const dir = tempDir(t);
    const { logger } = captureLogger();
    /** @type {any} */
    let registered = null;
    const fetchBodies = [];
    class FakeClient {
      constructor() {
        this.im = {
          message: {
            list: async () => ({ data: { has_more: false, items: [] } }),
            patch: async () => ({ code: 0 }),
            get: async () => ({ code: 0, data: { items: [] } }),
          },
          messageReaction: {
            create: async () => ({ code: 0 }),
            delete: async () => ({ code: 0 }),
            list: async () => ({ code: 0, data: { items: [] } }),
          },
        };
      }
    }
    class FakeEventDispatcher {
      register(handlers) {
        registered = handlers;
        return this;
      }
    }
    class FakeWSClient {
      async start() {}
      close() {}
    }
    const bridge = await startBridge({
      config: makeConfig({
        inboundInboxDir: dir,
        inboundSweepMs: 0,
        inboundAckTimeoutMs: 0,
        inboundCoalesceMs: 0,
        hitlStorePath: null,
        ...entry.overrides,
      }),
      logger,
      sdk: {
        Client: FakeClient,
        WSClient: FakeWSClient,
        EventDispatcher: FakeEventDispatcher,
        Domain: { Feishu: 'feishu' },
        LoggerLevel: { debug: 0, info: 1, warn: 2, error: 3 },
      },
      fetchImpl: async (_url, options) => {
        fetchBodies.push(JSON.parse(options.body));
        return { ok: true, status: 202, text: async () => '' };
      },
    });
    try {
      const receive = registered['im.message.receive_v1'];
      await receive(
        bridgeInboundEvent({
          eventId: 'evt_1',
          messageId: 'om_w1',
          rootId: 'root_w',
          content: JSON.stringify({ text: 'first' }),
        }),
      );
      await bridge.handler.flush();
      await receive(
        bridgeInboundEvent({
          eventId: 'evt_2',
          messageId: 'om_w2',
          rootId: 'root_w',
          content: JSON.stringify({ text: 'second' }),
        }),
      );
      await bridge.handler.flush();
      assert.equal(fetchBodies.length, 2, entry.label);
      assert.equal(fetchBodies[0].append_of, null, entry.label);
      if (entry.expectObject) {
        assert.deepEqual(
          fetchBodies[1].append_of,
          {
            batch_id: bridge.inbox.recordFor('om_w1').batch_id,
            message_ids: ['om_w1'],
            root_id: 'root_w',
          },
          entry.label,
        );
      } else {
        assert.equal(fetchBodies[1].append_of, null, entry.label);
        assert.equal(bridge.inbox.recordFor('om_w2').append_of, null, entry.label);
      }
    } finally {
      bridge.stopBackgroundTimers();
    }
  }
});

test('V11-T3 sweep: deleted list items are skipped without enqueue while the cursor advances', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const calls = [];
  const deletedItem = listItem({
    message_id: 'om_deleted',
    create_time: 1_700_000_000_900,
    deleted: true,
  });
  const validItem = listItem({
    message_id: 'om_valid',
    create_time: 1_700_000_000_800,
  });
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    inbox,
    sleep: async () => {},
    nowMs: () => 1_700_000_100_000,
    fetchImpl: async (_url, options) => {
      calls.push(JSON.parse(options.body));
      return { ok: true, status: 202, text: async () => '' };
    },
  });
  const client = {
    im: {
      message: {
        list: async () => ({
          data: { has_more: false, items: [deletedItem, validItem] },
        }),
      },
    },
  };
  await runInboundSweep({
    inbox,
    config: makeConfig(),
    client,
    logger,
    handler,
    nowMs: () => 1_700_000_100_000,
  });
  await handler.flush();
  assert.throws(() => inbox.recordFor('om_deleted'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].message_id, 'om_valid');
  assert.equal(inbox.recordFor('om_valid').state, 'dispatched');
  assert.equal(inbox.sweepCursor('oc_1'), 1_700_000_000_900);
});

test('regression: handler.tick() executes 1 directory scan per cycle across 50 chats', async (t) => {
  const dir = tempDir(t);
  let readdirCount = 0;
  const now = 1_700_000_000_000;
  const inbox = createInboundInbox({
    dir,
    now: () => now,
    scrubber: (text) => text,
    ackTimeoutMs: 60_000,
    coalesceMs: 0,
    readdirSync: (target) => {
      readdirCount += 1;
      return fs.readdirSync(target);
    },
  });

  // Seed 50 chats with 2 dispatched (not yet timed out) messages each = 100 messages across 50 chats.
  for (let c = 0; c < 50; c += 1) {
    const chatId = `oc_chat_${c}`;
    for (let m = 0; m < 2; m += 1) {
      const msgId = `om_${c}_${m}`;
      inbox.enqueue({
        message_id: msgId,
        chat_id: chatId,
        chat_type: 'p2p',
        sender_open_id: 'ou_user',
        message_type: 'text',
        text: `msg ${msgId}`,
        at: now,
      });
      inbox.claimEnrichment(msgId, { at: now });
      inbox.completeEnrichment(msgId, { text: `msg ${msgId}`, at: now });
    }
    const claimed = inbox.claimBatch(chatId, { at: now });
    inbox.markDispatched(
      claimed.map((r) => r.message_id),
      { batchId: claimed[0].batch_id, at: now },
    );
  }

  const { logger } = captureLogger();
  const handler = createIncomingHandler({
    config: makeConfig({ inboundAckTimeoutMs: 60_000, inboundCoalesceMs: 0 }),
    logger,
    inbox,
    nowMs: () => now + 1_000,
    sleep: async () => {},
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
  });

  readdirCount = 0;
  handler.tick({ at: now + 1_000 });
  assert.equal(readdirCount, 2, 'tick() must scan active/ and legacy root once each across 50 chats');
});

test('regression: startBridge() schedules inbox.gc(), sanitizes GC errors, and clears timer in stopBackgroundTimers()', async (t) => {
  const dir = tempDir(t);
  const { lines, logger } = captureLogger();
  class FakeClient {
    constructor() {
      this.im = {
        message: {
          list: async () => ({ data: { has_more: false, items: [] } }),
          patch: async () => ({ code: 0 }),
          get: async () => ({ code: 0, data: { items: [] } }),
        },
        messageReaction: {
          create: async () => ({ code: 0 }),
          delete: async () => ({ code: 0 }),
          list: async () => ({ code: 0, data: { items: [] } }),
        },
      };
    }
  }
  class FakeEventDispatcher {
    register() {
      return this;
    }
  }
  class FakeWSClient {
    async start() {}
    close() {}
  }

  // Pre-seed a record with 4 revisions so GC (default maxRevisionsPerRecord=2) prunes r1..r2.
  const seed = createInboundInbox({
    dir,
    now: () => 1_700_000_000_000,
    scrubber: (text) => text,
    coalesceMs: 0,
  });
  seed.enqueue({
    message_id: 'om_gc_sched',
    chat_id: 'oc_1',
    chat_type: 'p2p',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'hello',
  });
  seed.claimEnrichment('om_gc_sched', { at: 1_700_000_000_000 });
  seed.completeEnrichment('om_gc_sched', { text: 'hello', at: 1_700_000_000_000 });
  seed.claimBatch('oc_1', { at: 1_700_000_000_000 });
  seed.releaseClaim(['om_gc_sched'], { at: 1_700_000_000_001, error: 'retry' });
  const activeDir = path.join(dir, 'active');
  assert.equal(
    fs.readdirSync(activeDir).filter((name) => name.endsWith('.json')).length,
    5,
    '5 revisions before scheduled GC',
  );

  const secret = 'app-secret-value';
  const bridge = await startBridge({
    config: makeConfig({
      appSecret: secret,
      inboundInboxDir: dir,
      inboundSweepMs: 0,
      inboundAckTimeoutMs: 0,
      inboundCoalesceMs: 0,
      inboundGcMs: 25,
      hitlStorePath: null,
    }),
    logger,
    sdk: {
      Client: FakeClient,
      WSClient: FakeWSClient,
      EventDispatcher: FakeEventDispatcher,
      Domain: { Feishu: 'feishu' },
      LoggerLevel: { debug: 0, info: 1, warn: 2, error: 3 },
    },
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
  });

  try {
    // Wait for scheduled GC to prune r1..r3, leaving r4..r5.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(
      fs.readdirSync(activeDir).filter((name) => name.endsWith('.json')).length,
      2,
      'scheduled GC timer pruned older revisions to maxRevisionsPerRecord=2',
    );

    // Inject a GC failure containing a configured secret and verify it is sanitized without crashing.
    let gcErrorCalls = 0;
    bridge.inbox.gc = () => {
      gcErrorCalls += 1;
      throw new Error(`gc failed with ${secret}`);
    };
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.ok(gcErrorCalls >= 1, 'scheduled GC continued firing');
    const warnLine = lines.find((line) => line.includes('inbound inbox gc failed'));
    assert.ok(warnLine, 'GC failure was logged');
    assert.equal(warnLine.includes(secret), false, 'GC error log must sanitize configured secrets');
  } finally {
    bridge.stopBackgroundTimers();
  }

  // Verify stopBackgroundTimers() cleared the GC timer.
  let callsAfterStop = 0;
  bridge.inbox.gc = () => {
    callsAfterStop += 1;
    return { removed: 0, prunedRevisions: 0 };
  };
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(callsAfterStop, 0, 'stopBackgroundTimers() must clear the GC timer');
});

test('regression: runInboundSweep performs 1 snapshot scan and matches listByChat newest-first chat_type', async (t) => {
  const dir = tempDir(t);
  let clock = 1_700_000_000_000;
  let readdirCount = 0;
  const inbox = createInboundInbox({
    dir,
    now: () => clock,
    scrubber: (text) => text,
    readdirSync: (target) => {
      readdirCount += 1;
      return fs.readdirSync(target);
    },
  });

  // Seed 8 chats, including tie-breaking cases for newest non-empty chat_type:
  // - oc_0: older non-empty 'group', newer empty '' -> must pick 'group'
  // - oc_1: same received_at, higher state_version 'p2p' vs lower state_version 'group' -> must pick 'p2p'
  // - oc_2: same received_at and state_version, higher message_id 'om_z' ('p2p') vs 'om_a' ('group') -> must pick 'p2p'
  clock = 1_700_000_001_000;
  inbox.enqueue({ message_id: 'om_c0_old', chat_id: 'oc_0', chat_type: 'group', text: 'old' });
  clock = 1_700_000_002_000;
  inbox.enqueue({ message_id: 'om_c0_new', chat_id: 'oc_0', chat_type: '', text: 'new empty type' });

  clock = 1_700_000_003_000;
  inbox.enqueue({ message_id: 'om_c1_v1', chat_id: 'oc_1', chat_type: 'group', text: 'v1' });
  inbox.enqueue({ message_id: 'om_c1_v2', chat_id: 'oc_1', chat_type: 'p2p', text: 'v2' });
  inbox.claimEnrichment('om_c1_v2', { at: clock }); // bumps state_version to 2

  clock = 1_700_000_004_000;
  inbox.enqueue({ message_id: 'om_a', chat_id: 'oc_2', chat_type: 'group', text: 'a' });
  inbox.enqueue({ message_id: 'om_z', chat_id: 'oc_2', chat_type: 'p2p', text: 'z' });

  for (let i = 3; i < 8; i += 1) {
    clock = 1_700_000_005_000 + i;
    inbox.enqueue({ message_id: `om_c${i}`, chat_id: `oc_${i}`, chat_type: 'group', text: 'hi' });
  }

  let snapshotCalls = 0;
  let listChatIdsCalls = 0;
  let listByChatCalls = 0;
  const origSnapshot = inbox.snapshot.bind(inbox);
  const trackedInbox = {
    ...inbox,
    snapshot() {
      snapshotCalls += 1;
      return origSnapshot();
    },
    listChatIds() {
      listChatIdsCalls += 1;
      return inbox.listChatIds();
    },
    listByChat(chatId) {
      listByChatCalls += 1;
      return inbox.listByChat(chatId);
    },
  };

  const { logger } = captureLogger();
  const seenChatTypes = new Map();
  const client = {
    im: {
      message: {
        list: async ({ params }) => ({
          data: {
            has_more: false,
            items: [
              listItem({
                message_id: `om_swept_${params.container_id}`,
                chat_id: params.container_id,
                chat_type: undefined,
                create_time: 1_700_000_010_000,
              }),
            ],
          },
        }),
      },
    },
  };

  readdirCount = 0;
  const res = await runInboundSweep({
    inbox: trackedInbox,
    config: makeConfig({ allowedChatIds: [] }),
    client,
    logger,
    handler: async (event) => {
      seenChatTypes.set(event.message.chat_id, event.message.chat_type);
      return { status: 'ignored' };
    },
    nowMs: () => 1_700_000_020_000,
  });

  assert.equal(res.chats, 8);
  assert.equal(snapshotCalls, 1, 'runInboundSweep must call snapshot() exactly once');
  assert.equal(listChatIdsCalls, 0, 'runInboundSweep must not call listChatIds() when snapshot() exists');
  assert.equal(listByChatCalls, 0, 'runInboundSweep must not call listByChat() when snapshot() exists');
  assert.equal(readdirCount, 2, 'runInboundSweep must scan active/ and legacy root once each across all chats');
  assert.equal(seenChatTypes.get('oc_0'), 'group');
  assert.equal(seenChatTypes.get('oc_1'), 'p2p');
  assert.equal(seenChatTypes.get('oc_2'), 'p2p');
  for (let i = 3; i < 8; i += 1) {
    assert.equal(seenChatTypes.get(`oc_${i}`), 'group');
  }
});

test('regression: runInboundSweep falls back to listChatIds and listByChat when test double omits snapshot()', async () => {
  const { logger } = captureLogger();
  let listChatIdsCalls = 0;
  let listByChatCalls = 0;
  const fakeInbox = {
    listChatIds() {
      listChatIdsCalls += 1;
      return ['oc_fb'];
    },
    listByChat() {
      listByChatCalls += 1;
      return [{ chat_id: 'oc_fb', chat_type: 'p2p' }];
    },
    sweepCursor() {
      return 0;
    },
  };
  let observedChatType = null;
  const client = {
    im: {
      message: {
        list: async () => ({
          data: {
            has_more: false,
            items: [listItem({ message_id: 'om_fb_1', chat_id: 'oc_fb', chat_type: undefined })],
          },
        }),
      },
    },
  };
  const res = await runInboundSweep({
    inbox: fakeInbox,
    config: makeConfig({ allowedChatIds: [] }),
    client,
    logger,
    handler: async (event) => {
      observedChatType = event.message.chat_type;
      return { status: 'ignored' };
    },
    nowMs: () => 1_700_000_020_000,
  });
  assert.equal(res.chats, 1);
  assert.equal(listChatIdsCalls, 1);
  assert.equal(listByChatCalls, 1);
  assert.equal(observedChatType, 'p2p');
});

test('runInboundSweep bounds concurrent list calls to inboundSweepConcurrency and keeps per-chat pagination sequential', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const chatIds = ['oc_1', 'oc_2', 'oc_3', 'oc_4', 'oc_5', 'oc_6'];
  const concurrencyLimit = 3;

  let inFlight = 0;
  let maxInFlight = 0;
  const perChatInFlight = new Map();
  const maxPerChatInFlight = new Map();
  const deliveredByChat = new Map();

  const client = {
    im: {
      message: {
        list: async ({ params }) => {
          const chatId = params.container_id;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          const chatCount = (perChatInFlight.get(chatId) ?? 0) + 1;
          perChatInFlight.set(chatId, chatCount);
          maxPerChatInFlight.set(chatId, Math.max(maxPerChatInFlight.get(chatId) ?? 0, chatCount));

          await new Promise((resolve) => setTimeout(resolve, 15));

          inFlight -= 1;
          perChatInFlight.set(chatId, (perChatInFlight.get(chatId) ?? 1) - 1);

          const chatNum = Number(chatId.slice(3));
          const baseTime = 1_700_000_000_000 + chatNum * 1000;
          if (!params.page_token) {
            return {
              data: {
                has_more: true,
                page_token: `tok_${chatId}_2`,
                items: [
                  listItem({
                    message_id: `om_${chatId}_1`,
                    chat_id: chatId,
                    create_time: baseTime + 100,
                  }),
                ],
              },
            };
          }
          assert.equal(params.page_token, `tok_${chatId}_2`);
          return {
            data: {
              has_more: false,
              items: [
                listItem({
                  message_id: `om_${chatId}_2`,
                  chat_id: chatId,
                  create_time: baseTime + 200,
                }),
              ],
            },
          };
        },
      },
    },
  };

  const result = await runInboundSweep({
    inbox,
    config: makeConfig({
      allowedChatIds: chatIds,
      inboundSweepConcurrency: concurrencyLimit,
    }),
    client,
    logger,
    handler: async (event) => {
      const chatId = event.message.chat_id;
      const list = deliveredByChat.get(chatId) ?? [];
      list.push(event.message.message_id);
      deliveredByChat.set(chatId, list);
    },
    nowMs: () => 1_700_000_100_000,
  });

  assert.equal(result.chats, chatIds.length);
  assert.equal(maxInFlight, concurrencyLimit, 'should saturate up to concurrency limit without exceeding it');
  for (const chatId of chatIds) {
    assert.equal(maxPerChatInFlight.get(chatId), 1, `pages for ${chatId} must remain sequential`);
    assert.deepEqual(deliveredByChat.get(chatId), [`om_${chatId}_1`, `om_${chatId}_2`]);
    const chatNum = Number(chatId.slice(3));
    assert.equal(inbox.sweepCursor(chatId), 1_700_000_000_000 + chatNum * 1000 + 200);
  }
});

test('runInboundSweep isolates page-read and handler errors to failing chats while concurrent healthy chats advance', async (t) => {
  const inbox = makeInbox(t);
  const { lines, logger } = captureLogger();
  const chatIds = ['oc_ok_1', 'oc_read_fail', 'oc_handler_fail', 'oc_ok_2'];

  const client = {
    im: {
      message: {
        list: async ({ params }) => {
          const chatId = params.container_id;
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (chatId === 'oc_read_fail') {
            throw new Error('simulated Feishu list failure');
          }
          const ts =
            chatId === 'oc_ok_1' ? 1_700_000_001_000 : chatId === 'oc_ok_2' ? 1_700_000_002_000 : 1_700_000_003_000;
          return {
            data: {
              has_more: false,
              items: [
                listItem({
                  message_id: `om_${chatId}`,
                  chat_id: chatId,
                  create_time: ts,
                }),
              ],
            },
          };
        },
      },
    },
  };

  const result = await runInboundSweep({
    inbox,
    config: makeConfig({
      allowedChatIds: chatIds,
      inboundSweepConcurrency: 4,
    }),
    client,
    logger,
    handler: async (event) => {
      if (event.message.chat_id === 'oc_handler_fail') {
        throw new Error('simulated enqueue failure');
      }
    },
    nowMs: () => 1_700_000_100_000,
  });

  assert.equal(result.chats, 4);
  assert.equal(inbox.sweepCursor('oc_ok_1'), 1_700_000_001_000);
  assert.equal(inbox.sweepCursor('oc_ok_2'), 1_700_000_002_000);
  assert.equal(inbox.sweepCursor('oc_read_fail'), 0, 'page-read failure must not advance cursor');
  assert.equal(inbox.sweepCursor('oc_handler_fail'), 0, 'handler failure must not advance cursor');
  assert.ok(lines.some((line) => line.includes('inbound sweep page read failed; aborting chat')));
  assert.ok(
    lines.some((line) => line.includes('inbound sweep enqueue failed; aborting chat without advancing cursor')),
  );
});

test('runInboundSweep sweeps 8 chats significantly faster with concurrency 4 than concurrency 1', async (t) => {
  const chatIds = Array.from({ length: 8 }, (_, idx) => `oc_bench_${idx + 1}`);
  const pageDelayMs = 20;

  async function measure(concurrency) {
    const inbox = makeInbox(t);
    const { logger } = captureLogger();
    let inFlight = 0;
    let maxInFlight = 0;
    const client = {
      im: {
        message: {
          list: async ({ params }) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((resolve) => setTimeout(resolve, pageDelayMs));
            inFlight -= 1;
            const chatId = params.container_id;
            if (!params.page_token) {
              return {
                data: {
                  has_more: true,
                  page_token: 'p2',
                  items: [
                    listItem({
                      message_id: `om_${chatId}_1`,
                      chat_id: chatId,
                      create_time: 1_700_000_000_100,
                    }),
                  ],
                },
              };
            }
            return {
              data: {
                has_more: false,
                items: [
                  listItem({
                    message_id: `om_${chatId}_2`,
                    chat_id: chatId,
                    create_time: 1_700_000_000_200,
                  }),
                ],
              },
            };
          },
        },
      },
    };
    const start = performance.now();
    const res = await runInboundSweep({
      inbox,
      config: makeConfig({
        allowedChatIds: chatIds,
        inboundSweepConcurrency: concurrency,
      }),
      client,
      logger,
      handler: async () => {},
      nowMs: () => 1_700_000_100_000,
    });
    const elapsedMs = performance.now() - start;
    assert.equal(res.chats, chatIds.length);
    for (const chatId of chatIds) {
      assert.equal(inbox.sweepCursor(chatId), 1_700_000_000_200);
    }
    return { elapsedMs, maxInFlight };
  }

  const serial = await measure(1);
  const pooled = await measure(4);

  assert.equal(serial.maxInFlight, 1);
  assert.equal(pooled.maxInFlight, 4);
  assert.ok(
    pooled.elapsedMs < serial.elapsedMs * 0.6,
    `expected K=4 (${pooled.elapsedMs.toFixed(1)}ms) to be significantly faster than K=1 (${serial.elapsedMs.toFixed(1)}ms)`,
  );
});

test('regression: handler.tick() at T+1000ms does not split a 1500ms coalesce burst across T+0ms and T+1200ms', async (t) => {
  let clock = T3_T0;
  const inbox = makeInbox(t, { now: () => clock, coalesceMs: 1_500 });
  const { logger } = captureLogger();
  /** @type {(value?: any) => void} */
  let releaseWindow = () => {};
  const windowGate = new Promise((resolve) => {
    releaseWindow = resolve;
  });
  const calls = [];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1_500 }),
    logger,
    inbox,
    nowMs: () => clock,
    sleep: () => windowGate,
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body), options });
      return { ok: true, status: 202, text: async () => '' };
    },
  });

  // T+0 ms: first message arrives and opens the 1,500 ms coalesce window.
  await handler(
    bridgeInboundEvent({ eventId: 'evt_c1', messageId: 'om_c1', content: JSON.stringify({ text: 'part 1' }) }),
  );
  await waitForCondition(() => inbox.recordFor('om_c1').enrichment === 'done');

  // T+1000 ms: 1-second tick fires while the coalesce window is open.
  clock = T3_T0 + 1_000;
  handler.tick({ at: clock });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 0, 'tick() at T+1000ms must not prematurely dispatch om_c1');
  assert.equal(inbox.recordFor('om_c1').state, 'received');

  // T+1200 ms: second message arrives in the same coalesce window.
  clock = T3_T0 + 1_200;
  await handler(
    bridgeInboundEvent({ eventId: 'evt_c2', messageId: 'om_c2', content: JSON.stringify({ text: 'part 2' }) }),
  );
  await waitForCondition(() => inbox.recordFor('om_c2').enrichment === 'done');
  assert.equal(calls.length, 0, 'no webhook call before coalesce window closes');

  // T+1500 ms: coalesce window closes and delivers both messages in one webhook batch.
  clock = T3_T0 + 1_500;
  releaseWindow();
  await handler.flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(
    calls[0].body.messages.map((m) => m.message_id),
    ['om_c1', 'om_c2'],
  );
  assert.equal(inbox.recordFor('om_c1').state, 'dispatched');
  assert.equal(inbox.recordFor('om_c2').state, 'dispatched');
});

test('regression: handler.tick() defers received queue records younger than coalesceMs even without an active window', async (t) => {
  let clock = T3_T0;
  const inbox = makeInbox(t, { now: () => clock, coalesceMs: 1_500 });
  const { logger } = captureLogger();
  const calls = [];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1_500 }),
    logger,
    inbox,
    nowMs: () => clock,
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body), options });
      return { ok: true, status: 202, text: async () => '' };
    },
  });

  // Seed directly into inbox without going through handler (no coalesceWindows entry).
  inbox.enqueue({
    message_id: 'om_recovered',
    chat_id: 'oc_1',
    chat_type: 'p2p',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'recovered',
    raw_content: JSON.stringify({ text: 'recovered' }),
    mentions: [],
  });
  inbox.claimEnrichment('om_recovered', { at: clock });
  inbox.completeEnrichment('om_recovered', { text: 'recovered', at: clock });

  clock = T3_T0 + 1_000;
  handler.tick({ at: clock });
  await handler.flush();
  assert.equal(calls.length, 0, 'tick() must skip fresh queue record within coalesceMs');

  clock = T3_T0 + 1_500;
  handler.tick({ at: clock });
  await handler.flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(
    calls[0].body.messages.map((m) => m.message_id),
    ['om_recovered'],
  );
});

test('regression: steer message inside open coalesce window flushes immediately while queue stays windowed across tick()', async (t) => {
  let clock = T3_T0;
  const inbox = makeInbox(t, { now: () => clock, coalesceMs: 1_500, batchByRoot: true });
  const { logger } = captureLogger();
  /** @type {(value?: any) => void} */
  let releaseWindow = () => {};
  const windowGate = new Promise((resolve) => {
    releaseWindow = resolve;
  });
  const calls = [];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1_500, inboundEarlyFlush: true, inboundBatchByRoot: true }),
    logger,
    inbox,
    nowMs: () => clock,
    sleep: () => windowGate,
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body), options });
      return { ok: true, status: 202, text: async () => '' };
    },
  });

  await handler(bridgeInboundEvent({ eventId: 'evt_q', messageId: 'om_q', rootId: 'root_q' }));
  await waitForCondition(() => inbox.recordFor('om_q').enrichment === 'done');

  clock = T3_T0 + 500;
  await handler(
    bridgeInboundEvent({
      eventId: 'evt_s',
      messageId: 'om_s',
      rootId: 'root_s',
      mentions: T3_STEER_MENTIONS,
    }),
  );
  await waitForCondition(() => calls.length === 1);
  assert.deepEqual(
    calls[0].body.messages.map((m) => m.message_id),
    ['om_s'],
  );
  assert.equal(inbox.recordFor('om_q').state, 'received');

  clock = T3_T0 + 1_000;
  handler.tick({ at: clock });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1, 'tick() at T+1000ms must still keep om_q coalesced');

  clock = T3_T0 + 1_500;
  releaseWindow();
  await handler.flush();
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls[1].body.messages.map((m) => m.message_id),
    ['om_q'],
  );
});

test('regression: stopBackgroundTimers() cancels active coalesceWindows timers so no post-shutdown webhook fires', async (t) => {
  const dir = tempDir(t);
  const { logger } = captureLogger();
  const calls = [];

  class FakeClient {
    constructor() {
      this.im = {
        message: {
          list: async () => ({ data: { has_more: false, items: [] } }),
          patch: async () => ({ code: 0 }),
          get: async () => ({ code: 0, data: { items: [] } }),
        },
        messageReaction: {
          create: async () => ({ code: 0 }),
          delete: async () => ({ code: 0 }),
          list: async () => ({ code: 0, data: { items: [] } }),
        },
      };
    }
  }
  class FakeEventDispatcher {
    register() {
      return this;
    }
  }
  class FakeWSClient {
    async start() {}
    close() {}
  }

  const bridge = await startBridge({
    config: makeConfig({
      inboundInboxDir: dir,
      inboundCoalesceMs: 80,
      inboundSweepMs: 0,
      inboundAckTimeoutMs: 0,
      inboundGcMs: 0,
      hitlStorePath: null,
    }),
    logger,
    sdk: {
      Client: FakeClient,
      EventDispatcher: FakeEventDispatcher,
      WSClient: FakeWSClient,
      Domain: { Feishu: 'feishu', Lark: 'lark' },
      LoggerLevel: { debug: 4, info: 3, warn: 2, error: 1 },
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body), options });
      return { ok: true, status: 202, text: async () => '' };
    },
  });
  t.after(() => bridge.stopBackgroundTimers());

  await bridge.handler(
    bridgeInboundEvent({
      eventId: 'evt_shutdown',
      messageId: 'om_shutdown',
      content: JSON.stringify({ text: 'arrived right before shutdown' }),
    }),
  );
  await waitForCondition(() => bridge.inbox.recordFor('om_shutdown').enrichment === 'done');
  assert.equal(calls.length, 0);

  // Shut down before the 80ms coalesce window closes.
  bridge.stopBackgroundTimers();

  // Wait past the coalesce window to verify no stray post-shutdown notify() fires.
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(calls.length, 0, 'cancelled coalesce window must not dispatch after stopBackgroundTimers()');
  assert.equal(bridge.inbox.recordFor('om_shutdown').state, 'received');
});

test('regression: dispatchChat() reuses snapshot across groupIndex >= 1 without rescanning active/', async (t) => {
  const dir = tempDir(t);
  let clock = 1_700_000_000_000;
  let activeReaddirs = 0;
  const activeDir = path.join(dir, 'active');
  const inbox = createInboundInbox({
    dir,
    now: () => ++clock,
    scrubber: (text) => text,
    coalesceMs: 0,
    batchByRoot: true,
    appendMerge: true,
    readdirSync: (target) => {
      if (target === activeDir) activeReaddirs += 1;
      return fs.readdirSync(target);
    },
  });

  // Seed 3 distinct thread-root batches in the same chat so dispatchChat drains groupIndex 0, 1, 2.
  for (const [id, root] of [
    ['om_multi_1', 'root_1'],
    ['om_multi_2', 'root_2'],
    ['om_multi_3', 'root_3'],
  ]) {
    inbox.enqueue({
      message_id: id,
      chat_id: 'oc_drain',
      chat_type: 'group',
      sender_open_id: 'ou_user',
      message_type: 'text',
      text: `msg ${id}`,
      root_id: root,
    });
    inbox.claimEnrichment(id, { at: clock });
    inbox.completeEnrichment(id, { text: `msg ${id}`, at: clock });
  }

  let snapshotCalls = 0;
  let claimCalls = 0;
  let claimCallsWithRecords = 0;
  const origSnapshot = inbox.snapshot.bind(inbox);
  const origClaimBatch = inbox.claimBatch.bind(inbox);
  const trackedInbox = {
    ...inbox,
    snapshot() {
      snapshotCalls += 1;
      return origSnapshot();
    },
    claimBatch(chatId, options) {
      claimCalls += 1;
      if (Array.isArray(options?.records)) claimCallsWithRecords += 1;
      return origClaimBatch(chatId, options);
    },
  };

  const { logger } = captureLogger();
  const dispatchedBatches = [];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0, inboundBatchByRoot: true }),
    logger,
    inbox: trackedInbox,
    nowMs: () => ++clock,
    sleep: async () => {},
    fetchImpl: async (_url, init) => {
      dispatchedBatches.push(JSON.parse(String(init?.body ?? '{}')));
      return { ok: true, status: 202, text: async () => '' };
    },
  });

  activeReaddirs = 0;
  handler.tick({ at: clock });
  await handler.flush();
  const activeReaddirsDuringDispatch = activeReaddirs;

  assert.equal(dispatchedBatches.length, 3, 'all 3 topic batches must be dispatched');
  assert.equal(snapshotCalls, 2, '1 snapshot in tick() + 1 snapshot in dispatchChat()');
  assert.equal(claimCalls, 4, '3 successful claims + 1 empty terminating claim');
  assert.equal(claimCallsWithRecords, 4, 'every claimBatch call (including groupIndex >= 1) must receive records');
  // 1 scan in tick() + 1 scan in dispatchChat() + 3 claimBatch publish() + 3 assertDispatchable() + 3 markDispatched() readRecord() + 3 markDispatched publish() = 14 active/ reads.
  // Crucially, ZERO liveRecords() rescans on groupIndex >= 1.
  assert.equal(
    activeReaddirsDuringDispatch,
    14,
    `expected no extra liveRecords() rescans, got ${activeReaddirsDuringDispatch}`,
  );
  assert.equal(inbox.recordFor('om_multi_1').state, 'dispatched');
  assert.equal(inbox.recordFor('om_multi_2').state, 'dispatched');
  assert.equal(inbox.recordFor('om_multi_3').state, 'dispatched');
});

test('regression: transient INBOX_IO_ERROR and INBOX_CAS_CONFLICT on inbox.enqueue leave DedupeCache clean for WS retry', async (t) => {
  const inbox = makeInbox(t);
  const dedupe = new DedupeCache({ now: () => 1_700_000_000_000 });
  const { logger } = captureLogger();

  let enqueueCalls = 0;
  const origEnqueue = inbox.enqueue.bind(inbox);
  const flakyInbox = {
    ...inbox,
    enqueue(input) {
      enqueueCalls += 1;
      if (enqueueCalls === 1) {
        const err = new Error('transient disk error');
        /** @type {any} */ (err).code = 'INBOX_IO_ERROR';
        throw err;
      }
      if (enqueueCalls === 2) {
        const err = new Error('transient cas conflict');
        /** @type {any} */ (err).code = 'INBOX_CAS_CONFLICT';
        /** @type {any} */ (err).conflict = true;
        throw err;
      }
      return origEnqueue(input);
    },
  };

  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    dedupe,
    inbox: flakyInbox,
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
    sleep: async () => {},
  });

  const makeWsEvent = (eventId) => ({
    event_id: eventId,
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
    message: {
      message_id: 'om_retry_1',
      chat_id: 'oc_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'hello durable retry' }),
    },
  });

  await assert.rejects(() => handler(makeWsEvent('evt_io_1')), { code: 'INBOX_IO_ERROR' });
  assert.equal(dedupe.size, 0, 'failed INBOX_IO_ERROR must not poison DedupeCache');
  assert.equal(inbox.snapshot().length, 0);

  await assert.rejects(() => handler(makeWsEvent('evt_cas_2')), { code: 'INBOX_CAS_CONFLICT' });
  assert.equal(dedupe.size, 0, 'failed INBOX_CAS_CONFLICT must not poison DedupeCache');
  assert.equal(inbox.snapshot().length, 0);

  const persisted = await handler(makeWsEvent('evt_ok_3'));
  assert.equal(persisted.status, 'persisted');
  assert.equal(persisted.record.message_id, 'om_retry_1');
  assert.equal(inbox.recordFor('om_retry_1').state, 'received');
  assert.equal(dedupe.has('event:evt_ok_3'), true);
  assert.equal(dedupe.has('message:om_retry_1'), true);
  assert.equal(enqueueCalls, 3);

  // Subsequent duplicate deliveries hit DedupeCache without touching inbox.enqueue.
  const dupNewEvent = await handler(makeWsEvent('evt_dup_4'));
  assert.equal(dupNewEvent.status, 'duplicate');
  const dupSameEvent = await handler(makeWsEvent('evt_ok_3'));
  assert.equal(dupSameEvent.status, 'duplicate');
  assert.equal(enqueueCalls, 3);
});

test('regression: runInboundSweep recovers missed message after failed live enqueue and does not advance sweepCursor on sweep error', async (t) => {
  const inbox = makeInbox(t);
  const dedupe = new DedupeCache({ now: () => 1_700_000_000_000 });
  const { logger } = captureLogger();

  let enqueueCalls = 0;
  const origEnqueue = inbox.enqueue.bind(inbox);
  const flakyInbox = {
    ...inbox,
    enqueue(input) {
      enqueueCalls += 1;
      if (enqueueCalls <= 2) {
        const err = new Error(`simulated io failure #${enqueueCalls}`);
        /** @type {any} */ (err).code = 'INBOX_IO_ERROR';
        throw err;
      }
      return origEnqueue(input);
    },
  };

  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    dedupe,
    inbox: flakyInbox,
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
    sleep: async () => {},
  });

  // 1. Live WebSocket delivery fails on inbox.enqueue.
  await assert.rejects(
    () =>
      handler({
        event_id: 'evt_live_fail',
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
        message: {
          message_id: 'om_sweep_recover',
          chat_id: 'oc_1',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: 'recover me' }),
          mentions: [{ key: '@_bot', id: 'ou_bot', id_type: 'open_id', name: 'bot' }],
        },
      }),
    { code: 'INBOX_IO_ERROR' },
  );
  assert.equal(dedupe.size, 0);
  assert.equal(inbox.snapshot().length, 0);

  const client = {
    im: {
      message: {
        list: async () => ({
          data: {
            has_more: false,
            items: [listItem({ message_id: 'om_sweep_recover', create_time: 1_700_000_000_500 })],
          },
        }),
      },
    },
  };

  // 2. First sweep also hits INBOX_IO_ERROR: cursor must NOT advance and DedupeCache must remain clean.
  await runInboundSweep({
    inbox: flakyInbox,
    config: makeConfig(),
    client,
    logger,
    handler,
    nowMs: () => 1_700_000_100_000,
  });
  assert.equal(inbox.snapshot().length, 0);
  assert.equal(inbox.sweepCursor('oc_1'), 0, 'sweepCursor must not advance when inbox.enqueue throws');
  assert.equal(dedupe.size, 0);

  // 3. Second sweep succeeds: message is persisted and cursor advances.
  await runInboundSweep({
    inbox: flakyInbox,
    config: makeConfig(),
    client,
    logger,
    handler,
    nowMs: () => 1_700_000_200_000,
  });
  assert.equal(inbox.recordFor('om_sweep_recover').state, 'received');
  assert.equal(inbox.sweepCursor('oc_1'), 1_700_000_000_500);
  assert.equal(dedupe.has('message:om_sweep_recover'), true);
  assert.equal(enqueueCalls, 3);

  // 4. Late duplicate WS delivery returns duplicate via DedupeCache.
  const lateDup = await handler({
    event_id: 'evt_late_dup',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
    message: {
      message_id: 'om_sweep_recover',
      chat_id: 'oc_1',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: 'recover me' }),
      mentions: [{ key: '@_bot', id: 'ou_bot', id_type: 'open_id', name: 'bot' }],
    },
  });
  assert.equal(lateDup.status, 'duplicate');
  assert.equal(enqueueCalls, 3);
});
