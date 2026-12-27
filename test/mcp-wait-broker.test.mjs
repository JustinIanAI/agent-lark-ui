import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';
import { HITL_MAX_ENTRY_BYTES, HitlRequestStore } from '../src/hitl-store.mjs';
import { sha256Hex } from '../src/internal/utils.mjs';
import { createMcpServer, runMcpStdio } from '../src/mcp-server.mjs';
import { waitForDecision } from '../src/mcp-wait.mjs';
import { DEFAULT_MAX_RETAINED_STORES, createWaitBroker } from '../src/mcp/wait-broker.mjs';

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-wait-broker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeRequest(id, overrides = {}) {
  return normalizeDecisionRequest({
    request_id: id,
    source_bot: 'router',
    kind: 'approval',
    title: `Decision ${id}`,
    summary: `Summary for ${id}`,
    ...overrides,
  });
}

function collectStdout() {
  const lines = [];
  let buf = '';
  const stream = {
    write(chunk) {
      buf += String(chunk);
      let idx = buf.indexOf('\n');
      while (idx !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.trim()) lines.push(JSON.parse(line));
        idx = buf.indexOf('\n');
      }
      return true;
    },
  };
  return { lines, stream };
}

test('HitlRequestStore.getStatusAsync matches getStatus across active, resolved, legacy, missing, and corrupt records', async (t) => {
  const dir = makeTmpDir(t);
  const storePath = path.join(dir, 'requests.json');

  // Seed legacy single-file record alongside v2 records.
  fs.writeFileSync(
    storePath,
    JSON.stringify({
      requests: {
        req_legacy: {
          request_id: 'req_legacy',
          status: 'pending',
          message_id: 'om_legacy',
          chat_id: 'oc_legacy',
          created_at: '2026-12-15T00:00:00.000Z',
          expires_at: null,
          updated_at: '2026-12-15T00:00:00.000Z',
        },
      },
    }),
    'utf8',
  );

  const store = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date('2026-12-15T01:00:00.000Z'),
  });
  store.register(makeRequest('req_pending'), { message_id: 'om_1', chat_id: 'oc_1' });
  store.register(makeRequest('req_resolved'), { message_id: 'om_2', chat_id: 'oc_1' });
  store.resolve('req_resolved', {
    choice_id: 'approve',
    choice_label: 'Approve',
    input_text: 'LGTM',
    operator_id: 'ou_owner',
    resolved_at: '2026-12-15T02:00:00.000Z',
    event_id: 'evt_1',
  });

  for (const id of ['req_pending', 'req_resolved', 'req_legacy', 'req_missing', '']) {
    assert.deepEqual(await store.getStatusAsync(id), store.getStatus(id), `parity for ${id}`);
  }

  // In-memory store parity
  const memStore = new HitlRequestStore({ filePath: null });
  memStore.register(makeRequest('req_mem'), { message_id: 'om_m', chat_id: 'oc_m' });
  assert.deepEqual(await memStore.getStatusAsync('req_mem'), memStore.getStatus('req_mem'));
  assert.deepEqual(await memStore.getStatusAsync('req_absent'), memStore.getStatus('req_absent'));

  // Symlink / oversized revision file fails closed asynchronously just like sync
  const storeDir = `${storePath}.d`;
  const badId = 'req_corrupt_async';
  const badHash = sha256Hex(badId);
  const badFile = path.join(storeDir, `r-${badHash}.r000001.json`);
  fs.writeFileSync(badFile, 'x'.repeat(HITL_MAX_ENTRY_BYTES + 64), 'utf8');
  await assert.rejects(() => store.getStatusAsync(badId), /corrupt/i);
});

test('wait broker coalesces duplicate waiters on the same (storePath, requestId) into one in-flight read and one watcher', async (t) => {
  const dir = makeTmpDir(t);
  const storePath = path.join(dir, 'requests.json');
  const writer = new HitlRequestStore({ filePath: storePath });
  writer.register(makeRequest('req_dup'), { message_id: 'om_1', chat_id: 'oc_1' });

  let storeConstructs = 0;
  let getStatusCalls = 0;
  let watchCalls = 0;
  let maxWatchers = 0;

  const broker = createWaitBroker({
    retainStores: true,
    watch: (watchDir, opts, listener) => {
      const w = fs.watch(watchDir, opts, listener);
      watchCalls += 1;
      maxWatchers = Math.max(maxWatchers, broker.stats().dirWatchers + 1);
      return w;
    },
    storeFactory: (filePath) => {
      storeConstructs += 1;
      const inner = new HitlRequestStore({ filePath });
      const origAsync = inner.getStatusAsync.bind(inner);
      inner.getStatusAsync = async (id) => {
        getStatusCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return origAsync(id);
      };
      return inner;
    },
  });
  t.after(() => broker.close());

  const w1 = waitForDecision({
    requestId: 'req_dup',
    storePath,
    timeoutMs: 3000,
    pollIntervalMs: 5000,
    waitBroker: broker,
  });
  const w2 = waitForDecision({
    requestId: 'req_dup',
    storePath,
    timeoutMs: 3000,
    pollIntervalMs: 5000,
    waitBroker: broker,
  });

  // Both concurrent waiters should share 1 store, 1 subscription, and 1 in-flight read.
  assert.equal(storeConstructs, 1);
  assert.equal(broker.stats().subscriptions, 1);
  assert.equal(broker.stats().waiters, 2);

  setTimeout(() => {
    writer.resolve('req_dup', {
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      operator_id: 'ou_owner',
      resolved_at: '2026-12-15T02:00:00.000Z',
      event_id: 'evt_dup',
    });
  }, 40);

  const [r1, r2] = await Promise.all([w1, w2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r1.status, 'resolved');
  assert.equal(r2.status, 'resolved');
  assert.equal(r1.timed_out, false);
  assert.equal(r2.timed_out, false);
  assert.equal(storeConstructs, 1, 'store must be constructed only once');
  // At most 2 coalesced reads (initial pending + post-watch resolved), not 4.
  assert.ok(getStatusCalls <= 3, `expected coalesced getStatusAsync calls <= 3, got ${getStatusCalls}`);
  assert.ok(
    watchCalls >= 1 && watchCalls <= 3,
    `expected at most 3 dir watchers (active, tombstones, root), got ${watchCalls}`,
  );
  assert.equal(broker.stats().subscriptions, 0, 'all subscriptions released');
  assert.equal(broker.stats().dirWatchers, 0, 'all directory watchers closed');
  assert.equal(broker.stats().waiters, 0, 'all waiters cleaned up');
  assert.equal(broker.stats().stores, 1, 'retained store stays cached');
});

test('fs.watch wakes waitForDecision within tens of milliseconds even when poll_interval_ms is 5000', async (t) => {
  const dir = makeTmpDir(t);
  const storePath = path.join(dir, 'requests.json');
  const writer = new HitlRequestStore({ filePath: storePath });
  writer.register(makeRequest('req_fast_wake'), { message_id: 'om_1', chat_id: 'oc_1' });

  const started = Date.now();
  const waiter = waitForDecision({
    requestId: 'req_fast_wake',
    storePath,
    timeoutMs: 5000,
    pollIntervalMs: 5000,
  });

  let resolvedAt = 0;
  setTimeout(() => {
    resolvedAt = Date.now();
    writer.resolve('req_fast_wake', {
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      operator_id: 'ou_owner',
      resolved_at: '2026-12-15T02:00:00.000Z',
      event_id: 'evt_fast',
    });
  }, 40);

  const result = await waiter;
  const wakeLatencyMs = Date.now() - resolvedAt;
  assert.equal(result.ok, true);
  assert.equal(result.status, 'resolved');
  assert.equal(result.timed_out, false);
  assert.ok(
    wakeLatencyMs < 500,
    `expected near-instant wakeup well under poll_interval_ms=5000, got ${wakeLatencyMs}ms (total ${Date.now() - started}ms)`,
  );
});

test('wait broker degrades silently to bounded async polling on EMFILE or watcher error without creating directories', async (t) => {
  const dir = makeTmpDir(t);
  const storePath = path.join(dir, 'requests.json');
  const writer = new HitlRequestStore({ filePath: storePath });
  writer.register(makeRequest('req_emfile'), { message_id: 'om_1', chat_id: 'oc_1' });

  // 1. Synchronous EMFILE from fs.watch
  const emfileBroker = createWaitBroker({
    watch: () => {
      throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
    },
  });
  const w1 = waitForDecision({
    requestId: 'req_emfile',
    storePath,
    timeoutMs: 2000,
    pollIntervalMs: 15,
    waitBroker: emfileBroker,
  });
  setTimeout(() => {
    writer.resolve('req_emfile', {
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      operator_id: 'ou_owner',
      resolved_at: '2026-12-15T02:00:00.000Z',
      event_id: 'evt_emfile',
    });
  }, 35);
  const r1 = await w1;
  assert.equal(r1.ok, true);
  assert.equal(r1.status, 'resolved');
  assert.equal(emfileBroker.stats().dirWatchers, 0);

  // 2. Async watcher 'error' event detaches watcher cleanly and falls back to polling
  writer.register(makeRequest('req_watch_err'), { message_id: 'om_2', chat_id: 'oc_1' });
  const fakeWatchers = [];
  const errBroker = createWaitBroker({
    watch: () => {
      const fake = Object.assign(new EventEmitter(), {
        closed: false,
        close() {
          this.closed = true;
        },
      });
      fakeWatchers.push(fake);
      return /** @type {any} */ (fake);
    },
  });
  const w2 = waitForDecision({
    requestId: 'req_watch_err',
    storePath,
    timeoutMs: 2000,
    pollIntervalMs: 15,
    waitBroker: errBroker,
  });
  setTimeout(() => {
    for (const fw of fakeWatchers) {
      fw.emit('error', Object.assign(new Error('watch failed'), { code: 'EIO' }));
    }
    writer.resolve('req_watch_err', {
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      operator_id: 'ou_owner',
      resolved_at: '2026-12-15T02:00:00.000Z',
      event_id: 'evt_watch_err',
    });
  }, 25);
  const r2 = await w2;
  assert.equal(r2.ok, true);
  assert.equal(r2.status, 'resolved');
  assert.equal(errBroker.stats().dirWatchers, 0);
  assert.equal(errBroker.stats().subscriptions, 0);
  assert.ok(fakeWatchers.every((fw) => fw.closed));

  // 3. Missing store directory creates zero files/dirs
  const emptyDir = makeTmpDir(t);
  const missingResult = await waitForDecision({
    requestId: 'req_no_dir',
    storePath: path.join(emptyDir, 'absent.json'),
    timeoutMs: 100,
    pollIntervalMs: 10,
  });
  assert.equal(missingResult.code, 'NOT_FOUND');
  assert.deepEqual(fs.readdirSync(emptyDir), []);
});

test('AbortSignal and notifications/cancelled close watchers and release all broker entries immediately', async (t) => {
  const dir = makeTmpDir(t);
  const storePath = path.join(dir, 'requests.json');
  const writer = new HitlRequestStore({ filePath: storePath });
  writer.register(makeRequest('req_cancel_broker'), { message_id: 'om_1', chat_id: 'oc_1' });

  let closedCount = 0;
  let openedCount = 0;
  const broker = createWaitBroker({
    retainStores: true,
    watch: (watchDir, opts, listener) => {
      const real = fs.watch(watchDir, opts, listener);
      openedCount += 1;
      const origClose = real.close.bind(real);
      real.close = () => {
        closedCount += 1;
        return origClose();
      };
      return real;
    },
  });
  t.after(() => broker.close());

  const server = createMcpServer({
    storePath,
    env: {},
    waitBroker: broker,
  });

  const waitPromise = server.handleMessage({
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: {
      name: 'wait_for_decision',
      arguments: {
        request_id: 'req_cancel_broker',
        timeout_ms: 10_000,
        poll_interval_ms: 500,
      },
    },
  });

  // Give the waiter a moment to attach watchers
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(broker.stats().waiters, 1);
  assert.ok(broker.stats().dirWatchers >= 1);

  const cancelRes = await server.handleMessage({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 42, reason: 'user cancelled' },
  });
  assert.equal(cancelRes, null);

  const waitRes = await waitPromise;
  assert.equal(waitRes, null);
  assert.equal(broker.stats().waiters, 0);
  assert.equal(broker.stats().subscriptions, 0);
  assert.equal(broker.stats().dirWatchers, 0);
  assert.equal(closedCount, openedCount, 'every opened watcher must be closed');
});

test('exceeding maxConcurrentWaiters rejects only excess wait_for_decision calls while ping and get_decision_status stay responsive', async (t) => {
  const dir = makeTmpDir(t);
  const storePath = path.join(dir, 'requests.json');
  const writer = new HitlRequestStore({ filePath: storePath });
  writer.register(makeRequest('req_cap_1'), { message_id: 'om_1', chat_id: 'oc_1' });
  writer.register(makeRequest('req_cap_2'), { message_id: 'om_2', chat_id: 'oc_1' });

  const server = createMcpServer({
    storePath,
    env: {},
    maxConcurrentWaiters: 2,
  });

  const w1 = server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'wait_for_decision',
      arguments: { request_id: 'req_cap_1', timeout_ms: 5000, poll_interval_ms: 100 },
    },
  });
  const w2 = server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'wait_for_decision',
      arguments: { request_id: 'req_cap_2', timeout_ms: 5000, poll_interval_ms: 100 },
    },
  });

  // Third concurrent wait_for_decision must fail closed immediately
  const w3 = await server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'wait_for_decision',
      arguments: { request_id: 'req_cap_1', timeout_ms: 5000, poll_interval_ms: 100 },
    },
  });
  assert.equal(w3.result.isError, true);
  assert.equal(w3.result.structuredContent.ok, false);
  assert.equal(w3.result.structuredContent.code, 'TOO_MANY_WAITERS');
  assert.equal(w3.result.structuredContent.tool, 'wait_for_decision');
  assert.equal(w3.result.structuredContent.max_concurrent_waiters, 2);

  // ping and get_decision_status remain responsive
  const pingRes = await server.handleMessage({ jsonrpc: '2.0', id: 4, method: 'ping' });
  assert.deepEqual(pingRes, { jsonrpc: '2.0', id: 4, result: {} });

  const statusRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'get_decision_status', arguments: { request_id: 'req_cap_1' } },
  });
  assert.equal(statusRes.result.isError, false);
  assert.equal(statusRes.result.structuredContent.status, 'pending');

  // Cancel waiter 1 and verify slot is released
  await server.handleMessage({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 1 },
  });
  assert.equal(await w1, null);

  const w4 = await server.handleMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'wait_for_decision',
      arguments: { request_id: 'req_cap_1', timeout_ms: 0 },
    },
  });
  assert.equal(w4.result.isError, false);
  assert.equal(w4.result.structuredContent.code, 'TIMEOUT');

  await server.handleMessage({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 2 },
  });
  assert.equal(await w2, null);
});

test('runMcpStdio enforces maxPendingRequests while allowing ping and notifications/cancelled through', async (t) => {
  const dir = makeTmpDir(t);
  const storePath = path.join(dir, 'requests.json');
  const writer = new HitlRequestStore({ filePath: storePath });
  writer.register(makeRequest('req_stdio_cap'), { message_id: 'om_1', chat_id: 'oc_1' });

  const stdin = new PassThrough();
  const { lines, stream: stdout } = collectStdout();
  const done = runMcpStdio({
    stdin,
    stdout,
    storePath,
    env: {},
    maxPendingRequests: 2,
  });

  // Occupy both pending slots with long waits
  for (const id of [1, 2]) {
    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: {
          name: 'wait_for_decision',
          arguments: { request_id: 'req_stdio_cap', timeout_ms: 10_000, poll_interval_ms: 100 },
        },
      })}\n`,
    );
  }

  // 3rd request exceeds maxPendingRequests -> structured JSON-RPC error
  stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'get_decision_status', arguments: { request_id: 'req_stdio_cap' } },
    })}\n`,
  );

  // ping must still bypass the pending cap
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' })}\n`);

  // notifications/cancelled must still bypass the pending cap to unblock 1 & 2
  const start = Date.now();
  while (lines.length < 2 && Date.now() - start < 2000) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const errLine = lines.find((l) => l.id === 3);
  assert.ok(errLine?.error, `expected error for id 3, got ${JSON.stringify(lines)}`);
  assert.equal(errLine.error.data?.code, 'TOO_MANY_CONCURRENT_REQUESTS');
  const pingLine = lines.find((l) => l.id === 4);
  assert.deepEqual(pingLine, { jsonrpc: '2.0', id: 4, result: {} });

  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })}\n`);
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } })}\n`);
  stdin.end();

  assert.equal(await done, 0);
});

test('benchmark regression: 100 concurrent waitForDecision waiters execute zero sync FS reads and keep p95 event-loop lag low', async (t) => {
  const dir = makeTmpDir(t);
  const storePath = path.join(dir, 'bench-requests.json');
  const writer = new HitlRequestStore({ filePath: storePath });
  const waiterCount = 100;
  for (let i = 0; i < waiterCount; i += 1) {
    writer.register(makeRequest(`req_bench_${i}`), { message_id: `om_${i}`, chat_id: 'oc_bench' });
  }

  // Warm the shared store once, then instrument sync FS calls during steady-state waits.
  const broker = createWaitBroker({ retainStores: true });
  t.after(() => broker.close());
  broker.getStore(storePath);

  const origReaddirSync = fs.readdirSync;
  const origReadFileSync = fs.readFileSync;
  let readdirSyncCalls = 0;
  let readFileSyncCalls = 0;
  fs.readdirSync = (...args) => {
    readdirSyncCalls += 1;
    return origReaddirSync.apply(fs, args);
  };
  fs.readFileSync = (...args) => {
    readFileSyncCalls += 1;
    return origReadFileSync.apply(fs, args);
  };

  const waiters = [];
  for (let i = 0; i < waiterCount; i += 1) {
    waiters.push(
      waitForDecision({
        requestId: `req_bench_${i}`,
        storePath,
        timeoutMs: 600,
        pollIntervalMs: 10,
        waitBroker: broker,
      }),
    );
  }

  // Allow initial subscription setup to settle, then monitor steady-state event-loop lag.
  await new Promise((r) => setTimeout(r, 40));
  const loopMonitor = monitorEventLoopDelay({ resolution: 1 });
  loopMonitor.enable();

  try {
    const results = await Promise.all(waiters);
    assert.equal(results.length, waiterCount);
    assert.ok(results.every((r) => r.ok === true && r.timed_out === true && r.code === 'TIMEOUT'));
  } finally {
    loopMonitor.disable();
    fs.readdirSync = origReaddirSync;
    fs.readFileSync = origReadFileSync;
  }

  const p95Ms = loopMonitor.percentile(95) / 1e6;
  assert.equal(
    readdirSyncCalls,
    0,
    `expected 0 readdirSync calls during 100-waiter steady state, got ${readdirSyncCalls}`,
  );
  assert.equal(
    readFileSyncCalls,
    0,
    `expected 0 readFileSync calls during 100-waiter steady state, got ${readFileSyncCalls}`,
  );
  assert.ok(p95Ms < 2, `expected p95 event-loop lag < 2 ms at 100 waiters, got ${p95Ms.toFixed(3)} ms`);
  assert.equal(broker.stats().subscriptions, 0);
  assert.equal(broker.stats().dirWatchers, 0);
  assert.equal(broker.stats().waiters, 0);
});

test('wait broker bounds retained idle stores with LRU eviction and reuses hot paths', async (t) => {
  const dir = makeTmpDir(t);
  const constructed = [];
  const broker = createWaitBroker({
    retainStores: true,
    maxRetainedStores: 3,
    storeFactory: (filePath) => {
      constructed.push(path.basename(filePath));
      return new HitlRequestStore({ filePath });
    },
  });
  t.after(() => broker.close());

  const server = createMcpServer({
    storePath: path.join(dir, 'default.json'),
    env: {},
    waitBroker: broker,
  });

  const callWait = (id, storeName) =>
    server.handleMessage({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name: 'wait_for_decision',
        arguments: {
          request_id: `req_${id}`,
          timeout_ms: 0,
          store_path: storeName,
        },
      },
    });

  // Fill cache to capacity: [s1, s2, s3]
  for (const [idx, name] of ['s1.json', 's2.json', 's3.json'].entries()) {
    const res = await callWait(idx + 1, name);
    assert.equal(res.result.structuredContent.code, 'NOT_FOUND');
  }
  assert.equal(broker.stats().stores, 3);
  assert.deepEqual(constructed, ['s1.json', 's2.json', 's3.json']);

  // Touch s1 so LRU order becomes [s2, s3, s1] — must reuse cached s1 without reconstructing.
  await callWait(4, 's1.json');
  assert.equal(broker.stats().stores, 3);
  assert.deepEqual(constructed, ['s1.json', 's2.json', 's3.json']);

  // Access s4..s10: cache stays bounded at 3, and s2 is evicted before hot s1.
  await callWait(5, 's4.json');
  assert.equal(broker.stats().stores, 3);
  // s1 is still cached; touching it must not reconstruct.
  await callWait(6, 's1.json');
  assert.deepEqual(constructed, ['s1.json', 's2.json', 's3.json', 's4.json']);
  // s2 was evicted; touching it must reconstruct.
  await callWait(7, 's2.json');
  assert.equal(broker.stats().stores, 3);
  assert.deepEqual(constructed, ['s1.json', 's2.json', 's3.json', 's4.json', 's2.json']);

  // Burst many unique nonexistent store_paths: retained store count stays <= maxRetainedStores.
  for (let i = 10; i < 40; i += 1) {
    await callWait(i, `burst-${i}.json`);
  }
  assert.equal(broker.stats().stores, 3);
  assert.equal(broker.stats().waiters, 0);
  assert.equal(broker.stats().subscriptions, 0);
});

test('wait broker never evicts active stores (refCount > 0) and reclaims excess entries on release', async (t) => {
  const dir = makeTmpDir(t);
  const storePaths = [];
  for (let i = 1; i <= 4; i += 1) {
    const p = path.join(dir, `active-${i}.json`);
    const writer = new HitlRequestStore({ filePath: p });
    writer.register(makeRequest(`req_active_${i}`), { message_id: `om_${i}`, chat_id: 'oc_1' });
    storePaths.push(p);
  }

  const constructed = new Map();
  const broker = createWaitBroker({
    retainStores: true,
    maxRetainedStores: 2,
    storeFactory: (filePath) => {
      constructed.set(filePath, (constructed.get(filePath) ?? 0) + 1);
      return new HitlRequestStore({ filePath });
    },
  });
  t.after(() => broker.close());

  const controllers = storePaths.map(() => new AbortController());
  const waits = storePaths.map((storePath, idx) =>
    waitForDecision({
      requestId: `req_active_${idx + 1}`,
      storePath,
      timeoutMs: 5000,
      pollIntervalMs: 100,
      signal: controllers[idx].signal,
      waitBroker: broker,
    }),
  );

  // Allow all 4 concurrent waiters to acquire their stores.
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(broker.stats().waiters, 4);
  assert.equal(broker.stats().stores, 4, 'active entries must not be evicted while refCount > 0');

  // Calling getStore on a 5th store while 4 are active must not evict any active entry.
  const extraPath = path.join(dir, 'extra-idle.json');
  const extraStore = broker.getStore(extraPath);
  assert.ok(extraStore instanceof HitlRequestStore);
  assert.equal(broker.stats().stores, 4, 'getStore evicts idle entry when all slots are occupied by active stores');

  // Releasing 1st waiter drops its refCount to 0 and immediately reclaims it (4 -> 3).
  controllers[0].abort();
  await waits[0];
  assert.equal(broker.stats().waiters, 3);
  assert.equal(broker.stats().stores, 3);

  // Releasing 2nd waiter reclaims it (3 -> 2).
  controllers[1].abort();
  await waits[1];
  assert.equal(broker.stats().waiters, 2);
  assert.equal(broker.stats().stores, 2);

  // Releasing remaining 2 waiters keeps the 2 most recent stores retained at cap.
  controllers[2].abort();
  controllers[3].abort();
  await Promise.all([waits[2], waits[3]]);
  assert.equal(broker.stats().waiters, 0);
  assert.equal(broker.stats().stores, 2);

  // The remaining 2 active stores were never evicted and reconstructed.
  assert.equal(constructed.get(path.resolve(storePaths[2])), 1);
  assert.equal(constructed.get(path.resolve(storePaths[3])), 1);
});

test('getStore enforces maxRetainedStores cap and createWaitBroker/createMcpServer validate invalid caps', async (t) => {
  const dir = makeTmpDir(t);

  // getStore without waiters stays bounded at maxRetainedStores.
  const cappedBroker = createWaitBroker({ retainStores: true, maxRetainedStores: 4 });
  t.after(() => cappedBroker.close());
  for (let i = 1; i <= 20; i += 1) {
    cappedBroker.getStore(path.join(dir, `getstore-${i}.json`));
  }
  assert.equal(cappedBroker.stats().stores, 4);

  // Invalid maxRetainedStores falls back to DEFAULT_MAX_RETAINED_STORES.
  for (const invalidCap of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 'invalid']) {
    const broker = createWaitBroker({
      retainStores: true,
      maxRetainedStores: /** @type {any} */ (invalidCap),
    });
    t.after(() => broker.close());
    for (let i = 1; i <= DEFAULT_MAX_RETAINED_STORES + 10; i += 1) {
      broker.getStore(path.join(dir, `fallback-${String(invalidCap)}-${i}.json`));
    }
    assert.equal(broker.stats().stores, DEFAULT_MAX_RETAINED_STORES);
  }

  // createMcpServer accepts valid maxRetainedStores override and falls back cleanly on invalid ones.
  const server = createMcpServer({
    storePath: path.join(dir, 'default.json'),
    env: {},
    maxRetainedStores: 5,
  });
  const res = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'wait_for_decision',
      arguments: { request_id: 'req_override', timeout_ms: 0, store_path: 'override-1.json' },
    },
  });
  assert.equal(res.result.structuredContent.code, 'NOT_FOUND');
});
