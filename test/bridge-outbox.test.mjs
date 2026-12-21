import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startBridge } from '../src/bridge.mjs';
import { createOutboxStore, OUTBOX_COMPACT_AFTER_MS } from '../src/outbox-store.mjs';
import { createLogger } from '../src/logger.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-outbox-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureLogger() {
  const lines = [];
  const logger = createLogger({
    level: 'debug',
    now: () => '2026-12-20T00:00:00.000Z',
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
    webhookTimeoutMs: 5_000,
    webhookMaxRetries: 0,
    allowedOpenIds: ['ou_user'],
    allowedChatIds: ['oc_1'],
    groupRequireMention: true,
    ackEmoji: '',
    logLevel: 'debug',
    ...overrides,
  };
}

function makeFakeSdk({ onPatch = async () => ({ code: 0 }), instances = {} } = {}) {
  class FakeClient {
    constructor() {
      this.im = {
        message: {
          patch: onPatch,
          list: async () => ({ data: { has_more: false, items: [] } }),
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
  return {
    Client: FakeClient,
    WSClient: FakeWSClient,
    EventDispatcher: FakeEventDispatcher,
    Domain: { Feishu: 'feishu' },
    LoggerLevel: { debug: 0, info: 1, warn: 2, error: 3 },
  };
}

async function waitFor(predicate, { timeoutMs = 2_000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

test('startBridge without outboxPath leaves outboxStore/outboxWorker null and starts zero outbox timers', async (t) => {
  const { logger } = captureLogger();
  const instances = {};

  let setIntervalCalls = 0;
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (...args) => {
    setIntervalCalls += 1;
    return realSetInterval(...args);
  };
  t.after(() => {
    globalThis.setInterval = realSetInterval;
  });

  const bridge = await startBridge({
    config: makeConfig({ outboxPath: null }),
    logger,
    sdk: makeFakeSdk({ instances }),
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '' }),
  });
  t.after(() => bridge.stopBackgroundTimers());

  assert.equal(bridge.outboxStore, null);
  assert.equal(bridge.outboxWorker, null);
  assert.equal(setIntervalCalls, 0, 'no outbox or inbox timers should be started when outboxPath is unset');

  // Calling onReconnected must remain a safe no-op.
  instances.ws.options.onReconnected();
});

test('startBridge with outboxPath recovers expired leases and drains card_patch + webhook entries on startup', async (t) => {
  const dir = tempDir(t);
  const outboxPath = path.join(dir, 'outbox.json');
  const { logger } = captureLogger();

  // Pre-seed an expired in_flight card_patch entry and a pending webhook entry.
  const pastIso = new Date(Date.now() - 300_000).toISOString();
  const seedStore = createOutboxStore({
    filePath: outboxPath,
    now: () => pastIso,
    leaseMs: 1_000,
  });
  seedStore.enqueueUnique('card_patch', {
    request_id: 'req_patch_1',
    message_id: 'om_patch_1',
    target_state: 'resolved',
    card_revision: 'rev1',
    payload: {
      messageId: 'om_patch_1',
      card: { schema: '2.0', body: { elements: [] } },
      targetState: 'resolved',
      cardRevision: 'rev1',
    },
  });
  const claimedExpired = seedStore.claimNext(pastIso);
  assert.equal(claimedExpired.state, 'in_flight');

  seedStore.enqueueUnique('webhook', {
    request_id: 'req_hook_1',
    execution_id: null,
    payload: {
      protocol: 'agent_hitl_v1',
      request_id: 'req_hook_1',
      choice_id: 'approve',
    },
  });

  const patched = [];
  const webhookCalls = [];
  const bridge = await startBridge({
    config: makeConfig({
      outboxPath,
      outboxDrainIntervalMs: 60_000,
      outboxCompactIntervalMs: 60_000,
    }),
    logger,
    sdk: makeFakeSdk({
      onPatch: async (req) => {
        patched.push(req);
        return { code: 0 };
      },
    }),
    fetchImpl: async (url, init) => {
      webhookCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { ok: true, status: 200, text: async () => '' };
    },
  });
  t.after(() => bridge.stopBackgroundTimers());

  await waitFor(() => bridge.outboxStore.status().delivered === 2);

  assert.equal(bridge.outboxStore.status().pending, 0);
  assert.equal(bridge.outboxStore.status().in_flight, 0);
  assert.equal(patched.length, 1);
  assert.equal(patched[0].path.message_id, 'om_patch_1');
  assert.equal(webhookCalls.length, 1);
  assert.equal(webhookCalls[0].body.request_id, 'req_hook_1');
  assert.equal(webhookCalls[0].headers['Idempotency-Key'], 'hitl:req_hook_1');
});

test('startBridge drains newly enqueued entries on periodic interval and on WS onReconnected', async (t) => {
  const dir = tempDir(t);
  const outboxPath = path.join(dir, 'outbox.json');
  const { logger } = captureLogger();
  const instances = {};

  const patched = [];
  const bridge = await startBridge({
    config: makeConfig({
      outboxPath,
      outboxDrainIntervalMs: 40,
      outboxCompactIntervalMs: 60_000,
    }),
    logger,
    sdk: makeFakeSdk({
      instances,
      onPatch: async (req) => {
        patched.push(req.path.message_id);
        return { code: 0 };
      },
    }),
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '' }),
  });
  t.after(() => bridge.stopBackgroundTimers());

  // Enqueue after startup; periodic interval should drain it automatically.
  bridge.outboxStore.enqueueUnique('card_patch', {
    request_id: 'req_interval',
    message_id: 'om_interval',
    target_state: 'resolved',
    card_revision: 'rev1',
    payload: {
      messageId: 'om_interval',
      card: { schema: '2.0' },
      targetState: 'resolved',
      cardRevision: 'rev1',
    },
  });

  await waitFor(() => patched.includes('om_interval'));
  assert.equal(bridge.outboxStore.status().delivered, 1);

  // Stop interval timer and test a second bridge with a long interval where
  // onReconnected triggers immediate drain.
  bridge.stopBackgroundTimers();

  const dir2 = tempDir(t);
  const outboxPath2 = path.join(dir2, 'outbox.json');
  const instances2 = {};
  const webhookDelivered = [];
  const bridge2 = await startBridge({
    config: makeConfig({
      outboxPath: outboxPath2,
      outboxDrainIntervalMs: 60_000,
      outboxCompactIntervalMs: 60_000,
    }),
    logger,
    sdk: makeFakeSdk({ instances: instances2 }),
    fetchImpl: async (_url, init) => {
      webhookDelivered.push(JSON.parse(init.body).request_id);
      return { ok: true, status: 200, text: async () => '' };
    },
  });
  t.after(() => bridge2.stopBackgroundTimers());

  // Wait for initial startup drain to settle.
  await new Promise((resolve) => setTimeout(resolve, 30));

  bridge2.outboxStore.enqueueUnique('webhook', {
    request_id: 'req_reconnect',
    execution_id: null,
    payload: { protocol: 'agent_hitl_v1', request_id: 'req_reconnect', choice_id: 'approve' },
  });

  // Trigger WS reconnect -> must drain immediately without waiting 60s.
  instances2.ws.options.onReconnected();
  await waitFor(() => bridge2.outboxStore.status().delivered === 1);
  assert.ok(webhookDelivered.includes('req_reconnect'));
});

test('startBridge compacts old terminal entries on periodic interval', async (t) => {
  const dir = tempDir(t);
  const outboxPath = path.join(dir, 'outbox.json');
  const { logger } = captureLogger();

  // Pre-seed a delivered entry older than OUTBOX_COMPACT_AFTER_MS.
  const oldIso = new Date(Date.now() - OUTBOX_COMPACT_AFTER_MS - 60_000).toISOString();
  const seedStore = createOutboxStore({
    filePath: outboxPath,
    now: () => oldIso,
  });
  seedStore.enqueueUnique('webhook', { request_id: 'req_old_done', execution_id: null });
  const claimed = seedStore.claimNext(oldIso);
  seedStore.markDelivered(claimed.outbox_id, claimed.lease_id, {
    generation: claimed.generation,
    now: oldIso,
  });
  assert.equal(seedStore.status().delivered, 1);

  const bridge = await startBridge({
    config: makeConfig({
      outboxPath,
      outboxDrainIntervalMs: 60_000,
      outboxCompactIntervalMs: 30,
    }),
    logger,
    sdk: makeFakeSdk(),
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '' }),
  });
  t.after(() => bridge.stopBackgroundTimers());

  await waitFor(() => bridge.outboxStore.status().compacted === 1);
  assert.equal(bridge.outboxStore.status().delivered, 0);
});

test('startBridge enforces single-flight drain and stopBackgroundTimers aborts in-flight drain and stops timers', async (t) => {
  const dir = tempDir(t);
  const outboxPath = path.join(dir, 'outbox.json');
  const { logger } = captureLogger();
  const instances = {};

  // Seed two entries; block the first delivery so we can trigger overlapping
  // drains and then call stopBackgroundTimers() while in flight.
  const seedStore = createOutboxStore({ filePath: outboxPath });
  seedStore.enqueueUnique('card_patch', {
    request_id: 'req_sf_1',
    message_id: 'om_sf_1',
    target_state: 'resolved',
    card_revision: 'rev1',
    payload: { messageId: 'om_sf_1', card: { schema: '2.0' } },
  });
  seedStore.enqueueUnique('card_patch', {
    request_id: 'req_sf_2',
    message_id: 'om_sf_2',
    target_state: 'resolved',
    card_revision: 'rev1',
    payload: { messageId: 'om_sf_2', card: { schema: '2.0' } },
  });

  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let unblockDelivery;
  const deliveryGate = new Promise((resolve) => {
    unblockDelivery = resolve;
  });

  const patchCalls = [];
  const bridge = await startBridge({
    config: makeConfig({
      outboxPath,
      outboxDrainIntervalMs: 25,
      outboxCompactIntervalMs: 60_000,
    }),
    logger,
    sdk: makeFakeSdk({
      instances,
      onPatch: async (req) => {
        patchCalls.push(req.path.message_id);
        if (patchCalls.length === 1) {
          releaseFirst();
          await deliveryGate;
        }
        return { code: 0 };
      },
    }),
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '' }),
  });

  await firstStarted;

  // Trigger multiple overlapping drains via interval + onReconnected; single-flight
  // guard must prevent a second concurrent delivery.
  instances.ws.options.onReconnected();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(patchCalls.length, 1, 'single-flight guard must prevent concurrent drains');

  // Stop timers & abort the in-flight drain loop before releasing the first delivery.
  bridge.stopBackgroundTimers();
  unblockDelivery();

  // Wait longer than the 25ms interval to verify the second entry is NOT claimed
  // after abort + timer cleanup.
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(patchCalls.length, 1, 'aborted drainAll and cleared timers must not deliver second entry');
  assert.equal(bridge.outboxStore.status().delivered, 1);
  assert.equal(bridge.outboxStore.status().pending, 1);
});
