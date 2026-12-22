import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createIncomingHandler, startBridge } from '../src/bridge.mjs';
import { createInboundInbox } from '../src/inbound-inbox.mjs';
import { createLogger } from '../src/logger.mjs';

const T0 = 1_700_000_000_000;
const APP_SECRET = 'app-secret-value';
const WEBHOOK_URL = 'https://agent.example.com/hook/top-secret-token';
const BODY_SECRET = 'message-body-secret-sentinel';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-recall-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeInbox(t, overrides = {}) {
  return createInboundInbox({
    dir: tempDir(t),
    now: () => T0,
    scrubber: (text) =>
      String(text)
        .split(APP_SECRET)
        .join('[REDACTED]')
        .split(WEBHOOK_URL)
        .join('[REDACTED]')
        .split(BODY_SECRET)
        .join('[REDACTED]'),
    ...overrides,
  });
}

function makeConfig(overrides = {}) {
  return {
    appId: 'cli_test',
    appSecret: APP_SECRET,
    webhookUrl: WEBHOOK_URL,
    webhookDisplay: 'https://agent.example.com/...',
    webhookFormat: 'generic',
    webhookTimeoutMs: 15_000,
    allowedOpenIds: ['ou_user'],
    allowedChatIds: [],
    groupRequireMention: true,
    ackEmoji: '',
    logLevel: 'debug',
    inboundCoalesceMs: 0,
    inboundMaxRetries: 5,
    inboundAckTimeoutMs: 60_000,
    ...overrides,
  };
}

function captureLogger() {
  const lines = [];
  const push = (line) => lines.push(line);
  const logger = createLogger({
    level: 'debug',
    now: () => '2026-01-01T00:00:00.000Z',
    sink: { debug: push, info: push, warn: push, error: push },
  });
  return { lines, logger, text: () => lines.join('\n') };
}

function seedRecord(inbox, overrides = {}) {
  const messageId = overrides.message_id ?? 'om_1';
  const text = overrides.text ?? 'hello';
  return inbox.enqueue({
    message_id: messageId,
    chat_id: overrides.chat_id ?? 'oc_1',
    chat_type: overrides.chat_type ?? 'p2p',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text,
    raw_content: JSON.stringify({ text }),
    mentions: [],
    root_id: overrides.root_id ?? '',
    parent_id: '',
    ...(overrides.context_hint ? { context_hint: overrides.context_hint } : {}),
  });
}

function completeEnrichmentFor(inbox, messageId, text = 'hello', at = T0 + 10) {
  inbox.claimEnrichment(messageId, { at });
  inbox.completeEnrichment(messageId, { text, attachments: [], at });
}

function recallEvent(overrides = {}) {
  return {
    event_id: 'evt_recall_1',
    message_id: 'om_1',
    chat_id: 'oc_1',
    recall_time: String(T0 + 500),
    recall_type: 'message_owner',
    ...overrides,
  };
}

function recordFiles(inbox) {
  return fs
    .readdirSync(inbox.dir)
    .filter((name) => name.startsWith('i-') && name.endsWith('.json'))
    .sort();
}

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
      content: JSON.stringify({ text: 'hello' }),
      mentions: [],
      root_id: '',
      parent_id: '',
      ...messageOverrides,
    },
  };
}

async function waitFor(predicate, { attempts = 1000 } = {}) {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('waitFor timed out');
}

test('V11-T3: startBridge registers im.message.recalled_v1 alongside existing handlers and wires recall transitions', async (t) => {
  const dir = tempDir(t);
  let registered = null;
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
      this.handlers = handlers;
      registered = handlers;
      return this;
    }
  }
  class FakeWSClient {
    constructor(options) {
      this.options = options;
    }
    async start({ eventDispatcher }) {
      this.dispatcher = eventDispatcher;
    }
    close() {}
  }
  const { logger } = captureLogger();
  const bridge = await startBridge({
    config: makeConfig({
      inboundInboxDir: dir,
      inboundSweepMs: 0,
      inboundAckTimeoutMs: 0,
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
    assert.equal(typeof registered['im.message.receive_v1'], 'function');
    assert.equal(typeof registered['im.message.recalled_v1'], 'function');
    assert.equal(typeof registered['card.action.trigger'], 'function');
    bridge.inbox.enqueue({
      message_id: 'om_wire',
      chat_id: 'oc_1',
      chat_type: 'p2p',
      sender_open_id: 'ou_user',
      message_type: 'text',
      text: 'hi',
      raw_content: '{"text":"hi"}',
      mentions: [],
    });
    const result = await registered['im.message.recalled_v1'](
      recallEvent({ message_id: 'om_wire' }),
    );
    assert.equal(result.status, 'recalled');
    const record = bridge.inbox.recordFor('om_wire');
    assert.equal(record.state, 'recalled');
    assert.equal(record.recall_source, 'inbound_event');
    assert.equal(record.recalled_at, T0 + 500);
  } finally {
    bridge.stopBackgroundTimers();
  }
});

test('V11-T3: recall handler transitions received/in_flight/dispatched/acked/dead_letter and repeats without resurrecting', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    fetchImpl: async () => {
      throw new Error('recall must never call the webhook');
    },
    inbox,
    nowMs: () => T0 + 900,
  });

  // received -> recalled
  seedRecord(inbox, { message_id: 'om_received', chat_id: 'oc_received' });
  const received = await handler.handleRecallEvent(
    recallEvent({
      message_id: 'om_received',
      chat_id: 'oc_received',
      recall_type: 'group_owner',
      recall_time: String(T0 + 100),
    }),
  );
  assert.equal(received.status, 'recalled');
  assert.equal(received.recalled_after_dispatch, false);
  let record = inbox.recordFor('om_received');
  assert.equal(record.state, 'recalled');
  assert.equal(record.recalled_at, T0 + 100);
  assert.equal(record.recall_type, 'group_owner');
  assert.equal(record.recall_source, 'inbound_event');
  assert.equal(record.recalled_after_dispatch, false);
  assert.equal(record.lease_id, null);
  const filesAfterRecall = recordFiles(inbox).length;
  const versionAfterRecall = record.state_version;
  const repeat = await handler.handleRecallEvent(
    recallEvent({ message_id: 'om_received', chat_id: 'oc_received' }),
  );
  assert.equal(repeat.status, 'already_recalled');
  assert.equal(inbox.recordFor('om_received').state_version, versionAfterRecall);
  assert.equal(recordFiles(inbox).length, filesAfterRecall);

  // in_flight (recall event carries no lease) -> annotated in place, lease kept
  seedRecord(inbox, { message_id: 'om_inflight', chat_id: 'oc_inflight' });
  completeEnrichmentFor(inbox, 'om_inflight');
  const claimed = inbox.claimBatch('oc_inflight', { at: T0 + 20 });
  assert.equal(claimed.length, 1);
  const leaseId = claimed[0].lease_id;
  const inflight = await handler.handleRecallEvent(
    recallEvent({
      message_id: 'om_inflight',
      chat_id: 'oc_inflight',
      recall_time: 'not-a-number',
      recall_type: 'bogus_type',
    }),
  );
  assert.equal(inflight.status, 'annotated_in_flight');
  record = inbox.recordFor('om_inflight');
  assert.equal(record.state, 'in_flight');
  assert.equal(record.lease_id, leaseId);
  assert.equal(record.recalled_at, T0 + 900);
  assert.equal(record.recall_type, null);
  assert.equal(record.recall_source, 'inbound_event');
  assert.equal(record.recalled_after_dispatch, false);
  const repeatAnnotation = await handler.handleRecallEvent(
    recallEvent({ message_id: 'om_inflight', chat_id: 'oc_inflight' }),
  );
  assert.equal(repeatAnnotation.status, 'already_recalled');

  // dispatched -> recalled with recalled_after_dispatch=true
  seedRecord(inbox, { message_id: 'om_dispatched', chat_id: 'oc_dispatched' });
  completeEnrichmentFor(inbox, 'om_dispatched');
  inbox.claimBatch('oc_dispatched', { at: T0 + 20 });
  inbox.markDispatched(['om_dispatched'], { at: T0 + 30 });
  const dispatched = await handler.handleRecallEvent(
    recallEvent({
      message_id: 'om_dispatched',
      chat_id: 'oc_dispatched',
      recall_time: String(T0 + 300),
      recall_type: 'group_manager',
    }),
  );
  assert.equal(dispatched.status, 'recalled');
  assert.equal(dispatched.recalled_after_dispatch, true);
  record = inbox.recordFor('om_dispatched');
  assert.equal(record.state, 'recalled');
  assert.equal(record.recalled_after_dispatch, true);
  assert.equal(record.recalled_at, T0 + 300);
  assert.equal(record.recall_type, 'group_manager');
  assert.equal(record.lease_id, null);

  // acked -> annotated_acked (one annotation revision, state stays acked)
  seedRecord(inbox, { message_id: 'om_acked', chat_id: 'oc_acked' });
  completeEnrichmentFor(inbox, 'om_acked');
  inbox.claimBatch('oc_acked', { at: T0 + 20 });
  inbox.markDispatched(['om_acked'], { at: T0 + 30 });
  inbox.ack(['om_acked'], { at: T0 + 40 });
  const ackedAt = inbox.recordFor('om_acked').acked_at;
  const acked = await handler.handleRecallEvent(
    recallEvent({
      message_id: 'om_acked',
      chat_id: 'oc_acked',
      recall_type: 'enterprise_manager',
    }),
  );
  assert.equal(acked.status, 'annotated_acked');
  record = inbox.recordFor('om_acked');
  assert.equal(record.state, 'acked');
  assert.equal(record.acked_at, ackedAt);
  assert.equal(record.recalled_at, T0 + 500);
  assert.equal(record.recall_type, 'enterprise_manager');
  const ackedVersion = record.state_version;
  const ackedRepeat = await handler.handleRecallEvent(
    recallEvent({ message_id: 'om_acked', chat_id: 'oc_acked' }),
  );
  assert.equal(ackedRepeat.status, 'already_recalled');
  assert.equal(inbox.recordFor('om_acked').state_version, ackedVersion);

  // dead_letter -> annotated_dead_letter (never resurrect)
  seedRecord(inbox, { message_id: 'om_dead', chat_id: 'oc_dead' });
  inbox.markDeadLetter(['om_dead'], { at: T0 + 30, error: 'attempts exhausted' });
  const dead = await handler.handleRecallEvent(
    recallEvent({ message_id: 'om_dead', chat_id: 'oc_dead' }),
  );
  assert.equal(dead.status, 'annotated_dead_letter');
  record = inbox.recordFor('om_dead');
  assert.equal(record.state, 'dead_letter');
  assert.equal(record.recalled_at, T0 + 500);
  const deadVersion = record.state_version;
  const deadRepeat = await handler.handleRecallEvent(
    recallEvent({ message_id: 'om_dead', chat_id: 'oc_dead' }),
  );
  assert.equal(deadRepeat.status, 'already_recalled');
  assert.equal(inbox.recordFor('om_dead').state_version, deadVersion);
});

test('V11-T3: recall handler ignores unknown, malformed, chat-mismatched events and no-ops without inbox or disabled local-hitl', async (t) => {
  const inbox = makeInbox(t);
  const { lines, logger } = captureLogger();
  seedRecord(inbox, { message_id: 'om_keep', chat_id: 'oc_1' });
  const filesBefore = recordFiles(inbox).length;
  const versionBefore = inbox.recordFor('om_keep').state_version;
  const fetchCalls = [];
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    inbox,
    nowMs: () => T0 + 900,
    fetchImpl: async (...args) => {
      fetchCalls.push(args);
      return { ok: true, status: 202, text: async () => '' };
    },
  });

  const unknown = await handler.handleRecallEvent(
    recallEvent({ message_id: 'om_missing', chat_id: 'oc_1' }),
  );
  assert.equal(unknown.status, 'unknown_message');

  const malformedInputs = [
    undefined,
    null,
    {},
    { message_id: '' },
    { message_id: '   ' },
    { message_id: 42 },
    { message_id: 'x'.repeat(257) },
    { message_id: 'om_keep\u0000', content: BODY_SECRET, secret: APP_SECRET },
    { message_id: 'om_keep\u007f', content: BODY_SECRET },
  ];
  for (const input of malformedInputs) {
    const payload =
      input && typeof input === 'object' ? { event_id: 'evt_bad', ...input } : input;
    const result = await handler.handleRecallEvent(payload);
    assert.equal(result.status, 'ignored_malformed');
  }
  assert.ok(
    lines.filter((line) => line.includes('inbound_recall_ignored')).length >=
      malformedInputs.length,
  );

  const mismatch = await handler.handleRecallEvent(
    recallEvent({ message_id: 'om_keep', chat_id: 'oc_other' }),
  );
  assert.equal(mismatch.status, 'ignored_chat_mismatch');
  assert.equal(inbox.recordFor('om_keep').state, 'received');
  assert.equal(inbox.recordFor('om_keep').state_version, versionBefore);
  assert.equal(recordFiles(inbox).length, filesBefore);

  const noInbox = createIncomingHandler({
    config: makeConfig(),
    logger,
    inbox: null,
    nowMs: () => T0 + 900,
    fetchImpl: async () => {
      throw new Error('no fetch allowed');
    },
  });
  assert.deepEqual(await noInbox.handleRecallEvent(recallEvent()), {
    status: 'skipped_no_inbox',
  });

  const disabled = createIncomingHandler({
    config: makeConfig({ webhookUrl: '', webhookDisplay: '' }),
    localHitl: true,
    logger,
    inbox,
    nowMs: () => T0 + 900,
    fetchImpl: async () => {
      throw new Error('no fetch allowed');
    },
  });
  const skipped = await disabled.handleRecallEvent(
    recallEvent({ message_id: 'om_keep', chat_id: 'oc_1' }),
  );
  assert.equal(skipped.status, 'skipped_inbound_disabled');
  assert.equal(inbox.recordFor('om_keep').state, 'received');
  assert.equal(inbox.recordFor('om_keep').state_version, versionBefore);
  assert.equal(recordFiles(inbox).length, filesBefore);
  assert.equal(fetchCalls.length, 0);

  const allLogs = lines.join('\n');
  for (const secret of [APP_SECRET, WEBHOOK_URL, BODY_SECRET]) {
    assert.equal(allLogs.includes(secret), false, `log leaked ${secret}`);
  }
});

test('V11-T3: recall handler parses recall_time and normalizes recall_type fail-closed', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    inbox,
    nowMs: () => T0 + 777,
  });
  const cases = [
    {
      id: 'om_rt1',
      recall_time: String(T0 + 123),
      expectedAt: T0 + 123,
      type: 'message_owner',
      expectedType: 'message_owner',
    },
    {
      id: 'om_rt2',
      recall_time: '-5',
      expectedAt: T0 + 777,
      type: 'group_owner',
      expectedType: 'group_owner',
    },
    {
      id: 'om_rt3',
      recall_time: '0',
      expectedAt: 0,
      type: 'group_manager',
      expectedType: 'group_manager',
    },
    {
      id: 'om_rt4',
      recall_time: 'abc',
      expectedAt: T0 + 777,
      type: 'unknown_type',
      expectedType: null,
    },
    {
      id: 'om_rt5',
      recall_time: '',
      expectedAt: T0 + 777,
      type: undefined,
      expectedType: null,
    },
  ];
  for (const entry of cases) {
    seedRecord(inbox, {
      message_id: entry.id,
      chat_id: `oc_${entry.id}`,
      text: entry.id,
    });
    const result = await handler.handleRecallEvent(
      recallEvent({
        message_id: entry.id,
        chat_id: `oc_${entry.id}`,
        recall_time: entry.recall_time,
        recall_type: entry.type,
      }),
    );
    assert.equal(result.status, 'recalled', entry.id);
    const record = inbox.recordFor(entry.id);
    assert.equal(record.recalled_at, entry.expectedAt, entry.id);
    assert.equal(record.recall_type, entry.expectedType, entry.id);
  }
});

test('V11-T3: recall handler never calls webhook, reactions, or client content fetch', async (t) => {
  const inbox = makeInbox(t);
  const { logger } = captureLogger();
  let fetchCalls = 0;
  let reactionCalls = 0;
  let getMessageCalls = 0;
  let clientTouched = false;
  const client = {
    get im() {
      clientTouched = true;
      throw new Error('client must not be touched by a recall event');
    },
  };
  seedRecord(inbox, { message_id: 'om_quiet', chat_id: 'oc_1' });
  const handler = createIncomingHandler({
    config: makeConfig({ ackEmoji: 'OK' }),
    logger,
    inbox,
    client,
    nowMs: () => T0 + 900,
    fetchImpl: async () => {
      fetchCalls += 1;
      return { ok: true, status: 202, text: async () => '' };
    },
    ackReaction: async () => {
      reactionCalls += 1;
    },
    getMessage: async () => {
      getMessageCalls += 1;
      return { code: 0, data: { items: [] } };
    },
  });
  const result = await handler.handleRecallEvent(
    recallEvent({ message_id: 'om_quiet', chat_id: 'oc_1' }),
  );
  assert.equal(result.status, 'recalled');
  assert.equal(fetchCalls, 0);
  assert.equal(reactionCalls, 0);
  assert.equal(getMessageCalls, 0);
  assert.equal(clientTouched, false);
});

test('V11-T3: recall handler errors are sanitized with no secret or payload leak', async (t) => {
  const inbox = makeInbox(t);
  const { lines, logger } = captureLogger();
  seedRecord(inbox, { message_id: 'om_err', chat_id: 'oc_1' });

  const readFailInbox = {
    ...inbox,
    recordFor() {
      throw new Error(`read failed ${APP_SECRET} ${WEBHOOK_URL}`);
    },
  };
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger,
    inbox: readFailInbox,
    nowMs: () => T0 + 900,
  });
  const readResult = await handler.handleRecallEvent(
    recallEvent({ message_id: 'om_err', chat_id: 'oc_1' }),
  );
  assert.equal(readResult.status, 'error');
  assert.equal(readResult.message_id, 'om_err');

  const transitionFailInbox = {
    ...inbox,
    markRecalled() {
      throw new Error(`transition failed ${APP_SECRET} ${WEBHOOK_URL}`);
    },
  };
  const handler2 = createIncomingHandler({
    config: makeConfig(),
    logger,
    inbox: transitionFailInbox,
    nowMs: () => T0 + 900,
  });
  const transitionResult = await handler2.handleRecallEvent(
    recallEvent({
      message_id: 'om_err',
      chat_id: 'oc_1',
      extra_payload: BODY_SECRET,
    }),
  );
  assert.equal(transitionResult.status, 'error');
  assert.equal(inbox.recordFor('om_err').state, 'received');
  const allLogs = lines.join('\n');
  for (const secret of [APP_SECRET, WEBHOOK_URL, BODY_SECRET]) {
    assert.equal(allLogs.includes(secret), false, `log leaked ${secret}`);
  }
});

test('V11-T3: recall before forward aborts the claimed batch with zero webhook calls and releases peers', async (t) => {
  const realInbox = makeInbox(t);
  const { logger } = captureLogger();
  let releaseWindow;
  const windowGate = new Promise((resolve) => {
    releaseWindow = resolve;
  });
  const fetchCalls = [];
  let injected = false;
  const wrappedInbox = {
    ...realInbox,
    assertDispatchable(ids, options) {
      if (!injected) {
        injected = true;
        realInbox.markRecalled('om_a', {
          at: T0 + 50,
          source: 'inbound_event',
          chatId: 'oc_1',
        });
      }
      return realInbox.assertDispatchable(ids, options);
    },
  };
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500 }),
    logger,
    inbox: wrappedInbox,
    sleep: () => windowGate,
    nowMs: () => T0 + 100,
    fetchImpl: async (url, options) => {
      fetchCalls.push({ url, body: JSON.parse(options.body), options });
      return { ok: true, status: 202, text: async () => '' };
    },
  });
  await handler(
    makeEvent({ event_id: 'evt_a', message: { message_id: 'om_a', root_id: 'root_1' } }),
  );
  await handler(
    makeEvent({ event_id: 'evt_b', message: { message_id: 'om_b', root_id: 'root_1' } }),
  );
  releaseWindow();
  await handler.flush();
  assert.equal(fetchCalls.length, 0, 'recalled member must abort the whole batch');
  const recalled = realInbox.recordFor('om_a');
  assert.equal(recalled.state, 'recalled');
  assert.equal(recalled.recalled_after_dispatch, false);
  assert.equal(realInbox.recordFor('om_b').state, 'received');
  assert.equal(realInbox.recordFor('om_b').lease_id, null);

  handler.tick({ at: T0 + 200 });
  await handler.flush();
  assert.equal(fetchCalls.length, 1);
  assert.deepEqual(
    fetchCalls[0].body.messages.map((message) => message.message_id),
    ['om_b'],
  );
  assert.equal(
    fetchCalls[0].options.headers['Idempotency-Key'],
    `inbound:${realInbox.batchIdFor('oc_1', ['om_b'])}`,
  );
  assert.equal(realInbox.recordFor('om_b').state, 'dispatched');
  assert.equal(realInbox.recordFor('om_a').state, 'recalled');
});

test('V11-T3: recall during a 2xx webhook POST finalizes the recalled member after delivery and dispatches peers without release/re-send', async (t) => {
  const realInbox = makeInbox(t);
  const { logger } = captureLogger();
  let releaseWindow;
  const windowGate = new Promise((resolve) => {
    releaseWindow = resolve;
  });
  const fetchCalls = [];
  const releaseCalls = [];
  const markDispatchedCalls = [];
  const wrappedInbox = {
    ...realInbox,
    releaseClaim(ids, options) {
      releaseCalls.push({ ids, options });
      return realInbox.releaseClaim(ids, options);
    },
    markDispatched(ids, options) {
      markDispatchedCalls.push({ ids, options });
      return realInbox.markDispatched(ids, options);
    },
  };
  let handler;
  const fetchImpl = async (url, options) => {
    fetchCalls.push({ url, body: JSON.parse(options.body), options });
    await handler.handleRecallEvent(
      recallEvent({
        message_id: 'om_a',
        chat_id: 'oc_1',
        recall_time: String(T0 + 5000),
      }),
    );
    return { ok: true, status: 202, text: async () => '' };
  };
  handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500 }),
    logger,
    inbox: wrappedInbox,
    sleep: () => windowGate,
    nowMs: () => T0 + 100,
    fetchImpl,
  });
  await handler(
    makeEvent({ event_id: 'evt_a', message: { message_id: 'om_a', root_id: 'root_1' } }),
  );
  await handler(
    makeEvent({ event_id: 'evt_b', message: { message_id: 'om_b', root_id: 'root_1' } }),
  );
  releaseWindow();
  await handler.flush();

  assert.equal(fetchCalls.length, 1);
  assert.deepEqual(
    fetchCalls[0].body.messages.map((message) => message.message_id),
    ['om_a', 'om_b'],
  );
  assert.equal(releaseCalls.length, 0);
  assert.equal(markDispatchedCalls.length, 1);
  assert.equal(markDispatchedCalls[0].options.afterDelivery, true);
  assert.equal(typeof markDispatchedCalls[0].options.leaseId, 'string');
  assert.equal(
    markDispatchedCalls[0].options.batchId,
    realInbox.batchIdFor('oc_1', ['om_a', 'om_b']),
  );

  const recalled = realInbox.recordFor('om_a');
  assert.equal(recalled.state, 'recalled');
  assert.equal(recalled.recalled_after_dispatch, true);
  assert.equal(recalled.recalled_at, T0 + 5000);
  assert.equal(recalled.lease_id, null);
  const peer = realInbox.recordFor('om_b');
  assert.equal(peer.state, 'dispatched');
  assert.equal(peer.lease_id, null);

  handler.tick({ at: T0 + 200 });
  await handler.flush();
  assert.equal(fetchCalls.length, 1, 'recalled member is never re-dispatched or released');
  assert.equal(releaseCalls.length, 0);
  assert.equal(realInbox.recordFor('om_a').state, 'recalled');
});

test('V11-T3: recall during a non-2xx webhook POST transitions the recalled member to recalled and retries peers cleanly', async (t) => {
  const realInbox = makeInbox(t);
  const { logger } = captureLogger();
  let releaseWindow;
  const windowGate = new Promise((resolve) => {
    releaseWindow = resolve;
  });
  const fetchCalls = [];
  const releaseCalls = [];
  const wrappedInbox = {
    ...realInbox,
    releaseClaim(ids, options) {
      releaseCalls.push({ ids: [...ids], options });
      return realInbox.releaseClaim(ids, options);
    },
  };
  let handler;
  let firstPost = true;
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    fetchCalls.push({ url, body, options });
    if (firstPost) {
      firstPost = false;
      await handler.handleRecallEvent(
        recallEvent({
          message_id: 'om_a',
          chat_id: 'oc_1',
          recall_time: String(T0 + 6000),
        }),
      );
      return { ok: false, status: 500, text: async () => 'server down top-secret-token' };
    }
    return { ok: true, status: 202, text: async () => '' };
  };
  handler = createIncomingHandler({
    config: makeConfig({
      inboundCoalesceMs: 1500,
      inboundMaxRetries: 5,
      webhookMaxRetries: 0,
    }),
    logger,
    inbox: wrappedInbox,
    sleep: () => windowGate,
    nowMs: () => T0 + 100,
    fetchImpl,
  });
  await handler(
    makeEvent({ event_id: 'evt_a', message: { message_id: 'om_a', root_id: 'root_1' } }),
  );
  await handler(
    makeEvent({ event_id: 'evt_b', message: { message_id: 'om_b', root_id: 'root_1' } }),
  );
  releaseWindow();
  await handler.flush();

  assert.equal(fetchCalls.length, 1);
  assert.equal(releaseCalls.length, 1);
  assert.equal(typeof releaseCalls[0].options.leaseId, 'string');
  assert.ok(releaseCalls[0].options.leaseId.length >= 1);
  assert.deepEqual([...releaseCalls[0].ids].sort(), ['om_a', 'om_b']);
  const recalled = realInbox.recordFor('om_a');
  assert.equal(recalled.state, 'recalled');
  assert.equal(recalled.recalled_after_dispatch, false);
  assert.equal(recalled.lease_id, null);
  const peer = realInbox.recordFor('om_b');
  assert.equal(peer.state, 'received');
  assert.equal(peer.attempts, 1);
  assert.equal(peer.lease_id, null);

  handler.tick({ at: T0 + 200 });
  await handler.flush();
  assert.equal(fetchCalls.length, 2);
  assert.deepEqual(
    fetchCalls[1].body.messages.map((message) => message.message_id),
    ['om_b'],
  );
  assert.equal(
    fetchCalls[1].options.headers['Idempotency-Key'],
    `inbound:${realInbox.batchIdFor('oc_1', ['om_b'])}`,
  );
  assert.equal(realInbox.recordFor('om_b').state, 'dispatched');
  assert.equal(realInbox.recordFor('om_b').attempts, 2);
  assert.equal(realInbox.recordFor('om_a').state, 'recalled');
});

test('V11-T3: recall during a thrown webhook POST transitions recalled member and retries peers with sanitized logs', async (t) => {
  const realInbox = makeInbox(t);
  const { lines, logger } = captureLogger();
  let releaseWindow;
  const windowGate = new Promise((resolve) => {
    releaseWindow = resolve;
  });
  const fetchCalls = [];
  let handler;
  let firstPost = true;
  const fetchImpl = async (url, options) => {
    fetchCalls.push({ url, options });
    if (firstPost) {
      firstPost = false;
      await handler.handleRecallEvent(
        recallEvent({ message_id: 'om_a', chat_id: 'oc_1' }),
      );
      throw new Error(`POST failed ${APP_SECRET} ${WEBHOOK_URL}`);
    }
    return { ok: true, status: 202, text: async () => '' };
  };
  handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500, webhookMaxRetries: 0 }),
    logger,
    inbox: realInbox,
    sleep: () => windowGate,
    nowMs: () => T0 + 100,
    fetchImpl,
  });
  await handler(
    makeEvent({ event_id: 'evt_a', message: { message_id: 'om_a', root_id: 'root_1' } }),
  );
  await handler(
    makeEvent({ event_id: 'evt_b', message: { message_id: 'om_b', root_id: 'root_1' } }),
  );
  releaseWindow();
  await handler.flush();

  assert.equal(fetchCalls.length, 1);
  assert.equal(realInbox.recordFor('om_a').state, 'recalled');
  assert.equal(realInbox.recordFor('om_b').state, 'received');

  handler.tick({ at: T0 + 200 });
  await handler.flush();
  assert.equal(fetchCalls.length, 2);
  assert.equal(realInbox.recordFor('om_b').state, 'dispatched');
  assert.equal(realInbox.recordFor('om_a').state, 'recalled');
  const allLogs = lines.join('\n');
  for (const secret of [APP_SECRET, WEBHOOK_URL]) {
    assert.equal(allLogs.includes(secret), false, `log leaked ${secret}`);
  }
});

test('V11-T3: pre-forward recall abort with inboundMaxRetries=0 returns peers to received without dead-lettering', async (t) => {
  const realInbox = makeInbox(t, { maxRetries: 0 });
  const { logger } = captureLogger();
  let releaseWindow;
  const windowGate = new Promise((resolve) => {
    releaseWindow = resolve;
  });
  const fetchCalls = [];
  let injected = false;
  const wrappedInbox = {
    ...realInbox,
    assertDispatchable(ids, options) {
      if (!injected) {
        injected = true;
        realInbox.markRecalled('om_a', {
          at: T0 + 50,
          source: 'inbound_event',
          chatId: 'oc_1',
        });
      }
      return realInbox.assertDispatchable(ids, options);
    },
  };
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 1500, inboundMaxRetries: 0 }),
    logger,
    inbox: wrappedInbox,
    sleep: () => windowGate,
    nowMs: () => T0 + 100,
    fetchImpl: async (url, options) => {
      fetchCalls.push({ url, body: JSON.parse(options.body), options });
      return { ok: true, status: 202, text: async () => '' };
    },
  });
  await handler(
    makeEvent({ event_id: 'evt_a', message: { message_id: 'om_a', root_id: 'root_1' } }),
  );
  await handler(
    makeEvent({ event_id: 'evt_b', message: { message_id: 'om_b', root_id: 'root_1' } }),
  );
  releaseWindow();
  await handler.flush();

  assert.equal(fetchCalls.length, 0);
  assert.equal(realInbox.recordFor('om_a').state, 'recalled');
  const peer = realInbox.recordFor('om_b');
  assert.equal(peer.state, 'received', 'pre-forward abort must not dead-letter peers');
  assert.equal(peer.attempts, 1);
  assert.equal(peer.lease_id, null);

  handler.tick({ at: T0 + 200 });
  await handler.flush();
  assert.equal(fetchCalls.length, 1);
  assert.deepEqual(
    fetchCalls[0].body.messages.map((message) => message.message_id),
    ['om_b'],
  );
  assert.equal(realInbox.recordFor('om_b').state, 'dispatched');
  assert.equal(realInbox.recordFor('om_a').state, 'recalled');
});

test('V11-T3: a failed lease-fenced releaseClaim during webhook failure never dead-letters exhausted peers', async (t) => {
  const realInbox = makeInbox(t, { maxRetries: 0 });
  const { lines, logger } = captureLogger();
  let releaseWindow;
  const windowGate = new Promise((resolve) => {
    releaseWindow = resolve;
  });
  const fetchCalls = [];
  const deadLetterCalls = [];
  const wrappedInbox = {
    ...realInbox,
    releaseClaim() {
      const error = new Error(`stale lease ${APP_SECRET} ${WEBHOOK_URL}`);
      error.code = 'INBOX_LEASE_EXPIRED';
      throw error;
    },
    markDeadLetter(ids, options) {
      deadLetterCalls.push({ ids: [...ids], options });
      return realInbox.markDeadLetter(ids, options);
    },
  };
  let handler;
  const fetchImpl = async (url, options) => {
    fetchCalls.push(JSON.parse(options.body));
    await handler.handleRecallEvent(
      recallEvent({
        message_id: 'om_a',
        chat_id: 'oc_1',
        recall_time: String(T0 + 6000),
      }),
    );
    return { ok: false, status: 500, text: async () => 'server down' };
  };
  handler = createIncomingHandler({
    config: makeConfig({
      inboundCoalesceMs: 1500,
      inboundMaxRetries: 0,
      webhookMaxRetries: 0,
    }),
    logger,
    inbox: wrappedInbox,
    sleep: () => windowGate,
    nowMs: () => T0 + 100,
    fetchImpl,
  });
  await handler(
    makeEvent({ event_id: 'evt_a', message: { message_id: 'om_a', root_id: 'root_1' } }),
  );
  await handler(
    makeEvent({ event_id: 'evt_b', message: { message_id: 'om_b', root_id: 'root_1' } }),
  );
  releaseWindow();
  await handler.flush();

  assert.equal(fetchCalls.length, 1);
  assert.equal(deadLetterCalls.length, 0);
  const recalled = realInbox.recordFor('om_a');
  assert.equal(recalled.state, 'in_flight');
  assert.equal(recalled.recalled_at, T0 + 6000);
  const peer = realInbox.recordFor('om_b');
  assert.equal(peer.state, 'in_flight', 'stale release must leave records untouched');
  assert.equal(peer.recalled_at, null);
  const allLogs = lines.join('\n');
  assert.match(allLogs, /claim release failed/);
  for (const secret of [APP_SECRET, WEBHOOK_URL]) {
    assert.equal(allLogs.includes(secret), false, `log leaked ${secret}`);
  }
});

test('V11-T3: a stale claim cannot dead-letter an exhausted peer when lease ownership is lost', async (t) => {
  const realInbox = makeInbox(t, { maxRetries: 0 });
  const { lines, logger } = captureLogger();
  const deadLetterCalls = [];
  let assertCalls = 0;
  const wrappedInbox = {
    ...realInbox,
    assertDispatchable(ids, options) {
      assertCalls += 1;
      if (assertCalls > 1) {
        const error = new Error(`lease mismatch ${APP_SECRET} ${WEBHOOK_URL}`);
        error.code = 'INBOX_LEASE_MISMATCH';
        throw error;
      }
      return realInbox.assertDispatchable(ids, options);
    },
    markDeadLetter(ids, options) {
      deadLetterCalls.push({ ids: [...ids], options });
      return realInbox.markDeadLetter(ids, options);
    },
  };
  const fetchCalls = [];
  const handler = createIncomingHandler({
    config: makeConfig({
      inboundCoalesceMs: 0,
      inboundMaxRetries: 0,
      webhookMaxRetries: 0,
    }),
    logger,
    inbox: wrappedInbox,
    sleep: async () => {},
    nowMs: () => T0 + 100,
    fetchImpl: async (url, options) => {
      fetchCalls.push(JSON.parse(options.body));
      return { ok: false, status: 500, text: async () => 'server down' };
    },
  });
  await handler(
    makeEvent({ event_id: 'evt_stale', message: { message_id: 'om_stale' } }),
  );
  await handler.flush();
  assert.equal(fetchCalls.length, 1);
  assert.equal(assertCalls, 2);
  assert.equal(deadLetterCalls.length, 0);
  assert.equal(realInbox.recordFor('om_stale').state, 'in_flight');
  const allLogs = lines.join('\n');
  assert.match(allLogs, /claim release failed/);
  for (const secret of [APP_SECRET, WEBHOOK_URL]) {
    assert.equal(allLogs.includes(secret), false, `log leaked ${secret}`);
  }
});

test('V11-T3: a post-2xx markDispatched failure is logged sanitized and never routes into releaseClaim', async (t) => {
  const realInbox = makeInbox(t);
  const { lines, logger } = captureLogger();
  let releaseCalls = 0;
  const wrappedInbox = {
    ...realInbox,
    releaseClaim(ids, options) {
      releaseCalls += 1;
      return realInbox.releaseClaim(ids, options);
    },
    markDispatched() {
      throw new Error(`finalize failed ${APP_SECRET} ${WEBHOOK_URL}`);
    },
  };
  const fetchCalls = [];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundCoalesceMs: 0 }),
    logger,
    inbox: wrappedInbox,
    sleep: async () => {},
    nowMs: () => T0 + 100,
    fetchImpl: async (url, options) => {
      fetchCalls.push(options);
      return { ok: true, status: 202, text: async () => '' };
    },
  });
  await handler(
    makeEvent({ event_id: 'evt_finalize', message: { message_id: 'om_finalize' } }),
  );
  await handler.flush();
  assert.equal(fetchCalls.length, 1);
  assert.equal(releaseCalls, 0);
  assert.equal(realInbox.recordFor('om_finalize').state, 'in_flight');
  const allLogs = lines.join('\n');
  assert.equal(allLogs.includes(APP_SECRET), false);
  assert.equal(allLogs.includes(WEBHOOK_URL), false);
  assert.match(allLogs, /final state update failed/);
});
