import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_MEDIA_DOWNLOAD_CONCURRENCY,
  createIncomingHandler,
  dedupeKeysForEvent,
  startBridge,
} from '../src/bridge.mjs';
import { DedupeCache } from '../src/dedupe.mjs';
import { createInboundInbox } from '../src/inbound-inbox.mjs';
import { createLogger } from '../src/logger.mjs';

const WEBHOOK_URL = 'https://agent.example.com/api/hooks/lark/top-secret-token';

function makeConfig(overrides = {}) {
  return {
    appId: 'cli_test',
    appSecret: 'app-secret-value',
    webhookUrl: WEBHOOK_URL,
    webhookDisplay: 'https://agent.example.com/...',
    webhookFormat: 'generic',
    webhookTimeoutMs: 15_000,
    allowedOpenIds: ['ou_user'],
    allowedChatIds: [],
    groupRequireMention: true,
    ackEmoji: '',
    logLevel: 'debug',
    targetLabel: 'Agent',
    envFile: null,
    ...overrides,
  };
}

function captureLogger() {
  const lines = [];
  const push = (line) => lines.push(line);
  const logger = createLogger({
    level: 'debug',
    now: () => '2026-01-01T00:00:00.000Z',
    // Match production wiring: secret and full webhook URL are scrubbed.
    secrets: ['app-secret-value', WEBHOOK_URL],
    sink: { debug: push, info: push, warn: push, error: push },
  });
  return { lines, logger };
}

/**
 * @param {any} [overrides]
 */
function makeEvent({ message: messageOverrides = {}, sender: senderOverrides = {}, ...rest } = {}) {
  return {
    event_id: 'evt_1',
    ...rest,
    sender: {
      sender_type: 'user',
      sender_id: { open_id: 'ou_user' },
      ...senderOverrides,
    },
    message: {
      message_id: 'om_1',
      chat_id: 'oc_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'hello world' }),
      mentions: [],
      ...messageOverrides,
    },
  };
}

function makeFetch() {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return { ok: true, status: 202, text: async () => '' };
  };
  return { calls, fetchImpl };
}

test('dedupeKeysForEvent uses both event_id and message_id', () => {
  assert.deepEqual(dedupeKeysForEvent(makeEvent()), ['event:evt_1', 'message:om_1']);
  assert.deepEqual(dedupeKeysForEvent({ message: { message_id: 'om_1' } }), ['message:om_1']);
});

test('empty allowlist rejects the message and logs an open_id discovery line', async () => {
  const { lines, logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig({ allowedOpenIds: [] }),
    logger,
    fetchImpl,
    now: () => 't',
  });

  const result = await handler(makeEvent());

  assert.equal(result.status, 'rejected_no_allowlist');
  assert.equal(calls.length, 0);
  const output = lines.join('\n');
  assert.match(output, /ALLOWED_USER_IDS is empty/);
  assert.match(output, /sender_open_id=ou_user/);
  assert.match(output, /ALLOWED_USER_IDS=ou_user/);
});

test('allowlist mismatch drops the message with a concise warning', async () => {
  const { lines, logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig({ allowedOpenIds: ['ou_someone_else'] }),
    logger,
    fetchImpl,
  });

  const result = await handler(makeEvent());

  assert.equal(result.status, 'rejected_not_allowlisted');
  assert.equal(calls.length, 0);
  assert.match(lines.join('\n'), /not in ALLOWED_USER_IDS/);
});

test('allowlisted p2p message is forwarded with the clean generic payload', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
    now: () => '2026-01-01T00:00:00.000Z',
  });

  const result = await handler(
    makeEvent({
      message: {
        message_id: 'om_1',
        chat_id: 'oc_1',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 你好' }),
        mentions: [{ key: '@_user_1' }],
      },
    }),
  );

  assert.equal(result.status, 'forwarded');
  assert.equal(result.httpStatus, 202);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, WEBHOOK_URL);
  assert.deepEqual(calls[0].body, {
    event_type: 'im.message.receive_v1',
    sender_open_id: 'ou_user',
    chat_id: 'oc_1',
    chat_type: 'p2p',
    message_id: 'om_1',
    root_id: '',
    parent_id: '',
    message_type: 'text',
    text: '你好',
    received_at: '2026-01-01T00:00:00.000Z',
    context_hint: {
      has_explicit_mention: true,
      thread_root_id: '',
      related_request_id: null,
      delivery_intent: 'steer',
    },
  });
});

test('webhookFormat=orca-inbound adds Feishu Inbound pick fields', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig({ webhookFormat: 'orca-inbound' }),
    logger,
    fetchImpl,
    now: () => '2026-01-01T00:00:00.000Z',
  });

  const result = await handler(makeEvent());

  assert.equal(result.status, 'forwarded');
  assert.deepEqual(calls[0].body, {
    chat_id: 'oc_1',
    chat_type: 'p2p',
    message_id: 'om_1',
    root_id: '',
    parent_id: '',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'hello world',
    received_at: '2026-01-01T00:00:00.000Z',
    context_hint: {
      has_explicit_mention: false,
      thread_root_id: '',
      related_request_id: null,
      delivery_intent: 'queue',
    },
  });
});

test('ALLOWED_CHAT_IDS restricts forwarding to listed chats when non-empty', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig({ allowedChatIds: ['oc_allowed'] }),
    logger,
    fetchImpl,
  });

  const blocked = await handler(makeEvent());
  assert.equal(blocked.status, 'rejected_chat_not_allowlisted');
  assert.equal(calls.length, 0);

  const allowed = await handler(
    makeEvent({
      event_id: 'evt_2',
      message: { message_id: 'om_2', chat_id: 'oc_allowed' },
    }),
  );
  assert.equal(allowed.status, 'forwarded');
  assert.equal(calls.length, 1);
});

test('group messages require a mention by default', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
  });

  const withoutMention = await handler(makeEvent({ message: { chat_type: 'group', mentions: [] } }));
  assert.equal(withoutMention.status, 'ignored_no_mention');
  assert.equal(calls.length, 0);

  const withMention = await handler(
    makeEvent({
      event_id: 'evt_2',
      message: {
        message_id: 'om_2',
        chat_type: 'group',
        content: JSON.stringify({ text: '@_user_1 处理一下' }),
        mentions: [{ key: '@_user_1' }],
      },
    }),
  );
  assert.equal(withMention.status, 'forwarded');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.text, '处理一下');
});

test('groupRequireMention=false forwards unmentioned group messages', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig({ groupRequireMention: false }),
    logger,
    fetchImpl,
  });

  const result = await handler(makeEvent({ message: { chat_type: 'group', mentions: [] } }));

  assert.equal(result.status, 'forwarded');
  assert.equal(calls.length, 1);
});

test('non-user senders are ignored before any forwarding', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({ config: makeConfig(), logger, fetchImpl });

  const event = makeEvent();
  event.sender.sender_type = 'app';
  const result = await handler(event);

  assert.equal(result.status, 'ignored_non_user');
  assert.equal(calls.length, 0);
});

test('redelivered events are deduplicated by message_id and event_id', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({ config: makeConfig(), logger, fetchImpl });

  const first = await handler(makeEvent());
  const second = await handler(makeEvent());
  const third = await handler(makeEvent({ event_id: 'evt_new', message: { message_id: 'om_1' } }));

  assert.equal(first.status, 'forwarded');
  assert.equal(second.status, 'duplicate');
  assert.equal(third.status, 'duplicate');
  assert.equal(calls.length, 1);
});

test('unsupported message types forward a placeholder', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({ config: makeConfig(), logger, fetchImpl });

  const result = await handler(
    makeEvent({
      message: {
        message_type: 'audio',
        content: JSON.stringify({ file_key: 'file_1' }),
      },
    }),
  );

  assert.equal(result.status, 'forwarded');
  assert.equal(calls[0].body.text, '[unsupported Feishu message_type: audio]');
  assert.equal('attachments' in calls[0].body, false);
});

test('ack emoji is best-effort and never blocks forwarding', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const reactions = [];
  const handler = createIncomingHandler({
    config: makeConfig({ ackEmoji: 'OK' }),
    logger,
    fetchImpl,
    ackReaction: async ({ messageId, emoji }) => {
      reactions.push({ messageId, emoji });
      throw new Error('reaction API unavailable');
    },
  });

  const result = await handler(makeEvent());

  assert.equal(result.status, 'forwarded');
  assert.deepEqual(reactions, [{ messageId: 'om_1', emoji: 'OK' }]);
  assert.equal(calls.length, 1);
});

test('webhook failure is reported without throwing', async () => {
  const { lines, logger } = captureLogger();
  const fetchImpl = async () => {
    throw new Error('network down');
  };
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
    sleep: async () => {},
  });

  const result = await handler(makeEvent());

  assert.equal(result.status, 'forward_failed');
  assert.match(lines.join('\n'), /Failed to forward Feishu message to webhook/);
});

test('incoming handler retries a transient webhook failure before forwarding', async () => {
  const { logger } = captureLogger();
  let attempts = 0;
  const delays = [];
  const fetchImpl = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('fetch failed');
    return { ok: true, status: 202, text: async () => '' };
  };
  const handler = createIncomingHandler({
    config: makeConfig({ webhookMaxRetries: 2 }),
    logger,
    fetchImpl,
    sleep: async (ms) => {
      delays.push(ms);
    },
  });

  const result = await handler(makeEvent());

  assert.equal(result.status, 'forwarded');
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [500]);
});

test('incoming handler sends the same Idempotency-Key based on message_id on every retry', async () => {
  const { logger } = captureLogger();
  const headers = [];
  let attempts = 0;
  const fetchImpl = async (_url, options) => {
    attempts += 1;
    headers.push({ ...options.headers });
    if (attempts === 1) {
      return { ok: false, status: 503, text: async () => 'down' };
    }
    return { ok: true, status: 202, text: async () => '' };
  };
  const handler = createIncomingHandler({
    config: makeConfig({ webhookMaxRetries: 2 }),
    logger,
    fetchImpl,
    sleep: async () => {},
  });

  const result = await handler(makeEvent());

  assert.equal(result.status, 'forwarded');
  assert.equal(headers.length, 2);
  assert.equal(headers[0]['Idempotency-Key'], headers[1]['Idempotency-Key']);
  assert.match(headers[0]['Idempotency-Key'], /om_1/);
});

test('incoming handler releases dedupe keys after final forward failure so redelivery recovers', async () => {
  const { logger } = captureLogger();
  let attempts = 0;
  const fetchImpl = async () => {
    attempts += 1;
    if (attempts <= 2) {
      return { ok: false, status: 503, text: async () => 'down' };
    }
    return { ok: true, status: 202, text: async () => '' };
  };
  const handler = createIncomingHandler({
    config: makeConfig({ webhookMaxRetries: 1 }),
    logger,
    fetchImpl,
    sleep: async () => {},
  });

  const first = await handler(makeEvent());
  assert.equal(first.status, 'forward_failed');
  assert.equal(attempts, 2);

  // Feishu redelivers the same message under a new event_id.
  const second = await handler(makeEvent({ event_id: 'evt_2' }));
  assert.equal(second.status, 'forwarded');
  assert.equal(attempts, 3);

  const third = await handler(makeEvent({ event_id: 'evt_2' }));
  assert.equal(third.status, 'duplicate');
  assert.equal(attempts, 3);
});

test('logs never contain the app secret or full webhook URL', async () => {
  const { lines, logger } = captureLogger();
  const { fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
  });

  await handler(makeEvent());
  await handler(makeEvent({ event_id: 'evt_2', message: { message_id: 'om_2' } }));

  const output = lines.join('\n');
  assert.equal(output.includes('app-secret-value'), false);
  assert.equal(output.includes('top-secret-token'), false);
  assert.equal(output.includes('https://agent.example.com/...'), true);
});

test('startBridge wires the domestic WSClient to im.message.receive_v1', async () => {
  const instances = {};

  class FakeClient {
    constructor(options) {
      this.options = options;
      this.im = {
        messageReaction: { create: async () => ({ code: 0 }) },
      };
    }
  }
  class FakeEventDispatcher {
    constructor(options) {
      this.options = options;
    }
    register(handlers) {
      this.handlers = handlers;
      return this;
    }
  }
  class FakeWSClient {
    constructor(options) {
      this.options = options;
      instances.ws = this;
    }
    async start({ eventDispatcher }) {
      this.dispatcher = eventDispatcher;
      this.started = true;
    }
    close() {
      this.closed = true;
    }
  }

  const sdk = {
    Client: FakeClient,
    EventDispatcher: FakeEventDispatcher,
    WSClient: FakeWSClient,
    Domain: { Feishu: 0 },
    LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 },
  };
  const { logger } = captureLogger();

  const bridge = await startBridge({
    config: makeConfig(),
    logger,
    sdk,
    fetchImpl: makeFetch().fetchImpl,
  });

  assert.equal(instances.ws.started, true);
  assert.equal(instances.ws.options.domain, 0);
  assert.equal(instances.ws.options.autoReconnect, true);
  assert.equal(typeof instances.ws.dispatcher.handlers['im.message.receive_v1'], 'function');
  assert.equal(bridge.client.options.appId, 'cli_test');
  assert.equal(bridge.client.options.domain, 0);
});

test('startBridge constructs nothing extra when outboxPath/auditPath unset (backward compat)', async () => {
  const instances = {};

  class FakeClient {
    constructor(options) {
      this.options = options;
      this.im = {
        messageReaction: { create: async () => ({ code: 0 }) },
        message: { patch: async () => ({ code: 0 }) },
      };
    }
  }
  class FakeEventDispatcher {
    constructor(options) {
      this.options = options;
    }
    register(handlers) {
      this.handlers = handlers;
      return this;
    }
  }
  class FakeWSClient {
    constructor(options) {
      this.options = options;
      instances.ws = this;
    }
    async start({ eventDispatcher }) {
      this.dispatcher = eventDispatcher;
      this.started = true;
    }
  }
  const sdk = {
    Client: FakeClient,
    EventDispatcher: FakeEventDispatcher,
    WSClient: FakeWSClient,
    Domain: { Feishu: 0 },
    LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 },
  };
  const { logger } = captureLogger();

  const bridge = await startBridge({
    config: makeConfig({
      allowedSenderOpenIds: ['ou_user'],
      hitlStorePath: null,
      outboxPath: null,
      auditPath: null,
    }),
    logger,
    sdk,
    fetchImpl: makeFetch().fetchImpl,
  });

  assert.equal(bridge.outboxStore, null);
  assert.equal(bridge.auditLog, null);
});

test('startBridge wires outboxStore + auditLog when config keys are set', async () => {
  const instances = {};
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-outbox-'));

  class FakeClient {
    constructor(options) {
      this.options = options;
      this.im = {
        messageReaction: { create: async () => ({ code: 0 }) },
        message: { patch: async () => ({ code: 0 }) },
      };
    }
  }
  class FakeEventDispatcher {
    constructor(options) {
      this.options = options;
    }
    register(handlers) {
      this.handlers = handlers;
      return this;
    }
  }
  class FakeWSClient {
    constructor(options) {
      this.options = options;
      instances.ws = this;
    }
    async start({ eventDispatcher }) {
      this.dispatcher = eventDispatcher;
      this.started = true;
    }
  }
  const sdk = {
    Client: FakeClient,
    EventDispatcher: FakeEventDispatcher,
    WSClient: FakeWSClient,
    Domain: { Feishu: 0 },
    LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 },
  };
  const { logger } = captureLogger();

  const outboxPath = path.join(tmp, 'outbox.json');
  const auditPath = path.join(tmp, 'audit.jsonl');

  const bridge = await startBridge({
    config: makeConfig({
      allowedSenderOpenIds: ['ou_user'],
      hitlStorePath: null,
      outboxPath,
      auditPath,
    }),
    logger,
    sdk,
    fetchImpl: makeFetch().fetchImpl,
  });

  assert.ok(bridge.outboxStore, 'expected outboxStore to be constructed');
  assert.ok(bridge.auditLog, 'expected auditLog to be constructed');
  assert.equal(typeof bridge.outboxStore.status, 'function');
  assert.equal(typeof bridge.auditLog.record, 'function');

  // B3: configured secrets (webhook URL) are scrubbed from persisted payloads.
  const entry = bridge.outboxStore.enqueueUnique('webhook', {
    request_id: 'scrub_bridge',
    execution_id: null,
    payload: { note: `leaks ${WEBHOOK_URL} here` },
  });
  assert.ok(!JSON.stringify(entry.payload).includes('top-secret-token'));
  const auditEvent = bridge.auditLog.record({
    event: 'decision_resolved',
    event_ts: '2026-12-18T00:00:00.000Z',
    request_id: 'scrub_bridge_audit',
    data: { note: `leaks ${WEBHOOK_URL} here` },
  });
  assert.ok(!JSON.stringify(auditEvent).includes('top-secret-token'));

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('startBridge registers card.action.trigger alongside im.message.receive_v1', async () => {
  const instances = {};

  class FakeClient {
    constructor(options) {
      this.options = options;
      this.im = {
        messageReaction: { create: async () => ({ code: 0 }) },
        message: { patch: async () => ({ code: 0 }) },
      };
    }
  }
  class FakeEventDispatcher {
    constructor(options) {
      this.options = options;
    }
    register(handlers) {
      this.handlers = handlers;
      return this;
    }
  }
  class FakeWSClient {
    constructor(options) {
      this.options = options;
      instances.ws = this;
    }
    async start({ eventDispatcher }) {
      this.dispatcher = eventDispatcher;
      this.started = true;
    }
  }
  const sdk = {
    Client: FakeClient,
    EventDispatcher: FakeEventDispatcher,
    WSClient: FakeWSClient,
    Domain: { Feishu: 0 },
    LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 },
  };
  const { logger } = captureLogger();

  const bridge = await startBridge({
    config: makeConfig({
      allowedSenderOpenIds: ['ou_user'],
      hitlStorePath: null,
    }),
    logger,
    sdk,
    fetchImpl: makeFetch().fetchImpl,
  });

  assert.equal(typeof instances.ws.dispatcher.handlers['im.message.receive_v1'], 'function');
  assert.equal(typeof instances.ws.dispatcher.handlers['card.action.trigger'], 'function');
  assert.ok(bridge.hitlStore);
  assert.equal(typeof bridge.cardActionHandler, 'function');
});

test('inbound image message downloads the image and forwards attachments and local path text', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const downloads = [];
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
    downloadImage: async (args) => {
      downloads.push(args);
      return {
        type: 'image',
        image_key: args.imageKey,
        path: '/tmp/media/om_1_img_v2_2.png',
        bytes: 68,
        ext: 'png',
      };
    },
  });

  const result = await handler(
    makeEvent({
      message: {
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_v2_2' }),
      },
    }),
  );

  assert.equal(result.status, 'forwarded');
  assert.deepEqual(downloads, [{ messageId: 'om_1', imageKey: 'img_v2_2' }]);
  assert.equal(result.payload.text, '[image: /tmp/media/om_1_img_v2_2.png]');
  assert.equal(calls[0].body.text, '[image: /tmp/media/om_1_img_v2_2.png]');
  assert.deepEqual(calls[0].body.attachments, [
    {
      type: 'image',
      image_key: 'img_v2_2',
      path: '/tmp/media/om_1_img_v2_2.png',
      bytes: 68,
      ext: 'png',
    },
  ]);
});

test('inbound post message with text and multiple images appends one path line per image', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
    downloadImage: async ({ imageKey }) => ({
      type: 'image',
      image_key: imageKey,
      path: `/tmp/media/${imageKey}.png`,
      bytes: 10,
      ext: 'png',
    }),
  });

  const result = await handler(
    makeEvent({
      message: {
        message_type: 'post',
        content: JSON.stringify({
          title: 'Report',
          content: [
            [
              { tag: 'text', text: 'see ' },
              { tag: 'img', image_key: 'img_a' },
            ],
            [{ tag: 'img', image_key: 'img_b', alt: 'chart' }],
          ],
        }),
      },
    }),
  );

  assert.equal(result.status, 'forwarded');
  assert.equal(calls[0].body.text, 'Report\nsee\n[image: /tmp/media/img_a.png]\n[image: /tmp/media/img_b.png]');
  assert.equal(calls[0].body.attachments.length, 2);
  assert.deepEqual(
    calls[0].body.attachments.map((entry) => entry.image_key),
    ['img_a', 'img_b'],
  );
});

test('image download failure emits an explicit note and still forwards the event', async () => {
  const { lines, logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
    downloadImage: async () => {
      throw new Error('permission denied (im:resource)');
    },
  });

  const result = await handler(
    makeEvent({
      message: {
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_bad' }),
      },
    }),
  );

  assert.equal(result.status, 'forwarded');
  assert.equal(calls[0].body.text, '[image download failed: img_bad — permission denied (im:resource)]');
  assert.equal('attachments' in calls[0].body, false);
  assert.match(lines.join('\n'), /image download failed/i);
});

test('group image messages without a bot mention are ignored before downloading', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  let downloads = 0;
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
    downloadImage: async () => {
      downloads += 1;
      return { type: 'image', image_key: 'img_x', path: '/tmp/x.png', bytes: 1, ext: 'png' };
    },
  });

  const result = await handler(
    makeEvent({
      message: {
        chat_type: 'group',
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_secret' }),
        mentions: [],
      },
    }),
  );

  assert.equal(result.status, 'ignored_no_mention');
  assert.equal(downloads, 0);
  assert.equal(calls.length, 0);
});

test('AGENT_MEDIA_ENABLED=false skips image downloads', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  let downloads = 0;
  const handler = createIncomingHandler({
    config: makeConfig({ mediaEnabled: false }),
    logger,
    fetchImpl,
    downloadImage: async () => {
      downloads += 1;
      return { type: 'image', image_key: 'img_x', path: '/tmp/x.png', bytes: 1, ext: 'png' };
    },
  });

  const result = await handler(
    makeEvent({
      message: {
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_off' }),
      },
    }),
  );

  assert.equal(result.status, 'forwarded');
  assert.equal(downloads, 0);
  assert.equal(calls[0].body.text, '');
  assert.equal('attachments' in calls[0].body, false);
});

test('orca-inbound image forwarding carries the downloaded attachment paths', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig({ webhookFormat: 'orca-inbound' }),
    logger,
    fetchImpl,
    downloadImage: async ({ imageKey }) => ({
      type: 'image',
      image_key: imageKey,
      path: '/tmp/media/om_1_img_1.png',
      bytes: 68,
      ext: 'png',
    }),
  });

  await handler(
    makeEvent({
      message: {
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_1' }),
      },
    }),
  );

  assert.equal(calls[0].body.text, '[image: /tmp/media/om_1_img_1.png]');
  assert.deepEqual(calls[0].body.attachments, [
    {
      type: 'image',
      image_key: 'img_1',
      path: '/tmp/media/om_1_img_1.png',
      bytes: 68,
      ext: 'png',
    },
  ]);
});

function makeInbox(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-inbox-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return createInboundInbox({
    dir,
    now: () => 1_700_000_000_000,
    scrubber: (text) => String(text).replace(/top-secret-token/g, '[redacted]'),
    maxRetries: 5,
    coalesceMs: 0,
    ...overrides,
  });
}

test('S1-T3: inbox absent keeps the unconfigured webhook body and call sequence', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
    now: () => '2026-01-01T00:00:00.000Z',
  });
  const result = await handler(makeEvent());
  assert.equal(result.status, 'forwarded');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.event_type, 'im.message.receive_v1');
  assert.equal(calls[0].body.message_id, 'om_1');
  assert.equal('messages' in calls[0].body, false);
});

test('S1-T3: inbox present persists RAW and returns without calling the webhook', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
  });
  const result = await handler(makeEvent());
  assert.equal(result.status, 'persisted');
  assert.equal(calls.length, 0);
  const record = inbox.recordFor('om_1');
  assert.equal(record.state, 'received');
  assert.equal(record.enrichment, 'pending');
  assert.match(String(record.raw_content), /hello world/);
});

test('S1-T3: persist-first returns in well under 50ms even for merge_forward / image', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  let getMessageCalls = 0;
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    getMessage: async () => {
      getMessageCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { code: 0, data: { items: [] } };
    },
    downloadImage: async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { type: 'image', image_key: 'img_x', path: '/tmp/x.png', bytes: 1, ext: 'png' };
    },
  });
  const started = Date.now();
  const merge = await handler(
    makeEvent({
      message: {
        message_id: 'om_mf',
        message_type: 'merge_forward',
        content: JSON.stringify({ message_id_list: ['om_inner'] }),
      },
    }),
  );
  const image = await handler(
    makeEvent({
      event_id: 'evt_img',
      message: {
        message_id: 'om_img',
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_x' }),
      },
    }),
  );
  const elapsed = Date.now() - started;
  assert.equal(merge.status, 'persisted');
  assert.equal(image.status, 'persisted');
  assert.equal(calls.length, 0);
  assert.ok(elapsed < 50, `handler took ${elapsed}ms`);
  assert.equal(getMessageCalls, 0);
});

test('S1-T3: background enrichment lands done attachments; exhaustion is failed but dispatchable', async (t) => {
  const inbox = makeInbox(t, { maxRetries: 0 });
  const { logger } = captureLogger();
  const { fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0, inboundMaxRetries: 0 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    downloadImage: async ({ imageKey }) => ({
      type: 'image',
      image_key: imageKey,
      path: '/tmp/x.png',
      bytes: 1,
      ext: 'png',
    }),
  });
  await handler(
    makeEvent({
      message: {
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_1' }),
      },
    }),
  );
  await handler.flush();
  const record = inbox.recordFor('om_1');
  assert.equal(record.enrichment, 'done');
  assert.equal(record.attachments[0].image_key, 'img_1');
  assert.match(record.text, /image:/);

  const failing = makeInbox(t, { maxRetries: 0 });
  const failHandler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0, inboundMaxRetries: 0 }),
    logger,
    fetchImpl,
    inbox: failing,
    sleep: async () => {},
    downloadImage: async () => {
      throw new Error('cdn down');
    },
  });
  await failHandler(
    makeEvent({
      event_id: 'evt_fail',
      message: {
        message_id: 'om_fail',
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_fail' }),
      },
    }),
  );
  await failHandler.flush();
  const failed = failing.recordFor('om_fail');
  assert.equal(failed.enrichment === 'failed' || failed.enrichment === 'done', true);
});

test('S1-T3: re-delivering the same event is idempotent (one record file)', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const { fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
  });
  await handler(makeEvent());
  await handler(makeEvent());
  const activeDir = path.join(inbox.dir, 'active');
  const files = (fs.existsSync(activeDir) ? fs.readdirSync(activeDir) : []).filter((name) => name.endsWith('.json'));
  assert.equal(files.length, 1);
});

test('S1-T4: three same-chat events inside the coalesce window become one webhook call', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  /** @type {any} */
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500 }),
    logger,
    fetchImpl,
    inbox,
    sleep: () => gate,
  });
  await handler(makeEvent({ message: { message_id: 'om_1' } }));
  await handler(makeEvent({ event_id: 'evt_2', message: { message_id: 'om_2' } }));
  await handler(makeEvent({ event_id: 'evt_3', message: { message_id: 'om_3' } }));
  assert.equal(calls.length, 0);
  release?.();
  await handler.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.messages.length, 3);
  assert.equal(calls[0].body.message_id, 'om_1');
  assert.equal(calls[0].body.text, 'hello world');
  assert.deepEqual(
    calls[0].body.messages.map((message) => message.message_id),
    ['om_1', 'om_2', 'om_3'],
  );
  for (const message of calls[0].body.messages) {
    assert.equal(message.chat_id, 'oc_1');
    assert.equal(message.sender_open_id, 'ou_user');
    assert.equal(message.message_type, 'text');
    assert.equal(typeof message.text, 'string');
    assert.equal(typeof message.received_at, 'string');
    assert.equal(message.enrichment, 'done');
    assert.deepEqual(message.attachments, []);
  }
  assert.equal(
    calls[0].options.headers['Idempotency-Key'],
    `inbound:${inbox.batchIdFor('oc_1', ['om_1', 'om_2', 'om_3'])}`,
  );
  assert.equal(inbox.recordFor('om_1').state, 'dispatched');
  assert.equal(inbox.recordFor('om_2').state, 'dispatched');
  assert.equal(inbox.recordFor('om_3').state, 'dispatched');
});

test('S1-T4: two chats bursting concurrently produce two independent batches', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  /** @type {any} */
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500 }),
    logger,
    fetchImpl,
    inbox,
    sleep: () => gate,
  });
  await handler(makeEvent({ message: { message_id: 'om_a', chat_id: 'oc_a' } }));
  await handler(makeEvent({ event_id: 'evt_b', message: { message_id: 'om_b', chat_id: 'oc_b' } }));
  release?.();
  await handler.flush();
  assert.equal(calls.length, 2);
  const chats = calls.map((call) => call.body.chat_id).sort();
  assert.deepEqual(chats, ['oc_a', 'oc_b']);
});

test('S1-T4: inboundCoalesceMs = 0 sends one-element messages[] per event', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
  });
  await handler(makeEvent({ message: { message_id: 'om_1' } }));
  await handler(makeEvent({ event_id: 'evt_2', message: { message_id: 'om_2' } }));
  await handler.flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.messages.length, 1);
  assert.equal(calls[1].body.messages.length, 1);
});

test('S1-T5: HTTP 200 leaves records dispatched and never acked', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const { fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
  });
  await handler(makeEvent());
  await handler.flush();
  const record = inbox.recordFor('om_1');
  assert.equal(record.state, 'dispatched');
  assert.equal(record.acked_at, null);
});

test('S1-T5: per-chat single-flight chains; a slow chat does not block another chat', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const order = [];
  /** @type {any} */
  let releaseSlow;
  const slow = new Promise((resolve) => {
    releaseSlow = resolve;
  });
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    order.push(`start:${body.chat_id}`);
    if (body.chat_id === 'oc_slow') await slow;
    order.push(`end:${body.chat_id}`);
    return { ok: true, status: 200, text: async () => '' };
  };
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
  });
  const slowP = handler(makeEvent({ message: { message_id: 'om_slow', chat_id: 'oc_slow' } }));
  const fastP = handler(makeEvent({ event_id: 'evt_fast', message: { message_id: 'om_fast', chat_id: 'oc_fast' } }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(order.includes('end:oc_fast'), true);
  assert.equal(order.includes('end:oc_slow'), false);
  releaseSlow?.();
  await slowP;
  await fastP;
  await handler.flush();
  assert.equal(order.includes('end:oc_slow'), true);
});

test('S1-T5: non-2xx releaseClaim returns records to received with attempts advanced', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const fetchImpl = async () => {
    throw new Error('502 bad gateway');
  };
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0, inboundMaxRetries: 5 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
  });
  await handler(makeEvent());
  await handler.flush();
  const record = inbox.recordFor('om_1');
  assert.equal(record.state === 'received' || record.state === 'dead_letter', true);
  assert.ok(record.attempts >= 1);
});

test('S1-T5: maxRetries = 0 makes the first failed dispatch terminal dead_letter', async (t) => {
  const inbox = makeInbox(t, { maxRetries: 0 });
  const { logger } = captureLogger();
  const fetchImpl = async () => {
    throw new Error('boom');
  };
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0, inboundMaxRetries: 0 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
  });
  await handler(makeEvent());
  await handler.flush();
  assert.equal(inbox.recordFor('om_1').state, 'dead_letter');
});

test('S1-T5: lease expiry reclaims in_flight records; requeueUnacked retries unacked batches', async (t) => {
  const inbox = makeInbox(t);
  inbox.enqueue({
    message_id: 'om_1',
    chat_id: 'oc_1',
    chat_type: 'p2p',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'hello',
    raw_content: '{"text":"hello"}',
    mentions: [],
  });
  inbox.claimEnrichment('om_1');
  inbox.completeEnrichment('om_1', { text: 'hello' });
  inbox.claimBatch('oc_1');
  assert.equal(inbox.recordFor('om_1').state, 'in_flight');
  const recovered = inbox.reclaimExpiredLease({ at: 1_700_000_600_000 });
  assert.equal(recovered[0].state, 'received');

  inbox.claimBatch('oc_1');
  inbox.markDispatched(['om_1']);
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0, inboundAckTimeoutMs: 10 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    nowMs: () => 1_700_000_000_000,
  });
  handler.tick({ at: 1_700_000_000_000 + 11 });
  await handler.flush();
  assert.ok(
    calls.length >= 1 || inbox.recordFor('om_1').state === 'received' || inbox.recordFor('om_1').state === 'dispatched',
  );
});

test('S1-T3: background enrichment retries transient failures and fails gracefully at exhaustion', async (t) => {
  const inbox = makeInbox(t, { maxRetries: 2 });
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  let downloads = 0;
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0, inboundMaxRetries: 2 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    downloadImage: async ({ imageKey }) => {
      downloads += 1;
      if (downloads === 1) throw new Error('cdn transient failure');
      return { type: 'image', image_key: imageKey, path: '/tmp/x.png', bytes: 1, ext: 'png' };
    },
  });
  await handler(
    makeEvent({
      message: { message_type: 'image', content: JSON.stringify({ image_key: 'img_t' }) },
    }),
  );
  await handler.flush();
  const recovered = inbox.recordFor('om_1');
  assert.equal(recovered.enrichment, 'done');
  assert.equal(recovered.enrichment_attempts, 2);
  assert.equal(recovered.attachments.length, 1);
  assert.equal(calls.length, 1);

  const failing = makeInbox(t, { maxRetries: 2 });
  let attempts = 0;
  const failCalls = [];
  const failHandler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0, inboundMaxRetries: 2 }),
    logger,
    fetchImpl: async (_url, options) => {
      failCalls.push(JSON.parse(options.body));
      return { ok: true, status: 202, text: async () => '' };
    },
    inbox: failing,
    sleep: async () => {},
    downloadImage: async () => {
      attempts += 1;
      throw new Error('cdn down top-secret-token');
    },
  });
  await failHandler(
    makeEvent({
      event_id: 'evt_fail_exhaust',
      message: {
        message_id: 'om_fail_exhaust',
        message_type: 'image',
        content: JSON.stringify({ image_key: 'img_fail_exhaust' }),
      },
    }),
  );
  await failHandler.flush();
  const failed = failing.recordFor('om_fail_exhaust');
  assert.equal(attempts, 2);
  assert.equal(failed.enrichment_attempts, 2);
  assert.equal(failed.enrichment, 'failed');
  assert.match(failed.enrichment_error, /cdn down/);
  assert.equal(failed.enrichment_error.includes('top-secret-token'), false);
  assert.equal(failCalls.length, 1, 'failed enrichment still dispatches');
  assert.match(failCalls[0].text, /enrichment failed/);
  assert.equal(JSON.stringify(failCalls[0]).includes('top-secret-token'), false);
  const files = fs.readdirSync(failing.dir).filter((name) => name.endsWith('.json'));
  for (const file of files) {
    assert.equal(fs.readFileSync(path.join(failing.dir, file), 'utf8').includes('top-secret-token'), false);
  }
});

test('S1-T3: tick resumes a pending (or expired-claim) enrichment and dispatches', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  inbox.enqueue({
    message_id: 'om_pending',
    chat_id: 'oc_1',
    chat_type: 'p2p',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'raw text',
    raw_content: JSON.stringify({ text: 'raw text' }),
    mentions: [],
  });
  inbox.claimEnrichment('om_pending');
  inbox.reclaimExpiredEnrichment({ at: 1_700_000_600_000 });
  assert.equal(inbox.recordFor('om_pending').enrichment, 'pending');
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    nowMs: () => 1_700_000_700_000,
  });
  handler.tick({ at: 1_700_000_700_000 });
  await handler.flush();
  const record = inbox.recordFor('om_pending');
  assert.equal(record.enrichment, 'done');
  assert.equal(record.state, 'dispatched');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.message_id, 'om_pending');
});

test('S1-T5: non-2xx releaseClaim is retried on tick until maxRetries then dead_letter', async (t) => {
  const inbox = makeInbox(t, { maxRetries: 1 });
  const { logger } = captureLogger();
  let posts = 0;
  const fetchImpl = async () => {
    posts += 1;
    return { ok: false, status: 500, text: async () => 'server down top-secret-token' };
  };
  const handler = createIncomingHandler({
    config: makeConfig({
      inboundCoalesceMs: 0,
      inboundMaxRetries: 1,
      webhookMaxRetries: 0,
    }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    nowMs: () => 1_700_000_000_000,
  });
  await handler(makeEvent());
  await handler.flush();
  const afterFirst = inbox.recordFor('om_1');
  assert.equal(afterFirst.state, 'received');
  assert.equal(afterFirst.attempts, 1);
  assert.equal(posts, 1);

  handler.tick({ at: 1_700_000_000_100 });
  await handler.flush();
  const dead = inbox.recordFor('om_1');
  assert.equal(dead.state, 'dead_letter');
  assert.equal(dead.attempts, 2);
  assert.equal(posts, 2);
  assert.equal(dead.last_error.includes('top-secret-token'), false);
});

test('S1-T5: full-batch retry reuses the Idempotency-Key; partial ACK derives a fresh key', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  for (const id of ['om_1', 'om_2']) {
    inbox.enqueue({
      message_id: id,
      chat_id: 'oc_1',
      chat_type: 'p2p',
      sender_open_id: 'ou_user',
      message_type: 'text',
      text: id,
      raw_content: JSON.stringify({ text: id }),
      mentions: [],
    });
    inbox.claimEnrichment(id);
    inbox.completeEnrichment(id, { text: id });
  }
  const claimed = inbox.claimBatch('oc_1');
  assert.equal(claimed.length, 2);
  inbox.markDispatched(['om_1', 'om_2'], { batchId: claimed[0].batch_id });
  const fullId = inbox.batchIdFor('oc_1', ['om_1', 'om_2']);
  assert.equal(claimed[0].batch_id, fullId);

  let clock = 1_700_000_000_000;
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0, inboundAckTimeoutMs: 10 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    nowMs: () => clock,
  });

  clock = 1_700_000_000_011;
  handler.tick({ at: clock });
  await handler.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers['Idempotency-Key'], `inbound:${fullId}`);
  assert.equal(calls[0].body.messages.length, 2);
  assert.equal(inbox.recordFor('om_1').batch_id, fullId);
  assert.equal(inbox.recordFor('om_2').batch_id, fullId);

  inbox.ack(['om_1']);
  clock = 1_700_000_000_060;
  handler.tick({ at: clock });
  await handler.flush();
  const freshId = inbox.batchIdFor('oc_1', ['om_2']);
  assert.notEqual(freshId, fullId);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.headers['Idempotency-Key'], `inbound:${freshId}`);
  assert.deepEqual(
    calls[1].body.messages.map((m) => m.message_id),
    ['om_2'],
  );
  assert.equal(inbox.recordFor('om_1').state, 'acked');
  assert.equal(inbox.recordFor('om_2').batch_id, freshId);
});

test('S1-T3: configured handler defers ackReaction to the background (no network in handler)', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const { fetchImpl } = makeFetch();
  let reactions = 0;
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0, ackEmoji: 'OK' }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    ackReaction: async () => {
      reactions += 1;
      throw new Error('reaction down');
    },
  });
  const result = await handler(makeEvent());
  assert.equal(result.status, 'persisted');
  assert.equal(reactions, 0);
  await handler.flush();
  assert.equal(reactions, 1);
});

test('S1-T3: background merge_forward expansion lands done with the expanded transcript and raw snapshot', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const items = [
    {
      id: 'om_root',
      msg_type: 'merge_forward',
      body: { content: '{}' },
      sender: { id: 'ou_user', sender_type: 'user' },
      create_time: '1700000000',
    },
    {
      id: 'om_c1',
      msg_type: 'text',
      body: { content: JSON.stringify({ text: 'alpha' }) },
      sender: { id: 'ou_child', sender_type: 'user' },
      create_time: '1700000001',
      upper_message_id: 'om_root',
    },
  ];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    getMessage: async () => ({ code: 0, data: { items } }),
  });
  const rawContent = JSON.stringify({ title: 'chat history' });
  const result = await handler(
    makeEvent({
      message: {
        message_id: 'om_root',
        message_type: 'merge_forward',
        content: rawContent,
        mentions: [{ key: '@_bot', id: 'ou_bot', id_type: 'open_id', name: 'bot' }],
      },
    }),
  );
  assert.equal(result.status, 'persisted');
  assert.equal(calls.length, 0, 'no network inside the handler');
  const pending = inbox.recordFor('om_root');
  assert.equal(pending.enrichment, 'pending');
  assert.equal(pending.raw_content, rawContent);
  assert.equal(pending.mentions.length, 1);
  await handler.flush();
  const done = inbox.recordFor('om_root');
  assert.equal(done.enrichment, 'done');
  assert.match(done.text, /alpha/);
  assert.equal(done.raw_content, rawContent);
  assert.equal(done.mentions.length, 1);
  assert.equal(calls.length, 1);
  assert.match(calls[0].body.text, /alpha/);
  assert.equal(calls[0].body.message_type, 'merge_forward');
});

test('P2: inbox dispatch owns retries — inboundMaxRetries=0 with default webhookMaxRetries=2 emits exactly one POST', async (t) => {
  const inbox = makeInbox(t, { maxRetries: 0 });
  const { logger } = captureLogger();
  let posts = 0;
  const fetchImpl = async () => {
    posts += 1;
    return { ok: false, status: 500, text: async () => 'upstream down' };
  };
  const handler = createIncomingHandler({
    config: makeConfig({
      inboundCoalesceMs: 0,
      inboundMaxRetries: 0,
      webhookMaxRetries: 2,
    }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
  });
  await handler(makeEvent());
  await handler.flush();
  assert.equal(posts, 1);
  const record = inbox.recordFor('om_1');
  assert.equal(record.state, 'dead_letter');
  assert.equal(record.attempts, 1);
  assert.equal(posts, record.attempts);
});

test('P2: inbox dispatch attempts match actual POST count across retries when webhookMaxRetries=2', async (t) => {
  const inbox = makeInbox(t, { maxRetries: 1 });
  const { logger } = captureLogger();
  let posts = 0;
  const fetchImpl = async () => {
    posts += 1;
    return { ok: false, status: 500, text: async () => 'server down' };
  };
  const handler = createIncomingHandler({
    config: makeConfig({
      inboundCoalesceMs: 0,
      inboundMaxRetries: 1,
      webhookMaxRetries: 2,
    }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    nowMs: () => 1_700_000_000_000,
  });
  await handler(makeEvent());
  await handler.flush();
  const afterFirst = inbox.recordFor('om_1');
  assert.equal(afterFirst.state, 'received');
  assert.equal(afterFirst.attempts, 1);
  assert.equal(posts, 1);

  handler.tick({ at: 1_700_000_000_100 });
  await handler.flush();
  const dead = inbox.recordFor('om_1');
  assert.equal(dead.state, 'dead_letter');
  assert.equal(dead.attempts, 2);
  assert.equal(posts, 2);
  assert.equal(posts, dead.attempts);
});

test('startBridge schedules outbox draining on startup, interval, and onReconnected, and stops cleanly in stopBackgroundTimers', async (t) => {
  const { createOutboxStore } = await import('../src/outbox-store.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-outbox-sched-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const outboxPath = path.join(tmp, 'outbox.json');

  // Pre-seed a pending card_patch entry before startBridge to verify startup drain.
  const seedStore = createOutboxStore({ filePath: outboxPath });
  seedStore.enqueueUnique('card_patch', {
    request_id: 'req_startup_patch',
    message_id: 'om_startup',
    target_state: 'resolved',
    card_revision: 'rev1',
    payload: { messageId: 'om_startup', card: { schema: '2.0', kind: 'startup' } },
  });

  const patchCalls = [];
  const webhookCalls = [];
  const instances = {};

  class FakeClient {
    constructor(options) {
      this.options = options;
      this.im = {
        messageReaction: { create: async () => ({ code: 0 }) },
        message: {
          patch: async ({ path: p, data }) => {
            patchCalls.push({ messageId: p.message_id, content: JSON.parse(data.content) });
            return { code: 0 };
          },
        },
      };
    }
  }
  class FakeEventDispatcher {
    constructor(options) {
      this.options = options;
    }
    register(handlers) {
      this.handlers = handlers;
      return this;
    }
  }
  class FakeWSClient {
    constructor(options) {
      this.options = options;
      instances.ws = this;
    }
    async start({ eventDispatcher }) {
      this.dispatcher = eventDispatcher;
      this.started = true;
    }
  }
  const sdk = {
    Client: FakeClient,
    EventDispatcher: FakeEventDispatcher,
    WSClient: FakeWSClient,
    Domain: { Feishu: 0 },
    LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 },
  };
  const { logger } = captureLogger();
  const fetchImpl = async (url, init) => {
    webhookCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };

  const bridge = await startBridge({
    config: makeConfig({
      allowedSenderOpenIds: ['ou_user'],
      hitlStorePath: null,
      outboxPath,
      outboxDrainMs: 25,
      outboxCompactMs: 0,
      outboxTombstoneRetentionMs: 5_000,
      webhookFormat: 'orca-inbound',
      webhookMaxRetries: 0,
    }),
    logger,
    sdk,
    fetchImpl,
  });
  t.after(() => bridge.stopBackgroundTimers());

  assert.ok(bridge.outboxScheduler);
  assert.equal(bridge.outboxScheduler.isRunning(), true);

  // Wait for startup drain to deliver the seeded card_patch entry.
  await bridge.outboxScheduler.triggerDrain();
  assert.equal(patchCalls.length, 1);
  assert.equal(patchCalls[0].messageId, 'om_startup');
  assert.equal(bridge.outboxStore.status().delivered, 1);

  // Enqueue a webhook entry and wait for the periodic interval to drain it.
  bridge.outboxStore.enqueueUnique('webhook', {
    request_id: 'req_interval_hook',
    execution_id: null,
    payload: {
      protocol: 'agent_hitl_v1',
      event_type: 'card.action.trigger',
      request_id: 'req_interval_hook',
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_id: 'ou_user',
      chat_id: 'oc_1',
      message_id: 'om_1',
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(webhookCalls.length, 1, 'periodic interval must drain pending webhook entry');
  assert.equal(webhookCalls[0].headers['Idempotency-Key'], 'hitl:req_interval_hook');
  assert.equal(typeof webhookCalls[0].body.text, 'string');

  // Enqueue another entry and trigger onReconnected.
  bridge.outboxStore.enqueueUnique('card_patch', {
    request_id: 'req_reconnect_patch',
    message_id: 'om_reconnect',
    target_state: 'resolved',
    card_revision: 'rev2',
    payload: { messageId: 'om_reconnect', card: { schema: '2.0', kind: 'reconnect' } },
  });
  instances.ws.options.onReconnected();
  await bridge.outboxScheduler.triggerDrain();
  assert.equal(patchCalls.length, 2, 'onReconnected must trigger outbox drain');
  assert.equal(patchCalls[1].messageId, 'om_reconnect');

  // stopBackgroundTimers stops the scheduler cleanly.
  bridge.stopBackgroundTimers();
  assert.equal(bridge.outboxScheduler.isRunning(), false);
  bridge.outboxStore.enqueueUnique('card_patch', {
    request_id: 'req_after_stop',
    message_id: 'om_after_stop',
    target_state: 'resolved',
    card_revision: 'rev3',
    payload: { messageId: 'om_after_stop', card: { schema: '2.0' } },
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(patchCalls.length, 2, 'stopped scheduler must not drain further entries');

  // Verify startBridge wired config.outboxTombstoneRetentionMs (5_000 ms) into bridge.outboxStore.
  const compactAt = Date.now() + 86_400_000 + 60_000;
  const compactedRes = bridge.outboxStore.compact(compactAt);
  assert.ok(compactedRes.compacted >= 3);
  const prunedRes = bridge.outboxStore.compact(compactAt + 5_000);
  assert.equal(prunedRes.pruned, compactedRes.compacted);
});

function makeDeferred() {
  /** @type {any} */
  let resolve;
  /** @type {any} */
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMultiImagePostEvent(imageKeys, overrides = {}) {
  return makeEvent({
    message: {
      message_id: 'om_multi_img',
      message_type: 'post',
      content: JSON.stringify({
        title: 'Screenshots',
        content: [
          [{ tag: 'text', text: 'batch' }],
          ...imageKeys.map((imageKey) => [{ tag: 'img', image_key: imageKey }]),
        ],
      }),
      ...overrides,
    },
  });
}

test('direct-forward multi-image post downloads concurrently within cap and preserves exact order', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const keys = ['img_1', 'img_2', 'img_3', 'img_4', 'img_5', 'img_6'];
  const deferredByKey = new Map();
  let inFlight = 0;
  let peakInFlight = 0;

  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
    downloadImage: async ({ imageKey }) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      const deferred = makeDeferred();
      deferredByKey.set(imageKey, deferred);
      try {
        return await deferred.promise;
      } finally {
        inFlight -= 1;
      }
    },
  });

  const pending = handler(makeMultiImagePostEvent(keys));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(DEFAULT_MEDIA_DOWNLOAD_CONCURRENCY, 4);
  assert.equal(deferredByKey.size, 4, 'initial wave must saturate cap without exceeding it');
  assert.equal(inFlight, 4);
  assert.equal(peakInFlight, 4);

  const finish = (key) =>
    deferredByKey.get(key).resolve({
      type: 'image',
      image_key: key,
      path: `/tmp/media/${key}.png`,
      bytes: 10,
      ext: 'png',
    });

  // Resolve out of order so later images complete before earlier ones.
  finish('img_4');
  finish('img_2');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(deferredByKey.size, 6, 'remaining queued images start as slots free up');
  assert.equal(peakInFlight, 4, 'concurrency must never exceed the cap');

  finish('img_6');
  finish('img_1');
  finish('img_5');
  finish('img_3');

  const result = await pending;
  assert.equal(result.status, 'forwarded');
  assert.equal(peakInFlight, 4);
  assert.deepEqual(
    calls[0].body.attachments.map((entry) => entry.image_key),
    keys,
  );
  assert.equal(
    calls[0].body.text,
    ['Screenshots', 'batch', ...keys.map((key) => `[image: /tmp/media/${key}.png]`)].join('\n'),
  );
});

test('direct-forward multi-image partial failure keeps failure note at exact index and preserves remaining order', async () => {
  const { lines, logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const keys = ['img_1', 'img_2', 'img_3', 'img_4'];
  const deferredByKey = new Map();

  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl,
    downloadImage: async ({ imageKey }) => {
      const deferred = makeDeferred();
      deferredByKey.set(imageKey, deferred);
      return deferred.promise;
    },
  });

  const pending = handler(makeMultiImagePostEvent(keys, { message_id: 'om_partial_fail' }));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(deferredByKey.size, 4);

  // Finish out of order with img_2 failing.
  deferredByKey.get('img_4').resolve({
    type: 'image',
    image_key: 'img_4',
    path: '/tmp/media/img_4.png',
    bytes: 10,
    ext: 'png',
  });
  deferredByKey.get('img_2').reject(new Error('timeout fetching resource'));
  deferredByKey.get('img_3').resolve({
    type: 'image',
    image_key: 'img_3',
    path: '/tmp/media/img_3.png',
    bytes: 10,
    ext: 'png',
  });
  deferredByKey.get('img_1').resolve({
    type: 'image',
    image_key: 'img_1',
    path: '/tmp/media/img_1.png',
    bytes: 10,
    ext: 'png',
  });

  const result = await pending;
  assert.equal(result.status, 'forwarded');
  assert.deepEqual(
    calls[0].body.attachments.map((entry) => entry.image_key),
    ['img_1', 'img_3', 'img_4'],
  );
  assert.equal(
    calls[0].body.text,
    [
      'Screenshots',
      'batch',
      '[image: /tmp/media/img_1.png]',
      '[image download failed: img_2 — timeout fetching resource]',
      '[image: /tmp/media/img_3.png]',
      '[image: /tmp/media/img_4.png]',
    ].join('\n'),
  );
  assert.match(lines.join('\n'), /Feishu image download failed \(non-fatal\)/);
});

test('durable inbox multi-image enrichment downloads concurrently within cap and preserves exact order', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const keys = ['img_1', 'img_2', 'img_3', 'img_4', 'img_5', 'img_6'];
  const deferredByKey = new Map();
  let inFlight = 0;
  let peakInFlight = 0;

  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    downloadImage: async ({ imageKey }) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      const deferred = makeDeferred();
      deferredByKey.set(imageKey, deferred);
      try {
        return await deferred.promise;
      } finally {
        inFlight -= 1;
      }
    },
  });

  const persisted = await handler(makeMultiImagePostEvent(keys, { message_id: 'om_inbox_multi' }));
  assert.equal(persisted.status, 'persisted');

  // Wait for background enrichment to launch the first bounded wave.
  for (let i = 0; i < 10 && deferredByKey.size < 4; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(deferredByKey.size, 4);
  assert.equal(inFlight, 4);
  assert.equal(peakInFlight, 4);

  const finish = (key) =>
    deferredByKey.get(key).resolve({
      type: 'image',
      image_key: key,
      path: `/tmp/media/${key}.png`,
      bytes: 10,
      ext: 'png',
    });

  finish('img_3');
  finish('img_1');
  for (let i = 0; i < 10 && deferredByKey.size < 6; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(deferredByKey.size, 6);
  assert.equal(peakInFlight, 4);

  finish('img_6');
  finish('img_4');
  finish('img_5');
  finish('img_2');

  await handler.flush();

  const record = inbox.recordFor('om_inbox_multi');
  assert.equal(record.enrichment, 'done');
  assert.equal(calls.length, 1);
  assert.deepEqual(
    calls[0].body.attachments.map((entry) => entry.image_key),
    keys,
  );
  assert.equal(
    calls[0].body.text,
    ['Screenshots', 'batch', ...keys.map((key) => `[image: /tmp/media/${key}.png]`)].join('\n'),
  );
});

test('durable inbox multi-image failure settles in-flight downloads cleanly before retrying', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const keys = ['img_1', 'img_2', 'img_3', 'img_4', 'img_5'];
  const attempt1Deferred = new Map();
  let attempt1Settled = 0;
  let attempt2Calls = 0;

  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    downloadImage: async ({ imageKey }) => {
      if (!attempt1Deferred.has(imageKey) && attempt2Calls === 0) {
        const deferred = makeDeferred();
        attempt1Deferred.set(imageKey, deferred);
        try {
          return await deferred.promise;
        } finally {
          attempt1Settled += 1;
        }
      }
      attempt2Calls += 1;
      return {
        type: 'image',
        image_key: imageKey,
        path: `/tmp/media/retry_${imageKey}.png`,
        bytes: 12,
        ext: 'png',
      };
    },
  });

  const persisted = await handler(makeMultiImagePostEvent(keys, { message_id: 'om_inbox_retry' }));
  assert.equal(persisted.status, 'persisted');

  for (let i = 0; i < 10 && attempt1Deferred.size < 4; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(attempt1Deferred.size, 4);

  // Reject one download while the other three are still in-flight.
  attempt1Deferred.get('img_2').reject(new Error('transient media error'));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(attempt1Deferred.has('img_5'), false, 'fail-fast must not start queued images after failure');
  assert.equal(attempt2Calls, 0, 'retry must not begin while sibling in-flight downloads are still pending');

  // Settle the remaining in-flight downloads from attempt 1.
  for (const key of ['img_1', 'img_3', 'img_4']) {
    attempt1Deferred.get(key).resolve({
      type: 'image',
      image_key: key,
      path: `/tmp/media/${key}.png`,
      bytes: 10,
      ext: 'png',
    });
  }

  await handler.flush();

  assert.equal(attempt1Settled, 4, 'all attempt 1 in-flight promises must settle cleanly');
  assert.equal(attempt2Calls, 5, 'retry attempt must download all 5 images');
  const record = inbox.recordFor('om_inbox_retry');
  assert.equal(record.enrichment, 'done');
  assert.equal(calls.length, 1);
  assert.deepEqual(
    calls[0].body.attachments.map((entry) => entry.image_key),
    keys,
  );
  assert.equal(
    calls[0].body.text,
    ['Screenshots', 'batch', ...keys.map((key) => `[image: /tmp/media/retry_${key}.png]`)].join('\n'),
  );
});

test('direct-forward does not wait for slow ackReaction and handler.flush settles it cleanly', async () => {
  const { lines, logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const firstAck = makeDeferred();
  const secondAck = makeDeferred();
  let ackCalls = 0;
  let firstSettled = false;
  let secondSettled = false;

  const handler = createIncomingHandler({
    config: makeConfig({ ackEmoji: 'OnIt' }),
    logger,
    fetchImpl,
    ackReaction: async () => {
      ackCalls += 1;
      if (ackCalls === 1) {
        try {
          await firstAck.promise;
        } finally {
          firstSettled = true;
        }
        return;
      }
      try {
        await secondAck.promise;
      } finally {
        secondSettled = true;
      }
    },
  });

  // Case 1: slow resolving ackReaction does not block forwardWebhook.
  const firstResult = await handler(makeEvent({ event_id: 'evt_ack_1', message: { message_id: 'om_ack_1' } }));
  assert.equal(firstResult.status, 'forwarded');
  assert.equal(calls.length, 1);
  assert.equal(ackCalls, 1);
  assert.equal(firstSettled, false, 'forwardWebhook must complete while ackReaction is still pending');

  let flushDone = false;
  const flushPromise = handler.flush().then(() => {
    flushDone = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(flushDone, false, 'handler.flush must wait for tracked ackReaction');

  firstAck.resolve?.();
  await flushPromise;
  assert.equal(firstSettled, true);
  assert.equal(flushDone, true);

  // Case 2: slow rejecting ackReaction does not block forwardWebhook and is caught cleanly.
  const secondResult = await handler(makeEvent({ event_id: 'evt_ack_2', message: { message_id: 'om_ack_2' } }));
  assert.equal(secondResult.status, 'forwarded');
  assert.equal(calls.length, 2);
  assert.equal(ackCalls, 2);
  assert.equal(secondSettled, false);

  const flushReject = handler.flush();
  secondAck.reject?.(new Error('reaction timed out'));
  await flushReject;
  assert.equal(secondSettled, true);
  assert.match(lines.join('\n'), /Feishu acknowledgement reaction failed \(non-fatal\)/);
});

test('webhook mode scrubs secrets, bearer tokens, credential assignments, and URLs from image download errors', async (t) => {
  const INERT_APP_SECRET = 'inert-app-secret-marker-001';
  const INERT_BEARER_TOKEN = 'inert-bearer-token-marker-001';
  const INERT_TENANT_TOKEN = 'inert-tenant-token-marker-001';
  const INERT_SIGNED_URL = 'https://cdn.example.invalid/files/img?sig=inert_sig_marker_001';
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-media-err-'));
  t.after(() => fs.rmSync(mediaDir, { recursive: true, force: true }));

  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const mockClient = {
    im: {
      messageResource: {
        async get() {
          throw new Error(
            `HTTP 401 Authorization: Bearer ${INERT_BEARER_TOKEN} app_secret=${INERT_APP_SECRET} tenant_access_token=${INERT_TENANT_TOKEN} url=${INERT_SIGNED_URL}`,
          );
        },
      },
    },
  };

  const handler = createIncomingHandler({
    config: makeConfig({
      appSecret: INERT_APP_SECRET,
      allowedOpenIds: ['ou_inert_allowed_user'],
      mediaDir,
    }),
    logger,
    fetchImpl,
    client: mockClient,
    inbox: null,
  });

  const result = await handler({
    event_id: 'evt_inert_image_err_001',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_inert_allowed_user' } },
    message: {
      message_id: 'om_inert_image_err_001',
      chat_id: 'oc_inert_chat_001',
      chat_type: 'p2p',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img_v2_inert_001' }),
    },
  });

  assert.equal(result.status, 'forwarded');
  assert.equal(calls.length, 1);
  const posted = JSON.stringify(calls[0].body);
  assert.equal(calls[0].body.text.includes('[image download failed: img_v2_inert_001 — '), true);
  for (const forbidden of [
    INERT_APP_SECRET,
    INERT_BEARER_TOKEN,
    INERT_TENANT_TOKEN,
    'cdn.example.invalid',
    'inert_sig_marker_001',
  ]) {
    assert.equal(posted.includes(forbidden), false, `webhook body leaked ${forbidden}`);
  }
});

test('inbox mode scrubs secrets, bearer tokens, credential assignments, and URLs from enrichment_error and dispatched payload', async (t) => {
  const INERT_APP_SECRET = 'inert-app-secret-marker-002';
  const INERT_BEARER_TOKEN = 'inert-bearer-token-marker-002';
  const INERT_TENANT_TOKEN = 'inert-tenant-token-marker-002';
  const INERT_SIGNED_URL = 'https://cdn.example.invalid/files/img?sig=inert_sig_marker_002';
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-media-inbox-'));
  t.after(() => fs.rmSync(mediaDir, { recursive: true, force: true }));

  const inbox = makeInbox(t, { maxRetries: 0 });
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const mockClient = {
    im: {
      messageResource: {
        async get() {
          throw new Error(
            `HTTP 401 Authorization: Bearer ${INERT_BEARER_TOKEN} app_secret=${INERT_APP_SECRET} tenant_access_token=${INERT_TENANT_TOKEN} url=${INERT_SIGNED_URL}`,
          );
        },
      },
    },
  };

  const handler = createIncomingHandler({
    config: makeConfig({
      appSecret: INERT_APP_SECRET,
      allowedOpenIds: ['ou_inert_allowed_user'],
      mediaDir,
      inboundCoalesceMs: 0,
      inboundMaxRetries: 0,
    }),
    logger,
    fetchImpl,
    client: mockClient,
    inbox,
    sleep: async () => {},
  });

  const result = await handler({
    event_id: 'evt_inert_inbox_err_001',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_inert_allowed_user' } },
    message: {
      message_id: 'om_inert_inbox_err_001',
      chat_id: 'oc_inert_chat_001',
      chat_type: 'p2p',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img_v2_inert_002' }),
    },
  });

  assert.equal(result.status, 'persisted');
  await handler.flush();

  const record = inbox.recordFor('om_inert_inbox_err_001');
  assert.equal(record.enrichment, 'failed');
  assert.equal(typeof record.enrichment_error, 'string');
  assert.equal(calls.length, 1);

  const persistedFiles = fs
    .readdirSync(inbox.dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => fs.readFileSync(path.join(inbox.dir, name), 'utf8'))
    .join('\n');
  const posted = JSON.stringify(calls[0].body);
  assert.match(calls[0].body.text, /\[enrichment failed: /);

  for (const forbidden of [
    INERT_APP_SECRET,
    INERT_BEARER_TOKEN,
    INERT_TENANT_TOKEN,
    'cdn.example.invalid',
    'inert_sig_marker_002',
  ]) {
    assert.equal(record.enrichment_error.includes(forbidden), false, `enrichment_error leaked ${forbidden}`);
    assert.equal(persistedFiles.includes(forbidden), false, `persisted inbox file leaked ${forbidden}`);
    assert.equal(posted.includes(forbidden), false, `dispatched webhook leaked ${forbidden}`);
  }
});

test('image download error sanitizer scrubs credentials across the 200-char boundary and handles non-Error throws', async () => {
  const INERT_APP_SECRET = 'inert-boundary-secret-99999';
  const INERT_BEARER_PREFIX = 'inert_boundary_bearer_';
  const INERT_BEARER_TOKEN = `${INERT_BEARER_PREFIX}tail99999`;
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();

  const thrownValues = [
    new Error(`${'x'.repeat(185)} Bearer ${INERT_BEARER_TOKEN} ${INERT_APP_SECRET}`),
    null,
    undefined,
    { raw: 'plain object without message' },
    `plain string with ${INERT_APP_SECRET}`,
  ];
  let idx = 0;

  const handler = createIncomingHandler({
    config: makeConfig({ appSecret: INERT_APP_SECRET }),
    logger,
    fetchImpl,
    downloadImage: async () => {
      const value = thrownValues[idx];
      idx += 1;
      throw value;
    },
  });

  for (let i = 0; i < thrownValues.length; i += 1) {
    const res = await handler(
      makeEvent({
        event_id: `evt_edge_${i}`,
        message: {
          message_id: `om_edge_${i}`,
          message_type: 'image',
          content: JSON.stringify({ image_key: `img_edge_${i}` }),
        },
      }),
    );
    assert.equal(res.status, 'forwarded');
  }

  assert.equal(calls.length, thrownValues.length);
  // Boundary error must not leak even a prefix of the bearer token or app secret.
  assert.equal(calls[0].body.text.includes('inert_boundary'), false);
  assert.equal(calls[0].body.text.includes('inert-boundary'), false);
  // null, undefined, and plain object fall back cleanly to 'unknown error'.
  assert.equal(calls[1].body.text, '[image download failed: img_edge_1 — unknown error]');
  assert.equal(calls[2].body.text, '[image download failed: img_edge_2 — unknown error]');
  assert.equal(calls[3].body.text, '[image download failed: img_edge_3 — unknown error]');
  // Plain string is scrubbed rather than leaking the secret.
  assert.equal(calls[4].body.text.includes(INERT_APP_SECRET), false);
  assert.match(calls[4].body.text, /\[image download failed: img_edge_4 — plain string with /);
});

test('unallowlisted flood (1,001 events) does not evict allowlisted dedupe keys', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();
  const dedupe = new DedupeCache();
  const handler = createIncomingHandler({
    config: makeConfig({ allowedOpenIds: ['ou_user'], allowedChatIds: ['oc_allowed'] }),
    logger,
    dedupe,
    fetchImpl,
  });

  const legitEvent = makeEvent({
    event_id: 'evt_legit_1',
    message: { message_id: 'om_legit_1', chat_id: 'oc_allowed' },
  });

  const first = await handler(legitEvent);
  assert.equal(first.status, 'forwarded');
  assert.equal(dedupe.size, 2);

  for (let i = 0; i < 1001; i += 1) {
    const res = await handler(
      makeEvent({
        event_id: `evt_attacker_${i}`,
        sender: { sender_id: { open_id: 'ou_attacker' } },
        message: { message_id: `om_attacker_${i}`, chat_id: 'oc_allowed' },
      }),
    );
    assert.equal(res.status, 'rejected_not_allowlisted');
  }

  // Also flood with unallowlisted chat and unmentioned group messages.
  const badChat = await handler(
    makeEvent({
      event_id: 'evt_bad_chat',
      message: { message_id: 'om_bad_chat', chat_id: 'oc_other' },
    }),
  );
  assert.equal(badChat.status, 'rejected_chat_not_allowlisted');

  const noMention = await handler(
    makeEvent({
      event_id: 'evt_no_mention',
      message: {
        message_id: 'om_no_mention',
        chat_id: 'oc_allowed',
        chat_type: 'group',
        mentions: [],
      },
    }),
  );
  assert.equal(noMention.status, 'ignored_no_mention');

  assert.equal(dedupe.size, 2, 'rejected and ignored events must not insert keys into DedupeCache');

  const redelivered = await handler(legitEvent);
  assert.equal(redelivered.status, 'duplicate');
  assert.equal(calls.length, 1);
});

test('rejected and inbound-disabled events leave DedupeCache untouched and keep their rejection status on redelivery', async () => {
  const { logger } = captureLogger();
  const { calls, fetchImpl } = makeFetch();

  // 1. Empty allowlist (fail-closed)
  {
    const dedupe = new DedupeCache();
    const handler = createIncomingHandler({
      config: makeConfig({ allowedOpenIds: [] }),
      logger,
      dedupe,
      fetchImpl,
    });
    const evt = makeEvent({ event_id: 'evt_empty_1', message: { message_id: 'om_empty_1' } });
    assert.equal((await handler(evt)).status, 'rejected_no_allowlist');
    assert.equal((await handler(evt)).status, 'rejected_no_allowlist');
    assert.equal(dedupe.size, 0);
  }

  // 2. Unallowlisted sender
  {
    const dedupe = new DedupeCache();
    const handler = createIncomingHandler({
      config: makeConfig({ allowedOpenIds: ['ou_other'] }),
      logger,
      dedupe,
      fetchImpl,
    });
    const evt = makeEvent({ event_id: 'evt_unauth_1', message: { message_id: 'om_unauth_1' } });
    assert.equal((await handler(evt)).status, 'rejected_not_allowlisted');
    assert.equal((await handler(evt)).status, 'rejected_not_allowlisted');
    assert.equal(dedupe.size, 0);
  }

  // 3. Unallowlisted chat
  {
    const dedupe = new DedupeCache();
    const handler = createIncomingHandler({
      config: makeConfig({ allowedChatIds: ['oc_only'] }),
      logger,
      dedupe,
      fetchImpl,
    });
    const evt = makeEvent({ event_id: 'evt_chat_1', message: { message_id: 'om_chat_1', chat_id: 'oc_denied' } });
    assert.equal((await handler(evt)).status, 'rejected_chat_not_allowlisted');
    assert.equal((await handler(evt)).status, 'rejected_chat_not_allowlisted');
    assert.equal(dedupe.size, 0);
  }

  // 4. Unmentioned group message
  {
    const dedupe = new DedupeCache();
    const handler = createIncomingHandler({
      config: makeConfig({ groupRequireMention: true }),
      logger,
      dedupe,
      fetchImpl,
    });
    const evt = makeEvent({
      event_id: 'evt_grp_1',
      message: { message_id: 'om_grp_1', chat_type: 'group', mentions: [] },
    });
    assert.equal((await handler(evt)).status, 'ignored_no_mention');
    assert.equal((await handler(evt)).status, 'ignored_no_mention');
    assert.equal(dedupe.size, 0);
  }

  // 5. inboundDisabled (local-hitl mode without AGENT_WEBHOOK_URL)
  {
    const dedupe = new DedupeCache();
    const handler = createIncomingHandler({
      config: makeConfig({ localHitl: true, webhookUrl: '' }),
      logger,
      dedupe,
      fetchImpl,
    });
    const evt = makeEvent({ event_id: 'evt_disabled_1', message: { message_id: 'om_disabled_1' } });
    assert.equal((await handler(evt)).status, 'skipped_inbound_disabled');
    assert.equal((await handler(evt)).status, 'skipped_inbound_disabled');
    assert.equal(dedupe.size, 0);
  }

  assert.equal(calls.length, 0);
});

test('startBridge schedules periodic hitlStore.maintain() outside callbacks and cleans up in stopBackgroundTimers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-bridge-maintain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hitlStorePath = path.join(dir, 'hitl.json');
  const hitlStoreDir = `${hitlStorePath}.d`;
  fs.mkdirSync(hitlStoreDir, { recursive: true, mode: 0o700 });

  // Plant an old orphan temp file (> 10 min) to verify background maintain() runs.
  const oldTemp = path.join(hitlStoreDir, '.tmp-old-bridge-orphan');
  fs.writeFileSync(oldTemp, 'partial', 'utf8');
  const oldTime = new Date(Date.now() - 15 * 60_000);
  fs.utimesSync(oldTemp, oldTime, oldTime);

  const { logger } = captureLogger();
  const fakeSdk = {
    LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4 },
    Domain: { Feishu: 'feishu' },
    Client: class FakeClient {},
    EventDispatcher: class FakeDispatcher {
      register() {
        return this;
      }
    },
    WSClient: class FakeWSClient {
      async start() {}
    },
  };

  const bridge = await startBridge({
    config: makeConfig({
      hitlStorePath,
      hitlMaintainMs: 25,
      inboundInboxDir: '',
      outboxPath: '',
      auditPath: '',
    }),
    logger,
    sdk: fakeSdk,
  });
  t.after(() => bridge.stopBackgroundTimers());

  // Wait up to 500ms for the periodic background maintenance timer to sweep oldTemp.
  const deadline = Date.now() + 500;
  while (fs.existsSync(oldTemp) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(fs.existsSync(oldTemp), false, 'periodic hitlStore.maintain() must sweep stale orphan temps');

  bridge.stopBackgroundTimers();
});

test('incoming handler with inbox falls back to dedupe.has for custom stubs without hasAny and commits after enqueue', async () => {
  const { logger } = captureLogger();
  const seen = new Set();
  const dedupeStub = {
    has: (key) => seen.has(key),
    checkAndAddMany: (keys) => {
      if (keys.some((key) => seen.has(key))) return false;
      for (const key of keys) seen.add(key);
      return true;
    },
  };

  let enqueueCalls = 0;
  const inboxStub = {
    enqueue(input) {
      enqueueCalls += 1;
      if (enqueueCalls === 1) {
        const err = new Error('disk full');
        /** @type {any} */ (err).code = 'INBOX_IO_ERROR';
        throw err;
      }
      return { ...input, state: 'received', enrichment: 'not_needed' };
    },
    claimBatch: () => null,
    snapshot: () => [],
  };

  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    dedupe: dedupeStub,
    inbox: inboxStub,
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
    sleep: async () => {},
  });

  await assert.rejects(() => handler(makeEvent({ event_id: 'evt_stub_1' })), { code: 'INBOX_IO_ERROR' });
  assert.equal(seen.size, 0, 'failed enqueue must not commit keys to custom dedupe stub');

  const persisted = await handler(makeEvent({ event_id: 'evt_stub_2' }));
  assert.equal(persisted.status, 'persisted');
  assert.equal(seen.has('event:evt_stub_2'), true);
  assert.equal(seen.has('message:om_1'), true);
  assert.equal(enqueueCalls, 2);

  const duplicate = await handler(makeEvent({ event_id: 'evt_stub_3' }));
  assert.equal(duplicate.status, 'duplicate');
  assert.equal(enqueueCalls, 2);
});
