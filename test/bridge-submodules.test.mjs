import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildBatchPayload, createInboxDispatcher } from '../src/bridge/dispatch.mjs';
import { createInboundEnricher } from '../src/bridge/enrichment.mjs';
import {
  createBridgeRedactors,
  dedupeKeysForEvent,
  evaluateInboundGate,
  normalizeSweepListItem,
  parseRecallEvent,
} from '../src/bridge/gating.mjs';
import { createInboundInbox, InboundInboxError } from '../src/inbound-inbox.mjs';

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

test('dispatcher.tick isolates orphaned active/ files and concurrent ack across chats on first tick', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-dispatch-tick-iso-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let nowValue = 1_700_000_000_000;
  const inbox = createInboundInbox({
    dir,
    now: () => nowValue,
    scrubber: (text) => text,
    coalesceMs: 0,
    maxRetries: 1,
    ackTimeoutMs: 1_000,
  });

  const events = [];
  const logger = {
    debug() {},
    info(msg, meta) {
      events.push({ level: 'info', msg, meta });
    },
    warn(msg, meta) {
      events.push({ level: 'warn', msg, meta });
    },
    error(msg, meta) {
      events.push({ level: 'error', msg, meta });
    },
  };

  const postedChats = [];
  const config = makeConfig({ inboundCoalesceMs: 0, inboundAckTimeoutMs: 1_000, inboundMaxRetries: 1 });
  const { redactError } = createBridgeRedactors(config);

  const seedDispatched = (messageId, chatId, { exhaust = false } = {}) => {
    inbox.enqueue({
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'p2p',
      sender_open_id: 'ou_allowed',
      message_type: 'text',
      text: `msg ${messageId}`,
      root_id: '',
      parent_id: '',
      raw_content: '{}',
      mentions: [],
    });
    inbox.claimEnrichment(messageId, { at: nowValue });
    inbox.completeEnrichment(messageId, { text: `msg ${messageId}`, attachments: [], at: nowValue });
    inbox.claimBatch(chatId, { at: nowValue });
    let dispatched = inbox.markDispatched([messageId], { at: nowValue });
    if (exhaust) {
      inbox.requeueUnacked([messageId], { at: nowValue });
      inbox.claimBatch(chatId, { at: nowValue });
      dispatched = inbox.markDispatched([messageId], { at: nowValue });
    }
    return dispatched;
  };

  // 1. Orphaned active/ files in oc_orphan_requeue and oc_orphan_dead alongside healthy oc_healthy_requeue and oc_healthy_dead.
  const orphanRequeueDisp = seedDispatched('om_orphan_req', 'oc_orphan_requeue');
  inbox.ack(['om_orphan_req'], { at: nowValue + 10 });
  const activeDir = path.join(dir, 'active');
  const staleReqFile = fs
    .readdirSync(path.join(dir, 'terminal'))
    .find((name) => name.includes('.r000006.json'))
    .replace('.r000006.json', `.r${String(orphanRequeueDisp.state_version).padStart(6, '0')}.json`);
  fs.writeFileSync(path.join(activeDir, staleReqFile), JSON.stringify(orphanRequeueDisp), { mode: 0o600 });

  const orphanDeadDisp = seedDispatched('om_orphan_dead', 'oc_orphan_dead', { exhaust: true });
  inbox.ack(['om_orphan_dead'], { at: nowValue + 10 });
  const orphanDeadTerminal = fs
    .readdirSync(path.join(dir, 'terminal'))
    .find((name) => name.includes(`.r${String(orphanDeadDisp.state_version + 1).padStart(6, '0')}.json`));
  const staleDeadFile = orphanDeadTerminal.replace(
    `.r${String(orphanDeadDisp.state_version + 1).padStart(6, '0')}.json`,
    `.r${String(orphanDeadDisp.state_version).padStart(6, '0')}.json`,
  );
  fs.writeFileSync(path.join(activeDir, staleDeadFile), JSON.stringify(orphanDeadDisp), { mode: 0o600 });

  seedDispatched('om_healthy_req', 'oc_healthy_requeue');
  seedDispatched('om_healthy_dead', 'oc_healthy_dead', { exhaust: true });

  // Also seed a message that will be concurrently acked right after snapshot() during tick().
  seedDispatched('om_concurrent_ack', 'oc_concurrent_ack');
  let concurrentAckDone = false;
  const racingInbox = new Proxy(inbox, {
    get(target, prop, receiver) {
      if (prop === 'snapshot') {
        return () => {
          const snap = target.snapshot();
          if (!concurrentAckDone) {
            concurrentAckDone = true;
            target.ack(['om_concurrent_ack'], { at: nowValue + 50 });
          }
          return snap;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const dispatcher = createInboxDispatcher({
    config,
    logger,
    inbox: racingInbox,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init.body));
      postedChats.push(body.chat_id);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    nowMs: () => nowValue,
    startEnrichment: async () => {},
    redactError,
  });

  nowValue += 10_000;
  dispatcher.tick({ at: nowValue });
  await dispatcher.flush();

  assert.equal(fs.existsSync(path.join(activeDir, staleReqFile)), false, 'orphaned requeue active/ file self-healed');
  assert.equal(
    fs.existsSync(path.join(activeDir, staleDeadFile)),
    false,
    'orphaned dead-letter active/ file self-healed',
  );
  assert.equal(inbox.recordFor('om_orphan_req').state, 'acked');
  assert.equal(inbox.recordFor('om_orphan_dead').state, 'acked');
  assert.equal(inbox.recordFor('om_concurrent_ack').state, 'acked');
  assert.equal(inbox.recordFor('om_healthy_dead').state, 'dead_letter');
  assert.equal(inbox.recordFor('om_healthy_req').state, 'dispatched');
  assert.deepEqual(postedChats, ['oc_healthy_requeue'], 'only healthy requeued chat is notified and dispatched');

  const deadLetterLogs = events.filter((e) => e.meta?.event === 'inbound_dead_letter');
  assert.equal(deadLetterLogs.length, 1);
  assert.equal(deadLetterLogs[0].meta.chat_id, 'oc_healthy_dead');
  assert.deepEqual(deadLetterLogs[0].meta.message_ids, ['om_healthy_dead']);
  dispatcher.stop();
});

test('dispatcher.tick catches per-group inbox errors with redacted warnings and recovers remaining chats', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-dispatch-tick-throw-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let nowValue = 1_700_000_000_000;
  const inbox = createInboundInbox({
    dir,
    now: () => nowValue,
    scrubber: (text) => text,
    coalesceMs: 0,
    maxRetries: 1,
    ackTimeoutMs: 1_000,
  });

  const events = [];
  const logger = {
    debug() {},
    info(msg, meta) {
      events.push({ level: 'info', msg, meta });
    },
    warn(msg, meta) {
      events.push({ level: 'warn', msg, meta });
    },
    error(msg, meta) {
      events.push({ level: 'error', msg, meta });
    },
  };

  const seedDispatched = (messageId, chatId, { exhaust = false } = {}) => {
    inbox.enqueue({
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'p2p',
      sender_open_id: 'ou_allowed',
      message_type: 'text',
      text: `msg ${messageId}`,
      root_id: '',
      parent_id: '',
      raw_content: '{}',
      mentions: [],
    });
    inbox.claimEnrichment(messageId, { at: nowValue });
    inbox.completeEnrichment(messageId, { text: `msg ${messageId}`, attachments: [], at: nowValue });
    inbox.claimBatch(chatId, { at: nowValue });
    inbox.markDispatched([messageId], { at: nowValue });
    if (exhaust) {
      inbox.requeueUnacked([messageId], { at: nowValue });
      inbox.claimBatch(chatId, { at: nowValue });
      inbox.markDispatched([messageId], { at: nowValue });
    }
  };

  seedDispatched('om_throw_dl', 'oc_throw_dl', { exhaust: true });
  seedDispatched('om_ok_dl', 'oc_ok_dl', { exhaust: true });
  seedDispatched('om_throw_req', 'oc_throw_req');
  seedDispatched('om_ok_req', 'oc_ok_req');

  const failingInbox = new Proxy(inbox, {
    get(target, prop, receiver) {
      if (prop === 'markDeadLetter') {
        return (ids, opts) => {
          if (ids.includes('om_throw_dl')) {
            throw new Error('boom with secret-token-value');
          }
          return target.markDeadLetter(ids, opts);
        };
      }
      if (prop === 'requeueUnacked') {
        return (ids, opts) => {
          if (ids.includes('om_throw_req')) {
            throw new Error('requeue boom secret-token-value');
          }
          return target.requeueUnacked(ids, opts);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const postedChats = [];
  const config = makeConfig({ inboundCoalesceMs: 0, inboundAckTimeoutMs: 1_000, inboundMaxRetries: 1 });
  const { redactError } = createBridgeRedactors(config);
  const dispatcher = createInboxDispatcher({
    config,
    logger,
    inbox: failingInbox,
    fetchImpl: async (_url, init) => {
      postedChats.push(JSON.parse(String(init.body)).chat_id);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    nowMs: () => nowValue,
    startEnrichment: async () => {},
    redactError,
  });

  nowValue += 10_000;
  assert.doesNotThrow(() => dispatcher.tick({ at: nowValue }));
  await dispatcher.flush();

  assert.equal(inbox.recordFor('om_ok_dl').state, 'dead_letter');
  assert.equal(inbox.recordFor('om_ok_req').state, 'dispatched');
  assert.deepEqual(postedChats, ['oc_ok_req']);

  const warns = events.filter((e) => e.level === 'warn');
  assert.equal(warns.length, 2);
  assert.equal(JSON.stringify(warns).includes('secret-token-value'), false, 'logged warning errors must be redacted');
  dispatcher.stop();
});

test('createInboundEnricher.enrichRecord forwards enrichment_lease_id and skips failEnrichment on lease/conflict errors', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-enrich-lease-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let nowValue = 1_700_000_000_000;
  const inbox = createInboundInbox({
    dir,
    now: () => nowValue,
    scrubber: (text) => text,
    coalesceMs: 0,
    ackTimeoutMs: 5_000,
  });

  const observed = { complete: [], fail: [], recordFor: 0 };
  const spyInbox = new Proxy(inbox, {
    get(target, prop, receiver) {
      if (prop === 'recordFor') {
        return (...args) => {
          observed.recordFor += 1;
          return target.recordFor(...args);
        };
      }
      if (prop === 'completeEnrichment') {
        return (messageId, opts) => {
          observed.complete.push({ messageId, opts });
          return target.completeEnrichment(messageId, opts);
        };
      }
      if (prop === 'failEnrichment') {
        return (messageId, opts) => {
          observed.fail.push({ messageId, opts });
          return target.failEnrichment(messageId, opts);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const config = makeConfig({ mediaEnabled: true });
  const { redactError, sanitizeFailureReason } = createBridgeRedactors(config);

  // 1. Success path forwards enrichment_lease_id to completeEnrichment without redundant recordFor after claim.
  const okRec = inbox.enqueue({
    message_id: 'om_enrich_ok',
    chat_id: 'oc_enrich',
    chat_type: 'p2p',
    sender_open_id: 'ou_allowed',
    message_type: 'image',
    text: '',
    root_id: '',
    parent_id: '',
    raw_content: JSON.stringify({ image_key: 'img_ok' }),
    mentions: [],
  });
  const okEnricher = createInboundEnricher({
    config,
    logger: makeSilentLogger(),
    inbox: spyInbox,
    nowMs: () => nowValue,
    downloadImage: async ({ imageKey }) => ({ type: 'image', image_key: imageKey, path: '/tmp/ok.png' }),
    redactError,
    sanitizeFailureReason,
  });
  const completed = await okEnricher.enrichRecord(okRec);
  assert.equal(completed?.enrichment, 'done');
  assert.equal(observed.recordFor, 1, 'enrichRecord should not re-read via recordFor after claimEnrichment');
  assert.equal(observed.complete.length, 1);
  assert.equal(typeof observed.complete[0].opts.leaseId, 'string');
  assert.ok(observed.complete[0].opts.leaseId.length > 0);
  assert.equal(observed.fail.length, 0);

  // 2. Download failure path forwards enrichment_lease_id to failEnrichment.
  const failRec = inbox.enqueue({
    message_id: 'om_enrich_fail',
    chat_id: 'oc_enrich',
    chat_type: 'p2p',
    sender_open_id: 'ou_allowed',
    message_type: 'image',
    text: '',
    root_id: '',
    parent_id: '',
    raw_content: JSON.stringify({ image_key: 'img_fail' }),
    mentions: [],
  });
  const failEnricher = createInboundEnricher({
    config,
    logger: makeSilentLogger(),
    inbox: spyInbox,
    nowMs: () => nowValue,
    downloadImage: async () => {
      throw new Error('download boom');
    },
    redactError,
    sanitizeFailureReason,
  });
  const failed = await failEnricher.enrichRecord(failRec);
  assert.equal(failed?.enrichment, 'pending');
  assert.equal(observed.fail.length, 1);
  assert.equal(typeof observed.fail[0].opts.leaseId, 'string');
  assert.ok(observed.fail[0].opts.leaseId.length > 0);

  // 3. Fencing / conflict errors from completeEnrichment return null and never call failEnrichment.
  for (const code of [
    'INBOX_LEASE_MISMATCH',
    'INBOX_LEASE_EXPIRED',
    'INBOX_CAS_CONFLICT',
    'INBOX_INVALID_TRANSITION',
  ]) {
    let failCalled = false;
    const fenceInbox = {
      recordFor: () => ({
        message_id: `om_${code}`,
        chat_id: 'oc_enrich',
        chat_type: 'p2p',
        message_type: 'text',
        raw_content: '{"text":"hi"}',
        text: 'hi',
        mentions: [],
        root_id: '',
        parent_id: '',
        enrichment: 'pending',
      }),
      claimEnrichment: () => ({
        message_id: `om_${code}`,
        chat_id: 'oc_enrich',
        chat_type: 'p2p',
        message_type: 'text',
        raw_content: '{"text":"hi"}',
        text: 'hi',
        mentions: [],
        root_id: '',
        parent_id: '',
        enrichment: 'claimed',
        enrichment_lease_id: `lease_${code}`,
      }),
      completeEnrichment: () => {
        throw new InboundInboxError(code, `simulated ${code}`);
      },
      failEnrichment: () => {
        failCalled = true;
        throw new Error('failEnrichment must not be called');
      },
    };
    const fenceEnricher = createInboundEnricher({
      config,
      logger: makeSilentLogger(),
      inbox: fenceInbox,
      nowMs: () => nowValue,
      redactError,
      sanitizeFailureReason,
    });
    const res = await fenceEnricher.enrichRecord({ message_id: `om_${code}` });
    assert.equal(res, null);
    assert.equal(failCalled, false, `failEnrichment must be skipped for ${code}`);
  }

  // 4. Two-worker bridge race: stalled Worker A fails late and cannot clobber Worker B's active lease or attachments.
  const raceRec = inbox.enqueue({
    message_id: 'om_bridge_race',
    chat_id: 'oc_enrich',
    chat_type: 'p2p',
    sender_open_id: 'ou_allowed',
    message_type: 'image',
    text: '',
    root_id: '',
    parent_id: '',
    raw_content: JSON.stringify({ image_key: 'img_bridge_race' }),
    mentions: [],
  });
  let rejectWorkerA = (_err) => {};
  let workerAStarted = () => {};
  const workerAStartedPromise = new Promise((resolve) => {
    workerAStarted = () => resolve(undefined);
  });
  const workerAEnricher = createInboundEnricher({
    config,
    logger: makeSilentLogger(),
    inbox,
    nowMs: () => nowValue,
    downloadImage: () => {
      workerAStarted();
      return new Promise((_resolve, reject) => {
        rejectWorkerA = reject;
      });
    },
    redactError,
    sanitizeFailureReason,
  });
  const workerBEnricher = createInboundEnricher({
    config,
    logger: makeSilentLogger(),
    inbox,
    nowMs: () => nowValue,
    downloadImage: async ({ imageKey }) => ({ type: 'image', image_key: imageKey, path: '/tmp/worker-b.png' }),
    redactError,
    sanitizeFailureReason,
  });

  const workerAPromise = workerAEnricher.enrichRecord(raceRec);
  await workerAStartedPromise;

  // Worker A's lease expires; reclaim + Worker B claims and holds a fresh lease while Worker A fails late.
  nowValue += 6_000;
  inbox.reclaimExpiredEnrichment({ at: nowValue });
  const claimB = inbox.claimEnrichment('om_bridge_race', { at: nowValue });

  rejectWorkerA(new Error('worker A download timeout'));
  const workerAResult = await workerAPromise;
  assert.equal(workerAResult, null);

  // Worker B's active lease must remain intact, and Worker B can finish enrichment (or another worker after reclaim).
  const midRecord = inbox.recordFor('om_bridge_race');
  assert.equal(midRecord.enrichment, 'claimed');
  assert.equal(midRecord.enrichment_lease_id, claimB.enrichment_lease_id);

  const completedB = inbox.completeEnrichment('om_bridge_race', {
    text: '[image: /tmp/worker-b.png]',
    attachments: [{ type: 'image', image_key: 'img_bridge_race', path: '/tmp/worker-b.png' }],
    at: nowValue + 10,
    leaseId: claimB.enrichment_lease_id,
  });
  assert.equal(completedB.enrichment, 'done');
  assert.equal(completedB.attachments.length, 1);
  assert.equal(completedB.attachments[0].path, '/tmp/worker-b.png');

  // Verify Worker B's enricher sees already-done record as a no-op with attachment preserved.
  const finalB = await workerBEnricher.enrichRecord(raceRec);
  assert.equal(finalB?.enrichment, 'done');
  assert.equal(finalB?.attachments.length, 1);
});
