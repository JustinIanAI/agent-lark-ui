import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ConfigError,
  describeConfig,
  loadConfig,
} from '../src/config.mjs';
import { createCardActionHandler } from '../src/hitl-callback.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';
import { runBridgeCli } from '../src/bridge-cli.mjs';
import { runAgentLarkUi } from '../src/cli.mjs';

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
  for (const [raw, expected] of [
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
  ]) {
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
      error instanceof ConfigError &&
      error.message === 'AGENT_HITL_LOCAL_ONLY must be a boolean (true/false).',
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
  const valid = writeEnv(
    dir,
    `${BASE_ENV}AGENT_WEBHOOK_URL=https://agent.example.com/api/hooks/lark/token\n`,
  );
  const config = loadConfig({ env: {}, envFile: valid, localHitl: true });
  assert.equal(config.localHitl, true);
  assert.equal(
    config.webhookUrl,
    'https://agent.example.com/api/hooks/lark/token',
  );
  assert.equal(config.webhookDisplay, 'https://agent.example.com/...');

  const invalid = writeEnv(
    dir,
    `${BASE_ENV}AGENT_WEBHOOK_URL=not-a-url-token\n`,
  );
  const ignored = loadConfig({ env: {}, envFile: invalid, localHitl: true });
  assert.equal(ignored.webhookUrl, '');
  assert.equal(ignored.webhookDisplay, '');
});

function bridgeHarness(overrides = {}) {
  const stdout = { text: '', write(chunk) { this.text += chunk; } };
  const stderr = { text: '', write(chunk) { this.text += chunk; } };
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
  const code = await runBridgeCli(
    ['--local-hitl', '--env-file', '/tmp/local.env'],
    h.io,
  );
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
  formValue,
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
    localHitl,
    forwardImpl,
    patchImpl,
    store: providedStore,
    now = () => '2026-12-15T14:32:05.000Z',
  } = {},
) {
  const seeded = providedStore
    ? { store: providedStore, request: null }
    : seedStore(t, requestOverrides);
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
  const first = await nonAllowlisted.handler(
    cardActionEvent({ operator: 'ou_other' }),
  );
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
    approverMismatch.auditEvents.some(
      (event) => event.event === 'unauthorized_attempt',
    ),
    true,
  );
});

test('local-hitl preserves protocol, revision, expiry, terminal and processing gates', async (t) => {
  const badProtocol = setupCallback(t, { localHitl: true });
  const proto = await badProtocol.handler(
    cardActionEvent({ valueOverrides: { protocol: 'unknown_protocol' } }),
  );
  await badProtocol.handler.waitForIdle();
  assert.equal(proto.toast.type, 'error');
  assert.equal(proto.toast.content, '无法识别的决策协议');
  assert.equal(badProtocol.store.get('req_choice_1').status, 'pending');
  assert.equal(badProtocol.patched.length, 0);

  const staleRevision = setupCallback(t, {
    localHitl: true,
    requestOverrides: { subject_revision: 'rev_2' },
  });
  const stale = await staleRevision.handler(
    cardActionEvent({ valueOverrides: { subject_revision: 'rev_1' } }),
  );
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
  const processingResponse = await processing.handler(
    cardActionEvent({ eventId: 'evt_second' }),
  );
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
    store.markExpired('req_choice_1', 'expired by race');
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
    store.markExpired('req_choice_1', 'expired before failing commit');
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
