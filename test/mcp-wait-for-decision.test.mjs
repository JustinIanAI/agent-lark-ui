import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { EventEmitter } from 'node:events';
import { monitorEventLoopDelay } from 'node:perf_hooks';

import {
  DecisionWaitCoordinator,
  WAIT_FOR_DECISION_DEFAULT_POLL_INTERVAL_MS,
  WAIT_FOR_DECISION_DEFAULT_TIMEOUT_MS,
  WAIT_FOR_DECISION_MAX_POLL_INTERVAL_MS,
  WAIT_FOR_DECISION_MAX_TIMEOUT_MS,
  WAIT_FOR_DECISION_MIN_POLL_INTERVAL_MS,
  WAIT_TERMINAL_STATUSES,
  getDecisionWaitCoordinator,
  waitForDecision,
} from '../src/mcp-wait.mjs';
import { createMcpServer, MCP_TOOLS } from '../src/mcp-server.mjs';
import { HitlRequestStore, HitlStoreError, STORE_VERSION } from '../src/hitl-store.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';
import { sha256Hex } from '../src/internal/utils.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-wait-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeRequest(overrides = {}) {
  return normalizeDecisionRequest({
    request_id: 'req_wait_1',
    source_bot: 'router',
    kind: 'approval',
    title: 'Wait test',
    summary: 'Wait for a local decision.',
    ...overrides,
  });
}

function status(overrides = {}) {
  return {
    found: true,
    request_id: 'req_wait_1',
    status: 'resolved',
    decision_resolved: true,
    resolution: {
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      operator_id: 'ou_owner',
      resolved_at: '2026-12-15T02:00:00.000Z',
      event_id: 'evt_1',
    },
    execution: null,
    message_id: 'om_1',
    chat_id: 'oc_1',
    created_at: '2026-12-15T01:00:00.000Z',
    expires_at: null,
    updated_at: '2026-12-15T02:00:00.000Z',
    ...overrides,
  };
}

function makeClock(start = 1000) {
  let value = start;
  const sleeps = [];
  return {
    now: () => value,
    sleep: async (ms) => {
      sleeps.push(ms);
      value += ms;
    },
    sleeps,
  };
}

function parseToolResponse(response) {
  assert.ok(response && !response.error, JSON.stringify(response));
  const result = response.result;
  assert.ok(result && Array.isArray(result.content), JSON.stringify(response));
  const text = result.content[0]?.text;
  const payload = result.structuredContent ?? JSON.parse(text);
  if (result.structuredContent !== undefined) {
    assert.deepEqual(JSON.parse(text), result.structuredContent);
  }
  return { result, payload };
}

async function callTool(server, id, name, args) {
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return { response, ...parseToolResponse(response) };
}

test('mcp-wait exports the documented constants', () => {
  assert.equal(WAIT_FOR_DECISION_DEFAULT_TIMEOUT_MS, 30000);
  assert.equal(WAIT_FOR_DECISION_MAX_TIMEOUT_MS, 600000);
  assert.equal(WAIT_FOR_DECISION_DEFAULT_POLL_INTERVAL_MS, 500);
  assert.equal(WAIT_FOR_DECISION_MIN_POLL_INTERVAL_MS, 10);
  assert.equal(WAIT_FOR_DECISION_MAX_POLL_INTERVAL_MS, 5000);
  assert.deepEqual(
    [...WAIT_TERMINAL_STATUSES],
    ['resolved', 'applied', 'failed', 'cancelled', 'invalidated', 'expired'],
  );
  assert.equal(Object.isFrozen(WAIT_TERMINAL_STATUSES), true);
});

test('waitForDecision returns immediate terminal payloads for every terminal status', async () => {
  for (const terminal of WAIT_TERMINAL_STATUSES) {
    const clock = makeClock();
    let calls = 0;
    const result = await waitForDecision({
      requestId: 'req_wait_1',
      storePath: '/tmp/unused.json',
      now: clock.now,
      sleep: clock.sleep,
      loadStatus: () => {
        calls += 1;
        return status({
          status: terminal,
          decision_resolved: terminal === 'resolved' || terminal === 'applied',
          resolution: terminal === 'resolved' || terminal === 'applied' ? status().resolution : null,
          execution: terminal === 'applied' ? { outcome: 'applied', execution_id: 'exec_1' } : null,
        });
      },
    });
    assert.equal(calls, 1);
    assert.equal(clock.sleeps.length, 0);
    assert.equal(result.ok, true);
    assert.equal(result.tool, 'wait_for_decision');
    assert.equal(result.found, true);
    assert.equal(result.request_id, 'req_wait_1');
    assert.equal(result.status, terminal);
    assert.equal(result.timed_out, false);
    assert.equal(result.expired, terminal === 'expired');
    assert.equal(result.waited_ms, 0);
    assert.equal(result.poll_count, 1);
    assert.equal('code' in result, false);
    for (const key of [
      'decision_resolved',
      'resolution',
      'execution',
      'message_id',
      'chat_id',
      'created_at',
      'expires_at',
      'updated_at',
    ]) {
      assert.ok(Object.prototype.hasOwnProperty.call(result, key), key);
    }
    if (terminal === 'resolved') {
      assert.equal(result.decision_resolved, true);
      assert.equal(result.resolution.choice_id, 'approve');
    }
    if (terminal === 'applied') {
      assert.equal(result.execution.execution_id, 'exec_1');
    }
  }
});

test('waitForDecision polls until a later terminal resolution and respects poll interval', async () => {
  const clock = makeClock(5000);
  const pending = status({
    status: 'pending',
    decision_resolved: false,
    resolution: null,
    updated_at: '2026-12-15T01:00:00.000Z',
  });
  const sequence = [pending, pending, status()];
  let calls = 0;
  const result = await waitForDecision({
    requestId: 'req_wait_1',
    storePath: '/tmp/unused.json',
    timeoutMs: 10000,
    pollIntervalMs: 500,
    now: clock.now,
    sleep: clock.sleep,
    loadStatus: (id) => {
      assert.equal(id, 'req_wait_1');
      const entry = sequence[Math.min(calls, sequence.length - 1)];
      calls += 1;
      return entry;
    },
  });
  assert.equal(calls, 3);
  assert.deepEqual(clock.sleeps, [500, 500]);
  assert.equal(result.ok, true);
  assert.equal(result.timed_out, false);
  assert.equal(result.status, 'resolved');
  assert.equal(result.decision_resolved, true);
  assert.equal(result.resolution.choice_id, 'approve');
  assert.equal(result.poll_count, 3);
  assert.equal(result.waited_ms, 1000);
  assert.equal('code' in result, false);
});

test('waitForDecision timeout clamps sleeps to remaining budget and reports latest status', async () => {
  const clock = makeClock(1000);
  const pending = status({
    status: 'pending',
    decision_resolved: false,
    resolution: null,
  });
  const result = await waitForDecision({
    requestId: 'req_wait_1',
    storePath: '/tmp/unused.json',
    timeoutMs: 100,
    pollIntervalMs: 30,
    now: clock.now,
    sleep: clock.sleep,
    loadStatus: () => pending,
  });
  assert.equal(result.ok, true);
  assert.equal(result.timed_out, true);
  assert.equal(result.code, 'TIMEOUT');
  assert.equal(result.tool, 'wait_for_decision');
  assert.equal(result.found, true);
  assert.equal(result.status, 'pending');
  assert.equal(result.decision_resolved, false);
  assert.equal(result.resolution, null);
  assert.equal(result.expired, false);
  assert.equal(result.waited_ms, 100);
  assert.equal(result.waited_ms <= 100, true);
  assert.deepEqual(clock.sleeps, [30, 30, 30, 10]);
  assert.equal(
    clock.sleeps.reduce((sum, ms) => sum + ms, 0),
    100,
  );
  assert.equal(result.poll_count, 5);
});

test('timeout_ms:0 performs a single read and returns immediately', async () => {
  const clock = makeClock();
  let calls = 0;
  const pending = status({
    status: 'pending',
    decision_resolved: false,
    resolution: null,
  });
  const timed = await waitForDecision({
    requestId: 'req_wait_1',
    storePath: '/tmp/unused.json',
    timeoutMs: 0,
    now: clock.now,
    sleep: clock.sleep,
    loadStatus: () => {
      calls += 1;
      return pending;
    },
  });
  assert.equal(calls, 1);
  assert.equal(clock.sleeps.length, 0);
  assert.equal(timed.ok, true);
  assert.equal(timed.timed_out, true);
  assert.equal(timed.code, 'TIMEOUT');
  assert.equal(timed.poll_count, 1);
  assert.equal(timed.waited_ms, 0);

  const resolved = await waitForDecision({
    requestId: 'req_wait_1',
    storePath: '/tmp/unused.json',
    timeoutMs: 0,
    now: clock.now,
    sleep: clock.sleep,
    loadStatus: () => status(),
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.timed_out, false);
  assert.equal(resolved.status, 'resolved');
});

test('effective expiry via expires_at returns status expired without mutating the store', async () => {
  const clock = makeClock(Date.parse('2026-12-15T03:00:00.000Z'));
  const pendingExpired = status({
    status: 'pending',
    decision_resolved: false,
    resolution: null,
    expires_at: '2026-12-15T03:00:00.000Z',
  });
  let calls = 0;
  const result = await waitForDecision({
    requestId: 'req_wait_1',
    storePath: '/tmp/unused.json',
    timeoutMs: 5000,
    now: clock.now,
    sleep: clock.sleep,
    loadStatus: () => {
      calls += 1;
      return pendingExpired;
    },
  });
  assert.equal(calls, 1);
  assert.equal(clock.sleeps.length, 0);
  assert.equal(result.ok, true);
  assert.equal(result.timed_out, false);
  assert.equal(result.found, true);
  assert.equal(result.status, 'expired');
  assert.equal(result.expired, true);
  assert.equal(result.decision_resolved, false);
  assert.equal(result.resolution, null);
  assert.equal(result.waited_ms, 0);
  assert.equal(result.poll_count, 1);
  assert.equal('code' in result, false);
});

test('processing record past expires_at continues polling and returns resolved when committed', async () => {
  const clock = makeClock(Date.parse('2026-12-15T03:00:00.000Z'));
  const expiresAt = '2026-12-15T02:59:59.000Z';
  const sequence = [
    status({
      status: 'processing',
      decision_resolved: false,
      resolution: null,
      expires_at: expiresAt,
    }),
    status({
      status: 'processing',
      decision_resolved: false,
      resolution: null,
      expires_at: expiresAt,
    }),
    status({
      status: 'resolved',
      decision_resolved: true,
      expires_at: expiresAt,
    }),
  ];
  let calls = 0;
  const result = await waitForDecision({
    requestId: 'req_wait_1',
    storePath: '/tmp/unused.json',
    timeoutMs: 5000,
    pollIntervalMs: 100,
    now: clock.now,
    sleep: clock.sleep,
    loadStatus: () => sequence[Math.min(calls++, sequence.length - 1)],
  });
  assert.equal(calls, 3);
  assert.deepEqual(clock.sleeps, [100, 100]);
  assert.equal(result.ok, true);
  assert.equal(result.timed_out, false);
  assert.equal(result.found, true);
  assert.equal(result.status, 'resolved');
  assert.equal(result.expired, false);
  assert.equal(result.decision_resolved, true);
  assert.equal(result.resolution?.choice_id, 'approve');
  assert.equal(result.waited_ms, 200);
  assert.equal(result.poll_count, 3);
  assert.equal('code' in result, false);
});

test('processing record past expires_at reports expired after rolling back to pending', async () => {
  const clock = makeClock(Date.parse('2026-12-15T03:00:00.000Z'));
  const expiresAt = '2026-12-15T02:59:59.000Z';
  const sequence = [
    status({
      status: 'processing',
      decision_resolved: false,
      resolution: null,
      expires_at: expiresAt,
    }),
    status({
      status: 'pending',
      decision_resolved: false,
      resolution: null,
      expires_at: expiresAt,
    }),
  ];
  let calls = 0;
  const result = await waitForDecision({
    requestId: 'req_wait_1',
    storePath: '/tmp/unused.json',
    timeoutMs: 5000,
    pollIntervalMs: 100,
    now: clock.now,
    sleep: clock.sleep,
    loadStatus: () => sequence[Math.min(calls++, sequence.length - 1)],
  });
  assert.equal(calls, 2);
  assert.deepEqual(clock.sleeps, [100]);
  assert.equal(result.ok, true);
  assert.equal(result.timed_out, false);
  assert.equal(result.found, true);
  assert.equal(result.status, 'expired');
  assert.equal(result.expired, true);
  assert.equal(result.decision_resolved, false);
  assert.equal(result.resolution, null);
  assert.equal(result.waited_ms, 100);
  assert.equal(result.poll_count, 2);
  assert.equal('code' in result, false);
});

test('processing record past expires_at returns TIMEOUT with expired false when wait budget elapses', async () => {
  const clock = makeClock(Date.parse('2026-12-15T03:00:00.000Z'));
  const processingPastExpiry = status({
    status: 'processing',
    decision_resolved: false,
    resolution: null,
    expires_at: '2026-12-15T02:59:59.000Z',
  });
  let calls = 0;
  const result = await waitForDecision({
    requestId: 'req_wait_1',
    storePath: '/tmp/unused.json',
    timeoutMs: 250,
    pollIntervalMs: 100,
    now: clock.now,
    sleep: clock.sleep,
    loadStatus: () => {
      calls += 1;
      return processingPastExpiry;
    },
  });
  assert.equal(calls, 4);
  assert.deepEqual(clock.sleeps, [100, 100, 50]);
  assert.equal(result.ok, true);
  assert.equal(result.timed_out, true);
  assert.equal(result.code, 'TIMEOUT');
  assert.equal(result.found, true);
  assert.equal(result.status, 'processing');
  assert.equal(result.expired, false);
  assert.equal(result.decision_resolved, false);
  assert.equal(result.resolution, null);
  assert.equal(result.waited_ms, 250);
  assert.equal(result.poll_count, 4);
});

test('missing request returns NOT_FOUND on the first read', async () => {
  const clock = makeClock();
  let calls = 0;
  const result = await waitForDecision({
    requestId: 'req_missing',
    storePath: '/tmp/unused.json',
    timeoutMs: 5000,
    now: clock.now,
    sleep: clock.sleep,
    loadStatus: () => {
      calls += 1;
      return {
        found: false,
        request_id: 'req_missing',
        status: null,
        decision_resolved: false,
        resolution: null,
        execution: null,
        message_id: null,
        chat_id: null,
        created_at: null,
        expires_at: null,
        updated_at: null,
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(clock.sleeps.length, 0);
  assert.deepEqual(result, {
    ok: false,
    code: 'NOT_FOUND',
    tool: 'wait_for_decision',
    found: false,
    request_id: 'req_missing',
    status: null,
    decision_resolved: false,
    resolution: null,
    execution: null,
    message_id: null,
    chat_id: null,
    created_at: null,
    expires_at: null,
    updated_at: null,
    timed_out: false,
    expired: false,
    waited_ms: 0,
    poll_count: 1,
  });
});

test('a disappearing record after a pending poll returns NOT_FOUND payload', async () => {
  const clock = makeClock();
  const sequence = [
    status({ status: 'pending', decision_resolved: false, resolution: null }),
    {
      found: false,
      request_id: 'req_wait_1',
      status: null,
      decision_resolved: false,
      resolution: null,
      execution: null,
      message_id: null,
      chat_id: null,
      created_at: null,
      expires_at: null,
      updated_at: null,
    },
  ];
  let calls = 0;
  const result = await waitForDecision({
    requestId: 'req_wait_1',
    storePath: '/tmp/unused.json',
    timeoutMs: 5000,
    pollIntervalMs: 10,
    now: clock.now,
    sleep: clock.sleep,
    loadStatus: () => sequence[Math.min(calls++, 1)],
  });
  assert.equal(calls, 2);
  assert.equal(result.ok, false);
  assert.equal(result.timed_out, false);
  assert.equal(result.expired, false);
  assert.equal(result.code, 'NOT_FOUND');
  assert.equal(result.found, false);
  assert.equal(result.status, null);
  assert.equal(result.resolution, null);
  assert.equal(result.poll_count, 2);
});

test('store read errors return sanitized STORE_ERROR payload', async () => {
  const clock = makeClock();
  const result = await waitForDecision({
    requestId: 'req_wait_1',
    storePath: '/tmp/unused.json',
    now: clock.now,
    sleep: clock.sleep,
    loadStatus: () => {
      throw new Error('read failed at https://secret.example/hook?token=abc123');
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'STORE_ERROR');
  assert.equal(result.tool, 'wait_for_decision');
  assert.equal(result.found, false);
  assert.equal(result.request_id, 'req_wait_1');
  assert.equal(result.timed_out, false);
  assert.equal(typeof result.message, 'string');
  assert.equal(result.message.includes('abc123'), false);
  assert.equal(result.message.includes('secret.example'), false);
  assert.match(result.message, /\[REDACTED\]/);
});

test('abort signal returns CANCELLED immediately with latest status fields', async () => {
  const clock = makeClock();
  const controller = new AbortController();
  const pending = status({
    status: 'pending',
    decision_resolved: false,
    resolution: null,
  });
  const result = await waitForDecision({
    requestId: 'req_wait_1',
    storePath: '/tmp/unused.json',
    timeoutMs: 5000,
    pollIntervalMs: 50,
    now: clock.now,
    sleep: async () => {
      controller.abort();
    },
    signal: controller.signal,
    loadStatus: () => pending,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CANCELLED');
  assert.equal(result.tool, 'wait_for_decision');
  assert.equal(result.timed_out, false);
  assert.equal(result.found, true);
  assert.equal(result.status, 'pending');
  assert.equal(result.poll_count, 1);

  const preAborted = new AbortController();
  preAborted.abort();
  const immediate = await waitForDecision({
    requestId: 'req_wait_1',
    storePath: '/tmp/unused.json',
    now: clock.now,
    sleep: clock.sleep,
    signal: preAborted.signal,
    loadStatus: () => pending,
  });
  assert.equal(immediate.ok, false);
  assert.equal(immediate.code, 'CANCELLED');
  assert.equal(immediate.poll_count, 0);
});

test('missing store path returns NOT_FOUND and creates no files or nonzero network calls', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'missing.json');
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    fetchCalls += 1;
    throw new Error('network forbidden');
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const result = await waitForDecision({
    requestId: 'req_absent',
    storePath,
    timeoutMs: 50,
    pollIntervalMs: 10,
    now: () => 1000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'NOT_FOUND');
  assert.equal(result.found, false);
  assert.equal(fetchCalls, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('real HitlRequestStore cross-instance resolution is visible while polling', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'requests.json');
  const request = makeRequest();
  const writer = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date('2026-12-15T01:00:00.000Z'),
  });
  const registered = writer.register(request, {
    message_id: 'om_1',
    chat_id: 'oc_1',
  });
  assert.equal(registered.ok, true);

  const waiter = waitForDecision({
    requestId: 'req_wait_1',
    storePath,
    timeoutMs: 2000,
    pollIntervalMs: 10,
  });
  setTimeout(() => {
    const resolver = new HitlRequestStore({
      filePath: storePath,
      now: () => new Date('2026-12-15T02:00:00.000Z'),
    });
    resolver.resolve('req_wait_1', {
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: 'ok',
      operator_id: 'ou_owner',
      resolved_at: '2026-12-15T02:00:00.000Z',
      event_id: 'evt_card_1',
    });
  }, 30);
  const result = await waiter;
  assert.equal(result.ok, true);
  assert.equal(result.timed_out, false);
  assert.equal(result.found, true);
  assert.equal(result.status, 'resolved');
  assert.equal(result.decision_resolved, true);
  assert.equal(result.resolution.choice_id, 'approve');
  assert.equal(result.poll_count >= 2, true);
  assert.equal(result.waited_ms >= 0, true);
  assert.equal(result.waited_ms <= 2000, true);
});

test('MCP tools/list exposes 11 tools including wait_for_decision with strict schema', async () => {
  const server = createMcpServer({ env: {} });
  const listed = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
  });
  assert.equal(listed.result.tools.length, 14);
  const names = listed.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    'ack_inbound_messages',
    'cancel_decision_card',
    'claim_inbound_batch',
    'get_decision_metrics',
    'get_decision_status',
    'get_decision_template_schema',
    'get_ui_blocks_schema',
    'invalidate_decision_card',
    'list_decision_templates',
    'mark_decision_applied',
    'mark_decision_failed',
    'peek_inbound_inbox',
    'send_decision_card',
    'wait_for_decision',
  ]);
  const waitTool = MCP_TOOLS.find((tool) => tool.name === 'wait_for_decision');
  assert.ok(waitTool);
  const schema = waitTool.inputSchema;
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['request_id']);
  assert.deepEqual(Object.keys(schema.properties).sort(), [
    'poll_interval_ms',
    'request_id',
    'store_path',
    'timeout_ms',
  ]);
  assert.equal(schema.properties.request_id.type, 'string');
  assert.equal(schema.properties.request_id.minLength, 1);
  assert.equal(schema.properties.request_id.maxLength, 128);
  assert.equal(schema.properties.request_id.pattern, '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$');
  assert.equal(schema.properties.store_path.minLength, 1);
  assert.equal(schema.properties.store_path.maxLength, 1024);
  assert.equal(schema.properties.timeout_ms.type, 'integer');
  assert.equal(schema.properties.timeout_ms.minimum, 0);
  assert.equal(schema.properties.timeout_ms.maximum, 600000);
  assert.equal(schema.properties.timeout_ms.default, 30000);
  assert.equal(schema.properties.poll_interval_ms.type, 'integer');
  assert.equal(schema.properties.poll_interval_ms.minimum, 10);
  assert.equal(schema.properties.poll_interval_ms.maximum, 5000);
  assert.equal(schema.properties.poll_interval_ms.default, 500);
  assert.match(waitTool.description, /pure-local/i);
  assert.match(waitTool.description, /credential-free/i);

  const init = await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'initialize',
  });
  const instructions = init.result.instructions;
  assert.match(instructions, /wait_for_decision/);
  assert.match(instructions, /mark_decision_applied/);
  assert.match(instructions, /mark_decision_failed/);
  assert.match(instructions, /get_decision_status/);
  assert.match(instructions, /not execution success/i);
});

test('wait_for_decision schema validation rejects invalid arguments with no store writes', async (t) => {
  const dir = tmpDir(t);
  const env = { AGENT_HITL_STORE: path.join(dir, 'store.json') };
  const server = createMcpServer({ env });
  const cases = [
    [{}, 'arguments.request_id'],
    [{ request_id: '' }, 'arguments.request_id'],
    [{ request_id: 'bad id!' }, 'arguments.request_id'],
    [{ request_id: 'req_1', extra: true }, 'arguments.extra'],
    [{ request_id: 'req_1', timeout_ms: -1 }, 'arguments.timeout_ms'],
    [{ request_id: 'req_1', timeout_ms: 600001 }, 'arguments.timeout_ms'],
    [{ request_id: 'req_1', timeout_ms: 1.5 }, 'arguments.timeout_ms'],
    [{ request_id: 'req_1', timeout_ms: '100' }, 'arguments.timeout_ms'],
    [{ request_id: 'req_1', poll_interval_ms: 9 }, 'arguments.poll_interval_ms'],
    [{ request_id: 'req_1', poll_interval_ms: 5001 }, 'arguments.poll_interval_ms'],
    [{ request_id: 'req_1', poll_interval_ms: 10.5 }, 'arguments.poll_interval_ms'],
  ];
  for (const [args, expectedPath] of cases) {
    const { payload, result } = await callTool(server, 1, 'wait_for_decision', args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'INVALID_TOOL_ARGUMENTS');
    assert.equal(payload.tool, 'wait_for_decision');
    assert.equal(
      payload.errors.some((entry) => entry.path === expectedPath),
      true,
      `${JSON.stringify(args)} -> ${JSON.stringify(payload.errors)}`,
    );
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('MCP wait_for_decision returns terminal, polled, timeout, and not-found payloads', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const seedStore = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date('2026-12-15T01:00:00.000Z'),
  });
  seedStore.register(makeRequest({ request_id: 'req_terminal' }), {
    message_id: 'om_1',
    chat_id: 'oc_1',
  });
  seedStore.resolve('req_terminal', {
    choice_id: 'approve',
    choice_label: 'Approve',
    input_text: '',
    operator_id: 'ou_owner',
    resolved_at: '2026-12-15T02:00:00.000Z',
    event_id: 'evt_1',
  });
  seedStore.register(makeRequest({ request_id: 'req_polled' }), {
    message_id: 'om_2',
    chat_id: 'oc_1',
  });
  seedStore.register(makeRequest({ request_id: 'req_timeout' }), {
    message_id: 'om_3',
    chat_id: 'oc_1',
  });

  let nowMs = 1000;
  let polledCommitted = false;
  const server = createMcpServer({
    env: { AGENT_HITL_STORE: storePath },
    now: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
      if (!polledCommitted) {
        polledCommitted = true;
        const writer = new HitlRequestStore({ filePath: storePath });
        const began = writer.beginProcessing(
          'req_polled',
          {
            operator_id: 'ou_owner',
            event_id: 'evt_polled',
            choice_id: 'approve',
            choice_label: 'Approve',
            input_text: '',
            started_at: '2026-12-15T02:00:00.000Z',
          },
          new Date('2026-12-15T02:00:00.000Z'),
        );
        assert.equal(began.ok, true);
        const committed = writer.commitResolved(
          'req_polled',
          {
            choice_id: 'approve',
            choice_label: 'Approve',
            input_text: '',
            operator_id: 'ou_owner',
            resolved_at: '2026-12-15T02:00:00.000Z',
            event_id: 'evt_polled',
          },
          { lease_id: began.record.processing.lease_id },
        );
        assert.equal(committed.ok, true);
      }
    },
  });

  const terminal = await callTool(server, 1, 'wait_for_decision', {
    request_id: 'req_terminal',
    timeout_ms: 1000,
  });
  assert.equal(terminal.result.isError, false);
  assert.equal(terminal.payload.ok, true);
  assert.equal(terminal.payload.tool, 'wait_for_decision');
  assert.equal(terminal.payload.found, true);
  assert.equal(terminal.payload.status, 'resolved');
  assert.equal(terminal.payload.decision_resolved, true);
  assert.equal(terminal.payload.resolution.choice_id, 'approve');
  assert.equal(terminal.payload.timed_out, false);
  assert.equal(terminal.payload.expired, false);
  assert.equal(terminal.payload.poll_count, 1);

  nowMs = 1000;
  const polled = await callTool(server, 2, 'wait_for_decision', {
    request_id: 'req_polled',
    timeout_ms: 5000,
    poll_interval_ms: 20,
  });
  assert.equal(polled.result.isError, false);
  assert.equal(polled.payload.ok, true);
  assert.equal(polled.payload.status, 'resolved');
  assert.equal(polled.payload.decision_resolved, true);
  assert.equal(polled.payload.resolution.choice_id, 'approve');
  assert.equal(polled.payload.timed_out, false);
  assert.equal(polled.payload.poll_count, 2);
  assert.equal(polled.payload.waited_ms, 20);

  nowMs = 1000;
  const timed = await callTool(server, 3, 'wait_for_decision', {
    request_id: 'req_timeout',
    timeout_ms: 20,
    poll_interval_ms: 20,
  });
  assert.equal(timed.result.isError, false);
  assert.equal(timed.payload.ok, true);
  assert.equal(timed.payload.timed_out, true);
  assert.equal(timed.payload.code, 'TIMEOUT');
  assert.equal(timed.payload.found, true);
  assert.equal(timed.payload.status, 'pending');
  assert.equal(timed.payload.decision_resolved, false);
  assert.equal(timed.payload.waited_ms, 20);
  assert.equal(timed.payload.poll_count, 2);
  const persisted = seedStore.get('req_timeout');
  assert.equal(persisted.status, 'pending');
  assert.equal(persisted.updated_at, '2026-12-15T01:00:00.000Z');

  const missing = await callTool(server, 4, 'wait_for_decision', {
    request_id: 'req_missing',
    timeout_ms: 0,
  });
  assert.equal(missing.result.isError, true);
  assert.equal(missing.payload.ok, false);
  assert.equal(missing.payload.code, 'NOT_FOUND');
  assert.equal(missing.payload.found, false);
  assert.equal(missing.payload.request_id, 'req_missing');
  assert.equal(missing.payload.status, null);
  assert.equal(missing.payload.timed_out, false);
});

test('MCP wait_for_decision applies default timeout/poll and respects explicit store_path override', async (t) => {
  const dir = tmpDir(t);
  const defaultStorePath = path.join(dir, 'default.json');
  const overrideStorePath = path.join(dir, 'override.json');
  const defaultStore = new HitlRequestStore({ filePath: defaultStorePath });
  defaultStore.register(makeRequest({ request_id: 'req_default' }), {
    message_id: 'om_1',
    chat_id: 'oc_1',
  });
  const overrideStore = new HitlRequestStore({ filePath: overrideStorePath });
  overrideStore.register(makeRequest({ request_id: 'req_default' }), {
    message_id: 'om_1',
    chat_id: 'oc_1',
  });
  overrideStore.resolve('req_default', {
    choice_id: 'approve',
    choice_label: 'Approve',
    input_text: '',
    operator_id: 'ou_owner',
    resolved_at: '2026-12-15T02:00:00.000Z',
    event_id: 'evt_override',
  });

  let nowMs = 0;
  const sleeps = [];
  const server = createMcpServer({
    env: { AGENT_HITL_STORE: defaultStorePath },
    now: () => nowMs,
    sleep: async (ms) => {
      sleeps.push(ms);
      nowMs += ms;
    },
  });
  const defaulted = await callTool(server, 1, 'wait_for_decision', {
    request_id: 'req_default',
  });
  assert.equal(defaulted.result.isError, false);
  assert.equal(defaulted.payload.timed_out, true);
  assert.equal(defaulted.payload.code, 'TIMEOUT');
  assert.equal(defaulted.payload.waited_ms, 30000);
  assert.equal(defaulted.payload.poll_count, 61);
  assert.equal(sleeps.length, 60);
  assert.equal(
    sleeps.every((ms) => ms === 500),
    true,
  );

  const overridden = await callTool(server, 2, 'wait_for_decision', {
    request_id: 'req_default',
    store_path: overrideStorePath,
    timeout_ms: 0,
  });
  assert.equal(overridden.result.isError, false);
  assert.equal(overridden.payload.status, 'resolved');
  assert.equal(overridden.payload.decision_resolved, true);
  assert.equal(overridden.payload.resolution.choice_id, 'approve');
  assert.equal(overridden.payload.poll_count, 1);
});

test('MCP wait_for_decision missing store path returns NOT_FOUND with zero filesystem writes', async (t) => {
  const dir = tmpDir(t);
  const server = createMcpServer({
    env: { AGENT_HITL_STORE: path.join(dir, 'absent', 'store.json') },
  });
  const missing = await callTool(server, 1, 'wait_for_decision', {
    request_id: 'req_absent',
    timeout_ms: 0,
  });
  assert.equal(missing.result.isError, true);
  assert.equal(missing.payload.code, 'NOT_FOUND');
  assert.equal(missing.payload.ok, false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('HitlRequestStore.getStatusAsync matches getStatus across shards, tombstones, flat revisions, legacy JSON, memory, and corrupt files', async (t) => {
  const dir = tmpDir(t);

  // 1. In-memory store parity
  const memStore = new HitlRequestStore({ filePath: null });
  memStore.register(makeRequest({ request_id: 'req_mem' }), { message_id: 'om_m', chat_id: 'oc_m' });
  assert.deepEqual(await memStore.getAsync('req_mem'), memStore.get('req_mem'));
  assert.deepEqual(await memStore.getStatusAsync('req_mem'), memStore.getStatus('req_mem'));
  assert.deepEqual(await memStore.getStatusAsync('req_mem_missing'), memStore.getStatus('req_mem_missing'));
  assert.deepEqual(await memStore.getStatusAsync(''), memStore.getStatus(''));

  // 2. Sharded active, tombstone, and flat legacy revision parity
  const storePath = path.join(dir, 'sharded.json');
  const store = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date('2026-12-15T01:00:00.000Z'),
  });
  store.register(makeRequest({ request_id: 'req_active' }), { message_id: 'om_a', chat_id: 'oc_1' });
  store.resolve('req_active', {
    choice_id: 'approve',
    choice_label: 'Approve',
    input_text: 'ship',
    operator_id: 'ou_owner',
    resolved_at: '2026-12-15T02:00:00.000Z',
    event_id: 'evt_a',
  });
  assert.deepEqual(await store.getAsync('req_active'), store.get('req_active'));
  assert.deepEqual(await store.getStatusAsync('req_active'), store.getStatus('req_active'));

  // Compacted tombstone
  const tombId = 'req_tomb';
  const tombHash = sha256Hex(tombId);
  const storeDir = `${storePath}.d`;
  const tombDir = path.join(storeDir, 'tombstones', tombHash.slice(0, 2));
  fs.mkdirSync(tombDir, { recursive: true });
  fs.writeFileSync(
    path.join(tombDir, `r-${tombHash}.r000002.json`),
    JSON.stringify({
      store_version: STORE_VERSION,
      revision: 2,
      write_id: 'w_tomb',
      record: { request_id: tombId, status: 'compacted' },
    }),
    'utf8',
  );
  assert.deepEqual(await store.getAsync(tombId), store.get(tombId));
  assert.deepEqual(await store.getStatusAsync(tombId), store.getStatus(tombId));
  assert.equal((await store.getStatusAsync(tombId)).found, false);

  // Flat legacy revision directly under .d/
  const flatId = 'req_flat';
  const flatHash = sha256Hex(flatId);
  fs.writeFileSync(
    path.join(storeDir, `r-${flatHash}.r000001.json`),
    JSON.stringify({
      store_version: STORE_VERSION,
      revision: 1,
      write_id: 'w_flat',
      record: {
        request_id: flatId,
        status: 'pending',
        message_id: 'om_flat',
        chat_id: 'oc_flat',
        created_at: '2026-12-15T01:00:00.000Z',
        expires_at: null,
        updated_at: '2026-12-15T01:00:00.000Z',
      },
    }),
    'utf8',
  );
  assert.deepEqual(await store.getAsync(flatId), store.get(flatId));
  assert.deepEqual(await store.getStatusAsync(flatId), store.getStatus(flatId));
  assert.equal((await store.getStatusAsync(flatId)).found, true);

  // Legacy single-file JSON store parity
  const legacyPath = path.join(dir, 'legacy.json');
  fs.writeFileSync(
    legacyPath,
    JSON.stringify({
      requests: {
        req_legacy: {
          request_id: 'req_legacy',
          status: 'pending',
          message_id: 'om_leg',
          chat_id: 'oc_leg',
          created_at: '2026-12-15T01:00:00.000Z',
          expires_at: null,
          updated_at: '2026-12-15T01:00:00.000Z',
        },
      },
    }),
    'utf8',
  );
  const legacyStore = new HitlRequestStore({ filePath: legacyPath });
  assert.deepEqual(await legacyStore.getAsync('req_legacy'), legacyStore.get('req_legacy'));
  assert.deepEqual(await legacyStore.getStatusAsync('req_legacy'), legacyStore.getStatus('req_legacy'));

  // Corrupt revision file throws equivalent HitlStoreError
  const corruptId = 'req_corrupt';
  const corruptHash = sha256Hex(corruptId);
  const corruptShardDir = path.join(storeDir, 'active', corruptHash.slice(0, 2));
  fs.mkdirSync(corruptShardDir, { recursive: true });
  fs.writeFileSync(path.join(corruptShardDir, `r-${corruptHash}.r000001.json`), '{not-json', 'utf8');
  let syncErr;
  try {
    store.getStatus(corruptId);
  } catch (err) {
    syncErr = err;
  }
  assert.ok(syncErr instanceof HitlStoreError);
  await assert.rejects(
    () => store.getStatusAsync(corruptId),
    (err) => err instanceof HitlStoreError && err.message === syncErr.message,
  );
});

test('DecisionWaitCoordinator coalesces concurrent waiters for the same request_id into one read wave', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'coalesce.json');
  const store = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date('2026-12-15T01:00:00.000Z'),
  });
  store.register(makeRequest({ request_id: 'req_shared' }), { message_id: 'om_s', chat_id: 'oc_1' });

  let statusReadCount = 0;
  const origGetStatusAsync = store.getStatusAsync.bind(store);
  store.getStatusAsync = async (id) => {
    statusReadCount += 1;
    return origGetStatusAsync(id);
  };

  const coordinator = new DecisionWaitCoordinator({
    storePath,
    store,
    debounceMs: 5,
    fallbackPollMs: 5000,
  });
  t.after(() => coordinator.close());

  const waiters = Array.from({ length: 8 }, () =>
    waitForDecision({
      requestId: 'req_shared',
      storePath,
      timeoutMs: 3000,
      pollIntervalMs: 500,
      coordinator,
    }),
  );

  // Give initial coalesced read wave a moment to complete.
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(statusReadCount, 1);
  assert.equal(coordinator.activeWaiterCount, 8);
  assert.ok(coordinator.activeWatcherCount >= 1);

  const resolver = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date('2026-12-15T02:00:00.000Z'),
  });
  resolver.resolve('req_shared', {
    choice_id: 'approve',
    choice_label: 'Approve',
    input_text: 'coalesced',
    operator_id: 'ou_owner',
    resolved_at: '2026-12-15T02:00:00.000Z',
    event_id: 'evt_coalesce',
  });

  const results = await Promise.all(waiters);
  for (const res of results) {
    assert.equal(res.ok, true);
    assert.equal(res.status, 'resolved');
    assert.equal(res.decision_resolved, true);
    assert.equal(res.resolution?.choice_id, 'approve');
  }
  // 1 initial read wave + 1 resolution read wave (at most 2-3 if FS emits split events, never 8x).
  assert.equal(statusReadCount <= 3, true, `expected coalesced reads <= 3, got ${statusReadCount}`);
  assert.equal(coordinator.activeWaiterCount, 0);
  assert.equal(coordinator.activeWatcherCount, 0);
  assert.equal(coordinator.activeTimerCount, 0);
});

test('DecisionWaitCoordinator falls back cleanly to async polling on ENOENT, EMFILE, error events, and dropped events', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'fallback.json');
  const writer = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date('2026-12-15T01:00:00.000Z'),
  });

  const resolveSoon = (reqId, eventId) => {
    setTimeout(() => {
      writer.resolve(reqId, {
        choice_id: 'approve',
        choice_label: 'Approve',
        input_text: '',
        operator_id: 'ou_owner',
        resolved_at: '2026-12-15T02:00:00.000Z',
        event_id: eventId,
      });
    }, 25);
  };

  // Case 1: fs.watch throws EMFILE
  writer.register(makeRequest({ request_id: 'req_emfile' }), { message_id: 'om_1', chat_id: 'oc_1' });
  const emfileCoord = new DecisionWaitCoordinator({
    storePath,
    watchFn: () => {
      throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    },
    degradedPollMs: 15,
  });
  t.after(() => emfileCoord.close());
  resolveSoon('req_emfile', 'evt_emfile');
  const emfileRes = await waitForDecision({
    requestId: 'req_emfile',
    storePath,
    timeoutMs: 2000,
    pollIntervalMs: 15,
    coordinator: emfileCoord,
  });
  assert.equal(emfileRes.ok, true);
  assert.equal(emfileRes.status, 'resolved');
  assert.equal(emfileCoord.activeWatcherCount, 0);
  assert.equal(emfileCoord.activeTimerCount, 0);

  // Case 2: fs.watch emits async error event
  writer.register(makeRequest({ request_id: 'req_watch_err' }), { message_id: 'om_2', chat_id: 'oc_1' });
  const fakeWatchers = [];
  const errCoord = new DecisionWaitCoordinator({
    storePath,
    watchFn: () => {
      const w = Object.assign(new EventEmitter(), {
        closed: false,
        close() {
          this.closed = true;
        },
      });
      fakeWatchers.push(w);
      return w;
    },
    fallbackPollMs: 5000,
    degradedPollMs: 15,
  });
  t.after(() => errCoord.close());
  const errPromise = waitForDecision({
    requestId: 'req_watch_err',
    storePath,
    timeoutMs: 2000,
    pollIntervalMs: 15,
    coordinator: errCoord,
  });
  await new Promise((r) => setTimeout(r, 15));
  for (const w of fakeWatchers) {
    w.emit('error', Object.assign(new Error('EIO'), { code: 'EIO' }));
  }
  resolveSoon('req_watch_err', 'evt_watch_err');
  const errRes = await errPromise;
  assert.equal(errRes.ok, true);
  assert.equal(errRes.status, 'resolved');
  assert.equal(
    fakeWatchers.every((w) => w.closed),
    true,
  );
  assert.equal(errCoord.activeWatcherCount, 0);
  assert.equal(errCoord.activeTimerCount, 0);

  // Case 3: fs.watch drops all events silently
  writer.register(makeRequest({ request_id: 'req_dropped' }), { message_id: 'om_3', chat_id: 'oc_1' });
  const silentCoord = new DecisionWaitCoordinator({
    storePath,
    watchFn: () => ({
      on() {},
      close() {},
    }),
    fallbackPollMs: 25,
  });
  t.after(() => silentCoord.close());
  resolveSoon('req_dropped', 'evt_dropped');
  const droppedRes = await waitForDecision({
    requestId: 'req_dropped',
    storePath,
    timeoutMs: 2000,
    pollIntervalMs: 15,
    coordinator: silentCoord,
  });
  assert.equal(droppedRes.ok, true);
  assert.equal(droppedRes.status, 'resolved');
  assert.equal(silentCoord.activeWatcherCount, 0);
  assert.equal(silentCoord.activeTimerCount, 0);
});

test('DecisionWaitCoordinator releases all watchers and timers on AbortSignal cancellation and timeout', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'leaks.json');
  const writer = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date('2026-12-15T01:00:00.000Z'),
  });
  writer.register(makeRequest({ request_id: 'req_abort' }), { message_id: 'om_1', chat_id: 'oc_1' });
  writer.register(makeRequest({ request_id: 'req_to' }), { message_id: 'om_2', chat_id: 'oc_1' });

  const coordinator = new DecisionWaitCoordinator({ storePath });
  t.after(() => coordinator.close());

  // AbortSignal cancellation
  const ac = new AbortController();
  const abortPromise = waitForDecision({
    requestId: 'req_abort',
    storePath,
    timeoutMs: 10000,
    pollIntervalMs: 50,
    signal: ac.signal,
    coordinator,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(coordinator.activeWaiterCount, 1);
  assert.ok(coordinator.activeWatcherCount >= 1);
  ac.abort();
  const aborted = await abortPromise;
  assert.equal(aborted.ok, false);
  assert.equal(aborted.code, 'CANCELLED');
  assert.equal(coordinator.activeWaiterCount, 0);
  assert.equal(coordinator.activeWatcherCount, 0);
  assert.equal(coordinator.activeTimerCount, 0);

  // Timeout expiry
  const timed = await waitForDecision({
    requestId: 'req_to',
    storePath,
    timeoutMs: 40,
    pollIntervalMs: 20,
    coordinator,
  });
  assert.equal(timed.ok, true);
  assert.equal(timed.timed_out, true);
  assert.equal(timed.code, 'TIMEOUT');
  assert.equal(coordinator.activeWaiterCount, 0);
  assert.equal(coordinator.activeWatcherCount, 0);
  assert.equal(coordinator.activeTimerCount, 0);
});

test('100 concurrent waitForDecision callers stay responsive at poll_interval_ms=10 and leak zero handles', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'concurrent.json');
  const writer = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date('2026-12-15T01:00:00.000Z'),
  });
  const count = 100;
  for (let i = 0; i < count; i += 1) {
    writer.register(makeRequest({ request_id: `req_c_${i}` }), { message_id: `om_${i}`, chat_id: 'oc_1' });
  }

  const ac = new AbortController();
  const waiters = Array.from({ length: count }, (_, i) =>
    waitForDecision({
      requestId: `req_c_${i}`,
      storePath,
      timeoutMs: 5000,
      pollIntervalMs: 10,
      signal: ac.signal,
    }),
  );

  await new Promise((r) => setTimeout(r, 120));
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  await new Promise((r) => setTimeout(r, 300));
  histogram.disable();

  ac.abort();
  const results = await Promise.all(waiters);
  assert.equal(results.length, count);
  assert.equal(
    results.every((r) => r.code === 'CANCELLED'),
    true,
  );

  const p99Ms = histogram.percentile(99) / 1e6;
  assert.equal(p99Ms < 15, true, `expected p99 event-loop delay < 15ms, got ${p99Ms.toFixed(2)}ms`);

  const shared = getDecisionWaitCoordinator(storePath);
  assert.equal(shared.activeWaiterCount, 0);
  assert.equal(shared.activeWatcherCount, 0);
  assert.equal(shared.activeTimerCount, 0);
});
