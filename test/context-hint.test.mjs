import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  deriveContextHint,
  normalizeContextHint,
  normalizeDeliveryIntent,
  deriveContextHintFromRecord,
  DELIVERY_INTENTS,
  DEFAULT_DELIVERY_INTENT,
  STEER_TEXT_PREFIXES,
} from '../src/context-hint.mjs';
import { buildIncomingMessagePayload } from '../src/adapters/webhook.mjs';
import { createInboundInbox } from '../src/inbound-inbox.mjs';
import { createIncomingHandler } from '../src/bridge.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';
import { createLogger } from '../src/logger.mjs';

const WEBHOOK_URL = 'https://agent.example.com/api/hooks/lark/top-secret-token';
const DEFAULT_HINT = {
  has_explicit_mention: false,
  thread_root_id: '',
  related_request_id: null,
  delivery_intent: 'queue',
};

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-hint-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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
    groupRequireMention: false,
    ackEmoji: '',
    logLevel: 'debug',
    targetLabel: 'Agent',
    envFile: null,
    inboundCoalesceMs: 0,
    ...overrides,
  };
}

function captureLogger() {
  const logger = createLogger({
    level: 'debug',
    now: () => '2026-01-01T00:00:00.000Z',
    sink: { debug() {}, info() {}, warn() {}, error() {} },
  });
  return logger;
}

/** @param {Record<string, any>} [params] */
function makeEvent({ message: messageOverrides = {}, ...rest } = {}) {
  return {
    event_id: 'evt_1',
    ...rest,
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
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

function makeInbox(t, options = {}) {
  const dir = tempDir(t);
  return createInboundInbox({
    dir,
    now: options.now ?? (() => 1_700_000_000_000),
    scrubber: (text) => String(text).replace(/top-secret-token/g, '[redacted]'),
    maxRetries: 5,
  });
}

test('context-hint: malformed message returns the exact default shape', () => {
  for (const value of [undefined, null, 'text', 42, [], () => {}]) {
    const hint = deriveContextHint({ message: value, store: null });
    assert.deepEqual(hint, DEFAULT_HINT);
    assert.deepEqual(Object.keys(hint), [
      'has_explicit_mention',
      'thread_root_id',
      'related_request_id',
      'delivery_intent',
    ]);
  }
  assert.deepEqual(deriveContextHint(), DEFAULT_HINT);
});

test('context-hint: has_explicit_mention follows mentions array and @_all content', () => {
  assert.equal(deriveContextHint({ message: { mentions: [{ key: '@_bot' }] } }).has_explicit_mention, true);
  assert.equal(deriveContextHint({ message: { mentions: [] } }).has_explicit_mention, false);
  assert.equal(deriveContextHint({ message: { content: 'ping @_all now' } }).has_explicit_mention, true);
  assert.equal(deriveContextHint({ message: { content: 'ping @_allx now' } }).has_explicit_mention, false);
  assert.equal(deriveContextHint({ message: { content: JSON.stringify({ text: 'hi' }) } }).has_explicit_mention, false);
});

test('context-hint: thread_root_id trims root_id and never falls back to parent_id', () => {
  assert.equal(
    deriveContextHint({ message: { root_id: '  om_root  ', parent_id: 'om_parent' } }).thread_root_id,
    'om_root',
  );
  assert.equal(deriveContextHint({ message: { root_id: '', parent_id: 'om_parent' } }).thread_root_id, '');
  assert.equal(deriveContextHint({ message: { root_id: '   ', parent_id: 'om_parent' } }).thread_root_id, '');
  assert.equal(deriveContextHint({ message: { root_id: 5 } }).thread_root_id, '');
  assert.equal(deriveContextHint({ message: { root_id: 'om_\u0007bad' } }).thread_root_id, '');
});

test('context-hint: lookup prefers root over parent and breaks ties lexically', () => {
  const calls = [];
  const store = {
    list() {
      calls.push('list');
      return [
        { message_id: 'om_parent', request_id: 'req_a_parent' },
        { message_id: 'om_root', request_id: 'req_z_root' },
        { message_id: 'om_root', request_id: 'req_b_root' },
        { message_id: 'om_other', request_id: 'req_other' },
      ];
    },
  };
  const hint = deriveContextHint({
    message: { root_id: ' om_root ', parent_id: ' om_parent ' },
    store,
  });
  assert.deepEqual(hint, {
    has_explicit_mention: false,
    thread_root_id: 'om_root',
    related_request_id: 'req_b_root',
    delivery_intent: 'steer',
  });
  assert.equal(calls.length, 1);

  const parentOnly = deriveContextHint({
    message: { root_id: '', parent_id: ' om_parent ' },
    store,
  });
  assert.equal(parentOnly.related_request_id, 'req_a_parent');
});

test('context-hint: malformed store or list errors yield null without throwing', () => {
  const hintWith = (store) =>
    deriveContextHint({
      message: { root_id: 'om_root', parent_id: 'om_parent' },
      store,
    }).related_request_id;
  assert.equal(hintWith(null), null);
  assert.equal(hintWith({}), null);
  assert.equal(hintWith({ list: () => 'not-array' }), null);
  assert.equal(
    hintWith({
      list: () => {
        throw new Error('boom');
      },
    }),
    null,
  );
  assert.equal(hintWith({ list: () => [{ message_id: 'om_root', request_id: '' }, null, 1] }), null);
});

test('context-hint: buildIncomingMessagePayload omits context_hint when argument omitted', () => {
  const message = {
    chat_id: 'oc_1',
    chat_type: 'group',
    message_id: 'om_1',
    root_id: 'om_root',
    parent_id: '',
    message_type: 'text',
  };
  const payload = buildIncomingMessagePayload({
    message,
    senderOpenId: 'ou_user',
    text: 'hi',
    receivedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(Object.hasOwn(payload, 'context_hint'), false);
  assert.deepEqual(payload, {
    event_type: 'im.message.receive_v1',
    sender_open_id: 'ou_user',
    chat_id: 'oc_1',
    chat_type: 'group',
    message_id: 'om_1',
    root_id: 'om_root',
    parent_id: '',
    message_type: 'text',
    text: 'hi',
    received_at: '2026-01-01T00:00:00.000Z',
  });
  const withAttachmentsOmitted = buildIncomingMessagePayload({
    message,
    senderOpenId: 'ou_user',
    text: 'hi',
    receivedAt: '2026-01-01T00:00:00.000Z',
    attachments: [{ type: 'image', path: '/tmp/a.png' }],
  });
  assert.equal('context_hint' in withAttachmentsOmitted, false);
});

test('context-hint: buildIncomingMessagePayload normalizes supplied contextHint to exact keys', () => {
  const payload = buildIncomingMessagePayload({
    message: { message_id: 'om_1' },
    senderOpenId: 'ou_user',
    text: 'hi',
    receivedAt: '2026-01-01T00:00:00.000Z',
    contextHint: {
      has_explicit_mention: 'yes',
      thread_root_id: ' om_root ',
      related_request_id: 'req_1',
      extra: 'dropped',
    },
  });
  assert.deepEqual(payload.context_hint, {
    has_explicit_mention: false,
    thread_root_id: ' om_root ',
    related_request_id: 'req_1',
    delivery_intent: 'queue',
  });
  const empty = buildIncomingMessagePayload({
    message: { message_id: 'om_1' },
    senderOpenId: 'ou_user',
    text: 'hi',
    receivedAt: '2026-01-01T00:00:00.000Z',
    contextHint: { related_request_id: '' },
  });
  assert.deepEqual(empty.context_hint, DEFAULT_HINT);
});

test('context-hint: legacy bridge path adds top-level context_hint from message and store', async () => {
  const { calls, fetchImpl } = makeFetch();
  const store = {
    list: () => [{ message_id: 'om_root', request_id: 'req_root' }],
  };
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger: captureLogger(),
    fetchImpl,
    now: () => '2026-01-01T00:00:00.000Z',
    hitlStore: store,
  });
  const result = await handler(
    makeEvent({
      message: {
        root_id: 'om_root',
        parent_id: 'om_parent',
        mentions: [{ key: '@_bot' }],
      },
    }),
  );
  assert.equal(result.status, 'forwarded');
  assert.deepEqual(calls[0].body.context_hint, {
    has_explicit_mention: true,
    thread_root_id: 'om_root',
    related_request_id: 'req_root',
    delivery_intent: 'steer',
  });
});

function writeLegacyRecord(dir, record) {
  const hash = createHash('sha256')
    .update(JSON.stringify([record.message_id]))
    .digest('hex');
  const file = `i-${hash}.r000001.json`;
  fs.writeFileSync(path.join(dir, file), JSON.stringify(record), 'utf8');
}

test('context-hint: inbox always persists normalized context_hint including defaults and scrubbed strings', async (t) => {
  const inbox = makeInbox(t);
  const { fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger: captureLogger(),
    fetchImpl,
    inbox,
    sleep: async () => {},
  });
  const result = await handler(makeEvent({ message: { message_id: 'om_default' } }));
  assert.equal(result.status, 'persisted');
  const stored = inbox.recordFor('om_default');
  assert.deepEqual(stored.context_hint, DEFAULT_HINT);

  const store = {
    list: () => [{ message_id: 'om_sec_root', request_id: 'req_1' }],
  };
  const enrichedHandler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0 }),
    logger: captureLogger(),
    fetchImpl,
    inbox,
    sleep: async () => {},
    hitlStore: store,
  });
  await enrichedHandler(
    makeEvent({
      event_id: 'evt_2',
      message: {
        message_id: 'om_enriched',
        root_id: ' om_sec_root ',
        mentions: [{ key: '@_bot' }],
      },
    }),
  );
  const enriched = inbox.recordFor('om_enriched');
  assert.deepEqual(enriched.context_hint, {
    has_explicit_mention: true,
    thread_root_id: 'om_sec_root',
    related_request_id: 'req_1',
    delivery_intent: 'steer',
  });

  // Hint strings pass through the envelope scrubber.
  const secretInbox = makeInbox(t);
  secretInbox.enqueue({
    message_id: 'om_secret',
    chat_id: 'oc_1',
    text: 'hi',
    root_id: 'top-secret-token',
    context_hint: {
      has_explicit_mention: false,
      thread_root_id: 'top-secret-token',
      related_request_id: 'top-secret-token',
    },
  });
  const secretStored = secretInbox.recordFor('om_secret');
  assert.equal(secretStored.context_hint.thread_root_id.includes('top-secret-token'), false);
  assert.equal(secretStored.context_hint.related_request_id.includes('top-secret-token'), false);
});

test('context-hint: batch payload always has top-level context_hint for new and legacy records', async (t) => {
  // New records through inbox dispatch.
  const inbox = makeInbox(t);
  const { calls, fetchImpl } = makeFetch();
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger: captureLogger(),
    fetchImpl,
    inbox,
    sleep: async () => {},
  });
  await handler(
    makeEvent({
      message: {
        message_id: 'om_batch',
        mentions: [{ key: '@_bot' }],
      },
    }),
  );
  await handler.flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.context_hint, {
    has_explicit_mention: true,
    thread_root_id: '',
    related_request_id: null,
    delivery_intent: 'steer',
  });

  // Legacy record without persisted context_hint still derives deterministically.
  const legacyInbox = makeInbox(t);
  writeLegacyRecord(legacyInbox.dir, {
    inbox_version: 1,
    message_id: 'om_legacy',
    chat_id: 'oc_1',
    chat_type: 'group',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'legacy text',
    root_id: 'om_legacy_root',
    parent_id: 'om_legacy_parent',
    received_at: 1_700_000_000_000,
    state: 'received',
    attempts: 0,
    max_retries: 5,
    state_version: 1,
    batch_id: null,
    lease_id: null,
    lease_expires_at: null,
    dispatched_at: null,
    acked_at: null,
    dead_letter_at: null,
    last_error: null,
    enrichment: 'done',
    enrichment_lease_id: null,
    enrichment_lease_expires_at: null,
    enrichment_attempts: 1,
    attachments: [],
    enriched_at: 1_700_000_000_000,
    enrichment_error: null,
    raw_content: JSON.stringify({ text: 'legacy @_all' }),
    mentions: [],
  });
  const legacyCalls = [];
  const legacyHandler = createIncomingHandler({
    config: makeConfig(),
    logger: captureLogger(),
    fetchImpl: async (_url, options) => {
      legacyCalls.push(JSON.parse(options.body));
      return { ok: true, status: 202, text: async () => '' };
    },
    inbox: legacyInbox,
    sleep: async () => {},
  });
  legacyHandler.tick({ at: 1_700_000_001_000 });
  await legacyHandler.flush();
  assert.equal(legacyCalls.length, 1);
  const legacyHint = legacyCalls[0].context_hint;
  assert.deepEqual(Object.keys(legacyHint).sort(), [
    'delivery_intent',
    'has_explicit_mention',
    'related_request_id',
    'thread_root_id',
  ]);
  assert.equal(legacyHint.has_explicit_mention, true);
  assert.equal(legacyHint.thread_root_id, 'om_legacy_root');
  assert.equal(legacyHint.related_request_id, null);
  assert.equal(legacyHint.delivery_intent, 'steer');
});

test('context-hint: normalizeContextHint returns exactly the four-field shape (REQ-V11-006)', () => {
  assert.deepEqual(Object.keys(normalizeContextHint({})), [
    'has_explicit_mention',
    'thread_root_id',
    'related_request_id',
    'delivery_intent',
  ]);
  assert.deepEqual(normalizeContextHint(null), DEFAULT_HINT);
  assert.deepEqual(normalizeContextHint('text'), DEFAULT_HINT);
  assert.deepEqual(normalizeContextHint(42), DEFAULT_HINT);
  assert.deepEqual(normalizeContextHint([]), DEFAULT_HINT);
  assert.deepEqual(normalizeContextHint({ delivery_intent: 'steer' }), {
    has_explicit_mention: false,
    thread_root_id: '',
    related_request_id: null,
    delivery_intent: 'steer',
  });
  for (const invalid of [undefined, null, '', 'STEER', 'queue', 'bogus', 1, true, {}, []]) {
    assert.equal(normalizeContextHint({ delivery_intent: invalid }).delivery_intent, 'queue');
  }
  assert.deepEqual(
    normalizeContextHint({
      has_explicit_mention: true,
      thread_root_id: 'om_root',
      related_request_id: 'req_1',
      delivery_intent: 'steer',
      extra: 'dropped',
    }),
    {
      has_explicit_mention: true,
      thread_root_id: 'om_root',
      related_request_id: 'req_1',
      delivery_intent: 'steer',
    },
  );
});

test('context-hint: normalizeDeliveryIntent and frozen constants are closed', () => {
  assert.equal(DEFAULT_DELIVERY_INTENT, 'queue');
  assert.deepEqual([...DELIVERY_INTENTS], ['steer', 'queue']);
  assert.deepEqual([...STEER_TEXT_PREFIXES], ['/steer', '!steer', '/stop']);
  assert.equal(Object.isFrozen(DELIVERY_INTENTS), true);
  assert.equal(Object.isFrozen(STEER_TEXT_PREFIXES), true);
  assert.equal(normalizeDeliveryIntent('steer'), 'steer');
  for (const value of [undefined, null, '', 'queue', 'STEER', 'Steer', ' steer', 'steer ', 1, true, {}, []]) {
    assert.equal(normalizeDeliveryIntent(value), 'queue');
  }
});

function hintForText(text, extra = {}) {
  return deriveContextHint({
    message: { message_type: 'text', content: JSON.stringify({ text }) },
    ...extra,
  });
}

test('context-hint: delivery_intent classification matrix (REQ-V11-006, AC-15)', () => {
  // Explicit mention wins even with control chars in text.
  assert.equal(
    deriveContextHint({
      message: { mentions: [{ key: '@_bot' }], content: 'x\u0007' },
    }).delivery_intent,
    'steer',
  );
  assert.equal(deriveContextHint({ message: { content: 'ping @_all now' } }).delivery_intent, 'steer');
  // Non-null related_request_id (store lookup) wins for queue text.
  assert.equal(
    deriveContextHint({
      message: { root_id: 'om_root', content: JSON.stringify({ text: 'plain' }) },
      store: { list: () => [{ message_id: 'om_root', request_id: 'req_1' }] },
    }).delivery_intent,
    'steer',
  );
  // Text prefix tokens followed by end-of-string or whitespace.
  for (const text of [
    '/steer',
    '!steer',
    '/stop',
    '/steer now',
    '!steer x',
    '/stop now',
    '   /steer now',
    '\t/steer now',
    '\n/stop now',
    '/steer\u00a0now',
  ]) {
    assert.equal(hintForText(text).delivery_intent, 'steer', `expected steer for ${JSON.stringify(text)}`);
  }
  // Case-sensitive, prefix-only, and boundary non-matches.
  for (const text of [
    '',
    'plain',
    '/steerx',
    '/steering',
    '/stopping',
    '/stopx',
    '/steer.now',
    '/stop!',
    '!steerx',
    '!steering',
    '/STEER now',
    '/Stop now',
    'hello /steer',
    '/steer\u0007now',
    '/steer\nnow',
    '/steer\tnow',
    '!steer\u0000 x',
  ]) {
    assert.equal(hintForText(text).delivery_intent, 'queue', `expected queue for ${JSON.stringify(text)}`);
  }
});

test('context-hint: explicit text argument overrides content extraction and malformed text is safe', () => {
  const steerContent = {
    message_type: 'text',
    content: JSON.stringify({ text: '/steer now' }),
  };
  assert.equal(deriveContextHint({ message: steerContent, text: 'plain message' }).delivery_intent, 'queue');
  assert.equal(
    deriveContextHint({
      message: { message_type: 'text', content: JSON.stringify({ text: 'plain' }) },
      text: '/stop',
    }).delivery_intent,
    'steer',
  );
  // Non-string text falls back to message content extraction without throwing.
  for (const value of [undefined, null, 42, true, {}, []]) {
    assert.equal(
      deriveContextHint({ message: steerContent, text: /** @type {any} */ (value) }).delivery_intent,
      'steer',
    );
  }
  // Direct text is trimmed for leading whitespace before its control check.
  assert.equal(deriveContextHint({ message: {}, text: '   /steer now' }).delivery_intent, 'steer');
  assert.equal(deriveContextHint({ message: {}, text: '\t/stop' }).delivery_intent, 'steer');
  assert.equal(deriveContextHint({ message: {}, text: '/steer\nnow' }).delivery_intent, 'queue');
  assert.equal(deriveContextHint({ message: {}, text: '/steer\u0007now' }).delivery_intent, 'queue');
  assert.deepEqual(deriveContextHint({ message: steerContent, text: 'plain', store: null }), {
    has_explicit_mention: false,
    thread_root_id: '',
    related_request_id: null,
    delivery_intent: 'queue',
  });
});

test('context-hint: derivation is pure and deterministic with no throws', () => {
  const args = {
    message: {
      message_type: 'text',
      content: JSON.stringify({ text: '/steer now' }),
      root_id: 'om_root',
    },
    store: { list: () => [{ message_id: 'om_root', request_id: 'req_z' }] },
  };
  const first = deriveContextHint(args);
  const second = deriveContextHint(args);
  assert.deepEqual(first, second);
  for (const message of [undefined, null, 'text', 42, [], true]) {
    assert.deepEqual(deriveContextHint({ message, text: '/steer now' }), DEFAULT_HINT);
  }
  // Malformed store / raw text content never throws.
  assert.equal(
    deriveContextHint({
      message: { root_id: 'om_root', content: '{not-json' },
      store: {
        list: () => {
          throw new Error('boom');
        },
      },
    }).delivery_intent,
    'queue',
  );
  assert.equal(deriveContextHint({ message: { message_type: 'text', content: '{not-json' } }).delivery_intent, 'queue');
});

test('context-hint: deriveContextHintFromRecord emits four fields from stored fields and text', () => {
  assert.deepEqual(
    deriveContextHintFromRecord({
      text: '/steer now',
      raw_content: JSON.stringify({ text: '/steer now' }),
      message_type: 'text',
      root_id: 'om_root',
      parent_id: 'om_parent',
      mentions: [],
    }),
    {
      has_explicit_mention: false,
      thread_root_id: 'om_root',
      related_request_id: null,
      delivery_intent: 'steer',
    },
  );
  assert.equal(
    deriveContextHintFromRecord({
      text: 'plain',
      raw_content: JSON.stringify({ text: '/steer now' }),
      message_type: 'text',
    }).delivery_intent,
    'queue',
  );
  assert.equal(
    deriveContextHintFromRecord({
      raw_content: JSON.stringify({ text: '/stop now' }),
      message_type: 'text',
    }).delivery_intent,
    'steer',
  );
  assert.equal(deriveContextHintFromRecord({ mentions: [{ key: '@_bot' }] }).delivery_intent, 'steer');
  // Legacy record shape without new fields normalizes to queue.
  assert.deepEqual(deriveContextHintFromRecord({}), {
    has_explicit_mention: false,
    thread_root_id: '',
    related_request_id: null,
    delivery_intent: 'queue',
  });
  for (const value of [undefined, null, 'text', 42, []]) {
    assert.deepEqual(deriveContextHintFromRecord(value), DEFAULT_HINT);
  }
});

test('context-hint: prefers store.findRequestIdByMessageId over store.list() and fails closed on error', () => {
  const calls = [];
  const store = {
    findRequestIdByMessageId(messageId) {
      calls.push(['find', messageId]);
      if (messageId === 'om_parent') return 'req_parent_hit';
      return null;
    },
    list() {
      calls.push(['list']);
      throw new Error('list() should not be called when findRequestIdByMessageId exists');
    },
  };
  const hint = deriveContextHint({
    message: { root_id: ' om_root_miss ', parent_id: ' om_parent ' },
    store,
  });
  assert.deepEqual(hint, {
    has_explicit_mention: false,
    thread_root_id: 'om_root_miss',
    related_request_id: 'req_parent_hit',
    delivery_intent: 'steer',
  });
  assert.deepEqual(calls, [
    ['find', 'om_root_miss'],
    ['find', 'om_parent'],
  ]);

  // Root hit stops before querying parent.
  calls.length = 0;
  const rootStore = {
    findRequestIdByMessageId(messageId) {
      calls.push(['find', messageId]);
      if (messageId === 'om_root') return 'req_root_hit';
      return 'req_parent_hit';
    },
    list() {
      throw new Error('list() must not be called');
    },
  };
  const rootHint = deriveContextHint({
    message: { root_id: 'om_root', parent_id: 'om_parent' },
    store: rootStore,
  });
  assert.equal(rootHint.related_request_id, 'req_root_hit');
  assert.deepEqual(calls, [['find', 'om_root']]);

  // Throwing or invalid return from findRequestIdByMessageId fails closed to null without calling list().
  assert.equal(
    deriveContextHint({
      message: { root_id: 'om_root' },
      store: {
        findRequestIdByMessageId() {
          throw new Error('index corrupt');
        },
        list() {
          throw new Error('list() must not be called');
        },
      },
    }).related_request_id,
    null,
  );
  assert.equal(
    deriveContextHint({
      message: { root_id: 'om_root' },
      store: {
        findRequestIdByMessageId() {
          return '';
        },
      },
    }).related_request_id,
    null,
  );
});

test('context-hint: disk-backed HitlRequestStore resolves root_id over parent_id and breaks ties lexically via index', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'requests.json');
  const writer = new HitlRequestStore({ filePath: file, now: () => new Date('2026-12-17T12:00:00.000Z') });
  const makeReq = (request_id) =>
    normalizeDecisionRequest({
      request_id,
      source_bot: 'router',
      kind: 'approval',
      title: 'Decision',
      summary: 'Summary',
    });
  writer.register(makeReq('req_a_parent'), { message_id: 'om_parent', chat_id: 'oc_1' });
  writer.register(makeReq('req_z_root'), { message_id: 'om_root', chat_id: 'oc_1' });
  writer.register(makeReq('req_b_root'), { message_id: '  om_root  ', chat_id: 'oc_1' });

  const reader = new HitlRequestStore({ filePath: file });
  // Spy on list() to prove the indexed path is used instead of a full-store scan.
  reader.list = () => {
    throw new Error('deriveContextHint must not call store.list() on HitlRequestStore');
  };

  const hint = deriveContextHint({
    message: { root_id: ' om_root ', parent_id: ' om_parent ' },
    store: reader,
  });
  assert.deepEqual(hint, {
    has_explicit_mention: false,
    thread_root_id: 'om_root',
    related_request_id: 'req_b_root',
    delivery_intent: 'steer',
  });

  const parentOnly = deriveContextHint({
    message: { root_id: '', parent_id: 'om_parent' },
    store: reader,
  });
  assert.equal(parentOnly.related_request_id, 'req_a_parent');
  assert.equal(parentOnly.delivery_intent, 'steer');

  const miss = deriveContextHint({
    message: { root_id: 'om_unknown', parent_id: 'om_also_unknown' },
    store: reader,
  });
  assert.equal(miss.related_request_id, null);
  assert.equal(miss.delivery_intent, 'queue');
});
