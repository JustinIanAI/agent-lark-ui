import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createOutboxStore } from '../src/outbox-store.mjs';
import {
  createOutboxDeliverer,
  createOutboxScheduler,
  DEFAULT_OUTBOX_DRAIN_MS,
  DEFAULT_OUTBOX_COMPACT_MS,
} from '../src/outbox-runtime.mjs';

const NOW_MS = Date.parse('2026-12-18T00:00:00.000Z');
const NOW_ISO = '2026-12-18T00:00:00.000Z';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-runtime-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('createOutboxDeliverer delivers webhook with configured format, timeout, retries, and idempotencyKey', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true }),
    };
  };

  const deliver = createOutboxDeliverer({
    config: {
      webhookUrl: 'https://agent.example.com/hook',
      webhookFormat: 'orca-inbound',
      webhookTimeoutMs: 4_200,
      webhookMaxRetries: 0,
    },
    fetchImpl,
  });

  const result = await deliver({
    kind: 'webhook',
    identity: { request_id: 'req_fmt_1' },
    payload: {
      protocol: 'agent_hitl_v1',
      event_type: 'card.action.trigger',
      request_id: 'req_fmt_1',
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_id: 'ou_user',
      chat_id: 'oc_1',
      message_id: 'om_1',
    },
  });

  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://agent.example.com/hook');
  assert.equal(calls[0].init.headers['Idempotency-Key'], 'hitl:req_fmt_1');
  // orca-inbound format adds top-level `text` and `sender_open_id`.
  assert.equal(typeof calls[0].body.text, 'string');
  assert.ok(calls[0].body.text.length > 0);
});

test('createOutboxDeliverer returns { ok: false } when webhook URL is missing or fetch fails', async () => {
  const deliverNoUrl = createOutboxDeliverer({ config: {}, env: {} });
  const missing = await deliverNoUrl({
    kind: 'webhook',
    identity: { request_id: 'req_missing' },
    payload: { request_id: 'req_missing' },
  });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /AGENT_WEBHOOK_URL/);

  const deliverFail = createOutboxDeliverer({
    config: { webhookUrl: 'https://agent.example.com/hook', webhookMaxRetries: 0 },
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      text: async () => 'bad request',
    }),
  });
  const failed = await deliverFail({
    kind: 'webhook',
    identity: { request_id: 'req_fail' },
    payload: { request_id: 'req_fail' },
  });
  assert.equal(failed.ok, false);
});

test('createOutboxDeliverer delivers card_patch via injected client and handles errors', async () => {
  const patchCalls = [];
  const client = {
    im: {
      message: {
        patch: async ({ path: p, data }) => {
          patchCalls.push({ path: p, data });
          return { code: 0 };
        },
      },
    },
  };

  const deliver = createOutboxDeliverer({ client });
  const ok = await deliver({
    kind: 'card_patch',
    payload: { messageId: 'om_patch_1', card: { schema: '2.0' } },
  });
  assert.deepEqual(ok, { ok: true });
  assert.equal(patchCalls.length, 1);
  assert.equal(patchCalls[0].path.message_id, 'om_patch_1');
  assert.equal(patchCalls[0].data.content, JSON.stringify({ schema: '2.0' }));

  const missingPayload = await deliver({ kind: 'card_patch', payload: {} });
  assert.equal(missingPayload.ok, false);

  const failingClient = {
    im: {
      message: {
        patch: async () => ({ code: 99991663 }),
      },
    },
  };
  const deliverApiErr = createOutboxDeliverer({ client: failingClient });
  const apiErr = await deliverApiErr({
    kind: 'card_patch',
    payload: { messageId: 'om_patch_2', card: { schema: '2.0' } },
  });
  assert.equal(apiErr.ok, false);
  assert.match(apiErr.error, /99991663/);

  const unknown = await deliver({ kind: 'mystery', payload: {} });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /unknown outbox kind/);
});

test('createOutboxScheduler runs recover() on start, enforces single-flight draining, runs compact cadence, and tears down via AbortController', async (t) => {
  const dir = tmpDir(t);
  let clockMs = NOW_MS;
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => new Date(clockMs).toISOString(),
    leaseMs: 1_000,
  });

  // Seed an expired in-flight entry to verify startup recover() runs before drain.
  store.enqueueUnique('webhook', { request_id: 'req_rec_1', execution_id: null });
  const claimed = store.claimNext(new Date(clockMs).toISOString());
  assert.ok(claimed);
  clockMs += 5_000;

  let recoverCalls = 0;
  let compactCalls = 0;
  const realRecover = store.recover.bind(store);
  const realCompact = store.compact.bind(store);
  store.recover = (nowVal) => {
    recoverCalls += 1;
    return realRecover(nowVal);
  };
  store.compact = (nowVal) => {
    compactCalls += 1;
    return realCompact(nowVal);
  };

  const intervals = [];
  const cleared = [];
  let nextTimerId = 1;
  const setIntervalImpl = (fn, ms) => {
    const handle = {
      id: nextTimerId++,
      fn,
      ms,
      unrefCalled: false,
      unref() {
        this.unrefCalled = true;
      },
    };
    intervals.push(handle);
    return handle;
  };
  const clearIntervalImpl = (handle) => {
    cleared.push(handle.id);
  };

  let activeDeliveries = 0;
  let maxConcurrentDeliveries = 0;
  let releaseFirst = null;
  let slowStartedResolve = null;
  const slowStarted = new Promise((resolve) => {
    slowStartedResolve = resolve;
  });
  const deliveredIds = [];
  const deliver = async (entry) => {
    activeDeliveries += 1;
    maxConcurrentDeliveries = Math.max(maxConcurrentDeliveries, activeDeliveries);
    if (entry.identity?.request_id === 'req_slow') {
      slowStartedResolve?.();
      await new Promise((resolve) => {
        releaseFirst = resolve;
      });
    }
    deliveredIds.push(entry.identity?.request_id);
    activeDeliveries -= 1;
    return { ok: true };
  };

  const scheduler = createOutboxScheduler({
    store,
    deliver,
    now: () => new Date(clockMs).toISOString(),
    drainIntervalMs: DEFAULT_OUTBOX_DRAIN_MS,
    compactIntervalMs: DEFAULT_OUTBOX_COMPACT_MS,
    setIntervalImpl: /** @type {any} */ (setIntervalImpl),
    clearIntervalImpl,
  });

  scheduler.start();
  assert.equal(scheduler.isRunning(), true);
  assert.equal(recoverCalls, 1, 'recover() must run on startup');
  assert.equal(intervals.length, 2, 'must register drain and compact intervals');
  assert.equal(intervals[0].ms, DEFAULT_OUTBOX_DRAIN_MS);
  assert.equal(intervals[1].ms, DEFAULT_OUTBOX_COMPACT_MS);
  assert.equal(intervals[0].unrefCalled, true);
  assert.equal(intervals[1].unrefCalled, true);

  // Wait for startup drain to deliver the recovered entry.
  await scheduler.triggerDrain();
  assert.deepEqual(deliveredIds, ['req_rec_1']);
  assert.equal(store.status().delivered, 1);

  // Enqueue a slow entry and trigger concurrent drains to verify single-flight + coalescing.
  store.enqueueUnique('webhook', { request_id: 'req_slow', execution_id: null });
  const p1 = scheduler.triggerDrain();
  // Wait until req_slow has been claimed and entered deliver().
  await slowStarted;
  store.enqueueUnique('webhook', { request_id: 'req_coalesced', execution_id: null });
  const p2 = scheduler.triggerDrain();
  assert.equal(p1, p2, 'concurrent triggerDrain() must return the same single-flight promise');
  /** @type {any} */ (releaseFirst)();
  await p1;

  assert.equal(maxConcurrentDeliveries, 1, 'single-flight must never overlap deliveries');
  assert.deepEqual(deliveredIds, ['req_rec_1', 'req_slow', 'req_coalesced']);

  // Trigger compact timer callback.
  intervals[1].fn();
  assert.equal(compactCalls, 1);

  // Stop clears both timers and aborts in-flight drain signals.
  scheduler.stop();
  assert.equal(scheduler.isRunning(), false);
  assert.deepEqual(cleared, [intervals[0].id, intervals[1].id]);
  assert.equal(await scheduler.triggerDrain(), null, 'triggerDrain after stop() is a no-op');
});

test('createOutboxScheduler passes AbortController signal and stops draining when aborted', async () => {
  /** @type {AbortSignal | null} */
  let observedSignal = null;
  let drainStarted = null;
  const fakeStore = {
    claimNext: () => null,
    recover: () => ({ recovered: 0, dead_lettered: 0 }),
    compact: () => ({ compacted: 0 }),
  };
  const fakeWorker = {
    drainAll: async ({ signal = undefined } = {}) => {
      observedSignal = signal;
      drainStarted?.();
      await new Promise((resolve) => {
        signal.addEventListener('abort', resolve, { once: true });
      });
      return { claimed: 0, delivered: 0, failed: 0, dead_lettered: 0, skipped_future: 0, cancelled: true };
    },
  };

  const startedPromise = new Promise((resolve) => {
    drainStarted = resolve;
  });
  const scheduler = createOutboxScheduler({
    store: fakeStore,
    worker: fakeWorker,
    drainIntervalMs: 0,
    compactIntervalMs: 0,
  });

  scheduler.start();
  await startedPromise;
  assert.ok(observedSignal);
  assert.equal(observedSignal.aborted, false);
  scheduler.stop();
  assert.equal(observedSignal.aborted, true);
});

test('createOutboxDeliverer reconciles hitlStore and locks card on webhook replay success', async (t) => {
  const { HitlRequestStore } = await import('../src/hitl-store.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const hitlStore = new HitlRequestStore({ filePath: storePath });
  hitlStore.register(
    {
      request_id: 'req_reconcile_1',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Deploy v1.2',
      summary: 'Confirm deployment',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_reconcile_1', chat_id: 'oc_1' },
  );

  let webhookCalls = 0;
  const patches = [];
  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => {
      webhookCalls += 1;
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore,
    patchCard: async ({ messageId, card }) => {
      patches.push({ messageId, card });
    },
  });

  const entry = {
    kind: 'webhook',
    identity: { request_id: 'req_reconcile_1' },
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: 'req_reconcile_1',
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      operator_open_id: 'ou_tester',
      event_id: 'evt_reconcile_1',
      triggered_at: '2026-12-24T00:00:00.000Z',
    },
  };

  const first = await deliver(entry);
  assert.equal(first.ok, true);
  assert.equal(webhookCalls, 1);
  assert.equal(hitlStore.get('req_reconcile_1').status, 'resolved');
  assert.equal(hitlStore.get('req_reconcile_1').resolution.choice_id, 'approve');
  assert.equal(patches.length, 1);
  assert.equal(patches[0].messageId, 'om_reconcile_1');

  // Second replay for already-resolved request must skip calling webhook.
  const second = await deliver(entry);
  assert.equal(second.ok, true);
  assert.equal(second.skipped, true);
  assert.equal(webhookCalls, 1);
});

test('createOutboxDeliverer enqueues valid card_patch with request_id on card lock failure and succeeds on subsequent drain', async (t) => {
  const { HitlRequestStore } = await import('../src/hitl-store.mjs');
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const hitlStore = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: () => NOW_ISO,
  });
  hitlStore.register(
    {
      request_id: 'req_patch_retry_1',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Deploy v2',
      summary: 'Confirm deploy',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_patch_retry_1', chat_id: 'oc_1', created_at: NOW_ISO },
  );

  const outboxStore = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => NOW_ISO,
  });
  outboxStore.enqueueUnique('webhook', {
    request_id: 'req_patch_retry_1',
    execution_id: null,
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: 'req_patch_retry_1',
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      operator_open_id: 'ou_tester',
      event_id: 'evt_patch_retry_1',
      triggered_at: NOW_ISO,
    },
  });

  const warnings = [];
  const logger = {
    info: () => {},
    warn: (msg, fields) => warnings.push({ msg, fields }),
  };

  let patchAttempts = 0;
  const patched = [];
  const client = {
    im: {
      message: {
        patch: async ({ path: p, data }) => {
          patchAttempts += 1;
          if (patchAttempts === 1) {
            throw new Error('Feishu API 503 with secret=super_secret_token');
          }
          patched.push({ messageId: p.message_id, card: JSON.parse(data.content) });
          return { code: 0 };
        },
      },
    },
  };

  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    config: { appSecret: 'super_secret_token', webhookMaxRetries: 0 },
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    client,
    hitlStore,
    outboxStore,
    logger,
  });

  const worker = createOutboxWorker({ store: outboxStore, deliver, now: () => NOW_ISO });
  const summary = await worker.drainAll();

  // First entry (webhook) succeeded and reconciled store; its card patch failed,
  // enqueuing a valid card_patch with request_id that drainAll then delivered!
  assert.equal(summary.claimed, 2);
  assert.equal(summary.delivered, 2);
  assert.equal(summary.failed, 0);
  assert.equal(hitlStore.get('req_patch_retry_1').status, 'resolved');
  assert.equal(patchAttempts, 2);
  assert.equal(patched.length, 1);
  assert.equal(patched[0].messageId, 'om_patch_retry_1');

  const cardPatchEntries = outboxStore.list().filter((e) => e.kind === 'card_patch');
  assert.equal(cardPatchEntries.length, 1);
  assert.equal(cardPatchEntries[0].identity.request_id, 'req_patch_retry_1');
  assert.equal(cardPatchEntries[0].identity.message_id, 'om_patch_retry_1');
  assert.equal(cardPatchEntries[0].identity.target_state, 'resolved');
  assert.equal(cardPatchEntries[0].state, 'delivered');

  // Verify secret was scrubbed from warning logs.
  assert.ok(warnings.length >= 1);
  assert.equal(JSON.stringify(warnings).includes('super_secret_token'), false);

  // Also verify that if outboxStore.enqueueUnique throws, the error is logged via logger.warn.
  const enqueueWarnings = [];
  hitlStore.register(
    {
      request_id: 'req_patch_enq_err',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Deploy v3',
      summary: 'Confirm deploy',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_patch_enq_err', chat_id: 'oc_1', created_at: NOW_ISO },
  );
  const deliverEnqErr = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    hitlStore,
    patchCard: async () => {
      throw new Error('card patch failed');
    },
    outboxStore: {
      enqueueUnique: () => {
        throw new Error('disk full');
      },
    },
    logger: {
      info: () => {},
      warn: (msg, fields) => enqueueWarnings.push({ msg, fields }),
    },
  });
  const enqRes = await deliverEnqErr({
    kind: 'webhook',
    identity: { request_id: 'req_patch_enq_err' },
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: 'req_patch_enq_err',
      choice_id: 'approve',
      choice_label: 'Approve',
      triggered_at: NOW_ISO,
    },
  });
  assert.equal(enqRes.ok, true);
  assert.ok(
    enqueueWarnings.some((w) => w.msg.includes('failed to enqueue card_patch retry')),
    'expected logger.warn when fallback card_patch enqueue throws',
  );
});

test('createOutboxDeliverer defers active processing lease and reconciles stale processing lease on webhook replay', async (t) => {
  const { HitlRequestStore } = await import('../src/hitl-store.mjs');
  const dir = tmpDir(t);
  let clockMs = NOW_MS;
  const hitlStore = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: () => new Date(clockMs).toISOString(),
    processingLeaseMs: 10_000,
  });
  hitlStore.register(
    {
      request_id: 'req_lease_1',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Lease check',
      summary: 'Test active vs stale processing lease',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_lease_1', chat_id: 'oc_1', created_at: NOW_ISO },
  );
  const begun = hitlStore.beginProcessing('req_lease_1', {
    choice_id: 'approve',
    choice_label: 'Approve',
    operator_id: 'ou_tester',
    event_id: 'evt_lease_1',
  });
  assert.equal(begun.ok, true);
  assert.equal(hitlStore.get('req_lease_1').status, 'processing');

  let webhookCalls = 0;
  const patches = [];
  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => {
      webhookCalls += 1;
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore,
    patchCard: async ({ messageId, card }) => {
      patches.push({ messageId, card });
    },
  });

  const entry = {
    kind: 'webhook',
    identity: { request_id: 'req_lease_1' },
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: 'req_lease_1',
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      operator_open_id: 'ou_tester',
      event_id: 'evt_lease_1',
      triggered_at: NOW_ISO,
    },
  };

  // While lease is active (5s < 10s), delivery must defer without calling webhook.
  clockMs = NOW_MS + 5_000;
  const activeRes = await deliver(entry);
  assert.deepEqual(activeRes, { ok: false, deferred: true, error: 'decision processing lease active' });
  assert.equal(webhookCalls, 0);
  assert.equal(hitlStore.get('req_lease_1').status, 'processing');
  assert.equal(patches.length, 0);

  // Once lease is stale (15s > 10s), delivery replays, reclaims lease, commits resolved, and locks card.
  clockMs = NOW_MS + 15_000;
  const staleRes = await deliver(entry);
  assert.deepEqual(staleRes, { ok: true });
  assert.equal(webhookCalls, 1);
  assert.equal(hitlStore.get('req_lease_1').status, 'resolved');
  assert.equal(hitlStore.get('req_lease_1').resolution.choice_id, 'approve');
  assert.equal(patches.length, 1);
  assert.equal(patches[0].messageId, 'om_lease_1');
});

test('createOutboxScheduler forwards concurrency option to worker and preserves single-flight coalescing', async (t) => {
  const dir = tmpDir(t);
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => NOW_ISO,
  });
  for (let i = 1; i <= 4; i += 1) {
    store.enqueueUnique('webhook', { request_id: `req_sched_conc_${i}`, execution_id: null });
  }

  let active = 0;
  let maxActive = 0;
  let deliveredCount = 0;
  const scheduler = createOutboxScheduler({
    store,
    concurrency: 2,
    drainIntervalMs: 0,
    compactIntervalMs: 0,
    now: () => NOW_ISO,
    deliver: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      deliveredCount += 1;
      active -= 1;
      return { ok: true };
    },
  });

  const p1 = scheduler.triggerDrain();
  const p2 = scheduler.triggerDrain();
  assert.equal(p1, p2, 'single-flight coalescing must share the active drain promise');
  await p1;
  assert.equal(deliveredCount, 4);
  assert.equal(store.status().delivered, 4);
  assert.equal(maxActive, 2, 'scheduler must forward concurrency: 2 to the outbox worker');
});

test('createOutboxDeliverer passes logLevel silent (levels.fatal) and feishuApiTimeoutMs to createFeishuClient', async () => {
  /** @type {any} */
  let capturedClientOptions = null;
  /** @type {any} */
  let capturedRequestOpts = null;
  const fakeSdk = {
    LoggerLevel: {
      fatal: 0,
      error: 1,
      warn: 2,
      info: 3,
      debug: 4,
    },
    Domain: {
      Feishu: 'feishu_domain_enum',
    },
    defaultHttpInstance: {
      request: async (opts) => {
        capturedRequestOpts = opts;
        return { code: 0 };
      },
    },
    Client: class FakeClient {
      constructor(options) {
        capturedClientOptions = options;
        this.im = {
          message: {
            patch: async () => {
              await options.httpInstance.request({ url: '/im/v1/messages/patch' });
              return { code: 0 };
            },
          },
        };
      }
    },
  };

  const deliver = createOutboxDeliverer({
    config: {
      appId: 'cli_test_app',
      appSecret: 'cli_test_secret',
      feishuDomain: 'feishu',
      feishuApiTimeoutMs: 7_500,
    },
    sdk: fakeSdk,
  });

  const result = await deliver({
    kind: 'card_patch',
    payload: { messageId: 'om_timeout_1', card: { schema: '2.0' } },
  });

  assert.deepEqual(result, { ok: true });
  assert.ok(capturedClientOptions, 'createFeishuClient must construct sdk.Client');
  assert.equal(
    capturedClientOptions.loggerLevel,
    fakeSdk.LoggerLevel.fatal,
    'logLevel must be mapped from "silent" to LoggerLevel.fatal (0), not info (3)',
  );
  assert.equal(capturedRequestOpts?.timeout, 7_500, 'feishuApiTimeoutMs must be forwarded to timeout HttpInstance');
});

test('createOutboxDeliverer acquires HitlRequestStore processing lease before forwardWebhook and rolls back on failure', async (t) => {
  const { HitlRequestStore } = await import('../src/hitl-store.mjs');
  const dir = tmpDir(t);
  const hitlStore = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: () => NOW_ISO,
    processingLeaseMs: 30_000,
  });
  hitlStore.register(
    {
      request_id: 'req_in_flight_lease',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'In-flight lease',
      summary: 'Verify lease held during HTTP forward',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_in_flight_1', chat_id: 'oc_1', created_at: NOW_ISO },
  );

  let statusDuringFetch = null;
  /** @type {any} */
  let concurrentBeginResult = null;
  let shouldFail = true;

  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    webhookMaxRetries: 0,
    fetchImpl: async () => {
      const current = hitlStore.get('req_in_flight_lease');
      statusDuringFetch = current?.status;
      concurrentBeginResult = hitlStore.beginProcessing('req_in_flight_lease', {
        choice_id: 'reject',
        choice_label: 'Reject',
        operator_id: 'ou_tester',
      });
      if (shouldFail) {
        return { ok: false, status: 503, text: async () => 'service unavailable' };
      }
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore,
    patchCard: async () => {},
  });

  const entry = {
    kind: 'webhook',
    identity: { request_id: 'req_in_flight_lease' },
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: 'req_in_flight_lease',
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_open_id: 'ou_tester',
      event_id: 'evt_in_flight_1',
      triggered_at: NOW_ISO,
    },
  };

  // First attempt fails (503): lease was held during fetch, blocking concurrent beginProcessing,
  // and rolled back to pending after failure so decision does not stay locked.
  const failRes = await deliver(entry);
  assert.equal(failRes.ok, false);
  assert.equal(failRes.deferred, undefined);
  assert.equal(statusDuringFetch, 'processing');
  assert.equal(concurrentBeginResult?.ok, false);
  assert.equal(concurrentBeginResult?.reason, 'already_processing');
  assert.equal(hitlStore.get('req_in_flight_lease').status, 'pending');

  // Second attempt succeeds (200): lease held during fetch and committed to resolved.
  shouldFail = false;
  const okRes = await deliver(entry);
  assert.deepEqual(okRes, { ok: true });
  assert.equal(statusDuringFetch, 'processing');
  assert.equal(hitlStore.get('req_in_flight_lease').status, 'resolved');
  assert.equal(hitlStore.get('req_in_flight_lease').resolution.choice_id, 'approve');
});

test('createOutboxDeliverer defers transient processing-lease conflicts and fails inconclusive reasons instead of dropping', async () => {
  const entry = {
    kind: 'webhook',
    identity: { request_id: 'req_lex_conflict_1' },
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: 'req_lex_conflict_1',
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_open_id: 'ou_tester',
      event_id: 'evt_lex_conflict_1',
      triggered_at: NOW_ISO,
    },
  };

  for (const reason of ['conflict', 'revision_conflict']) {
    let fetchCalls = 0;
    const deliver = createOutboxDeliverer({
      webhookUrl: 'https://agent.example.com/hook',
      fetchImpl: async () => {
        fetchCalls += 1;
        return { ok: true, status: 200, text: async () => '{}' };
      },
      hitlStore: {
        beginProcessing: () => ({
          ok: false,
          reason,
          record: reason === 'conflict' ? { status: 'pending', request_id: 'req_lex_conflict_1' } : null,
        }),
        commitResolved: () => ({ ok: true }),
        rollbackPending: () => ({ ok: true }),
      },
    });
    const res = await deliver(entry);
    assert.equal(res.ok, false, `${reason} must not be treated as a successful skipped delivery`);
    assert.equal(res.deferred, true, `${reason} must defer for retry`);
    assert.equal(res.skipped, undefined);
    assert.equal(fetchCalls, 0, `${reason} must not forward webhook`);
  }

  // Conclusive terminal reasons still skip without forwarding.
  let terminalFetches = 0;
  const terminalDeliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => {
      terminalFetches += 1;
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore: {
      beginProcessing: () => ({
        ok: false,
        reason: 'already_resolved',
        record: { status: 'resolved', request_id: 'req_lex_conflict_1' },
      }),
      commitResolved: () => ({ ok: true }),
      rollbackPending: () => ({ ok: true }),
    },
  });
  const terminalRes = await terminalDeliver(entry);
  assert.equal(terminalRes.ok, true);
  assert.equal(terminalRes.skipped, true);
  assert.equal(terminalFetches, 0);

  // Inconclusive/unknown store reasons must fail closed (bounded retry) rather than succeed.
  let unknownFetches = 0;
  const unknownDeliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => {
      unknownFetches += 1;
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore: {
      beginProcessing: () => ({ ok: false, reason: 'unexpected_store_state', record: { status: 'pending' } }),
      commitResolved: () => ({ ok: true }),
      rollbackPending: () => ({ ok: true }),
    },
  });
  const unknownRes = await unknownDeliver(entry);
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.deferred, undefined);
  assert.match(unknownRes.error, /unexpected_store_state/);
  assert.equal(unknownFetches, 0);
});

test('createOutboxDeliverer never reports success when lease commit fails after webhook delivery', async () => {
  const entry = {
    kind: 'webhook',
    identity: { request_id: 'req_commit_conflict_1' },
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: 'req_commit_conflict_1',
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_open_id: 'ou_tester',
      event_id: 'evt_commit_conflict_1',
      triggered_at: NOW_ISO,
    },
  };
  const makeStore = (commitResult) => {
    const rollbacks = [];
    return {
      rollbacks,
      store: {
        beginProcessing: () => ({
          ok: true,
          record: {
            status: 'processing',
            processing: { lease_id: 'lease-commit-1' },
            message_id: 'om_commit_1',
            request: { request_id: 'req_commit_conflict_1', options: [] },
          },
        }),
        commitResolved: () => commitResult,
        rollbackPending: (_requestId, opts) => {
          rollbacks.push(opts);
          return { ok: true };
        },
        get: () => ({ status: 'processing', processing: { lease_id: 'lease-commit-1' } }),
      },
    };
  };

  // Transient commit conflict: release the held lease and defer for retry, never silently succeed.
  let patches = 0;
  const conflict = makeStore({ ok: false, reason: 'conflict', record: { status: 'processing' } });
  const conflictDeliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    hitlStore: conflict.store,
    patchCard: async () => {
      patches += 1;
    },
  });
  const conflictRes = await conflictDeliver(entry);
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.deferred, true);
  assert.equal(conflict.rollbacks.length, 1);
  assert.equal(conflict.rollbacks[0].lease_id, 'lease-commit-1');
  assert.equal(patches, 0);

  // Lost lease (another actor took over): defer so the next pass observes the winner's state.
  const mismatch = makeStore({ ok: false, reason: 'lease_mismatch', record: { status: 'processing' } });
  const mismatchDeliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    hitlStore: mismatch.store,
    patchCard: async () => {
      patches += 1;
    },
  });
  const mismatchRes = await mismatchDeliver(entry);
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.deferred, true);
  assert.equal(mismatch.rollbacks.length, 1);
  assert.equal(patches, 0);

  // Terminal commit outcome: another actor finalized the decision; skip stale card patch cleanly.
  const terminal = makeStore({ ok: false, reason: 'already_resolved', record: { status: 'resolved' } });
  const terminalDeliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    hitlStore: terminal.store,
    patchCard: async () => {
      patches += 1;
    },
  });
  const terminalRes = await terminalDeliver(entry);
  assert.equal(terminalRes.ok, true);
  assert.equal(terminalRes.skipped, true);
  assert.equal(terminalRes.reason, 'commit_already_resolved');
  assert.equal(terminal.rollbacks.length, 0);
  assert.equal(patches, 0);

  // Thrown commit error: release the lease and fail (bounded retry), never silently succeed.
  const rollbacks = [];
  const throwDeliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    hitlStore: {
      beginProcessing: () => ({
        ok: true,
        record: {
          status: 'processing',
          processing: { lease_id: 'lease-commit-2' },
          message_id: 'om_commit_2',
          request: { request_id: 'req_commit_conflict_1', options: [] },
        },
      }),
      commitResolved: () => {
        throw new Error('disk full');
      },
      rollbackPending: (_requestId, opts) => {
        rollbacks.push(opts);
        return { ok: true };
      },
      get: () => ({ status: 'processing', processing: { lease_id: 'lease-commit-2' } }),
    },
    patchCard: async () => {
      patches += 1;
    },
  });
  const throwRes = await throwDeliver(entry);
  assert.equal(throwRes.ok, false);
  assert.equal(throwRes.error, 'store reconciliation failed after webhook delivery');
  assert.equal(rollbacks.length, 1);
  assert.equal(rollbacks[0].lease_id, 'lease-commit-2');
  assert.equal(patches, 0);
});

test('regression: createOutboxScheduler.runCompact uses compactAsync with zero fs.fsyncSync, enforces single-flight, and forwards AbortSignal on stop()', async (t) => {
  const { OUTBOX_COMPACT_AFTER_MS } = await import('../src/outbox-store.mjs');
  const dir = tmpDir(t);
  let clockMs = NOW_MS;
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => new Date(clockMs).toISOString(),
  });
  for (let i = 0; i < 6; i += 1) {
    store.enqueueUnique('webhook', { request_id: `sched_cmp_${i}`, execution_id: null });
    const c = store.claimNext(new Date(clockMs).toISOString());
    store.markDelivered(c.outbox_id, c.lease_id);
  }
  clockMs += OUTBOX_COMPACT_AFTER_MS + 10_000;

  const scheduler = createOutboxScheduler({
    store,
    deliver: async () => ({ ok: true }),
    now: () => new Date(clockMs).toISOString(),
    drainIntervalMs: 0,
    compactIntervalMs: 0,
  });

  let fsyncSyncCalls = 0;
  const origFsyncSync = fs.fsyncSync;
  /** @type {any} */ (fs).fsyncSync = (...args) => {
    fsyncSyncCalls += 1;
    return origFsyncSync.apply(fs, args);
  };
  let r1;
  let r2;
  try {
    const p1 = scheduler.runCompact();
    const p2 = scheduler.runCompact();
    assert.equal(p1, p2, 'concurrent runCompact() calls must coalesce to a single in-flight promise');
    [r1, r2] = await Promise.all([p1, p2]);
  } finally {
    /** @type {any} */ (fs).fsyncSync = origFsyncSync;
  }

  assert.equal(fsyncSyncCalls, 0, `expected 0 fs.fsyncSync calls during runCompact(), got ${fsyncSyncCalls}`);
  assert.equal(r1.compacted, 6);
  assert.equal(r2.compacted, 6);
  assert.equal(store.status().compacted, 6);

  // Verify AbortSignal is forwarded and aborted on scheduler.stop()
  /** @type {AbortSignal | null} */
  let observedSignal = null;
  let compactStartedResolve = null;
  const compactStarted = new Promise((resolve) => {
    compactStartedResolve = resolve;
  });
  const asyncMockStore = {
    claimNext: () => null,
    compactAsync: async (_now, opts = {}) => {
      observedSignal = opts.signal ?? null;
      compactStartedResolve?.();
      await new Promise((resolve) => {
        observedSignal?.addEventListener('abort', resolve, { once: true });
      });
      return { compacted: 0, pruned: 0, cancelled: true };
    },
  };
  const abortScheduler = createOutboxScheduler({
    store: asyncMockStore,
    deliver: async () => ({ ok: true }),
    drainIntervalMs: 0,
    compactIntervalMs: 0,
    runOnStart: false,
  });
  abortScheduler.start();
  const compactPromise = abortScheduler.runCompact();
  await compactStarted;
  assert.ok(observedSignal);
  assert.equal(observedSignal.aborted, false);
  abortScheduler.stop();
  assert.equal(observedSignal.aborted, true);
  const compactResult = await compactPromise;
  assert.equal(compactResult.cancelled, true);
  assert.equal(await abortScheduler.runCompact(), null, 'runCompact after stop() must be a no-op');
});

test('createOutboxDeliverer returns webhookDeliveredAt on post-2xx retryable commit deferrals and skips forwardWebhook on checkpointed retry', async (t) => {
  const { HitlRequestStore } = await import('../src/hitl-store.mjs');
  const dir = tmpDir(t);
  let clockMs = NOW_MS;
  const hitlStore = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: () => new Date(clockMs).toISOString(),
    processingLeaseMs: 5_000,
  });
  hitlStore.register(
    {
      request_id: 'req_checkpoint_rt_1',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Deploy v3',
      summary: 'Confirm deploy',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_checkpoint_rt_1', chat_id: 'oc_1', created_at: NOW_ISO },
  );

  let webhookPosts = 0;
  const patches = [];
  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => {
      webhookPosts += 1;
      // Simulate slow webhook that exceeds HITL processing lease and gets reclaimed before commitResolved.
      clockMs += 10_000;
      hitlStore.reclaimStaleProcessing(new Date(clockMs));
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore,
    patchCard: async ({ messageId, card }) => {
      patches.push({ messageId, card });
    },
  });

  const baseEntry = {
    kind: 'webhook',
    identity: { request_id: 'req_checkpoint_rt_1' },
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: 'req_checkpoint_rt_1',
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      operator_open_id: 'ou_tester',
      event_id: 'evt_checkpoint_rt_1',
      triggered_at: NOW_ISO,
    },
  };

  // Cycle 1: slow webhook gets HTTP 200, commitResolved fails with not_processing -> deferred with webhookDeliveredAt.
  const first = await deliver(baseEntry);
  assert.equal(first.ok, false);
  assert.equal(first.deferred, true);
  assert.equal(typeof first.webhookDeliveredAt, 'string');
  assert.ok(first.webhookDeliveredAt.length > 0);
  assert.equal(webhookPosts, 1);
  assert.equal(patches.length, 0);
  assert.equal(hitlStore.get('req_checkpoint_rt_1').status, 'pending');

  // Cycle 2: entry now carries webhook_delivered_at -> skips forwardWebhook, commits hitlStore, and locks card.
  const second = await deliver({
    ...baseEntry,
    webhook_delivered_at: first.webhookDeliveredAt,
  });
  assert.equal(second.ok, true);
  assert.equal(webhookPosts, 1, 'checkpointed retry must not re-POST webhook');
  assert.equal(hitlStore.get('req_checkpoint_rt_1').status, 'resolved');
  assert.equal(patches.length, 1);
  assert.equal(patches[0].messageId, 'om_checkpoint_rt_1');
});

test('createOutboxDeliverer omits webhookDeliveredAt on pre-delivery deferrals (already_processing, conflict, revision_conflict)', async () => {
  const entry = {
    kind: 'webhook',
    identity: { request_id: 'req_pre_defer_rt' },
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: 'req_pre_defer_rt',
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_open_id: 'ou_tester',
      event_id: 'evt_pre_defer_rt',
      triggered_at: NOW_ISO,
    },
  };

  for (const reason of ['already_processing', 'conflict', 'revision_conflict']) {
    let webhookPosts = 0;
    const deliver = createOutboxDeliverer({
      webhookUrl: 'https://agent.example.com/hook',
      fetchImpl: async () => {
        webhookPosts += 1;
        return { ok: true, status: 200, text: async () => '{}' };
      },
      hitlStore: {
        beginProcessing: () => ({ ok: false, reason, record: { status: 'processing' } }),
        commitResolved: () => ({ ok: true }),
        rollbackPending: () => ({ ok: true }),
      },
    });
    const res = await deliver(entry);
    assert.equal(res.ok, false);
    assert.equal(res.deferred, true);
    assert.equal(res.webhookDeliveredAt, undefined, `${reason} must not set webhookDeliveredAt`);
    assert.equal(webhookPosts, 0);
  }
});

test('createOutboxDeliverer reconciles post-2xx outbox entry past expires_at to resolved without re-POSTing webhook and locks card', async (t) => {
  const { HitlRequestStore } = await import('../src/hitl-store.mjs');
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  let clockIso = '2026-12-18T10:00:00.000Z';
  const now = () => clockIso;

  const hitlStore = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: () => new Date(clockIso),
  });
  hitlStore.register(
    {
      request_id: 'req_post2xx_expiry_1',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Deploy prod',
      summary: 'Approve production release',
      expires_at: '2026-12-18T10:01:00.000Z',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_post2xx_1', chat_id: 'oc_1', created_at: clockIso },
  );

  const outboxStore = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now,
  });

  // Simulate click at 10:00:55Z (before 10:01:00Z expires_at): webhook returned 200 OK,
  // commitResolved threw transiently, hitl-callback rolled back to pending and enqueued
  // a post-2xx reconciliation entry carrying webhook_delivered_at.
  clockIso = '2026-12-18T10:00:55.000Z';
  outboxStore.enqueueUnique(
    'webhook',
    {
      request_id: 'req_post2xx_expiry_1',
      execution_id: null,
      payload: {
        event_type: 'card.action.trigger',
        protocol: 'agent_hitl_v1',
        request_id: 'req_post2xx_expiry_1',
        choice_id: 'approve',
        choice_label: 'Approve',
        input_text: '',
        operator_open_id: 'ou_approver',
        event_id: 'evt_post2xx_1',
        triggered_at: clockIso,
      },
    },
    { replacePending: true, reconcileDelivered: true, webhookDeliveredAt: clockIso },
  );

  // Advance clock past expires_at (T_CLICK < T_EXPIRES < T_OUTBOX_DRAIN).
  clockIso = '2026-12-18T10:01:02.000Z';
  let webhookPosts = 0;
  let patchAttempts = 0;
  const patches = [];
  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => {
      webhookPosts += 1;
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore,
    outboxStore,
    patchCard: async ({ messageId, card }) => {
      patchAttempts += 1;
      if (patchAttempts === 1) {
        throw new Error('transient Feishu 503');
      }
      patches.push({ messageId, card });
    },
  });

  const worker = createOutboxWorker({ store: outboxStore, deliver, now });
  const summary = await worker.drainAll();

  assert.equal(webhookPosts, 0, 'post-2xx drain must never re-POST webhook');
  assert.equal(summary.delivered, 2, 'webhook reconciliation + fallback card_patch retry must both deliver');
  assert.equal(summary.failed, 0);
  const finalRecord = hitlStore.get('req_post2xx_expiry_1');
  assert.equal(finalRecord.status, 'resolved');
  assert.equal(finalRecord.resolution.choice_id, 'approve');
  assert.equal(finalRecord.resolution.operator_id, 'ou_approver');
  assert.equal(finalRecord.processing, null);
  assert.equal(patchAttempts, 2);
  assert.equal(patches.length, 1);
  assert.equal(patches[0].messageId, 'om_post2xx_1');
  const webhookEntries = outboxStore.list().filter((e) => e.kind === 'webhook');
  assert.equal(webhookEntries.length, 1);
  assert.equal(webhookEntries[0].state, 'delivered');
});

test('createOutboxDeliverer still expires pre-delivery webhook retries past expires_at without posting', async (t) => {
  const { HitlRequestStore } = await import('../src/hitl-store.mjs');
  const dir = tmpDir(t);
  let clockIso = '2026-12-18T10:00:00.000Z';
  const hitlStore = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: () => new Date(clockIso),
  });
  hitlStore.register(
    {
      request_id: 'req_pre_delivery_exp',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Deploy prod',
      summary: 'Approve production release',
      expires_at: '2026-12-18T10:01:00.000Z',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_pre_exp', chat_id: 'oc_1', created_at: clockIso },
  );

  clockIso = '2026-12-18T10:01:05.000Z';
  let webhookPosts = 0;
  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => {
      webhookPosts += 1;
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore,
  });

  const res = await deliver({
    kind: 'webhook',
    identity: { request_id: 'req_pre_delivery_exp' },
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: 'req_pre_delivery_exp',
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_open_id: 'ou_approver',
      event_id: 'evt_pre_exp',
      triggered_at: '2026-12-18T10:00:50.000Z',
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.skipped, true);
  assert.equal(res.reason, 'status_expired');
  assert.equal(webhookPosts, 0);
  assert.equal(hitlStore.get('req_pre_delivery_exp').status, 'expired');
});

test('createOutboxDeliverer fails loudly on post-2xx terminal conflict (expired/invalidated/cancelled) and skips idempotently on already resolved/applied/failed', async (t) => {
  const { HitlRequestStore } = await import('../src/hitl-store.mjs');
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const nowIso = '2026-12-18T10:01:05.000Z';
  const deliveredAt = '2026-12-18T10:00:55.000Z';

  // 1. Conflicting terminal states: expired, invalidated, cancelled -> { ok: false, webhookDeliveredAt, error }
  for (const state of ['expired', 'invalidated', 'cancelled']) {
    const hitlStore = new HitlRequestStore({
      filePath: path.join(dir, `hitl-${state}.json`),
      now: () => new Date(nowIso),
    });
    const reqId = `req_conflict_${state}`;
    hitlStore.register(
      {
        request_id: reqId,
        source_bot: 'assistant',
        kind: 'approval',
        title: 'Conflict check',
        summary: 'Check conflict handling',
        options: [
          { id: 'approve', label: 'Approve' },
          { id: 'reject', label: 'Reject' },
        ],
      },
      { message_id: `om_${state}`, chat_id: 'oc_1', created_at: '2026-12-18T10:00:00.000Z' },
    );
    if (state === 'expired') hitlStore.markExpired(reqId, 'timeout', nowIso);
    if (state === 'invalidated') hitlStore.invalidate(reqId, { reason: 'superseded', now: nowIso });
    if (state === 'cancelled') hitlStore.cancel(reqId, { reason: 'aborted', now: nowIso });

    const errorLogs = [];
    const deliver = createOutboxDeliverer({
      webhookUrl: 'https://agent.example.com/hook?token=secret_test_value',
      hitlStore,
      logger: {
        info: () => {},
        warn: () => {},
        error: (msg, fields) => errorLogs.push({ msg, fields }),
      },
    });

    const outboxStore = createOutboxStore({
      filePath: path.join(dir, `outbox-${state}.json`),
      now: () => nowIso,
    });
    outboxStore.enqueueUnique(
      'webhook',
      {
        request_id: reqId,
        execution_id: null,
        payload: {
          event_type: 'card.action.trigger',
          protocol: 'agent_hitl_v1',
          request_id: reqId,
          choice_id: 'approve',
          choice_label: 'Approve',
          operator_open_id: 'ou_approver',
          event_id: `evt_${state}`,
          triggered_at: deliveredAt,
        },
      },
      { replacePending: true, reconcileDelivered: true, webhookDeliveredAt: deliveredAt },
    );

    const direct = await deliver({
      kind: 'webhook',
      webhook_delivered_at: deliveredAt,
      identity: { request_id: reqId },
      payload: {
        request_id: reqId,
        choice_id: 'approve',
        choice_label: 'Approve',
        operator_open_id: 'ou_approver',
        event_id: `evt_${state}`,
        triggered_at: deliveredAt,
      },
    });
    assert.equal(direct.ok, false, `${state} must return ok: false`);
    assert.equal(direct.deferred, undefined, `${state} must fail rather than defer endlessly`);
    assert.equal(direct.webhookDeliveredAt, deliveredAt);
    assert.match(direct.error, new RegExp(state));
    assert.equal(direct.error.includes('secret_test_value'), false);
    assert.ok(errorLogs.length >= 1, `${state} must log a structured error`);

    // Outbox worker must not silently mark the entry delivered; with maxAttempts: 1 it dead-letters.
    const worker = createOutboxWorker({ store: outboxStore, deliver, now: () => nowIso, maxAttempts: 1 });
    const drain = await worker.drainOnce();
    assert.equal(drain.delivered, 0, `${state} must not be marked delivered`);
    assert.equal(drain.dead_lettered, 1, `${state} must dead-letter after maxAttempts`);
    assert.equal(outboxStore.list()[0].state, 'dead_letter');
  }

  // 2. Idempotent terminal states: resolved, applied, failed -> { ok: true, skipped: true }
  for (const state of ['resolved', 'applied', 'failed']) {
    const hitlStore = new HitlRequestStore({
      filePath: path.join(dir, `hitl-${state}.json`),
      now: () => new Date(nowIso),
    });
    const reqId = `req_idem_${state}`;
    hitlStore.register(
      {
        request_id: reqId,
        source_bot: 'assistant',
        kind: 'approval',
        title: 'Idempotent check',
        summary: 'Check idempotent skip',
        options: [
          { id: 'approve', label: 'Approve' },
          { id: 'reject', label: 'Reject' },
        ],
      },
      { message_id: `om_${state}`, chat_id: 'oc_1', created_at: '2026-12-18T10:00:00.000Z' },
    );
    hitlStore.resolve(reqId, { choice_id: 'approve', resolved_at: deliveredAt }, deliveredAt);
    if (state === 'applied') hitlStore.markApplied(reqId, { summary: 'done' }, { now: nowIso });
    if (state === 'failed') hitlStore.markFailed(reqId, { summary: 'err' }, { now: nowIso });

    const deliver = createOutboxDeliverer({ hitlStore });
    const res = await deliver({
      kind: 'webhook',
      webhook_delivered_at: deliveredAt,
      identity: { request_id: reqId },
      payload: {
        request_id: reqId,
        choice_id: 'approve',
        choice_label: 'Approve',
        operator_open_id: 'ou_approver',
        event_id: `evt_${state}`,
        triggered_at: deliveredAt,
      },
    });
    assert.equal(res.ok, true, `${state} must skip idempotently`);
    assert.equal(res.skipped, true, `${state} must set skipped: true`);
  }
});

test('createOutboxDeliverer post-2xx fallback for legacy/mock stores without reconcileDelivered never calls beginProcessing', async () => {
  const deliveredAt = '2026-12-18T10:00:55.000Z';
  let beginCalls = 0;
  let commitCalls = 0;
  const patches = [];
  const legacyStore = {
    beginProcessing: () => {
      beginCalls += 1;
      return { ok: false, reason: 'expired', record: { status: 'expired' } };
    },
    get: () => ({
      request_id: 'req_legacy_post2xx',
      status: 'pending',
      message_id: 'om_legacy_post2xx',
      request: {
        request_id: 'req_legacy_post2xx',
        source_bot: 'assistant',
        kind: 'approval',
        title: 'Legacy',
        summary: 'Legacy fallback',
        options: [
          { id: 'approve', label: 'Approve' },
          { id: 'reject', label: 'Reject' },
        ],
      },
    }),
    commitResolved: (_id, resolution) => {
      commitCalls += 1;
      return {
        ok: true,
        record: {
          request_id: 'req_legacy_post2xx',
          status: 'resolved',
          resolution,
          message_id: 'om_legacy_post2xx',
          request: {
            request_id: 'req_legacy_post2xx',
            source_bot: 'assistant',
            kind: 'approval',
            title: 'Legacy',
            summary: 'Legacy fallback',
            options: [
              { id: 'approve', label: 'Approve' },
              { id: 'reject', label: 'Reject' },
            ],
          },
        },
      };
    },
  };

  const deliver = createOutboxDeliverer({
    hitlStore: legacyStore,
    patchCard: async ({ messageId, card }) => {
      patches.push({ messageId, card });
    },
  });

  const res = await deliver({
    kind: 'webhook',
    webhook_delivered_at: deliveredAt,
    identity: { request_id: 'req_legacy_post2xx' },
    payload: {
      request_id: 'req_legacy_post2xx',
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_open_id: 'ou_approver',
      event_id: 'evt_legacy_1',
      triggered_at: deliveredAt,
    },
  });

  assert.deepEqual(res, { ok: true });
  assert.equal(beginCalls, 0, 'legacy post-2xx fallback must not call beginProcessing');
  assert.equal(commitCalls, 1);
  assert.equal(patches.length, 1);
  assert.equal(patches[0].messageId, 'om_legacy_post2xx');
});

test('createOutboxDeliverer skips stale retry/resolved card_patch entries during worker.drainAll() without calling im.message.patch', async (t) => {
  const { HitlRequestStore } = await import('../src/hitl-store.mjs');
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const hitlStore = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: () => NOW_ISO,
  });

  // Scenario 1: retry patch queued earlier, decision later applied.
  hitlStore.register(
    {
      request_id: 'req_overwrite_1',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Deploy prod',
      summary: 'Approve deployment',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_msg_overwrite_1', chat_id: 'oc_1', created_at: NOW_ISO },
  );
  const begun1 = hitlStore.beginProcessing('req_overwrite_1', { operator_id: 'ou_1', choice_id: 'approve' });
  assert.equal(begun1.ok, true);
  assert.equal(
    hitlStore.commitResolved(
      'req_overwrite_1',
      { choice_id: 'approve', choice_label: 'Approve', operator_id: 'ou_1', resolved_at: NOW_ISO },
      { lease_id: begun1.record.processing.lease_id },
    ).ok,
    true,
  );
  assert.equal(
    hitlStore.markApplied('req_overwrite_1', { execution_id: 'exec_1', summary: 'Done', reported_at: NOW_ISO }).ok,
    true,
  );

  // Scenario 2: resolved patch queued earlier, decision later cancelled.
  hitlStore.register(
    {
      request_id: 'req_overwrite_2',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Cancel me',
      summary: 'Pending decision',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_msg_overwrite_2', chat_id: 'oc_1', created_at: NOW_ISO },
  );
  assert.equal(hitlStore.cancel('req_overwrite_2', { reason: 'operator cancelled' }).ok, true);

  const outboxStore = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => NOW_ISO,
  });
  outboxStore.enqueueUnique('card_patch', {
    request_id: 'req_overwrite_1',
    message_id: 'om_msg_overwrite_1',
    target_state: 'retry',
    card_revision: 'rev_retry_1',
    payload: { messageId: 'om_msg_overwrite_1', card: { schema: '2.0', stale: 'retry' } },
  });
  outboxStore.enqueueUnique('card_patch', {
    request_id: 'req_overwrite_2',
    message_id: 'om_msg_overwrite_2',
    target_state: 'resolved',
    card_revision: 'rev_resolved_2',
    payload: { messageId: 'om_msg_overwrite_2', card: { schema: '2.0', stale: 'resolved' } },
  });

  const patchCalls = [];
  const infoLogs = [];
  const client = {
    im: {
      message: {
        patch: async (args) => {
          patchCalls.push(args);
          return { code: 0 };
        },
      },
    },
  };
  const deliver = createOutboxDeliverer({
    client,
    hitlStore,
    logger: { info: (msg, fields) => infoLogs.push({ msg, fields }), warn: () => {} },
  });
  const worker = createOutboxWorker({ store: outboxStore, deliver, now: () => NOW_ISO });
  const summary = await worker.drainAll();

  assert.equal(summary.claimed, 2);
  assert.equal(summary.delivered, 2);
  assert.equal(summary.failed, 0);
  assert.equal(summary.dead_lettered, 0);
  assert.equal(patchCalls.length, 0);
  assert.equal(infoLogs.length, 2);
  assert.equal(
    outboxStore.list().every((e) => e.state === 'delivered'),
    true,
  );
});

test('createOutboxDeliverer card_patch enforces compacted, message_id, terminal branch, expected_revision, and processing lease guards', async (t) => {
  const { HitlRequestStore } = await import('../src/hitl-store.mjs');
  const dir = tmpDir(t);
  const clockMs = NOW_MS;
  const hitlStore = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: () => new Date(clockMs).toISOString(),
    processingLeaseMs: 60_000,
  });

  const patchCalls = [];
  const infoLogs = [];
  const deliver = createOutboxDeliverer({
    hitlStore,
    patchCard: async (args) => {
      patchCalls.push(args);
    },
    logger: { info: (msg, fields) => infoLogs.push({ msg, fields }), warn: () => {} },
  });

  // 1. Compacted request is skipped with zero patch calls.
  const { createHash } = await import('node:crypto');
  hitlStore.register(
    {
      request_id: 'req_compacted_patch',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Old',
      summary: 'Old',
      options: [{ id: 'approve', label: 'Approve' }],
    },
    { message_id: 'om_compacted_1', chat_id: 'oc_1', created_at: new Date(clockMs).toISOString() },
  );
  hitlStore.cancel('req_compacted_patch', { reason: 'done' });
  const compHash = createHash('sha256').update('req_compacted_patch').digest('hex');
  const compTombDir = path.join(dir, 'hitl.json.d', 'tombstones', compHash.slice(0, 2));
  fs.mkdirSync(compTombDir, { recursive: true });
  fs.writeFileSync(
    path.join(compTombDir, `r-${compHash}.r000003.json`),
    JSON.stringify({
      store_version: 2,
      revision: 3,
      write_id: 'w-tomb-patch',
      record: { request_id: 'req_compacted_patch', status: 'compacted', compacted_at: new Date(clockMs).toISOString() },
    }),
    'utf8',
  );
  assert.equal(hitlStore.getRevisionState('req_compacted_patch').compacted, true);

  const compactedRes = await deliver({
    kind: 'card_patch',
    identity: {
      request_id: 'req_compacted_patch',
      message_id: 'om_compacted_1',
      target_state: 'cancelled',
      card_revision: 'rev_1',
    },
    payload: { messageId: 'om_compacted_1', card: { schema: '2.0' } },
  });
  assert.deepEqual(compactedRes, { ok: true, skipped: true, reason: 'status_compacted' });
  assert.equal(patchCalls.length, 0);

  // 2. Mismatched message_id is skipped.
  hitlStore.register(
    {
      request_id: 'req_msg_mismatch',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Mismatch',
      summary: 'Mismatch',
      options: [{ id: 'approve', label: 'Approve' }],
    },
    { message_id: 'om_current_msg', chat_id: 'oc_1', created_at: new Date(clockMs).toISOString() },
  );
  const mismatchRes = await deliver({
    kind: 'card_patch',
    identity: {
      request_id: 'req_msg_mismatch',
      message_id: 'om_old_msg',
      target_state: 'resolved',
      card_revision: 'rev_1',
    },
    payload: { messageId: 'om_old_msg', card: { schema: '2.0' } },
  });
  assert.deepEqual(mismatchRes, { ok: true, skipped: true, reason: 'message_id_mismatch' });
  assert.equal(patchCalls.length, 0);

  // 3. Same-rank Rank 3 different terminal branch is skipped, matching terminal branch is allowed.
  hitlStore.register(
    {
      request_id: 'req_term_branch',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Terminal',
      summary: 'Terminal',
      options: [{ id: 'approve', label: 'Approve' }],
    },
    { message_id: 'om_term_1', chat_id: 'oc_1', created_at: new Date(clockMs).toISOString() },
  );
  hitlStore.resolve('req_term_branch', { choice_id: 'approve', resolved_at: new Date(clockMs).toISOString() });
  hitlStore.markApplied('req_term_branch', { execution_id: 'exec_t1', reported_at: new Date(clockMs).toISOString() });

  const wrongBranchRes = await deliver({
    kind: 'card_patch',
    identity: {
      request_id: 'req_term_branch',
      message_id: 'om_term_1',
      target_state: 'cancelled',
      card_revision: 'rev_cancel',
    },
    payload: { messageId: 'om_term_1', card: { schema: '2.0' } },
  });
  assert.deepEqual(wrongBranchRes, { ok: true, skipped: true, reason: 'status_applied' });
  assert.equal(patchCalls.length, 0);

  const sameBranchRes = await deliver({
    kind: 'card_patch',
    identity: {
      request_id: 'req_term_branch',
      message_id: 'om_term_1',
      target_state: 'applied',
      card_revision: 'rev_applied',
    },
    payload: { messageId: 'om_term_1', card: { schema: '2.0', applied: true } },
  });
  assert.deepEqual(sameBranchRes, { ok: true });
  assert.equal(patchCalls.length, 1);
  assert.equal(patchCalls[0].messageId, 'om_term_1');

  // 4. Retry patch with expected_revision: 3 is deferred during active processing lease
  //    and skipped once hitlStore advances to pending revision 5.
  hitlStore.register(
    {
      request_id: 'req_rev_guard',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Revision guard',
      summary: 'Test revision monotonicity',
      options: [{ id: 'approve', label: 'Approve' }],
    },
    { message_id: 'om_rev_1', chat_id: 'oc_1', created_at: new Date(clockMs).toISOString() },
  );
  // rev 1: pending -> rev 2: processing -> rev 3: pending (rollback 1)
  const b1 = hitlStore.beginProcessing('req_rev_guard', { operator_id: 'ou_1', choice_id: 'approve' });
  hitlStore.rollbackPending('req_rev_guard', { reason: 'net err', lease_id: b1.record.processing.lease_id });
  assert.equal(hitlStore.getRevisionState('req_rev_guard').revision, 3);

  // rev 4: new live processing lease
  const b2 = hitlStore.beginProcessing('req_rev_guard', { operator_id: 'ou_1', choice_id: 'approve' });
  assert.equal(hitlStore.getRevisionState('req_rev_guard').revision, 4);

  const retryEntryRev3 = {
    kind: 'card_patch',
    identity: {
      request_id: 'req_rev_guard',
      message_id: 'om_rev_1',
      target_state: 'retry',
      card_revision: 'rev_retry_3',
    },
    payload: { messageId: 'om_rev_1', card: { schema: '2.0', retry: 1 }, expected_revision: 3 },
  };
  const deferredRes = await deliver(retryEntryRev3);
  assert.deepEqual(deferredRes, {
    ok: false,
    deferred: true,
    reason: 'decision_processing_lease_active',
  });
  assert.equal(patchCalls.length, 1);

  // rev 5: second rollback to pending -> retry with expected_revision 3 is now superseded and skipped.
  hitlStore.rollbackPending('req_rev_guard', { reason: 'net err 2', lease_id: b2.record.processing.lease_id });
  assert.equal(hitlStore.getRevisionState('req_rev_guard').revision, 5);

  const supersededRes = await deliver(retryEntryRev3);
  assert.deepEqual(supersededRes, { ok: true, skipped: true, reason: 'revision_superseded' });
  assert.equal(patchCalls.length, 1);

  // Legacy retry patch without expected_revision is allowed at pending rank 0.
  const legacyRetryRes = await deliver({
    kind: 'card_patch',
    identity: {
      request_id: 'req_rev_guard',
      message_id: 'om_rev_1',
      target_state: 'retry',
      card_revision: 'rev_legacy',
    },
    payload: { messageId: 'om_rev_1', card: { schema: '2.0', legacy: true } },
  });
  assert.deepEqual(legacyRetryRes, { ok: true });
  assert.equal(patchCalls.length, 2);

  // 5. Resolved patch is allowed when hitlStore is pending, processing, or resolved with non-superseded revision.
  const resolvedOnPending = await deliver({
    kind: 'card_patch',
    identity: {
      request_id: 'req_rev_guard',
      message_id: 'om_rev_1',
      target_state: 'resolved',
      card_revision: 'rev_res_1',
    },
    payload: { messageId: 'om_rev_1', card: { schema: '2.0', locked: true }, expected_revision: 5 },
  });
  assert.deepEqual(resolvedOnPending, { ok: true });
  assert.equal(patchCalls.length, 3);

  // 6. Untracked request_id is allowed.
  const untrackedRes = await deliver({
    kind: 'card_patch',
    identity: {
      request_id: 'req_never_registered',
      message_id: 'om_untracked_1',
      target_state: 'resolved',
      card_revision: 'rev_u1',
    },
    payload: { messageId: 'om_untracked_1', card: { schema: '2.0' } },
  });
  assert.deepEqual(untrackedRes, { ok: true });
  assert.equal(patchCalls.length, 4);

  // Structured info logs emitted for every skip and defer.
  assert.ok(infoLogs.some((l) => l.fields?.reason === 'status_compacted'));
  assert.ok(infoLogs.some((l) => l.fields?.reason === 'message_id_mismatch'));
  assert.ok(infoLogs.some((l) => l.fields?.reason === 'status_applied'));
  assert.ok(infoLogs.some((l) => l.fields?.reason === 'decision_processing_lease_active'));
  assert.ok(infoLogs.some((l) => l.fields?.reason === 'revision_superseded'));
});

test('createOutboxDeliverer supports non-Feishu validateApproverId/channel, isolates post-commit render failures, and enqueues non-Feishu card_patch retries', async (t) => {
  const { HitlRequestStore } = await import('../src/hitl-store.mjs');
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const hitlStore = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: () => NOW_ISO,
  });

  const slackValidator = (id) => typeof id === 'string' && /^U[A-Z0-9]{8,12}$/.test(id);
  const slackChannel = { validateApproverId: slackValidator };

  const registerNonFeishuDecision = (requestId, messageId) => {
    hitlStore.register(
      {
        request_id: requestId,
        source_bot: 'assistant',
        kind: 'approval',
        title: `Deploy ${requestId}`,
        summary: 'Confirm non-Feishu deployment',
        allowed_approvers: ['U01234567'],
        options: [
          { id: 'approve', label: 'Approve' },
          { id: 'reject', label: 'Reject' },
        ],
      },
      { message_id: messageId, chat_id: 'C01234567', created_at: NOW_ISO },
      { validateApproverId: slackValidator },
    );
  };

  const makeWebhookEntry = (requestId) => ({
    kind: 'webhook',
    identity: { request_id: requestId },
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: requestId,
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      operator_id: 'U01234567',
      event_id: `evt_${requestId}`,
      triggered_at: NOW_ISO,
    },
  });

  // 1. Explicit validateApproverId reconciles and locks card for non-Feishu allowed_approvers.
  registerNonFeishuDecision('req_slack_explicit', 'slack-ts-1700000001.000100');
  const explicitPatches = [];
  const deliverExplicit = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    hitlStore,
    validateApproverId: slackValidator,
    patchCard: async ({ messageId, card }) => {
      explicitPatches.push({ messageId, card });
    },
  });
  const explicitRes = await deliverExplicit(makeWebhookEntry('req_slack_explicit'));
  assert.equal(explicitRes.ok, true);
  assert.equal(hitlStore.get('req_slack_explicit').status, 'resolved');
  assert.equal(explicitPatches.length, 1);
  assert.equal(explicitPatches[0].messageId, 'slack-ts-1700000001.000100');

  // 2. channel.validateApproverId reconciles and locks card when validateApproverId is omitted.
  registerNonFeishuDecision('req_slack_channel', 'slack-ts-1700000002.000200');
  const channelPatches = [];
  const deliverChannel = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    hitlStore,
    channel: slackChannel,
    patchCard: async ({ messageId, card }) => {
      channelPatches.push({ messageId, card });
    },
  });
  const channelRes = await deliverChannel(makeWebhookEntry('req_slack_channel'));
  assert.equal(channelRes.ok, true);
  assert.equal(hitlStore.get('req_slack_channel').status, 'resolved');
  assert.equal(channelPatches.length, 1);
  assert.equal(channelPatches[0].messageId, 'slack-ts-1700000002.000200');

  // 3. Render error after commitResolved (e.g. missing custom validator on non-Feishu approver)
  // still returns { ok: true }, logs a warning, keeps status resolved, and does NOT enqueue card_patch.
  registerNonFeishuDecision('req_slack_render_err', 'slack-ts-1700000003.000300');
  const renderErrOutbox = createOutboxStore({
    filePath: path.join(dir, 'outbox-render-err.json'),
    now: () => NOW_ISO,
  });
  const renderWarnings = [];
  let renderPatchCalled = 0;
  const deliverDefault = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    hitlStore,
    outboxStore: renderErrOutbox,
    patchCard: async () => {
      renderPatchCalled += 1;
    },
    logger: {
      info: () => {},
      warn: (msg, fields) => renderWarnings.push({ msg, fields }),
    },
  });
  const renderErrRes = await deliverDefault(makeWebhookEntry('req_slack_render_err'));
  assert.deepEqual(renderErrRes, { ok: true });
  assert.equal(hitlStore.get('req_slack_render_err').status, 'resolved');
  assert.equal(renderPatchCalled, 0);
  assert.equal(renderErrOutbox.list().filter((e) => e.kind === 'card_patch').length, 0);
  assert.ok(
    renderWarnings.some((w) => w.msg.includes('failed to lock card')),
    'expected warning log when renderResolvedDecisionCard throws after commitResolved',
  );

  // 4. patchCard failure on a non-Feishu message_id cleanly enqueues a card_patch retry and succeeds on drain.
  registerNonFeishuDecision('req_slack_patch_retry', 'slack-ts-1700000004.000400');
  const retryOutbox = createOutboxStore({
    filePath: path.join(dir, 'outbox-slack-retry.json'),
    now: () => NOW_ISO,
  });
  retryOutbox.enqueueUnique('webhook', {
    request_id: 'req_slack_patch_retry',
    execution_id: null,
    payload: makeWebhookEntry('req_slack_patch_retry').payload,
  });
  let retryPatchAttempts = 0;
  const retryPatched = [];
  const deliverRetry = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    hitlStore,
    outboxStore: retryOutbox,
    channel: slackChannel,
    patchCard: async ({ messageId, card }) => {
      retryPatchAttempts += 1;
      if (retryPatchAttempts === 1) {
        throw new Error('Slack API 503');
      }
      retryPatched.push({ messageId, card });
    },
  });
  const worker = createOutboxWorker({ store: retryOutbox, deliver: deliverRetry, now: () => NOW_ISO });
  const summary = await worker.drainAll();
  assert.equal(summary.claimed, 2);
  assert.equal(summary.delivered, 2);
  assert.equal(summary.failed, 0);
  assert.equal(hitlStore.get('req_slack_patch_retry').status, 'resolved');
  assert.equal(retryPatchAttempts, 2);
  assert.equal(retryPatched.length, 1);
  assert.equal(retryPatched[0].messageId, 'slack-ts-1700000004.000400');
  const cardPatchEntries = retryOutbox.list().filter((e) => e.kind === 'card_patch');
  assert.equal(cardPatchEntries.length, 1);
  assert.equal(cardPatchEntries[0].identity.message_id, 'slack-ts-1700000004.000400');
  assert.equal(cardPatchEntries[0].state, 'delivered');
});

test('regression: outbox replay preserves webhook_delivered_at when commitResolved throws once after HTTP 2xx and converges with webhookPosts === 1', async (t) => {
  const { HitlRequestStore } = await import('../src/hitl-store.mjs');
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  let clockMs = NOW_MS;
  const now = () => new Date(clockMs).toISOString();

  const hitlStore = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now,
  });
  hitlStore.register(
    {
      request_id: 'req_commit_throw_replay_1',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Deploy v4',
      summary: 'Confirm deploy',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_commit_throw_1', chat_id: 'oc_1', created_at: NOW_ISO },
  );

  const origCommitResolved = hitlStore.commitResolved.bind(hitlStore);
  let commitAttempts = 0;
  hitlStore.commitResolved = (...args) => {
    commitAttempts += 1;
    if (commitAttempts === 1) {
      throw new Error('simulated transient EIO on commitResolved');
    }
    return origCommitResolved(...args);
  };

  const outboxStore = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now,
  });
  outboxStore.enqueueUnique('webhook', {
    request_id: 'req_commit_throw_replay_1',
    execution_id: null,
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: 'req_commit_throw_replay_1',
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      operator_open_id: 'ou_tester',
      event_id: 'evt_commit_throw_replay_1',
      triggered_at: NOW_ISO,
    },
  });

  let webhookPosts = 0;
  const patches = [];
  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => {
      webhookPosts += 1;
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore,
    outboxStore,
    patchCard: async ({ messageId, card }) => {
      patches.push({ messageId, card });
    },
  });

  const worker = createOutboxWorker({
    store: outboxStore,
    deliver,
    now,
    baseBackoffMs: 1_000,
    maxBackoffMs: 5_000,
  });

  // Drain 1: webhook returns 200, commitResolved throws -> deferred with webhook_delivered_at persisted.
  const firstDrain = await worker.drainOnce();
  assert.equal(firstDrain.claimed, 1);
  assert.equal(firstDrain.deferred, 1);
  assert.equal(webhookPosts, 1);
  assert.equal(hitlStore.get('req_commit_throw_replay_1').status, 'pending');
  const pendingAfterFirst = outboxStore.list({ state: 'pending' });
  assert.equal(pendingAfterFirst.length, 1);
  assert.equal(typeof pendingAfterFirst[0].webhook_delivered_at, 'string');
  assert.ok(pendingAfterFirst[0].webhook_delivered_at.length > 0);

  // Advance clock past backoff; Drain 2 skips webhook POST, commits resolved, and locks card.
  clockMs += 2_000;
  const secondDrain = await worker.drainOnce();
  assert.equal(secondDrain.claimed, 1);
  assert.equal(secondDrain.delivered, 1);
  assert.equal(webhookPosts, 1, 'retry after persisted webhook_delivered_at must not re-POST webhook');
  assert.equal(hitlStore.get('req_commit_throw_replay_1').status, 'resolved');
  assert.equal(patches.length, 1);
  assert.equal(patches[0].messageId, 'om_commit_throw_1');
});

test('regression: createOutboxDeliverer preserves webhookDeliveredAt on unmapped non-terminal commitResolved refusal and missing lease_id after HTTP 2xx', async () => {
  const entry = {
    kind: 'webhook',
    identity: { request_id: 'req_unmapped_refusal_1' },
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: 'req_unmapped_refusal_1',
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_open_id: 'ou_tester',
      event_id: 'evt_unmapped_1',
      triggered_at: NOW_ISO,
    },
  };

  // 1. Unmapped non-terminal refusal reason
  const rollbacks = [];
  const unmappedDeliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    hitlStore: {
      beginProcessing: () => ({
        ok: true,
        record: {
          status: 'processing',
          processing: { lease_id: 'lease-unmapped-1' },
          message_id: 'om_unmapped_1',
          request: { request_id: 'req_unmapped_refusal_1', options: [] },
        },
      }),
      commitResolved: () => ({ ok: false, reason: 'custom_transient_lock' }),
      rollbackPending: (_id, opts) => {
        rollbacks.push(opts);
        return { ok: true };
      },
    },
  });
  const unmappedRes = await unmappedDeliver(entry);
  assert.equal(unmappedRes.ok, false);
  assert.equal(unmappedRes.deferred, true);
  assert.equal(typeof unmappedRes.webhookDeliveredAt, 'string');
  assert.ok(unmappedRes.webhookDeliveredAt.length > 0);
  assert.equal(unmappedRes.error, 'decision commit not applied (custom_transient_lock)');
  assert.equal(rollbacks.length, 1);

  // 2. Missing lease_id after acquired lease + HTTP 2xx
  const missingLeaseDeliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    hitlStore: {
      beginProcessing: () => ({
        ok: true,
        record: { status: 'processing', processing: {} },
      }),
      commitResolved: () => ({ ok: true }),
    },
  });
  const missingLeaseRes = await missingLeaseDeliver(entry);
  assert.equal(missingLeaseRes.ok, false);
  assert.equal(missingLeaseRes.deferred, true);
  assert.equal(typeof missingLeaseRes.webhookDeliveredAt, 'string');
  assert.equal(missingLeaseRes.error, 'processing lease missing lease_id');
});
