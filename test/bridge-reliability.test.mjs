import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createIncomingHandler } from '../src/bridge.mjs';
import { runBridgeCli } from '../src/bridge-cli.mjs';
import { forwardWebhook } from '../src/adapters/webhook.mjs';
import { createInboundInbox } from '../src/inbound-inbox.mjs';
import { createLogger } from '../src/logger.mjs';
import { ERROR_WHITELIST_FIELDS } from '../src/error-redact.mjs';

const WEBHOOK_URL = 'https://agent.example.com/api/hooks/top-secret-token';
const BODY_SECRET = 'message-body-secret-sentinel';
const APP_SECRET = 'app-secret-value';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-reliability-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeInbox(t, { maxRetries = 5, now = () => 1_700_000_000_000, coalesceMs = 0 } = {}) {
  return createInboundInbox({
    dir: tempDir(t),
    now,
    maxRetries,
    coalesceMs,
    scrubber: (text) =>
      String(text)
        .split(APP_SECRET)
        .join('[REDACTED]')
        .split(WEBHOOK_URL)
        .join('[REDACTED]')
        .split(BODY_SECRET)
        .join('[REDACTED]'),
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
    targetLabel: 'Agent',
    envFile: null,
    inboundCoalesceMs: 0,
    inboundMaxRetries: 2,
    inboundAckTimeoutMs: 60_000,
    ...overrides,
  };
}

function captureLogger(secrets = [APP_SECRET, WEBHOOK_URL]) {
  const lines = [];
  const push = (line) => lines.push(line);
  const logger = createLogger({
    level: 'debug',
    now: () => '2026-01-01T00:00:00.000Z',
    secrets,
    sink: { debug: push, info: push, warn: push, error: push },
  });
  return { lines, logger };
}

function parseLogs(lines) {
  return lines.map((line) => {
    const match = /^\[[^\]]+\] \[(\w+)\] (.*)$/.exec(line);
    assert.ok(match, `unexpected log line: ${line}`);
    const level = match[1];
    let rest = match[2];
    let json = null;
    if (rest.endsWith('}')) {
      const index = rest.indexOf('{');
      if (index !== -1) {
        json = JSON.parse(rest.slice(index));
        rest = rest.slice(0, index).trimEnd();
      }
    }
    return { level, message: rest, json, raw: line };
  });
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
      content: JSON.stringify({ text: `hello ${BODY_SECRET}` }),
      mentions: [],
      ...messageOverrides,
    },
  };
}

function makeAxiosLikeError(message) {
  /** @type {any} */
  const error = new Error(message);
  error.name = 'AxiosError';
  /** @type {any} */ (error).code = 'ERR_BAD_RESPONSE';
  error.status = 502;
  error.stack = 'stack-secret-line';
  error.config = {
    headers: {
      Authorization: 'Bearer token-abc',
      Cookie: 'session=cookie-secret',
    },
  };
  error.request = { headers: { Authorization: 'Bearer token-abc' } };
  error.response = {
    status: 502,
    data: { code: 99991663, error: { code: 99991663 } },
    headers: { 'set-cookie': 'cookie-secret' },
  };
  return error;
}

function assertErrorSafe(fields, forbidden = []) {
  const error = fields.error;
  assert.ok(error && typeof error === 'object');
  assert.ok(Array.isArray(error) === false);
  for (const key of Object.keys(error)) {
    assert.ok(ERROR_WHITELIST_FIELDS.includes(key), `non-whitelisted error key ${key}`);
  }
  assert.equal(typeof error.name, 'string');
  assert.equal(typeof error.message, 'string');
  for (const value of [
    'Authorization: Basic',
    'Authorization: Bearer',
    'Basic dXNlcjpwYXNz',
    'Bearer token-abc',
    'dXNlcjpwYXNz',
    'cookie-secret',
    'stack-secret-line',
    'session=',
    ...forbidden,
  ]) {
    assert.equal(JSON.stringify(error).includes(value), false, `error leaked ${value}`);
  }
}

test('S1-T1/S1-T2: dispatch success emits structured inbound_dispatch log without body/secrets and keeps Idempotency-Key', async (t) => {
  const t0 = 1_700_000_000_000;
  const inbox = makeInbox(t, { now: () => t0 });
  const { lines, logger } = captureLogger();
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 202, text: async () => '' };
  };
  const handler = createIncomingHandler({
    config: makeConfig({ inboundMaxRetries: 2 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    nowMs: () => t0,
  });
  await handler(makeEvent({ message: { message_id: 'om_ok' } }));
  await handler.flush();

  const record = inbox.recordFor('om_ok');
  assert.equal(record.state, 'dispatched');
  assert.ok(record.batch_id);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers['Idempotency-Key'], `inbound:${record.batch_id}`);

  const logs = parseLogs(lines);
  const successes = logs.filter(
    (entry) => entry.json?.event === 'inbound_dispatch' && entry.json.outcome === 'succeeded',
  );
  assert.equal(successes.length, 1);
  const entry = successes[0];
  assert.equal(entry.level, 'info');
  assert.equal(entry.message, 'Inbound dispatch attempted');
  assert.deepEqual(entry.json, {
    event: 'inbound_dispatch',
    outcome: 'succeeded',
    chat_id: 'oc_1',
    batch_id: record.batch_id,
    attempt: 1,
    message_count: 1,
    message_ids: ['om_ok'],
    http_status: 202,
  });
  const allLogs = lines.join('\n');
  for (const forbidden of [BODY_SECRET, APP_SECRET, WEBHOOK_URL, 'token-abc', 'Authorization', 'cookie-secret']) {
    assert.equal(allLogs.includes(forbidden), false, `log leaked ${forbidden}`);
  }
});

test('S1-T1/S1-T2: retryable dispatch failure logs sanitized failed_retry error', async (t) => {
  const t0 = 1_700_000_000_000;
  const inbox = makeInbox(t, { now: () => t0, maxRetries: 5 });
  const { lines, logger } = captureLogger();
  const fetchImpl = async () => {
    throw makeAxiosLikeError(
      `POST ${WEBHOOK_URL} failed for ${APP_SECRET} with Authorization: Basic dXNlcjpwYXNz Bearer token-abc`,
    );
  };
  const handler = createIncomingHandler({
    config: makeConfig({ inboundMaxRetries: 5 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    nowMs: () => t0,
  });
  await handler(makeEvent({ message: { message_id: 'om_retry' } }));
  await handler.flush();

  const record = inbox.recordFor('om_retry');
  assert.equal(record.state, 'received');
  assert.equal(record.attempts, 1);
  assert.ok(record.batch_id);

  const logs = parseLogs(lines);
  const retries = logs.filter(
    (entry) => entry.json?.event === 'inbound_dispatch' && entry.json.outcome === 'failed_retry',
  );
  assert.equal(retries.length, 1);
  const entry = retries[0];
  assert.equal(entry.level, 'warn');
  assert.equal(entry.message, 'Inbound dispatch attempted');
  assert.deepEqual(Object.keys(entry.json), [
    'event',
    'outcome',
    'chat_id',
    'batch_id',
    'attempt',
    'message_count',
    'message_ids',
    'http_status',
    'error',
  ]);
  assert.equal(entry.json.event, 'inbound_dispatch');
  assert.equal(entry.json.outcome, 'failed_retry');
  assert.equal(entry.json.chat_id, 'oc_1');
  assert.equal(entry.json.batch_id, record.batch_id);
  assert.equal(entry.json.attempt, 1);
  assert.equal(entry.json.message_count, 1);
  assert.deepEqual(entry.json.message_ids, ['om_retry']);
  assert.equal(entry.json.http_status, null);
  assertErrorSafe(entry.json, [WEBHOOK_URL, APP_SECRET, BODY_SECRET, 'dXNlcjpwYXNz']);
  assert.equal(entry.json.error.name, 'WebhookError');
  assert.match(entry.json.error.message, /^Webhook request failed:/);
  assert.equal(
    logs.some((item) => item.json?.event === 'inbound_dead_letter'),
    false,
  );
  const allLogs = lines.join('\n');
  for (const forbidden of [
    BODY_SECRET,
    APP_SECRET,
    WEBHOOK_URL,
    'dXNlcjpwYXNz',
    'Authorization: Basic',
    'Authorization: Bearer',
    'Bearer token-abc',
    'cookie-secret',
    'stack-secret-line',
  ]) {
    assert.equal(allLogs.includes(forbidden), false, `log leaked ${forbidden}`);
  }
});

test('S1-T2: exhausted dispatch emits inbound_dead_letter reason dispatch_failed with sanitized error', async (t) => {
  const t0 = 1_700_000_000_000;
  const inbox = makeInbox(t, { now: () => t0, maxRetries: 0 });
  const { lines, logger } = captureLogger();
  const fetchImpl = async () => {
    throw makeAxiosLikeError(`${APP_SECRET} rejected ${WEBHOOK_URL}`);
  };
  const handler = createIncomingHandler({
    config: makeConfig({ inboundMaxRetries: 0 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    nowMs: () => t0,
  });
  await handler(makeEvent({ message: { message_id: 'om_dead' } }));
  await handler.flush();

  const record = inbox.recordFor('om_dead');
  assert.equal(record.state, 'dead_letter');
  assert.equal(record.attempts, 1);
  assert.ok(record.batch_id);

  const logs = parseLogs(lines);
  const dead = logs.filter((entry) => entry.json?.event === 'inbound_dead_letter');
  assert.equal(dead.length, 1);
  const entry = dead[0];
  assert.equal(entry.level, 'error');
  assert.equal(entry.message, 'Inbound message batch dead-lettered');
  assert.deepEqual(Object.keys(entry.json), [
    'event',
    'reason',
    'chat_id',
    'batch_id',
    'attempt',
    'message_count',
    'message_ids',
    'max_retries',
    'error',
  ]);
  assert.equal(entry.json.reason, 'dispatch_failed');
  assert.equal(entry.json.chat_id, 'oc_1');
  assert.equal(entry.json.batch_id, record.batch_id);
  assert.equal(entry.json.attempt, 1);
  assert.equal(entry.json.message_count, 1);
  assert.deepEqual(entry.json.message_ids, ['om_dead']);
  assert.equal(entry.json.max_retries, 0);
  assertErrorSafe(entry.json, [WEBHOOK_URL, APP_SECRET, BODY_SECRET]);
  assert.equal(
    logs.some((item) => item.json?.event === 'inbound_dispatch' && item.json.outcome === 'failed_retry'),
    false,
  );
  assert.equal(lines.join('\n').includes(BODY_SECRET), false);
});

test('S1-T2: ACK-timeout tick emits inbound_dead_letter reason ack_timeout with error null', async (t) => {
  const t0 = 1_700_000_000_000;
  let clock = t0;
  const inbox = makeInbox(t, { now: /** @type {any} */ (() => clock), maxRetries: 0 });
  const { lines, logger } = captureLogger();
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 202, text: async () => '' };
  };
  const handler = createIncomingHandler({
    config: makeConfig({ inboundMaxRetries: 0, inboundAckTimeoutMs: 10 }),
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
    nowMs: () => clock,
  });
  await handler(makeEvent({ message: { message_id: 'om_timeout' } }));
  await handler.flush();
  assert.equal(calls.length, 1);
  const dispatched = inbox.recordFor('om_timeout');
  assert.equal(dispatched.state, 'dispatched');
  assert.equal(typeof dispatched.batch_id, 'string');
  assert.ok(dispatched.batch_id.length > 0);

  clock = t0 + 11;
  handler.tick({ at: clock });
  await handler.flush();
  const dead = inbox.recordFor('om_timeout');
  assert.equal(dead.state, 'dead_letter');
  assert.equal(calls.length, 1, 'ack timeout does not re-dispatch exhausted records');

  const logs = parseLogs(lines);
  const entries = logs.filter(
    (entry) => entry.json?.event === 'inbound_dead_letter' && entry.json.reason === 'ack_timeout',
  );
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.level, 'error');
  assert.equal(entry.message, 'Inbound message batch dead-lettered');
  assert.deepEqual(entry.json, {
    event: 'inbound_dead_letter',
    reason: 'ack_timeout',
    chat_id: 'oc_1',
    batch_id: dispatched.batch_id,
    attempt: 1,
    message_count: 1,
    message_ids: ['om_timeout'],
    max_retries: 0,
    error: null,
  });
  assert.equal(lines.join('\n').includes(BODY_SECRET), false);
});

test('S1-T6: forwardWebhook keeps one Idempotency-Key across retries and logs sanitized errors only', async (t) => {
  const { lines, logger } = captureLogger([]);
  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push({ url, headers: options.headers, body: options.body });
    throw makeAxiosLikeError(
      `POST ${WEBHOOK_URL} failed: Authorization: Basic dXNlcjpwYXNz; app_secret=super-app-secret; Bearer token-abc`,
    );
  };
  await assert.rejects(
    () =>
      forwardWebhook({
        url: WEBHOOK_URL,
        payload: { event_type: 'im.message.receive_v1', text: BODY_SECRET },
        maxRetries: 2,
        retryDelayMs: 1,
        sleep: async () => {},
        idempotencyKey: 'inbound:batch_fixed',
        fetchImpl,
        logger,
      }),
    /Webhook request failed/,
  );
  assert.equal(seen.length, 3);
  for (const call of seen) {
    assert.equal(call.headers['Idempotency-Key'], 'inbound:batch_fixed');
    assert.equal(call.headers['Idempotency-Key'].includes('attempt'), false);
    assert.equal(call.headers['Idempotency-Key'].includes('retry'), false);
    assert.match(call.headers['user-agent'], /^agent-lark-ui\/\d+\.\d+\.\d+$/);
    assert.equal('x-attempt' in call.headers || 'X-Attempt' in call.headers, false);
  }
  const logs = parseLogs(lines);
  const warns = logs.filter((entry) => entry.message === 'Webhook request failed with a transient error; retrying');
  assert.equal(warns.length, 2);
  for (const entry of warns) {
    assert.equal(entry.level, 'warn');
    assert.deepEqual(Object.keys(entry.json), ['attempt', 'max_retries', 'delay_ms', 'elapsed_ms', 'error']);
    assertErrorSafe(entry.json, [WEBHOOK_URL, 'super-app-secret', 'dXNlcjpwYXNz', BODY_SECRET]);
  }
  const allLogs = lines.join('\n');
  for (const forbidden of [
    WEBHOOK_URL,
    'super-app-secret',
    'dXNlcjpwYXNz',
    'token-abc',
    'cookie-secret',
    'stack-secret-line',
    BODY_SECRET,
    'Authorization: Basic',
    'Authorization: Bearer',
  ]) {
    assert.equal(allLogs.includes(forbidden), false, `webhook log leaked ${forbidden}`);
  }
  assert.equal(/Bearer\s+(?!\[REDACTED\])/.test(allLogs), false, 'webhook log leaked Bearer credential');
});

test('S1-T1: bridge-cli startup, shutdown, unhandled rejection and uncaught exception errors are sanitized', async (t) => {
  const cwd = tempDir(t);
  const config = {
    appId: 'cli_bridge_app',
    appSecret: APP_SECRET,
    webhookUrl: WEBHOOK_URL,
    logLevel: 'debug',
  };
  const makeIo = (overrides = {}) => {
    const lines = [];
    const push = (line) => lines.push(line);
    const logger = createLogger({
      level: 'debug',
      now: () => '2026-01-01T00:00:00.000Z',
      secrets: [config.appSecret, config.webhookUrl, config.appId],
      sink: { debug: push, info: push, warn: push, error: push },
    });
    const handlers = {};
    const stdout = {
      write() {
        return true;
      },
    };
    const stderr = {
      write() {
        return true;
      },
    };
    return {
      lines,
      handlers,
      logger,
      io: {
        env: {},
        cwd,
        stdout,
        stderr,
        exit: () => {},
        schedule: () => ({ unref() {} }),
        signalTarget: {
          exitCode: 0,
          on(event, fn) {
            handlers[event] = fn;
          },
        },
        loadConfig: () => config,
        createLogger: () => logger,
        loadSdk: async () => ({}),
        ...overrides,
      },
    };
  };

  // Startup failure path.
  {
    const harness = makeIo({
      startBridge: async () => {
        throw makeAxiosLikeError(`startup failed ${WEBHOOK_URL} ${APP_SECRET}`);
      },
    });
    const code = await runBridgeCli(['--local-hitl'], harness.io);
    assert.equal(code, 1);
    const entry = parseLogs(harness.lines).find((item) => item.message === 'Feishu bridge failed to start');
    assert.ok(entry);
    assert.equal(entry.level, 'error');
    assertErrorSafe(entry.json, [WEBHOOK_URL, APP_SECRET]);
    assert.equal(harness.lines.join('\n').includes(APP_SECRET), false);
  }

  // Shutdown close failure, unhandled rejection and uncaught exception paths.
  {
    const harness = makeIo({
      startBridge: async () => ({
        wsClient: {
          close() {
            throw makeAxiosLikeError(`close failed ${WEBHOOK_URL} ${APP_SECRET}`);
          },
        },
      }),
    });
    const code = await runBridgeCli([], harness.io);
    assert.equal(code, 0);
    harness.handlers.SIGTERM();
    harness.handlers.unhandledRejection(makeAxiosLikeError(`rejection ${WEBHOOK_URL} ${APP_SECRET}`));
    harness.handlers.uncaughtException(makeAxiosLikeError(`uncaught ${WEBHOOK_URL} ${APP_SECRET}`));
    assert.equal(harness.io.signalTarget.exitCode, 1);
    const logs = parseLogs(harness.lines);
    for (const [message, level] of [
      ['Error while closing Feishu WebSocket', 'warn'],
      ['Unhandled rejection in Feishu bridge', 'error'],
      ['Uncaught exception in Feishu bridge', 'error'],
    ]) {
      const entry = logs.find((item) => item.message === message);
      assert.ok(entry, message);
      assert.equal(entry.level, level);
      assertErrorSafe(entry.json, [WEBHOOK_URL, APP_SECRET]);
    }
    const allLogs = harness.lines.join('\n');
    for (const forbidden of [
      WEBHOOK_URL,
      APP_SECRET,
      'token-abc',
      'cookie-secret',
      'stack-secret-line',
      'Authorization: Basic',
      'Authorization: Bearer',
      'Bearer ',
    ]) {
      assert.equal(allLogs.includes(forbidden), false, `bridge-cli log leaked ${forbidden}`);
    }
  }
});

test('V11-T3: dispatch passes the claim lease to post-2xx markDispatched and to lease-fenced releaseClaim on failure', async (t) => {
  const t0 = 1_700_000_000_000;
  // Success path: markDispatched receives leaseId + afterDelivery, no release.
  {
    const realInbox = makeInbox(t, { now: () => t0, maxRetries: 5 });
    const markCalls = [];
    let releaseCalls = 0;
    const inbox = {
      ...realInbox,
      markDispatched(ids, options) {
        markCalls.push({ ids: [...ids], options });
        return realInbox.markDispatched(ids, options);
      },
      releaseClaim(ids, options) {
        releaseCalls += 1;
        return realInbox.releaseClaim(ids, options);
      },
    };
    const handler = createIncomingHandler({
      config: makeConfig({ inboundMaxRetries: 5 }),
      logger: captureLogger().logger,
      fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
      inbox,
      sleep: async () => {},
      nowMs: () => t0,
    });
    await handler(makeEvent({ message: { message_id: 'om_lease_ok' } }));
    await handler.flush();
    assert.equal(markCalls.length, 1);
    assert.equal(markCalls[0].options.afterDelivery, true);
    assert.equal(typeof markCalls[0].options.leaseId, 'string');
    assert.ok(markCalls[0].options.leaseId.length >= 1);
    assert.equal(releaseCalls, 0);
    assert.equal(realInbox.recordFor('om_lease_ok').state, 'dispatched');
    assert.equal(realInbox.recordFor('om_lease_ok').lease_id, null);
  }

  // Failure path: releaseClaim is lease-fenced with the same claim lease.
  {
    const realInbox = makeInbox(t, { now: () => t0, maxRetries: 5 });
    const releaseCalls = [];
    const inbox = {
      ...realInbox,
      releaseClaim(ids, options) {
        releaseCalls.push({ ids: [...ids], options });
        return realInbox.releaseClaim(ids, options);
      },
    };
    const handler = createIncomingHandler({
      config: makeConfig({ inboundMaxRetries: 5 }),
      logger: captureLogger().logger,
      fetchImpl: async () => {
        throw makeAxiosLikeError(`POST ${WEBHOOK_URL} failed`);
      },
      inbox,
      sleep: async () => {},
      nowMs: () => t0,
    });
    await handler(makeEvent({ message: { message_id: 'om_lease_fail' } }));
    await handler.flush();
    assert.equal(releaseCalls.length, 1);
    assert.equal(typeof releaseCalls[0].options.leaseId, 'string');
    assert.ok(releaseCalls[0].options.leaseId.length >= 1);
    assert.deepEqual(releaseCalls[0].ids, ['om_lease_fail']);
    const record = realInbox.recordFor('om_lease_fail');
    assert.equal(record.state, 'received');
    assert.equal(record.lease_id, null);
  }
});
