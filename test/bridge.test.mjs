import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createIncomingHandler,
  dedupeKeysForEvent,
  startBridge,
} from '../src/bridge.mjs';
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

  const withoutMention = await handler(
    makeEvent({ message: { chat_type: 'group', mentions: [] } }),
  );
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

  const result = await handler(
    makeEvent({ message: { chat_type: 'group', mentions: [] } }),
  );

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
  const third = await handler(
    makeEvent({ event_id: 'evt_new', message: { message_id: 'om_1' } }),
  );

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
    sleep: async (ms) => delays.push(ms),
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
  const fetchImpl = async (url, options) => {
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
    constructor(options) { this.options = options; }
    register(handlers) { this.handlers = handlers; return this; }
  }
  class FakeWSClient {
    constructor(options) { this.options = options; instances.ws = this; }
    async start({ eventDispatcher }) { this.dispatcher = eventDispatcher; this.started = true; }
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
    constructor(options) { this.options = options; }
    register(handlers) { this.handlers = handlers; return this; }
  }
  class FakeWSClient {
    constructor(options) { this.options = options; instances.ws = this; }
    async start({ eventDispatcher }) { this.dispatcher = eventDispatcher; this.started = true; }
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
  assert.equal(
    calls[0].body.text,
    'Report\nsee\n[image: /tmp/media/img_a.png]\n[image: /tmp/media/img_b.png]',
  );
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
  assert.equal(
    calls[0].body.text,
    '[image download failed: img_bad — permission denied (im:resource)]',
  );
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
