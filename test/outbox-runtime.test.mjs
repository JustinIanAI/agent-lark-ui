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
    const handle = { id: nextTimerId++, fn, ms, unrefCalled: false, unref() { this.unrefCalled = true; } };
    intervals.push(handle);
    return handle;
  };
  const clearIntervalImpl = (handle) => {
    cleared.push(handle.id);
  };

  let activeDeliveries = 0;
  let maxConcurrentDeliveries = 0;
  let releaseFirst = null;
  const deliveredIds = [];
  const deliver = async (entry) => {
    activeDeliveries += 1;
    maxConcurrentDeliveries = Math.max(maxConcurrentDeliveries, activeDeliveries);
    if (entry.identity?.request_id === 'req_slow') {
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
    setIntervalImpl,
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
  // Wait a microtask so req_slow is in-flight.
  await new Promise((r) => setImmediate(r));
  store.enqueueUnique('webhook', { request_id: 'req_coalesced', execution_id: null });
  const p2 = scheduler.triggerDrain();
  assert.equal(p1, p2, 'concurrent triggerDrain() must return the same single-flight promise');
  releaseFirst();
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
  let observedSignal = null;
  let drainStarted = null;
  const fakeStore = {
    claimNext: () => null,
    recover: () => ({ recovered: 0, dead_lettered: 0 }),
    compact: () => ({ compacted: 0 }),
  };
  const fakeWorker = {
    drainAll: async ({ signal } = {}) => {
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
