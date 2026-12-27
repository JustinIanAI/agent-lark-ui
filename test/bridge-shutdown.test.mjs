import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runBridgeCli } from '../src/bridge-cli.mjs';
import { startBridge } from '../src/bridge.mjs';
import { forwardWebhook, WebhookError } from '../src/adapters/webhook.mjs';
import { createOutboxStore } from '../src/outbox-store.mjs';
import { createOutboxWorker } from '../src/outbox-worker.mjs';
import { createOutboxDeliverer, createOutboxScheduler } from '../src/outbox-runtime.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-shutdown-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeDeferred() {
  /** @type {(value?: any) => void} */
  let resolve;
  /** @type {(reason?: any) => void} */
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {
    promise,
    resolve: /** @type {(value?: any) => void} */ (resolve),
    reject: /** @type {(reason?: any) => void} */ (reject),
  };
}

function makeCliHarness(overrides = {}) {
  const events = [];
  const handlers = {};
  const exitCodes = [];
  const clearedTimers = [];
  const scheduledTimers = [];
  const logger = {
    info: (message, meta) => events.push({ level: 'info', message, meta }),
    warn: (message, meta) => events.push({ level: 'warn', message, meta }),
    error: (message, meta) => events.push({ level: 'error', message, meta }),
  };
  const io = {
    stdout: { write() {} },
    stderr: { write() {} },
    env: {},
    cwd: '/tmp',
    signalTarget: {
      exitCode: 0,
      on(name, fn) {
        handlers[name] = fn;
      },
    },
    exit: (code) => exitCodes.push(code),
    setTimeout: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      scheduledTimers.push({ handle, ms });
      return handle;
    },
    clearTimeout: (handle) => {
      clearedTimers.push(handle);
      clearTimeout(handle);
    },
    loadConfig: () => ({
      logLevel: 'info',
      appId: 'cli_test_app',
      appSecret: 'super-secret-app-key',
      webhookUrl: 'https://agent.example.com/hook/super-secret-token',
    }),
    createLogger: () => logger,
    loadSdk: async () => ({}),
    ...overrides,
  };
  return { io, events, handlers, exitCodes, clearedTimers, scheduledTimers, logger };
}

test('runBridgeCli SIGTERM invokes fallback shutdown hooks in order, clears advisory timer, and exits 0', async () => {
  const order = [];
  const counts = {
    wsClose: 0,
    stopBackgroundTimers: 0,
    cardActionWaitForIdle: 0,
    handlerFlush: 0,
    outboxWaitForIdle: 0,
    auditWaitForIdle: 0,
  };
  const exitDone = makeDeferred();

  const harness = makeCliHarness({
    exit: (code) => {
      harness.exitCodes.push(code);
      order.push(`exit(${code})`);
      exitDone.resolve();
    },
    startBridge: async () => ({
      wsClient: {
        close: () => {
          counts.wsClose += 1;
          order.push('wsClient.close');
        },
        getConnectionStatus: () => ({ state: 'connected' }),
      },
      stopBackgroundTimers: () => {
        counts.stopBackgroundTimers += 1;
        order.push('stopBackgroundTimers');
      },
      cardActionHandler: {
        waitForIdle: async () => {
          counts.cardActionWaitForIdle += 1;
          await new Promise((r) => setTimeout(r, 5));
          order.push('cardActionHandler.waitForIdle');
        },
      },
      handler: {
        flush: async () => {
          counts.handlerFlush += 1;
          await new Promise((r) => setTimeout(r, 5));
          order.push('handler.flush');
        },
      },
      outboxScheduler: {
        waitForIdle: async () => {
          counts.outboxWaitForIdle += 1;
          await new Promise((r) => setTimeout(r, 5));
          order.push('outboxScheduler.waitForIdle');
        },
      },
      auditLog: {
        waitForIdle: async () => {
          counts.auditWaitForIdle += 1;
          order.push('auditLog.waitForIdle');
        },
      },
    }),
  });

  const code = await runBridgeCli([], harness.io);
  assert.equal(code, 0);
  const advisoryTimer = harness.scheduledTimers.find((t) => t.ms === 10_000)?.handle;
  assert.ok(advisoryTimer, 'advisory timer should be scheduled');

  harness.handlers.SIGTERM();
  await exitDone.promise;

  assert.deepEqual(counts, {
    wsClose: 1,
    stopBackgroundTimers: 1,
    cardActionWaitForIdle: 1,
    handlerFlush: 1,
    outboxWaitForIdle: 1,
    auditWaitForIdle: 1,
  });
  assert.deepEqual(harness.exitCodes, [0]);
  assert.ok(harness.clearedTimers.includes(advisoryTimer), 'advisory timer must be cleared on shutdown');

  // Verify ordering: timers + wsClient stop first, active work drains before auditLog, exit last.
  assert.equal(order[0], 'stopBackgroundTimers');
  assert.equal(order[1], 'wsClient.close');
  const auditIdx = order.indexOf('auditLog.waitForIdle');
  assert.ok(order.indexOf('cardActionHandler.waitForIdle') < auditIdx);
  assert.ok(order.indexOf('handler.flush') < auditIdx);
  assert.ok(order.indexOf('outboxScheduler.waitForIdle') < auditIdx);
  assert.equal(order[order.length - 1], 'exit(0)');
});

test('runBridgeCli awaits bridge.shutdown({ timeoutMs }) when available and exits 0', async () => {
  const shutdownCalls = [];
  const exitDone = makeDeferred();

  const harness = makeCliHarness({
    shutdownTimeoutMs: 250,
    exit: (code) => {
      harness.exitCodes.push(code);
      exitDone.resolve();
    },
    startBridge: async () => ({
      wsClient: {
        close() {
          throw new Error('should not be called directly when bridge.shutdown exists');
        },
      },
      shutdown: async (opts) => {
        shutdownCalls.push(opts);
        await new Promise((r) => setTimeout(r, 10));
        return { timedOut: false };
      },
    }),
  });

  assert.equal(await runBridgeCli([], harness.io), 0);
  harness.handlers.SIGINT();
  await exitDone.promise;

  assert.deepEqual(shutdownCalls, [{ timeoutMs: 250 }]);
  assert.deepEqual(harness.exitCodes, [0]);
});

test('runBridgeCli hanging drain settles on shutdownTimeoutMs without unhandled rejections', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    const exitDone = makeDeferred();
    const harness = makeCliHarness({
      shutdownTimeoutMs: 30,
      exit: (code) => {
        harness.exitCodes.push(code);
        exitDone.resolve();
      },
      startBridge: async () => ({
        wsClient: { close() {} },
        stopBackgroundTimers() {},
        cardActionHandler: {
          waitForIdle: () => new Promise(() => {}),
        },
        handler: {
          flush: async () => {
            throw new Error(
              'flush failed with https://agent.example.com/hook/super-secret-token and super-secret-app-key',
            );
          },
        },
      }),
    });

    assert.equal(await runBridgeCli([], harness.io), 0);
    harness.handlers.SIGTERM();
    await exitDone.promise;

    assert.deepEqual(harness.exitCodes, [0]);
    assert.equal(unhandled.length, 0);
    const serialized = JSON.stringify(harness.events);
    assert.equal(serialized.includes('super-secret-token'), false);
    assert.equal(serialized.includes('super-secret-app-key'), false);
    assert.ok(harness.events.some((e) => e.level === 'warn' && e.message.includes('timed out')));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('runBridgeCli second SIGINT or SIGTERM during active shutdown forces immediate exit', async () => {
  const gate = makeDeferred();
  const harness = makeCliHarness({
    shutdownTimeoutMs: 60_000,
    startBridge: async () => ({
      wsClient: { close() {} },
      shutdown: () => gate.promise,
    }),
  });

  assert.equal(await runBridgeCli([], harness.io), 0);
  harness.handlers.SIGTERM();
  assert.deepEqual(harness.exitCodes, [], 'first signal waits for shutdown drain');

  // Second signal forces immediate exit synchronously.
  harness.handlers.SIGINT();
  assert.deepEqual(harness.exitCodes, [130]);

  // Resolving the drain afterwards must not trigger a duplicate exit.
  gate.resolve({ timedOut: false });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(harness.exitCodes, [130]);
});

test('startBridge().shutdown({ timeoutMs }) is idempotent, drains work before auditLog, and bounds hangs', async (t) => {
  const tmpDir = makeTmpDir(t);
  let wsClosed = 0;
  let wsStarted = 0;
  const fakeSdk = {
    LoggerLevel: { info: 2, warn: 1, error: 0, debug: 3 },
    Client: class FakeClient {
      constructor() {
        this.im = { message: { patch: async () => ({ code: 0 }) } };
      }
    },
    EventDispatcher: class FakeDispatcher {
      register() {
        return this;
      }
    },
    WSClient: class FakeWSClient {
      async start() {
        wsStarted += 1;
      }
      close() {
        wsClosed += 1;
      }
    },
  };

  const bridge = await startBridge({
    config: {
      appId: 'cli_shutdown_test',
      appSecret: 'secret_shutdown_test',
      webhookUrl: 'https://agent.example.com/hook/secret123',
      webhookDisplay: 'https://agent.example.com/hook/***',
      webhookFormat: 'generic',
      webhookTimeoutMs: 5_000,
      webhookMaxRetries: 0,
      allowedOpenIds: [],
      allowedChatIds: [],
      groupRequireMention: false,
      logLevel: 'error',
      hitlStorePath: path.join(tmpDir, 'hitl.json'),
      outboxPath: path.join(tmpDir, 'outbox.json'),
      auditPath: path.join(tmpDir, 'audit.jsonl'),
      inboundInboxPath: path.join(tmpDir, 'inbox.json'),
      inboundSweepMs: 0,
      inboundGcMs: 0,
      hitlMaintainMs: 0,
      outboxDrainMs: 0,
      outboxCompactMs: 0,
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    sdk: fakeSdk,
  });

  assert.equal(wsStarted, 1);
  assert.equal(typeof bridge.shutdown, 'function');
  assert.equal(typeof bridge.stopBackgroundTimers, 'function');

  // Queue an async audit write to confirm shutdown flushes it.
  const auditWrite = bridge.auditLog.recordAsync({
    kind: 'decision_resolved',
    request_id: 'req_shutdown_1',
    actor_open_id: 'ou_test',
  });

  const p1 = bridge.shutdown({ timeoutMs: 2_000 });
  const p2 = bridge.shutdown({ timeoutMs: 2_000 });
  assert.equal(p1, p2, 'shutdown() must be idempotent and return the same promise');

  const res = await p1;
  await auditWrite;
  assert.deepEqual(res, { timedOut: false });
  assert.equal(wsClosed, 1, 'wsClient.close() must be called exactly once');

  const events = bridge.auditLog.readEvents();
  assert.ok(
    events.some((e) => e.request_id === 'req_shutdown_1'),
    'queued audit record must be persisted on shutdown',
  );
});

test('forwardWebhook composes caller AbortSignal, skips retries on abort, and cancels backoff sleep', async () => {
  // 1. Pre-aborted signal skips fetchImpl completely.
  {
    const ac = new AbortController();
    ac.abort();
    let calls = 0;
    await assert.rejects(
      () =>
        forwardWebhook({
          url: 'https://agent.example.com/hook/secret-token-1',
          payload: { ok: true },
          signal: ac.signal,
          fetchImpl: async () => {
            calls += 1;
            return { ok: true, status: 200 };
          },
        }),
      (err) => err instanceof WebhookError && /aborted/i.test(err.message),
    );
    assert.equal(calls, 0);
  }

  // 2. Aborting mid-fetch aborts composed signal passed to fetchImpl and skips retries.
  {
    const ac = new AbortController();
    let calls = 0;
    let sleepCalls = 0;
    /** @type {any} */
    let seenSignal = null;
    const started = makeDeferred();

    const promise = forwardWebhook({
      url: 'https://agent.example.com/hook/secret-token-2',
      payload: { ok: true },
      maxRetries: 3,
      retryDelayMs: 500,
      signal: ac.signal,
      sleep: async () => {
        sleepCalls += 1;
      },
      fetchImpl: (_url, init) => {
        calls += 1;
        seenSignal = init.signal;
        started.resolve();
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener(
            'abort',
            () => {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      },
    });

    await started.promise;
    assert.equal(seenSignal.aborted, false);
    ac.abort();
    assert.equal(seenSignal.aborted, true);

    await assert.rejects(
      () => promise,
      (err) => err instanceof WebhookError,
    );
    assert.equal(calls, 1, 'must not retry after caller signal abort');
    assert.equal(sleepCalls, 0, 'must not sleep after caller signal abort');
  }

  // 3. Aborting during real defaultSleep retry backoff cancels immediately without extra attempts.
  {
    const ac = new AbortController();
    let calls = 0;
    const t0 = Date.now();

    const promise = forwardWebhook({
      url: 'https://agent.example.com/hook/secret-token-3',
      payload: { ok: true },
      maxRetries: 3,
      retryDelayMs: 10_000,
      signal: ac.signal,
      fetchImpl: async () => {
        calls += 1;
        setTimeout(() => ac.abort(new Error('shutdown https://agent.example.com/hook/secret-token-3')), 15);
        return { ok: false, status: 503, text: async () => 'service unavailable' };
      },
    });

    await assert.rejects(
      () => promise,
      (err) => err instanceof WebhookError && !err.message.includes('secret-token-3'),
    );
    const elapsed = Date.now() - t0;
    assert.equal(calls, 1, 'must not execute a second attempt when aborted during backoff');
    assert.ok(elapsed < 1_000, `abort during backoff should settle promptly (took ${elapsed}ms)`);
  }
});

test('outbox worker forwards AbortSignal through deliverOutboxEntry to forwardWebhook, rolls back HITL lease, and scheduler waitForIdle settles', async (t) => {
  const tmpDir = makeTmpDir(t);
  const store = createOutboxStore({ filePath: path.join(tmpDir, 'outbox.json') });
  const hitlStore = new HitlRequestStore({ filePath: path.join(tmpDir, 'hitl.json') });

  hitlStore.register({
    request_id: 'req_abort_1',
    kind: 'approval',
    title: 'Deploy prod',
    chat_id: 'oc_1',
    message_id: 'om_1',
    options: [{ id: 'approve', label: 'Approve' }],
  });

  // Pre-aborted signal must not acquire a HITL processing lease.
  {
    const deliver = createOutboxDeliverer({
      config: { webhookUrl: 'https://agent.example.com/hook/tok', webhookMaxRetries: 0 },
      hitlStore,
      fetchImpl: async () => {
        throw new Error('fetch should not be called when already aborted');
      },
    });
    const ac = new AbortController();
    ac.abort();
    const res = await deliver(
      {
        kind: 'webhook',
        identity: { request_id: 'req_abort_1' },
        payload: { request_id: 'req_abort_1', choice_id: 'approve' },
      },
      { signal: ac.signal },
    );
    assert.equal(res.ok, false);
    assert.equal(res.deferred, true);
    assert.equal(hitlStore.get('req_abort_1').status, 'pending');
  }

  // One-argument deliver(entry) stays backward compatible when drainAll() has no signal.
  {
    const argCounts = [];
    const oneArgStore = createOutboxStore({ filePath: path.join(tmpDir, 'outbox-1arg.json') });
    oneArgStore.enqueueUnique('webhook', {
      request_id: 'req_1arg',
      payload: { request_id: 'req_1arg' },
    });
    const oneArgWorker = createOutboxWorker({
      store: oneArgStore,
      deliver: async function deliverOneArg(_entry) {
        argCounts.push(arguments.length);
        return { ok: true };
      },
    });
    const summary = await oneArgWorker.drainAll();
    assert.equal(summary.delivered, 1);
    assert.deepEqual(argCounts, [1]);
  }

  // End-to-end: scheduler.stop() aborts in-flight fetchImpl, rolls back HITL lease, and waitForIdle() settles.
  store.enqueueUnique('webhook', {
    request_id: 'req_abort_1',
    payload: {
      request_id: 'req_abort_1',
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_open_id: 'ou_1',
      event_id: 'evt_1',
    },
  });

  const fetchStarted = makeDeferred();
  /** @type {any} */
  let fetchSignal = null;
  let fetchCalls = 0;

  const deliver = createOutboxDeliverer({
    config: {
      webhookUrl: 'https://agent.example.com/hook/tok',
      webhookMaxRetries: 3,
      webhookTimeoutMs: 30_000,
    },
    hitlStore,
    fetchImpl: (_url, init) => {
      fetchCalls += 1;
      fetchSignal = init.signal;
      fetchStarted.resolve();
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          'abort',
          () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
    },
  });

  const scheduler = createOutboxScheduler({
    store,
    deliver,
    drainIntervalMs: 60_000,
    compactIntervalMs: 60_000,
    runOnStart: true,
  });

  scheduler.start();
  await fetchStarted.promise;

  // Lease is actively held while fetch is in flight.
  assert.equal(hitlStore.get('req_abort_1').status, 'processing');
  assert.equal(fetchSignal.aborted, false);

  // Stopping scheduler aborts the AbortSignal immediately.
  scheduler.stop();
  assert.equal(fetchSignal.aborted, true, 'parent abort must propagate to fetchImpl signal');

  await scheduler.waitForIdle();
  assert.equal(fetchCalls, 1, 'no retry attempts after abort');
  assert.equal(hitlStore.get('req_abort_1').status, 'pending', 'HITL processing lease must be rolled back on abort');
});
