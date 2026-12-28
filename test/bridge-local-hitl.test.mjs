import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ConfigError, describeConfig, loadConfig } from '../src/config.mjs';
import { createCardActionHandler } from '../src/hitl-callback.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';
import { runBridgeCli } from '../src/bridge-cli.mjs';
import { runAgentLarkUi } from '../src/cli.mjs';
import { createIncomingHandler, runInboundSweep, startBridge } from '../src/bridge.mjs';
import { createInboundInbox } from '../src/inbound-inbox.mjs';

const BASE_ENV = `LARK_APP_ID=cli_test_app
LARK_APP_SECRET=super-secret-value
`;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-local-hitl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeEnv(dir, contents) {
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, contents, 'utf8');
  return file;
}

function captureLogger() {
  const lines = [];
  const push = (level) => (message, meta) => {
    lines.push({
      level,
      message,
      ...(meta && typeof meta === 'object' ? { meta } : {}),
    });
  };
  const logger = {
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
  };
  return { lines, logger, output: () => JSON.stringify(lines) };
}

// ── S2-T4: config localHitl + bridge CLI --local-hitl ──────────────────────

test('AGENT_HITL_LOCAL_ONLY parses the documented boolean vocabulary', (t) => {
  const dir = tempDir(t);
  for (const [raw, expected] of /** @type {any[]} */ ([
    ['true', true],
    ['TRUE', true],
    ['1', true],
    ['yes', true],
    ['on', true],
    [' false ', false],
    ['0', false],
    ['no', false],
    ['off', false],
    ['', false],
  ])) {
    const envFile = writeEnv(
      dir,
      `${BASE_ENV}AGENT_WEBHOOK_URL=https://agent.example.com/hook\nAGENT_HITL_LOCAL_ONLY=${raw}\n`,
    );
    const config = loadConfig({ env: {}, envFile });
    assert.equal(config.localHitl, expected, raw);
    assert.equal(describeConfig(config).local_hitl, expected, raw);
  }

  const invalid = writeEnv(
    dir,
    `${BASE_ENV}AGENT_WEBHOOK_URL=https://agent.example.com/hook\nAGENT_HITL_LOCAL_ONLY=maybe\n`,
  );
  assert.throws(
    () => loadConfig({ env: {}, envFile: invalid }),
    (error) =>
      error instanceof ConfigError && error.message === 'AGENT_HITL_LOCAL_ONLY must be a boolean (true/false).',
  );

  const defaultConfig = loadConfig({
    env: {
      LARK_APP_ID: 'cli_test_app',
      LARK_APP_SECRET: 'super-secret-value',
      AGENT_WEBHOOK_URL: 'https://agent.example.com/hook',
    },
  });
  assert.equal(defaultConfig.localHitl, false);
  assert.equal(describeConfig(defaultConfig).local_hitl, false);
});

test('localHitl allows a missing webhook while non-local mode fails closed with a hint', (t) => {
  const dir = tempDir(t);
  const missingWebhook = writeEnv(dir, BASE_ENV);

  const fromOption = loadConfig({
    env: {},
    envFile: missingWebhook,
    localHitl: true,
  });
  assert.equal(fromOption.localHitl, true);
  assert.equal(fromOption.webhookUrl, '');
  assert.equal(fromOption.webhookDisplay, '');
  const summary = describeConfig(fromOption);
  assert.equal(summary.local_hitl, true);
  assert.equal(summary.webhook, '(not configured)');
  assert.equal(JSON.stringify(summary).includes('super-secret-value'), false);

  const fromEnv = loadConfig({
    env: { AGENT_HITL_LOCAL_ONLY: 'yes' },
    envFile: missingWebhook,
  });
  assert.equal(fromEnv.localHitl, true);
  assert.equal(fromEnv.webhookUrl, '');

  assert.throws(
    () => loadConfig({ env: {}, envFile: missingWebhook }),
    (error) =>
      error instanceof ConfigError &&
      /AGENT_WEBHOOK_URL/.test(error.message) &&
      error.message.includes('--local-hitl') &&
      error.message.includes('AGENT_HITL_LOCAL_ONLY=1'),
  );
  assert.throws(
    () =>
      loadConfig({
        env: { AGENT_HITL_LOCAL_ONLY: 'false' },
        envFile: missingWebhook,
      }),
    (error) => error instanceof ConfigError && /AGENT_WEBHOOK_URL/.test(error.message),
  );
});

test('localHitl keeps a valid webhook URL parsed and ignores invalid values', (t) => {
  const dir = tempDir(t);
  const valid = writeEnv(dir, `${BASE_ENV}AGENT_WEBHOOK_URL=https://agent.example.com/api/hooks/lark/token\n`);
  const config = loadConfig({ env: {}, envFile: valid, localHitl: true });
  assert.equal(config.localHitl, true);
  assert.equal(config.webhookUrl, 'https://agent.example.com/api/hooks/lark/token');
  assert.equal(config.webhookDisplay, 'https://agent.example.com/...');

  const invalid = writeEnv(dir, `${BASE_ENV}AGENT_WEBHOOK_URL=not-a-url-token\n`);
  const ignored = loadConfig({ env: {}, envFile: invalid, localHitl: true });
  assert.equal(ignored.webhookUrl, '');
  assert.equal(ignored.webhookDisplay, '');
});

function bridgeHarness(overrides = {}) {
  const stdout = {
    text: '',
    write(chunk) {
      this.text += chunk;
    },
  };
  const stderr = {
    text: '',
    write(chunk) {
      this.text += chunk;
    },
  };
  const calls = { loadConfig: [], startBridge: [], exit: [] };
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const io = {
    stdout,
    stderr,
    env: { TEST_ENV: '1' },
    cwd: '/tmp/fake-bridge-cwd',
    signalTarget: { on() {} },
    exit: (code) => calls.exit.push(code),
    setTimeout: () => ({ unref() {} }),
    loadConfig: (options) => {
      calls.loadConfig.push(options);
      return {
        logLevel: 'info',
        appSecret: 'secret-sentinel',
        webhookUrl: 'https://agent.example.com/hook/token',
      };
    },
    createLogger: () => logger,
    loadSdk: async () => ({ fake: true }),
    startBridge: async (options) => {
      calls.startBridge.push(options);
      return {
        wsClient: {
          close() {},
          getConnectionStatus: () => ({ state: 'connected' }),
        },
      };
    },
    ...overrides,
  };
  return { io, stdout, stderr, calls };
}

test('runBridgeCli --local-hitl forwards localHitl and envFile to loadConfig', async () => {
  const h = bridgeHarness();
  const code = await runBridgeCli(['--local-hitl', '--env-file', '/tmp/local.env'], h.io);
  assert.equal(code, 0);
  assert.equal(h.stderr.text, '');
  assert.equal(h.calls.loadConfig.length, 1);
  assert.equal(h.calls.loadConfig[0].localHitl, true);
  assert.equal(h.calls.loadConfig[0].envFile, '/tmp/local.env');
  assert.equal(h.calls.loadConfig[0].requireWebhook, true);
  assert.equal(h.calls.startBridge.length, 1);

  const noFlag = bridgeHarness();
  assert.equal(await runBridgeCli([], noFlag.io), 0);
  assert.equal(noFlag.calls.loadConfig[0].localHitl, false);

  const help = bridgeHarness();
  assert.equal(await runBridgeCli(['--help'], help.io), 0);
  assert.match(help.stdout.text, /--local-hitl/);
  assert.match(help.stdout.text, /--env-file/);

  const unknown = bridgeHarness();
  assert.equal(await runBridgeCli(['--not-a-flag'], unknown.io), 2);
  assert.equal(unknown.calls.loadConfig.length, 0);
});

test('agent-lark-ui bridge --local-hitl forwards through the unified dispatcher', async () => {
  const h = bridgeHarness();
  const code = await runAgentLarkUi(['bridge', '--local-hitl'], h.io);
  assert.equal(code, 0);
  assert.equal(h.calls.loadConfig.length, 1);
  assert.equal(h.calls.loadConfig[0].localHitl, true);
});

// ── S2-T5: local-hitl callback commit path ─────────────────────────────────

function seedStore(t, requestOverrides = {}) {
  const store = new HitlRequestStore({
    filePath: path.join(tempDir(t), 'requests.json'),
    now: () => new Date('2026-12-15T14:30:00.000Z'),
  });
  const request = normalizeDecisionRequest({
    request_id: 'req_choice_1',
    source_bot: 'reporter',
    kind: 'single_choice',
    title: '选择发布方案',
    summary: '请选择本周发布方案。',
    item_id: 17,
    goal_id: 'goal_feed',
    options: [
      { id: 'plan_a', label: '方案 A', style: 'primary' },
      { id: 'plan_b', label: '方案 B', style: 'default', payload: { variant: 'b' } },
    ],
    ...requestOverrides,
  });
  store.register(request, { message_id: 'om_card_1', chat_id: 'oc_chat_1' });
  return { store, request };
}

function cardActionEvent({
  requestId = 'req_choice_1',
  choiceId = 'plan_b',
  eventId = 'evt_card_action_1',
  operator = 'ou_owner',
  valueOverrides = {},
  messageId = 'om_card_1',
  chatId = 'oc_chat_1',
  formValue = undefined,
} = {}) {
  const value = {
    protocol: 'agent_hitl_v1',
    request_id: requestId,
    source_bot: 'reporter',
    ...(choiceId ? { choice_id: choiceId } : {}),
    ...valueOverrides,
  };
  return {
    schema: '2.0',
    header: {
      event_id: eventId,
      event_type: 'card.action.trigger',
      create_time: '1765809000000',
    },
    event: {
      operator: { open_id: operator },
      token: 'card-callback-token',
      action: {
        tag: 'button',
        value,
        ...(formValue ? { form_value: formValue } : {}),
      },
      context: {
        open_message_id: messageId,
        open_chat_id: chatId,
      },
    },
  };
}

function makeDedupe() {
  const keys = new Set();
  return {
    checkAndAddMany(nextKeys) {
      const present = nextKeys.filter(Boolean);
      if (present.some((key) => keys.has(key))) return false;
      for (const key of present) keys.add(key);
      return true;
    },
  };
}

function setupCallback(
  t,
  {
    configOverrides = {},
    requestOverrides = {},
    localHitl = undefined,
    forwardImpl = undefined,
    patchImpl = undefined,
    store: providedStore = undefined,
    now = () => '2026-12-15T14:32:05.000Z',
  } = {},
) {
  const seeded = providedStore ? { store: providedStore, request: null } : seedStore(t, requestOverrides);
  const { store, request } = seeded;
  const { lines, logger, output } = captureLogger();
  const forwarded = [];
  const patched = [];
  const outboxCalls = [];
  const auditEvents = [];
  const forwardToWebhook =
    forwardImpl ??
    (async (payload, context) => {
      forwarded.push({ payload, context });
      return { ok: true };
    });
  const handler = createCardActionHandler({
    config: {
      allowedSenderOpenIds: ['ou_owner'],
      allowedOpenIds: ['ou_owner'],
      ...configOverrides,
    },
    dedupe: makeDedupe(),
    hitlStore: store,
    forwardToWebhook,
    patchCard:
      patchImpl ??
      (async (args) => {
        patched.push(args);
      }),
    logger,
    now,
    outboxStore: {
      enqueueUnique: (...args) => {
        outboxCalls.push(args);
        return { id: outboxCalls.length };
      },
    },
    auditLog: {
      record: (event) => {
        auditEvents.push(event);
        return event;
      },
    },
    ...(localHitl !== undefined ? { localHitl } : {}),
  });
  return {
    handler,
    store,
    request,
    lines,
    logger,
    output,
    forwarded,
    patched,
    outboxCalls,
    auditEvents,
  };
}

test('local-hitl accepted click commits resolved locally with zero webhook/outbox calls', async (t) => {
  const h = setupCallback(t, {
    localHitl: true,
    forwardImpl: async () => {
      throw new Error('webhook must not be called in local-hitl mode');
    },
  });
  const response = await h.handler(cardActionEvent());
  assert.equal(response.toast.type, 'info');
  assert.match(response.toast.content, /已收到选择/);
  await h.handler.waitForIdle();

  assert.equal(h.forwarded.length, 0);
  assert.equal(h.outboxCalls.length, 0);
  const record = h.store.get('req_choice_1');
  assert.equal(record.status, 'resolved');
  assert.equal(record.resolution.choice_id, 'plan_b');
  assert.equal(record.resolution.choice_label, '方案 B');
  assert.equal(record.resolution.operator_id, 'ou_owner');
  assert.equal(record.resolution.event_id, 'evt_card_action_1');
  assert.equal(record.processing, null);

  assert.equal(h.patched.length, 1);
  assert.equal(h.patched[0].messageId, 'om_card_1');
  assert.equal(h.patched[0].card.schema, '2.0');
  assert.match(JSON.stringify(h.patched[0].card), /已决策/);
  assert.match(JSON.stringify(h.patched[0].card), /方案 B/);

  assert.equal(h.auditEvents.length, 1);
  assert.equal(h.auditEvents[0].event, 'decision_resolved');
  assert.equal(h.auditEvents[0].outcome, 'resolved');
  assert.equal(h.auditEvents[0].request_id, 'req_choice_1');
  assert.equal(h.auditEvents[0].choice_id, 'plan_b');
  assert.equal(h.auditEvents[0].actor_open_id, 'ou_owner');

  const output = h.output();
  assert.match(output, /Resolved agent_hitl_v1 decision locally \(local-hitl\)/);
  assert.match(output, /"message_id":"om_card_1"/);
  assert.match(output, /"chat_id":"oc_chat_1"/);
});

test('config.localHitl enables local commit even when explicit localHitl param is omitted', async (t) => {
  const h = setupCallback(t, {
    configOverrides: { localHitl: true },
    forwardImpl: async () => {
      throw new Error('webhook must not be called');
    },
  });
  await h.handler(cardActionEvent());
  await h.handler.waitForIdle();
  assert.equal(h.store.get('req_choice_1').status, 'resolved');
  assert.equal(h.forwarded.length, 0);
  assert.equal(h.patched.length, 1);
});

test('local-hitl preserves operator allowlist and card approver gates', async (t) => {
  const nonAllowlisted = setupCallback(t, { localHitl: true });
  const first = await nonAllowlisted.handler(cardActionEvent({ operator: 'ou_other' }));
  await nonAllowlisted.handler.waitForIdle();
  assert.equal(first.toast.type, 'warning');
  assert.equal(first.toast.content, '无权限操作此决策卡片');
  assert.equal(nonAllowlisted.store.get('req_choice_1').status, 'pending');
  assert.equal(nonAllowlisted.patched.length, 0);
  assert.equal(nonAllowlisted.forwarded.length, 0);

  const approverMismatch = setupCallback(t, {
    localHitl: true,
    requestOverrides: { allowed_approvers: ['ou_designated'] },
  });
  const second = await approverMismatch.handler(cardActionEvent());
  await approverMismatch.handler.waitForIdle();
  assert.equal(second.toast.type, 'warning');
  assert.equal(second.toast.content, '仅指定审批人可操作此决策');
  assert.equal(approverMismatch.store.get('req_choice_1').status, 'pending');
  assert.equal(approverMismatch.patched.length, 0);
  assert.equal(approverMismatch.forwarded.length, 0);
  assert.equal(
    approverMismatch.auditEvents.some((event) => event.event === 'unauthorized_attempt'),
    true,
  );
});

test('local-hitl preserves protocol, revision, expiry, terminal and processing gates', async (t) => {
  const badProtocol = setupCallback(t, { localHitl: true });
  const proto = await badProtocol.handler(cardActionEvent({ valueOverrides: { protocol: 'unknown_protocol' } }));
  await badProtocol.handler.waitForIdle();
  assert.equal(proto.toast.type, 'error');
  assert.equal(proto.toast.content, '无法识别的决策协议');
  assert.equal(badProtocol.store.get('req_choice_1').status, 'pending');
  assert.equal(badProtocol.patched.length, 0);

  const staleRevision = setupCallback(t, {
    localHitl: true,
    requestOverrides: { subject_revision: 'rev_2' },
  });
  const stale = await staleRevision.handler(cardActionEvent({ valueOverrides: { subject_revision: 'rev_1' } }));
  await staleRevision.handler.waitForIdle();
  assert.equal(stale.toast.type, 'warning');
  assert.equal(stale.toast.content, '该决策已失效（对象版本已更新）');
  assert.match(JSON.stringify(stale.card), /对象版本已更新/);
  assert.equal(staleRevision.store.get('req_choice_1').status, 'pending');
  assert.equal(staleRevision.patched.length, 0);

  const expired = setupCallback(t, {
    localHitl: true,
    requestOverrides: { expires_at: '2026-12-15T14:31:00.000Z' },
  });
  const expiredResponse = await expired.handler(cardActionEvent());
  await expired.handler.waitForIdle();
  assert.equal(expiredResponse.toast.type, 'warning');
  assert.equal(expiredResponse.toast.content, '该决策已处理或已失效');
  assert.equal(expired.store.get('req_choice_1').status, 'expired');
  assert.equal(expired.store.get('req_choice_1').resolution, null);
  assert.equal(expired.patched.length, 0);
  assert.equal(expired.forwarded.length, 0);

  const terminalSeeded = seedStore(t);
  terminalSeeded.store.resolve('req_choice_1', {
    choice_id: 'plan_a',
    choice_label: '方案 A',
    input_text: '',
    operator_id: 'ou_owner',
    resolved_at: '2026-12-15T14:31:00.000Z',
    event_id: 'evt_prior',
  });
  const terminal = setupCallback(t, {
    localHitl: true,
    store: terminalSeeded.store,
  });
  const terminalResponse = await terminal.handler(cardActionEvent());
  await terminal.handler.waitForIdle();
  assert.equal(terminalResponse.toast.type, 'warning');
  assert.equal(terminalResponse.toast.content, '该决策已处理');
  assert.equal(terminal.store.get('req_choice_1').resolution.choice_id, 'plan_a');
  assert.equal(terminal.patched.length, 0);
  assert.equal(terminal.forwarded.length, 0);

  const processingSeed = seedStore(t);
  processingSeed.store.beginProcessing(
    'req_choice_1',
    {
      operator_id: 'ou_owner',
      event_id: 'evt_other',
      choice_id: 'plan_a',
      choice_label: '方案 A',
      input_text: '',
      started_at: '2026-12-15T14:32:00.000Z',
    },
    new Date('2026-12-15T14:32:00.000Z'),
  );
  const processing = setupCallback(t, {
    localHitl: true,
    store: processingSeed.store,
  });
  const processingResponse = await processing.handler(cardActionEvent({ eventId: 'evt_second' }));
  await processing.handler.waitForIdle();
  assert.equal(processingResponse.toast.type, 'info');
  assert.match(processingResponse.toast.content, /正在处理中/);
  assert.equal(processing.store.get('req_choice_1').status, 'processing');
  assert.equal(processing.patched.length, 0);
  assert.equal(processing.forwarded.length, 0);
});

test('local-hitl duplicate click never double-commits or double-patches', async (t) => {
  const h = setupCallback(t, { localHitl: true });
  const event = cardActionEvent();
  const first = await h.handler(event);
  await h.handler.waitForIdle();
  const second = await h.handler(event);
  await h.handler.waitForIdle();
  assert.equal(first.toast.type, 'info');
  assert.equal(second.toast.type, 'warning');
  assert.equal(second.toast.content, '该决策已处理');
  assert.equal(h.store.get('req_choice_1').status, 'resolved');
  assert.equal(h.patched.length, 1);
  assert.equal(h.forwarded.length, 0);
});

test('local-hitl refused commit patches the terminal card matching the store state', async (t) => {
  const seeded = seedStore(t);
  const store = seeded.store;
  const originalCommit = store.commitResolved.bind(store);
  store.commitResolved = (...args) => {
    const leaseExpiresAt = store.get('req_choice_1').processing.lease_expires_at;
    store.markExpired('req_choice_1', 'expired by race', new Date(Date.parse(leaseExpiresAt) + 1_000));
    return originalCommit(...args);
  };
  const h = setupCallback(t, { localHitl: true, store });
  await h.handler(cardActionEvent());
  await h.handler.waitForIdle();
  assert.equal(h.store.get('req_choice_1').status, 'expired');
  assert.equal(h.store.get('req_choice_1').resolution, null);
  assert.equal(h.forwarded.length, 0);
  assert.equal(h.outboxCalls.length, 0);
  assert.equal(h.patched.length, 1);
  assert.match(JSON.stringify(h.patched[0].card), /已失效/);
  assert.match(h.output(), /Card action local commit was refused/);
});

test('local-hitl store error rolls back to pending, patches retry notice and sanitizes logs', async (t) => {
  const seeded = seedStore(t);
  const store = seeded.store;
  store.commitResolved = () => {
    throw new Error('disk failure at https://secret.example/hook?token=abc123');
  };
  const h = setupCallback(t, { localHitl: true, store });
  await h.handler(cardActionEvent());
  await h.handler.waitForIdle();

  const record = h.store.get('req_choice_1');
  assert.equal(record.status, 'pending');
  assert.equal(record.last_error, 'local commit failed');
  assert.equal(record.resolution, null);
  assert.equal(record.processing, null);
  assert.equal(h.forwarded.length, 0);
  assert.equal(h.outboxCalls.length, 0);
  assert.equal(h.patched.length, 1);
  assert.match(JSON.stringify(h.patched[0].card), /重试/);
  assert.equal(h.auditEvents.length, 0);
  const output = h.output();
  assert.match(output, /Failed to commit local card action resolution/);
  assert.match(output, /\[REDACTED\]/);
  assert.equal(output.includes('abc123'), false);
  assert.equal(output.includes('secret.example'), false);
});

test('local-hitl store error with refused rollback never claims resolved or patches retry', async (t) => {
  const seeded = seedStore(t);
  const store = seeded.store;
  store.commitResolved = () => {
    const leaseExpiresAt = store.get('req_choice_1').processing.lease_expires_at;
    store.markExpired('req_choice_1', 'expired before failing commit', new Date(Date.parse(leaseExpiresAt) + 1_000));
    throw new Error('commit failed after terminal transition');
  };
  const h = setupCallback(t, { localHitl: true, store });
  await h.handler(cardActionEvent());
  await h.handler.waitForIdle();
  assert.equal(h.store.get('req_choice_1').status, 'expired');
  assert.equal(h.store.get('req_choice_1').resolution, null);
  assert.equal(h.patched.length, 0);
  assert.equal(h.forwarded.length, 0);
  assert.match(h.output(), /Failed to commit local card action resolution/);
});

test('webhook mode (localHitl false or omitted) keeps forward-then-commit behavior', async (t) => {
  for (const localHitl of [undefined, false]) {
    const h = setupCallback(t, {
      ...(localHitl !== undefined ? { localHitl } : {}),
      configOverrides: { localHitl: false },
    });
    const response = await h.handler(cardActionEvent());
    assert.equal(response.toast.type, 'info');
    await h.handler.waitForIdle();
    assert.equal(h.forwarded.length, 1);
    assert.equal(h.forwarded[0].payload.request_id, 'req_choice_1');
    assert.equal(h.forwarded[0].payload.choice_id, 'plan_b');
    assert.equal(h.store.get('req_choice_1').status, 'resolved');
    assert.equal(h.outboxCalls.length, 0);
    assert.equal(h.patched.length, 1);
    assert.match(h.output(), /Resolved agent_hitl_v1 decision"/);
  }
});

// ── S2-T6: bridge wiring — local-hitl inbound guard, timers, logs ──────────

function snapshotTree(root) {
  const map = new Map();
  if (!fs.existsSync(root)) return map;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) map.set(path.relative(root, full), fs.readFileSync(full));
    }
  };
  walk(root);
  return map;
}

function assertTreeEqual(expected, actual) {
  assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].sort());
  for (const [key, buffer] of expected) {
    assert.equal(Buffer.compare(buffer, actual.get(key)), 0, `changed: ${key}`);
  }
}

function seedDurableInbox(t) {
  const dir = tempDir(t);
  const inbox = createInboundInbox({
    dir,
    now: () => 1_700_000_000_000,
    scrubber: (text) => text,
    maxRetries: 0,
    ackTimeoutMs: 60_000,
    coalesceMs: 0,
    retentionMs: 86_400_000,
  });
  inbox.enqueue({
    message_id: 'om_seed_pending',
    chat_id: 'oc_chat',
    chat_type: 'p2p',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'pending seed',
    root_id: '',
    parent_id: '',
  });
  inbox.enqueue({
    message_id: 'om_seed_inflight',
    chat_id: 'oc_chat_2',
    chat_type: 'p2p',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'inflight seed',
    root_id: '',
    parent_id: '',
  });
  inbox.claimEnrichment('om_seed_inflight', { at: 1_700_000_000_050 });
  inbox.completeEnrichment('om_seed_inflight', {
    text: 'inflight seed',
    attachments: [],
    at: 1_700_000_000_100,
  });
  const claimed = inbox.claimBatch('oc_chat_2', { at: 1_700_000_000_200 });
  assert.equal(claimed.length, 1);
  inbox.enqueue({
    message_id: 'om_seed_dead',
    chat_id: 'oc_chat_3',
    chat_type: 'p2p',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'dead seed',
    root_id: '',
    parent_id: '',
  });
  inbox.claimEnrichment('om_seed_dead', { at: 1_700_000_000_050 });
  inbox.completeEnrichment('om_seed_dead', {
    text: 'dead seed',
    attachments: [],
    at: 1_700_000_000_100,
  });
  inbox.claimBatch('oc_chat_3', { at: 1_700_000_000_200 });
  inbox.markDeadLetter(['om_seed_dead'], { at: 1_700_000_000_300, error: 'boom' });
  inbox.sweepCursor('oc_chat', { at: 1_700_000_000_400, chatType: 'p2p' });
  return { dir, inbox };
}

function bridgeConfig(overrides = {}) {
  return {
    appId: 'cli_test_app',
    appSecret: 'bridge-secret-sentinel',
    feishuDomain: 'feishu',
    localHitl: false,
    webhookUrl: 'https://agent.example.com/hook/token',
    webhookDisplay: 'https://agent.example.com/...',
    webhookFormat: 'generic',
    webhookTimeoutMs: 15_000,
    webhookMaxRetries: 2,
    allowedOpenIds: ['ou_user'],
    allowedSenderOpenIds: ['ou_user'],
    allowedChatIds: ['oc_chat'],
    groupRequireMention: true,
    ackEmoji: '',
    logLevel: 'debug',
    inboundCoalesceMs: 0,
    inboundAckTimeoutMs: 60_000,
    inboundSweepMs: 60_000,
    inboundSweepBootstrapMs: 86_400_000,
    inboundSweepMaxPages: 20,
    inboundMaxRetries: 1,
    inboundRetentionMs: 86_400_000,
    inboundInboxDir: null,
    hitlStorePath: null,
    outboxPath: null,
    auditPath: null,
    ...overrides,
  };
}

function inboundEvent({
  messageId = 'om_event_1',
  chatId = 'oc_chat',
  chatType = 'p2p',
  senderOpenId = 'ou_user',
  text = 'hello bridge',
} = {}) {
  return {
    event_id: `evt_${messageId}`,
    sender: { sender_type: 'user', sender_id: { open_id: senderOpenId } },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: chatType,
      message_type: 'text',
      content: JSON.stringify({ text }),
      root_id: '',
      parent_id: '',
      mentions: [],
    },
  };
}

function makeFakeBridgeSdk() {
  const instances = { clients: [], ws: null, dispatcher: null, listCalls: [], patches: [] };
  class FakeClient {
    constructor(options) {
      this.options = options;
      instances.clients.push(this);
      this.im = {
        message: {
          list: async (args) => {
            instances.listCalls.push(args);
            return { data: { has_more: false, items: [] } };
          },
          patch: async (args) => {
            instances.patches.push(args);
            return { code: 0 };
          },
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
    constructor(options) {
      this.options = options;
      instances.dispatcher = this;
    }
    register(handlers) {
      this.handlers = handlers;
      return this;
    }
  }
  class FakeWSClient {
    constructor(options) {
      this.options = options;
      instances.ws = this;
    }
    async start({ eventDispatcher }) {
      this.dispatcher = eventDispatcher;
      this.started = true;
    }
    close() {
      this.closed = true;
    }
  }
  const sdk = {
    Client: FakeClient,
    EventDispatcher: FakeEventDispatcher,
    WSClient: FakeWSClient,
    Domain: { Feishu: 0, Lark: 1 },
    LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 },
  };
  return { sdk, instances };
}

function installTimerSpy(t) {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const intervals = [];
  globalThis.setInterval = /** @type {any} */ (
    (fn, ms) => {
      const handle = { fn, ms, unref() {}, cleared: false };
      intervals.push(handle);
      return handle;
    }
  );
  globalThis.clearInterval = (handle) => {
    if (handle && typeof handle === 'object') /** @type {any} */ (handle).cleared = true;
  };
  t.after(() => {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  });
  return intervals;
}

function bridgeDecisionRequest(requestId) {
  return normalizeDecisionRequest({
    request_id: requestId,
    source_bot: 'reporter',
    kind: 'single_choice',
    title: '选择发布方案',
    summary: '请选择本周发布方案。',
    item_id: 17,
    goal_id: 'goal_feed',
    options: [
      { id: 'plan_a', label: '方案 A', style: 'primary' },
      { id: 'plan_b', label: '方案 B', style: 'default' },
    ],
  });
}

test('local-hitl without webhook skips inbound forwarding after gates and leaves durable inbox byte-untouched', async (t) => {
  const seeded = seedDurableInbox(t);
  const before = snapshotTree(seeded.dir);
  assert.ok(before.size > 0, 'expected seeded durable inbox files');

  const fetchCalls = [];
  const fetchImpl = async (...args) => {
    fetchCalls.push(args);
    return { ok: true, status: 200, text: async () => '' };
  };
  const { lines, logger, output } = captureLogger();
  const config = bridgeConfig({
    localHitl: true,
    webhookUrl: '',
    webhookDisplay: '',
    allowedChatIds: [],
  });
  const inbox = createInboundInbox({
    dir: seeded.dir,
    now: () => 1_700_000_010_000,
    scrubber: (text) => text,
    maxRetries: 0,
    ackTimeoutMs: 60_000,
    coalesceMs: 0,
    retentionMs: 86_400_000,
  });
  const handler = createIncomingHandler({
    config,
    logger,
    fetchImpl,
    inbox,
    sleep: async () => {},
  });

  const result = await handler(inboundEvent({ messageId: 'om_skipped_1' }));
  await handler.flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(result.status, 'skipped_inbound_disabled');
  assert.equal(fetchCalls.length, 0);

  const skipWarnings = lines.filter(
    (line) =>
      line.level === 'warn' &&
      line.message === 'Inbound message forwarding skipped: AGENT_WEBHOOK_URL is not configured in local-hitl mode',
  );
  assert.equal(skipWarnings.length, 1);
  assert.equal(skipWarnings[0].meta.local_hitl, true);
  assert.equal(output().includes('bridge-secret-sentinel'), false);
  assert.equal(output().includes('om_seed_inflight'), false);

  // tick/flush remain no-ops: no claim, no retry, no release, no dead-letter.
  assert.deepEqual(handler.tick({ at: 1_700_000_020_000 }), []);
  await handler.flush();
  assert.equal(fetchCalls.length, 0);
  assertTreeEqual(before, snapshotTree(seeded.dir));

  // Existing access gates still run before the inbound-disable skip.
  const warningsBeforeGates = lines.length;
  const rejected = await handler(inboundEvent({ messageId: 'om_skipped_2', senderOpenId: 'ou_intruder' }));
  assert.equal(rejected.status, 'rejected_not_allowlisted');
  const noMention = await handler(inboundEvent({ messageId: 'om_skipped_3', chatType: 'group' }));
  assert.equal(noMention.status, 'ignored_no_mention');
  const gateLines = lines.slice(warningsBeforeGates);
  assert.equal(
    gateLines.some((line) => line.message.includes('Inbound message forwarding skipped')),
    false,
  );

  await handler.flush();
  assert.equal(fetchCalls.length, 0);
  assertTreeEqual(before, snapshotTree(seeded.dir));
});

test('runInboundSweep returns early without list/cursor writes when inbound is disabled', async (t) => {
  const seeded = seedDurableInbox(t);
  const before = snapshotTree(seeded.dir);
  let listCalls = 0;
  let handlerCalls = 0;
  const client = {
    im: {
      message: {
        list: async () => {
          listCalls += 1;
          return { data: { has_more: false, items: [] } };
        },
      },
    },
  };
  const inbox = createInboundInbox({
    dir: seeded.dir,
    now: () => 1_700_000_010_000,
    scrubber: (text) => text,
  });
  const { logger } = captureLogger();
  const handler = async () => {
    handlerCalls += 1;
  };

  const disabledConfig = bridgeConfig({
    localHitl: true,
    webhookUrl: '',
    webhookDisplay: '',
    allowedChatIds: ['oc_chat'],
  });
  assert.deepEqual(
    await runInboundSweep({
      inbox,
      config: disabledConfig,
      client,
      logger,
      handler,
      nowMs: () => 1_700_000_020_000,
    }),
    { chats: 0 },
  );
  assert.deepEqual(
    await runInboundSweep({
      inbox,
      config: bridgeConfig({
        localHitl: false,
        webhookUrl: '',
        webhookDisplay: '',
        allowedChatIds: ['oc_chat'],
      }),
      client,
      logger,
      handler,
      nowMs: () => 1_700_000_020_000,
      localHitl: true,
    }),
    { chats: 0 },
  );
  assert.equal(listCalls, 0);
  assert.equal(handlerCalls, 0);
  assertTreeEqual(before, snapshotTree(seeded.dir));

  // local-hitl WITH a valid webhook is not disabled: sweeps still work.
  const liveDir = tempDir(t);
  const liveInbox = createInboundInbox({
    dir: liveDir,
    now: () => 1_700_000_000_000,
    scrubber: (text) => text,
    maxRetries: 2,
  });
  let liveList = 0;
  await runInboundSweep({
    inbox: liveInbox,
    config: bridgeConfig({
      localHitl: true,
      allowedChatIds: ['oc_chat'],
    }),
    client: {
      im: {
        message: {
          list: async () => {
            liveList += 1;
            return { data: { has_more: false, items: [] } };
          },
        },
      },
    },
    logger,
    handler: async () => {},
    nowMs: () => 1_700_000_100_000,
  });
  assert.equal(liveList, 1);
  assert.equal(liveInbox.sweepCursor('oc_chat'), 1_700_000_100_000 - 86_400_000);
});

test('startBridge local-hitl without webhook disables inbound timers/sweeps, warns once, and commits card clicks locally via dispatcher', async (t) => {
  const seeded = seedDurableInbox(t);
  const beforeSnapshot = snapshotTree(seeded.dir);
  const tmp = tempDir(t);
  const intervals = installTimerSpy(t);
  const { sdk, instances } = makeFakeBridgeSdk();
  const fetchCalls = [];
  const fetchImpl = async (...args) => {
    fetchCalls.push(args);
    return { ok: true, status: 202, text: async () => '' };
  };
  const { lines, logger, output } = captureLogger();
  const config = bridgeConfig({
    localHitl: true,
    webhookUrl: '',
    webhookDisplay: '',
    allowedChatIds: ['oc_chat'],
    inboundInboxDir: seeded.dir,
    inboundSweepMs: 60_000,
    hitlStorePath: path.join(tmp, 'hitl-store.json'),
    outboxPath: path.join(tmp, 'outbox.json'),
    auditPath: path.join(tmp, 'audit.jsonl'),
  });
  const bridge = await startBridge({ config, logger, sdk, fetchImpl });
  await new Promise((resolve) => setImmediate(resolve));

  // Inbound timers (1_000ms tick + 60_000ms sweep) are disabled; only the
  // outbox scheduler intervals (drain + compact) and HITL maintenance timer are active.
  assert.deepEqual(
    intervals.map((handle) => handle.ms).sort((a, b) => a - b),
    [5_000, 300_000, 3_600_000],
  );
  assert.equal(instances.listCalls.length, 0);
  assertTreeEqual(beforeSnapshot, snapshotTree(seeded.dir));

  const startLog = lines.find((line) => line.level === 'info' && line.message === 'Starting Feishu/Lark bridge');
  assert.equal(startLog.meta.local_hitl, true);
  assert.equal(startLog.meta.feishu_domain, 'feishu');
  assert.equal(startLog.meta.webhook, '');
  const inboxWarnings = lines.filter(
    (line) =>
      line.level === 'warn' &&
      line.message === 'Inbound inbox delivery is disabled until AGENT_WEBHOOK_URL is configured (local-hitl mode)',
  );
  assert.equal(inboxWarnings.length, 1);
  const outputText = output();
  assert.equal(outputText.includes('bridge-secret-sentinel'), false);
  assert.equal(outputText.includes('super-secret-value'), false);

  // Reconnect must not sweep or touch durable inbox state.
  instances.ws.options.onReconnected();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(instances.listCalls.length, 0);
  assertTreeEqual(beforeSnapshot, snapshotTree(seeded.dir));

  // Inbound event through the dispatcher is skipped with one warning, zero fetch.
  const skipResult = await instances.dispatcher.handlers['im.message.receive_v1'](
    inboundEvent({ messageId: 'om_dispatch_skip' }),
  );
  assert.equal(skipResult.status, 'skipped_inbound_disabled');
  assert.equal(fetchCalls.length, 0);
  assertTreeEqual(beforeSnapshot, snapshotTree(seeded.dir));

  // V11-T1/T3: the recall handler is registered and also no-ops while
  // local-hitl has no webhook (zero writes to the durable inbox).
  assert.equal(typeof instances.dispatcher.handlers['im.message.recalled_v1'], 'function');
  const recallSkip = await instances.dispatcher.handlers['im.message.recalled_v1']({
    event_id: 'evt_recall_skip',
    message_id: 'om_seed_pending',
    chat_id: 'oc_chat',
    recall_time: '1700000000500',
    recall_type: 'message_owner',
  });
  assert.equal(recallSkip.status, 'skipped_inbound_disabled');
  assert.equal(fetchCalls.length, 0);
  assertTreeEqual(beforeSnapshot, snapshotTree(seeded.dir));

  // Card action through the dispatcher commits locally with zero webhook calls.
  bridge.hitlStore.register(bridgeDecisionRequest('req_bridge_local_1'), {
    message_id: 'om_card_local',
    chat_id: 'oc_chat',
  });
  const response = await instances.dispatcher.handlers['card.action.trigger'](
    cardActionEvent({
      requestId: 'req_bridge_local_1',
      choiceId: 'plan_b',
      eventId: 'evt_bridge_local_1',
      operator: 'ou_user',
      messageId: 'om_card_local',
      chatId: 'oc_chat',
    }),
  );
  await bridge.cardActionHandler.waitForIdle();
  assert.equal(response.toast.type, 'info');
  assert.equal(fetchCalls.length, 0);
  const record = bridge.hitlStore.get('req_bridge_local_1');
  assert.equal(record.status, 'resolved');
  assert.equal(record.resolution.choice_id, 'plan_b');
  assert.equal(record.resolution.operator_id, 'ou_user');
  assert.equal(instances.patches.length, 1);
  assert.match(JSON.stringify(instances.patches[0]), /已决策/);
  assert.equal(bridge.outboxStore.status().pending, 0);
  assert.match(output(), /Resolved agent_hitl_v1 decision locally \(local-hitl\)/);
  assert.equal(output().includes('bridge-secret-sentinel'), false);

  bridge.stopBackgroundTimers();
  assert.equal(intervals.filter((handle) => handle.cleared).length, 3);
});

test('startBridge local-hitl with a valid webhook keeps inbound forwarding, timers, and sweeps while card clicks commit locally', async (t) => {
  const dir = tempDir(t);
  const intervals = installTimerSpy(t);
  const { sdk, instances } = makeFakeBridgeSdk();
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url, init });
    return { ok: true, status: 202, text: async () => '' };
  };
  const { lines, logger } = captureLogger();
  const config = bridgeConfig({
    localHitl: true,
    inboundInboxDir: dir,
    inboundSweepMs: 60_000,
    hitlStorePath: path.join(dir, 'hitl.json'),
    outboxPath: path.join(dir, 'outbox.json'),
    auditPath: path.join(dir, 'audit.jsonl'),
  });
  const bridge = await startBridge({ config, logger, sdk, fetchImpl });
  await new Promise((resolve) => setImmediate(resolve));

  // 3 inbound timers (tick + sweep + gc) + 2 outbox scheduler timers (drain + compact) + 1 HITL maintain timer.
  assert.equal(intervals.length, 6);
  assert.ok(instances.listCalls.length >= 1, 'startup sweep ran');
  const startupList = instances.listCalls.length;
  const startLog = lines.find((line) => line.message === 'Starting Feishu/Lark bridge');
  assert.equal(startLog.meta.local_hitl, true);
  assert.equal(startLog.meta.feishu_domain, 'feishu');
  assert.equal(
    lines.some((line) => line.level === 'warn' && /Inbound inbox delivery is disabled/.test(line.message)),
    false,
  );

  const inbound = await instances.dispatcher.handlers['im.message.receive_v1'](
    inboundEvent({ messageId: 'om_live_1' }),
  );
  assert.equal(inbound.status, 'persisted');
  await bridge.handler.flush();
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'https://agent.example.com/hook/token');

  instances.ws.options.onReconnected();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(instances.listCalls.length > startupList, 'reconnect sweep ran');

  bridge.hitlStore.register(bridgeDecisionRequest('req_live_1'), {
    message_id: 'om_card_live',
    chat_id: 'oc_chat',
  });
  const response = await instances.dispatcher.handlers['card.action.trigger'](
    cardActionEvent({
      requestId: 'req_live_1',
      choiceId: 'plan_a',
      eventId: 'evt_live_1',
      operator: 'ou_user',
      messageId: 'om_card_live',
      chatId: 'oc_chat',
    }),
  );
  await bridge.cardActionHandler.waitForIdle();
  assert.equal(response.toast.type, 'info');
  assert.equal(fetchCalls.length, 1);
  assert.equal(bridge.hitlStore.get('req_live_1').status, 'resolved');
  assert.equal(instances.patches.length, 1);

  bridge.stopBackgroundTimers();
  assert.equal(intervals.filter((handle) => handle.cleared).length, 6);
});

test('startBridge default mode keeps v0.9.1 timers/connected log and logs additive feishu_domain/local_hitl fields', async (t) => {
  const dir = tempDir(t);
  const intervals = installTimerSpy(t);
  const { sdk, instances } = makeFakeBridgeSdk();
  const { lines, logger } = captureLogger();
  const config = bridgeConfig({
    inboundInboxDir: dir,
    hitlStorePath: path.join(dir, 'hitl.json'),
  });
  const bridge = await startBridge({
    config,
    logger,
    sdk,
    fetchImpl: async () => ({ ok: true, status: 202, text: async () => '' }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  instances.ws.options.onReady();

  const startLog = lines.find((line) => line.message === 'Starting Feishu/Lark bridge');
  assert.equal(startLog.meta.local_hitl, false);
  assert.equal(startLog.meta.feishu_domain, 'feishu');
  assert.equal(startLog.meta.webhook, 'https://agent.example.com/...');
  assert.equal(
    lines.some((line) => line.level === 'info' && line.message === 'Feishu/Lark WebSocket connected (open.feishu.cn)'),
    true,
  );
  // 3 inbound timers (tick + sweep + gc) + 1 HITL maintain timer.
  assert.equal(intervals.length, 4);
  assert.ok(instances.listCalls.length >= 1, 'startup sweep ran');
  assert.equal(
    lines.some((line) => line.level === 'warn' && /inbound.*disabled/i.test(line.message)),
    false,
  );
  bridge.stopBackgroundTimers();
});

test('startBridge hitlMaintainTimer awaits maintainAsync, skips overlapping ticks, logs sanitized errors, and supports sync fallback', async (t) => {
  const dir = tempDir(t);
  const intervals = installTimerSpy(t);
  const { sdk } = makeFakeBridgeSdk();
  const { lines, logger, output } = captureLogger();
  const config = bridgeConfig({
    localHitl: true,
    webhookUrl: '',
    webhookDisplay: '',
    hitlStorePath: path.join(dir, 'hitl.json'),
    hitlMaintainMs: 123_456,
  });
  const bridge = await startBridge({ config, logger, sdk });
  const maintainHandle = intervals.find((handle) => handle.ms === 123_456);
  assert.ok(maintainHandle, 'expected hitlMaintainTimer to be registered');

  let asyncCalls = 0;
  /** @type {(value: any) => void} */
  let resolveFirst = () => {};
  /** @type {(value: any) => void} */
  let resolveInflight = () => {};
  /** @type {any} */ (bridge.hitlStore).maintainAsync = () => {
    asyncCalls += 1;
    if (asyncCalls === 1) {
      return new Promise((resolve) => {
        resolveFirst = resolve;
      });
    }
    if (asyncCalls === 2) {
      return Promise.reject(new Error('disk failure leaking bridge-secret-sentinel'));
    }
    return new Promise((resolve) => {
      resolveInflight = resolve;
    });
  };

  // Tick 1 starts async maintenance; Tick 2 overlaps while Tick 1 is pending and must be skipped.
  const tick1 = maintainHandle.fn();
  assert.equal(asyncCalls, 1);
  await maintainHandle.fn();
  assert.equal(asyncCalls, 1, 'overlapping tick must be skipped while maintainAsync is running');
  resolveFirst({ ok: true, compacted: 0, swept_temps: 0, cleaned_leftovers: 0, pruned_generations: 0 });
  await tick1;

  // Tick 3 rejects: error must be caught, logged with sanitized secrets, and reset the running guard.
  await maintainHandle.fn();
  assert.equal(asyncCalls, 2);
  const warnLog = lines.find((line) => line.level === 'warn' && line.message === 'hitl store maintenance failed');
  assert.ok(warnLog, 'expected warning log on maintainAsync rejection');
  assert.equal(output().includes('bridge-secret-sentinel'), false);

  // Tick 4 starts after error recovery; stopBackgroundTimers() during in-flight pass stops timer cleanly.
  const tick4 = maintainHandle.fn();
  assert.equal(asyncCalls, 3);
  bridge.stopBackgroundTimers();
  assert.equal(maintainHandle.cleared, true);
  resolveInflight({ ok: true, compacted: 0, swept_temps: 0, cleaned_leftovers: 0, pruned_generations: 0 });
  await tick4;

  // Minimal mock fallback: when maintainAsync is absent, timer falls back to synchronous maintain().
  let syncCalls = 0;
  /** @type {any} */ (bridge.hitlStore).maintainAsync = undefined;
  /** @type {any} */ (bridge.hitlStore).maintain = () => {
    syncCalls += 1;
    return { ok: true, compacted: 0, swept_temps: 0, cleaned_leftovers: 0, pruned_generations: 0 };
  };
  await maintainHandle.fn();
  assert.equal(syncCalls, 1);
});
