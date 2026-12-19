import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCardActionHandler } from '../src/hitl-callback.mjs';
import { createLogger } from '../src/logger.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { createAuditLog } from '../src/audit-metrics.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-callback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeConfig(overrides = {}) {
  return {
    allowedSenderOpenIds: ['ou_owner'],
    allowedOpenIds: ['ou_owner'],
    ...overrides,
  };
}

function captureLogger() {
  const lines = [];
  const push = (line) => lines.push(line);
  const logger = createLogger({
    level: 'debug',
    now: () => '2026-12-15T00:00:00.000Z',
    sink: { debug: push, info: push, warn: push, error: push },
  });
  return { lines, logger };
}

function hasInteractive(node) {
  const tags = new Set(['button', 'form', 'input', 'select_static', 'select_person']);
  if (Array.isArray(node)) return node.some(hasInteractive);
  if (!node || typeof node !== 'object') return false;
  if (tags.has(node.tag)) return true;
  return Object.values(node).some(hasInteractive);
}

/**
 * Feishu accepts only `{ toast?, card? }` from a card.action.trigger handler.
 * Any custom key (notably `status`) risks a 200672 serialization failure.
 */
function assertStrictFeishuResponse(response) {
  assert.ok(response && typeof response === 'object' && !Array.isArray(response));
  const keys = Object.keys(response).sort();
  assert.deepEqual(
    keys.filter((key) => key !== 'toast' && key !== 'card'),
    [],
    `non-Feishu keys leaked: ${keys.join(',')}`,
  );
  assert.equal('status' in response, false);
  assert.ok(keys.includes('toast'));
  assert.ok(['success', 'info', 'warning', 'error'].includes(response.toast.type));
  assert.equal(typeof response.toast.content, 'string');
  assert.ok(response.toast.content.length > 0);
  if ('card' in response) {
    assert.equal(response.card.type, 'raw');
    assert.equal(response.card.data.schema, '2.0');
  }
}

function seedStore(t, requestOverrides = {}) {
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'requests.json'),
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
      { id: 'plan_c', label: '方案 C', style: 'default' },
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
  formValue,
  valueOverrides = {},
  messageId = 'om_card_1',
  chatId = 'oc_chat_1',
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

function setup(
  t,
  {
    configOverrides = {},
    requestOverrides = {},
    forwardImpl,
    patchImpl,
    processingLeaseMs,
    now,
  } = {},
) {
  const { store, request } = seedStore(t, requestOverrides);
  const { lines, logger } = captureLogger();
  const forwarded = [];
  const patched = [];
  const dedupeKeys = new Set();
  const dedupe = {
    checkAndAddMany(keys) {
      const present = keys.filter(Boolean);
      if (present.some((key) => dedupeKeys.has(key))) return false;
      present.forEach((key) => dedupeKeys.add(key));
      return true;
    },
  };
  const forwardedContexts = [];
  const forwardToWebhook =
    forwardImpl ??
    (async (payload, context) => {
      forwarded.push(payload);
      forwardedContexts.push(context);
      return { ok: true };
    });
  const handler = createCardActionHandler({
    config: makeConfig(configOverrides),
    dedupe,
    hitlStore: store,
    forwardToWebhook,
    patchCard:
      patchImpl ??
      (async (args) => {
        patched.push(args);
      }),
    logger,
    now: now ?? (() => '2026-12-15T14:32:05.000Z'),
    ...(processingLeaseMs !== undefined ? { processingLeaseMs } : {}),
  });
  return { handler, store, request, forwarded, forwardedContexts, patched, lines, logger, dedupeKeys };
}

function deferred() {
  let resolve;
  let reject;
  let settled = false;
  const promise = new Promise((res, rej) => {
    resolve = (value) => {
      settled = true;
      res(value);
    };
    reject = (error) => {
      settled = true;
      rej(error);
    };
  });
  return { promise, resolve, reject, get settled() { return settled; } };
}

test('fast-ACK: a slow webhook still gets a locked processing card before the webhook finishes', async (t) => {
  const gate = deferred();
  const forwarded = [];
  const patched = [];
  const { handler, store } = setup(t, {
    forwardImpl: async (payload) => {
      forwarded.push(payload);
      return gate.promise;
    },
    patchImpl: async (args) => {
      patched.push(args);
    },
    processingLeaseMs: 120_000,
    now: () => new Date('2026-12-15T14:32:05.000Z'),
  });

  let response;
  let responseSettled = false;
  try {
    // Do NOT await the handler here: racing it against a deterministic
    // setImmediate barrier proves the fast-ACK resolves without ever
    // awaiting the pending webhook (zero wall-clock assertion).
    handler(cardActionEvent()).then((value) => {
      response = value;
      responseSettled = true;
    });

    // Barrier: every microtask and one macrotask tick. If the handler had
    // awaited the slow webhook, responseSettled would still be false here.
    await new Promise((resolve) => setImmediate(resolve));

    // Deterministic proof (no wall-clock race): the handler's response was
    // delivered while the webhook forward is still pending.
    const callbackResolvedBeforeWebhookFinished =
      responseSettled === true && gate.settled === false;
    assert.equal(callbackResolvedBeforeWebhookFinished, true);
    assertStrictFeishuResponse(response);
    assert.equal(response.toast.type, 'info');
    assert.match(response.toast.content, /正在同步至 Agent/);
    assert.equal(hasInteractive(response.card.data), false);
    assert.match(JSON.stringify(response.card.data), /⏳ 已提交：方案 B/);
    assert.equal(forwarded.length, 1);
    assert.equal(store.get('req_choice_1').status, 'processing');
    assert.equal(patched.length, 0);

    // A second click while the webhook is still in flight must not re-deliver.
    const second = await handler(cardActionEvent({ eventId: 'evt_second_click' }));
    assertStrictFeishuResponse(second);
    assert.equal(second.toast.type, 'info');
    assert.match(second.toast.content, /正在处理中|请勿重复点击/);
    assert.equal(hasInteractive(second.card.data), false);
    assert.equal(forwarded.length, 1);

    gate.resolve({ ok: true });
    await handler.waitForIdle();

    const record = store.get('req_choice_1');
    assert.equal(record.status, 'resolved');
    assert.equal(record.resolution.choice_id, 'plan_b');
    assert.equal(record.resolution.choice_label, '方案 B');
    assert.equal(record.resolution.operator_id, 'ou_owner');
    assert.equal(record.resolution.event_id, 'evt_card_action_1');
    assert.equal(record.resolution.resolved_at, '2026-12-15T14:32:05.000Z');

    assert.equal(patched.length, 1);
    assert.equal(patched[0].messageId, 'om_card_1');
    assert.equal(patched[0].card.schema, '2.0');
    assert.equal(hasInteractive(patched[0].card), false);
    assert.match(JSON.stringify(patched[0].card), /✅ 已选择：方案 B/);
  } finally {
    // Fail-fast guard wrapping the ENTIRE gate lifetime: even a failing
    // assertion above always resolves the gate cleanly, so a regression
    // that awaits the webhook fails promptly instead of hanging until the
    // test runner timeout.
    if (gate.settled === false) gate.resolve({ ok: true });
  }
});

test('fast-ACK payload carries every agent_hitl_v1 field and passes message context', async (t) => {
  const { handler, forwarded, forwardedContexts } = setup(t);
  await handler(cardActionEvent());
  await handler.waitForIdle();

  assert.equal(forwarded.length, 1);
  assert.deepEqual(forwarded[0], {
    event_type: 'card.action.trigger',
    protocol: 'agent_hitl_v1',
    request_id: 'req_choice_1',
    source_bot: 'reporter',
    goal_id: 'goal_feed',
    item_id: 17,
    choice_id: 'plan_b',
    choice_label: '方案 B',
    choice_payload: { variant: 'b' },
    input_text: '',
    operator_open_id: 'ou_owner',
    event_id: 'evt_card_action_1',
    triggered_at: '2026-12-15T14:32:05.000Z',
  });
  assert.deepEqual(forwardedContexts[0], {
    messageId: 'om_card_1',
    chatId: 'oc_chat_1',
    idempotencyKey: 'hitl:req_choice_1',
  });
});

test('card action idempotency key stays hitl:<request_id> when event_id is absent', async (t) => {
  const { handler, forwardedContexts } = setup(t);
  const response = await handler(cardActionEvent({ eventId: '' }));
  assertStrictFeishuResponse(response);
  await handler.waitForIdle();

  assert.deepEqual(forwardedContexts[0], {
    messageId: 'om_card_1',
    chatId: 'oc_chat_1',
    idempotencyKey: 'hitl:req_choice_1',
  });
});

test('retry click after rollback sends the same Idempotency-Key with a new event_id', async (t) => {
  const payloads = [];
  const contexts = [];
  let attempts = 0;
  const { handler, store } = setup(t, {
    forwardImpl: async (payload, context) => {
      attempts += 1;
      payloads.push(payload);
      contexts.push(context);
      if (attempts === 1) return { ok: false, error: 'webhook down' };
      return { ok: true };
    },
  });

  await handler(cardActionEvent({ eventId: 'evt_fail_1' }));
  await handler.waitForIdle();
  assert.equal(store.get('req_choice_1').status, 'pending');

  const retry = await handler(cardActionEvent({ eventId: 'evt_retry_2' }));
  assertStrictFeishuResponse(retry);
  assert.equal(retry.toast.type, 'info');
  await handler.waitForIdle();

  assert.equal(attempts, 2);
  assert.equal(store.get('req_choice_1').status, 'resolved');
  assert.notEqual(payloads[0].event_id, payloads[1].event_id);
  assert.equal(contexts[0].idempotencyKey, 'hitl:req_choice_1');
  assert.equal(contexts[1].idempotencyKey, 'hitl:req_choice_1');
  assert.equal(contexts[0].idempotencyKey, contexts[1].idempotencyKey);
});

test('legacy orca_hitl_v1 button values are still accepted and resolved', async (t) => {
  const { handler, forwarded, store } = setup(t);
  const response = await handler(
    cardActionEvent({ valueOverrides: { protocol: 'orca_hitl_v1' } }),
  );
  assertStrictFeishuResponse(response);
  await handler.waitForIdle();

  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].protocol, 'agent_hitl_v1');
  assert.equal(forwarded[0].choice_id, 'plan_b');
  assert.equal(store.get('req_choice_1').status, 'resolved');
  assert.equal(store.get('req_choice_1').resolution.choice_id, 'plan_b');
});

test('processing and retry copy use the configurable target label', async (t) => {
  let attempts = 0;
  const { handler, patched } = setup(t, {
    configOverrides: { targetLabel: 'MyAgent' },
    forwardImpl: async () => {
      attempts += 1;
      return attempts === 1
        ? { ok: false, error: 'down' }
        : { ok: true };
    },
    patchImpl: async (args) => {
      patched.push(args);
    },
  });

  const response = await handler(cardActionEvent({ eventId: 'evt_label_1' }));
  assertStrictFeishuResponse(response);
  assert.match(response.toast.content, /正在同步至 MyAgent/);
  assert.match(JSON.stringify(response.card.data), /正在通知 MyAgent/);
  await handler.waitForIdle();
  assert.match(JSON.stringify(patched[0].card), /⚠️ 投递 MyAgent 失败，请点击重试/);
});

test('form submit includes the remark in input_text and legacy protocol value', async (t) => {
  const { handler, forwarded, store } = setup(t, {
    requestOverrides: { kind: 'approval', options: undefined, allow_input: true },
  });
  const response = await handler(
    cardActionEvent({
      choiceId: null,
      valueOverrides: {
        protocol: 'orca_hitl_v1',
        request_id: 'req_choice_1',
        source_bot: 'reporter',
        select_field: 'selected_choice',
      },
      formValue: { selected_choice: 'approve', remark: '同意，注意回滚' },
    }),
  );
  assertStrictFeishuResponse(response);
  await handler.waitForIdle();

  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].choice_id, 'approve');
  assert.equal(forwarded[0].choice_label, '✅ 批准');
  assert.equal(forwarded[0].protocol, 'agent_hitl_v1');
  assert.equal(forwarded[0].input_text, '同意，注意回滚');
  assert.equal(store.get('req_choice_1').resolution.input_text, '同意，注意回滚');
});

test('a redelivered event after resolution returns the locked card once', async (t) => {
  const { handler, forwarded } = setup(t);
  await handler(cardActionEvent());
  await handler.waitForIdle();
  const second = await handler(cardActionEvent());

  assertStrictFeishuResponse(second);
  assert.equal(second.toast.type, 'warning');
  assert.equal(hasInteractive(second.card.data), false);
  assert.match(JSON.stringify(second.card.data), /✅ 已选择：方案 B/);
  assert.equal(forwarded.length, 1);
});

test('a new event on an already-resolved request never re-triggers the webhook', async (t) => {
  const { handler, forwarded } = setup(t);
  await handler(cardActionEvent({ eventId: 'evt_first' }));
  await handler.waitForIdle();
  const second = await handler(
    cardActionEvent({ eventId: 'evt_second', choiceId: 'plan_a' }),
  );

  assertStrictFeishuResponse(second);
  assert.equal(second.toast.type, 'warning');
  assert.equal(hasInteractive(second.card.data), false);
  assert.match(JSON.stringify(second.card.data), /✅ 已选择：方案 B/);
  assert.equal(forwarded.length, 1);
});

test('an expired request returns the expired card and never calls the webhook', async (t) => {
  const { handler, forwarded, store } = setup(t, {
    requestOverrides: { expires_at: '2026-12-15T14:31:00.000Z' },
  });
  const response = await handler(cardActionEvent());

  assertStrictFeishuResponse(response);
  assert.equal(forwarded.length, 0);
  assert.equal(response.toast.type, 'warning');
  assert.equal(hasInteractive(response.card.data), false);
  assert.match(JSON.stringify(response.card.data), /⚠️ 该决策已处理或已失效/);
  assert.equal(store.get('req_choice_1').status, 'expired');
});

test('a non-allowlisted operator gets a strict silent toast plus an audit log', async (t) => {
  const { handler, forwarded, store, lines } = setup(t);
  const response = await handler(cardActionEvent({ operator: 'ou_stranger' }));

  assertStrictFeishuResponse(response);
  assert.deepEqual(Object.keys(response), ['toast']);
  assert.equal(response.toast.type, 'warning');
  assert.match(response.toast.content, /无权限/);
  assert.equal(forwarded.length, 0);
  assert.equal(store.get('req_choice_1').status, 'pending');
  assert.equal(JSON.stringify(response).includes('ou_stranger'), false);

  const output = lines.join('\n');
  assert.match(output, /not in ALLOWED_USER_IDS/);
  assert.match(output, /ou_stranger/);
  assert.match(output, /req_choice_1/);
});

test('an empty allowlist rejects every card action with a strict toast', async (t) => {
  const { handler, forwarded, store } = setup(t, {
    configOverrides: { allowedSenderOpenIds: [], allowedOpenIds: [] },
  });
  const response = await handler(cardActionEvent());
  assertStrictFeishuResponse(response);
  assert.deepEqual(Object.keys(response), ['toast']);
  assert.equal(forwarded.length, 0);
  assert.equal(store.get('req_choice_1').status, 'pending');
});

test('webhook failure rolls back to pending, restores a clickable card and allows retry', async (t) => {
  let attempts = 0;
  const forwarded = [];
  const patched = [];
  const { handler, store } = setup(t, {
    forwardImpl: async (payload) => {
      attempts += 1;
      if (attempts === 1) return { ok: false, error: 'webhook down' };
      forwarded.push(payload);
      return { ok: true };
    },
    patchImpl: async (args) => {
      patched.push(args);
    },
  });

  const failed = await handler(cardActionEvent({ eventId: 'evt_fail' }));
  assertStrictFeishuResponse(failed);
  assert.equal(failed.toast.type, 'info');

  await handler.waitForIdle();
  assert.equal(store.get('req_choice_1').status, 'pending');
  assert.equal(patched.length, 1);
  assert.equal(hasInteractive(patched[0].card), true);
  assert.match(JSON.stringify(patched[0].card), /⚠️ 投递 Agent 失败，请点击重试/);

  const retry = await handler(cardActionEvent({ eventId: 'evt_retry' }));
  assertStrictFeishuResponse(retry);
  await handler.waitForIdle();
  assert.equal(forwarded.length, 1);
  assert.equal(store.get('req_choice_1').status, 'resolved');
});

test('a throwing webhook is contained and rolls back to pending', async (t) => {
  const { handler, store } = setup(t, {
    forwardImpl: async () => {
      throw new Error('socket hang up');
    },
  });
  const response = await handler(cardActionEvent());
  assertStrictFeishuResponse(response);
  await handler.waitForIdle();
  assert.equal(store.get('req_choice_1').status, 'pending');
});

test('invalid protocol, unknown request and unknown choice stay strict and side-effect free', async (t) => {
  const { handler, forwarded, store } = setup(t);

  const badProtocol = await handler(
    cardActionEvent({
      eventId: 'evt_bad_protocol',
      valueOverrides: { protocol: 'legacy_v0' },
    }),
  );
  assertStrictFeishuResponse(badProtocol);
  assert.equal(badProtocol.toast.type, 'error');

  const missing = await handler(
    cardActionEvent({ eventId: 'evt_missing', requestId: 'req_missing' }),
  );
  assertStrictFeishuResponse(missing);
  assert.equal(missing.toast.type, 'error');

  const badChoice = await handler(
    cardActionEvent({ eventId: 'evt_bad_choice', choiceId: 'plan_z' }),
  );
  assertStrictFeishuResponse(badChoice);
  assert.equal(badChoice.toast.type, 'error');

  assert.equal(forwarded.length, 0);
  assert.equal(store.get('req_choice_1').status, 'pending');
});

test('every handler branch returns only Feishu toast/card keys', async (t) => {
  const { handler, store } = setup(t, {
    forwardImpl: async () => ({ ok: true }),
  });
  const branches = [
    await handler(cardActionEvent({ operator: 'ou_stranger' })),
    await handler(
      cardActionEvent({ eventId: 'evt_p', valueOverrides: { protocol: 'x' } }),
    ),
    await handler(cardActionEvent({ eventId: 'evt_m', requestId: 'req_missing' })),
    await handler(cardActionEvent({ eventId: 'evt_c', choiceId: 'nope' })),
    await handler(cardActionEvent({ eventId: 'evt_ok' })),
    await handler(cardActionEvent({ eventId: 'evt_ok_dup' })),
  ];
  for (const response of branches) assertStrictFeishuResponse(response);
  await handler.waitForIdle();
  assert.equal(store.get('req_choice_1').status, 'resolved');
});

test('patchCard failure is non-fatal after a successful resolution', async (t) => {
  const { store } = seedStore(t);
  const { lines, logger } = captureLogger();
  const handler = createCardActionHandler({
    config: makeConfig(),
    dedupe: { checkAndAddMany: () => true },
    hitlStore: store,
    forwardToWebhook: async () => ({ ok: true }),
    patchCard: async () => {
      throw new Error('patch unavailable');
    },
    logger,
    now: () => '2026-12-15T14:32:05.000Z',
  });
  const response = await handler(cardActionEvent());
  assertStrictFeishuResponse(response);
  await handler.waitForIdle();
  assert.equal(store.get('req_choice_1').status, 'resolved');
  assert.match(lines.join('\n'), /patch/i);
});

test('a daemon store resolves a card registered by a separate sender process', async (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const now = () => new Date('2026-12-15T14:30:00.000Z');

  // The long-running bridge process opened the store before any file existed.
  const daemonStore = new HitlRequestStore({ filePath: file, now });
  // A later `agent-lark-send.mjs` process writes the request.
  const senderStore = new HitlRequestStore({ filePath: file, now });
  const request = normalizeDecisionRequest({
    request_id: 'req_cross_proc_1',
    source_bot: 'router',
    kind: 'approval',
    title: '跨进程决策',
    summary: '由另一个进程写入的请求。',
    item_id: 17,
  });
  senderStore.register(request, {
    message_id: 'om_cross_1',
    chat_id: 'oc_cross_1',
  });

  const forwarded = [];
  const patched = [];
  const handler = createCardActionHandler({
    config: makeConfig(),
    dedupe: { checkAndAddMany: () => true },
    hitlStore: daemonStore,
    forwardToWebhook: async (payload) => {
      forwarded.push(payload);
      return { ok: true };
    },
    patchCard: async (args) => {
      patched.push(args);
    },
    logger: captureLogger().logger,
    now: () => '2026-12-15T14:32:05.000Z',
  });

  const response = await handler(
    cardActionEvent({
      requestId: 'req_cross_proc_1',
      choiceId: 'approve',
      messageId: 'om_cross_1',
      chatId: 'oc_cross_1',
    }),
  );
  assertStrictFeishuResponse(response);
  assert.equal(response.toast.type, 'info', JSON.stringify(response));
  await handler.waitForIdle();

  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].request_id, 'req_cross_proc_1');
  assert.equal(forwarded[0].choice_id, 'approve');
  assert.equal(daemonStore.get('req_cross_proc_1').status, 'resolved');
  assert.equal(senderStore.get('req_cross_proc_1').status, 'resolved');
  assert.equal(patched.length, 1);
  assert.match(JSON.stringify(patched[0].card), /✅ 已选择：✅ 批准/);
});

// ---------------------------------------------------------------------------
// S2-T3 — callback receipt awareness
// ---------------------------------------------------------------------------

function snapshotStoreDir(store) {
  const dir = `${store.filePath}.d`;
  if (!fs.existsSync(dir)) return { exists: false, entries: [] };
  return {
    exists: true,
    entries: fs
      .readdirSync(dir)
      .sort()
      .map((name) => {
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        return {
          name,
          ino: stat.ino,
          mtimeMs: stat.mtimeMs,
          content: fs.readFileSync(full, 'utf8'),
        };
      }),
  };
}

function seedReceipt(t, outcome) {
  const { store, request } = seedStore(t);
  const resolved = store.resolve('req_choice_1', {
    choice_id: 'plan_b',
    choice_label: '方案 B',
    operator_id: 'ou_owner',
    resolved_at: '2026-12-15T14:30:00.000Z',
    event_id: 'evt_seed',
  });
  assert.equal(resolved.ok, true);
  const marked = store.recordExecution('req_choice_1', {
    outcome,
    summary: outcome === 'applied' ? '已部署方案 B' : '部署脚本失败',
    execution_id: 'exec-1',
    reported_by: 'deploy-bot',
  });
  assert.equal(marked.ok, true);
  return { store, request };
}

test('S2-T3.1 clicking an applied record returns the locked receipt card with zero writes/webhooks/dedupe', async (t) => {
  const { store } = seedReceipt(t, 'applied');
  const { lines, logger } = captureLogger();
  const forwarded = [];
  const patched = [];
  const dedupeKeys = new Set();
  const dedupe = {
    checkAndAddMany(keys) {
      const present = keys.filter(Boolean);
      if (present.some((key) => dedupeKeys.has(key))) return false;
      present.forEach((key) => dedupeKeys.add(key));
      return true;
    },
  };
  const handler = createCardActionHandler({
    config: makeConfig(),
    dedupe,
    hitlStore: store,
    forwardToWebhook: async (payload) => {
      forwarded.push(payload);
      return { ok: true };
    },
    patchCard: async (args) => {
      patched.push(args);
    },
    logger,
    now: () => '2026-12-15T14:32:05.000Z',
  });

  const before = snapshotStoreDir(store);
  const response = await handler(
    cardActionEvent({ eventId: 'evt_receipt_click', choiceId: 'plan_a' }),
  );
  assertStrictFeishuResponse(response);
  assert.equal(response.toast.type, 'warning');
  assert.equal(response.toast.content, '该决策已执行');
  assert.equal(hasInteractive(response.card.data), false);
  assert.equal(
    response.card.data.header.title.content,
    '[已执行 · reporter] 选择发布方案',
  );
  const rendered = JSON.stringify(response.card.data);
  assert.match(rendered, /✅ 已执行/);
  assert.match(rendered, /方案 B/);
  assert.match(rendered, /已部署方案 B/);
  assert.equal(rendered.includes('已选择：'), false);
  assert.equal(forwarded.length, 0);
  assert.equal(patched.length, 0);
  assert.equal(dedupeKeys.size, 0);
  assert.deepEqual(snapshotStoreDir(store), before);
  assert.equal(store.get('req_choice_1').status, 'applied');
});

test('S2-T3.1 clicking a failed record returns the locked failed receipt card with zero side effects', async (t) => {
  const { store } = seedReceipt(t, 'failed');
  const { logger } = captureLogger();
  const forwarded = [];
  const dedupeKeys = new Set();
  const dedupe = {
    checkAndAddMany(keys) {
      keys.filter(Boolean).forEach((key) => dedupeKeys.add(key));
      return true;
    },
  };
  const handler = createCardActionHandler({
    config: makeConfig(),
    dedupe,
    hitlStore: store,
    forwardToWebhook: async (payload) => {
      forwarded.push(payload);
      return { ok: true };
    },
    logger,
    now: () => '2026-12-15T14:32:05.000Z',
  });
  const before = snapshotStoreDir(store);
  const response = await handler(
    cardActionEvent({ eventId: 'evt_failed_click', choiceId: 'plan_a' }),
  );
  assertStrictFeishuResponse(response);
  assert.equal(response.toast.type, 'warning');
  assert.equal(response.toast.content, '该决策执行失败');
  assert.equal(hasInteractive(response.card.data), false);
  assert.equal(
    response.card.data.header.title.content,
    '[执行失败 · reporter] 选择发布方案',
  );
  const rendered = JSON.stringify(response.card.data);
  assert.match(rendered, /⚠️ 执行失败/);
  assert.match(rendered, /原因：部署脚本失败/);
  assert.match(rendered, /方案 B/);
  assert.equal(forwarded.length, 0);
  assert.equal(dedupeKeys.size, 0);
  assert.deepEqual(snapshotStoreDir(store), before);
});

async function lateCommitReceipt(t, outcome) {
  const gate = deferred();
  const captured = [];
  const { handler, store, forwarded } = setup(t, {
    forwardImpl: async (payload) => {
      forwarded.push(payload);
      return gate.promise;
    },
    patchImpl: async (args) => {
      captured.push(args);
    },
  });
  const ack = await handler(cardActionEvent({ eventId: `evt_late_${outcome}` }));
  assertStrictFeishuResponse(ack);
  const processingRecord = store.get('req_choice_1');
  assert.equal(processingRecord.status, 'processing');
  const committed = store.commitResolved(
    'req_choice_1',
    {
      choice_id: 'plan_b',
      choice_label: '方案 B',
      operator_id: 'ou_owner',
      resolved_at: '2026-12-15T14:32:05.000Z',
      event_id: `evt_late_${outcome}`,
    },
    { lease_id: processingRecord.processing.lease_id },
  );
  assert.equal(committed.ok, true);
  const marked = store.recordExecution('req_choice_1', {
    outcome,
    summary: outcome === 'applied' ? '已部署' : '部署失败',
    execution_id: `exec-${outcome}`,
  });
  assert.equal(marked.ok, true);
  gate.resolve({ ok: true });
  await handler.waitForIdle();
  assert.equal(forwarded.length, 1);
  assert.equal(captured.length, 1);
  const card = captured[0].card;
  assert.equal(hasInteractive(card), false);
  const rendered = JSON.stringify(card);
  if (outcome === 'applied') {
    assert.equal(
      card.header.title.content,
      '[已执行 · reporter] 选择发布方案',
    );
    assert.match(rendered, /✅ 已执行/);
    assert.match(rendered, /已部署/);
  } else {
    assert.equal(
      card.header.title.content,
      '[执行失败 · reporter] 选择发布方案',
    );
    assert.match(rendered, /⚠️ 执行失败/);
    assert.match(rendered, /部署失败/);
  }
  assert.equal(rendered.includes('已选择：'), false);
  assert.equal(store.get('req_choice_1').status, outcome);
}

test('S2-T3.1 late background commit refusal renders the applied receipt card', async (t) => {
  await lateCommitReceipt(t, 'applied');
});

test('S2-T3.1 late background commit refusal renders the failed receipt card', async (t) => {
  await lateCommitReceipt(t, 'failed');
});

// ---------------------------------------------------------------------------
// S2-T2 (Codex Slice 2): fail-closed card-level authorization (REQ-RA-009)
// ---------------------------------------------------------------------------

function countStoreRevisions(store, requestId) {
  const dir = `${store.filePath}.d`;
  const hash = createHash('sha256').update(requestId).digest('hex');
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => {
        const match = /^r-([0-9a-f]{64})\.r(\d{6})\.json$/.exec(name);
        return match && match[1] === hash;
      }).length;
  } catch {
    return 0;
  }
}

function seedAuthorizedStore(t, requestOverrides = {}) {
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'requests.json'),
    now: () => new Date('2026-12-15T14:30:00.000Z'),
  });
  const request = normalizeDecisionRequest({
    request_id: 'req_auth_1',
    source_bot: 'reporter',
    kind: 'approval',
    title: '选择发布方案',
    summary: '请批准发布方案。',
    options: [
      { id: 'plan_a', label: '方案 A', style: 'primary' },
      { id: 'plan_b', label: '方案 B', style: 'danger' },
    ],
    allowed_approvers: ['ou_owner11', 'ou_aaaa11'],
    ...requestOverrides,
  });
  store.register(request, { message_id: 'om_card_1', chat_id: 'oc_chat_1' });
  return { store, request };
}

function authSetup(t, { requestOverrides = {}, auditRecorder = null, operator = 'ou_owner11', allowForeign = false } = {}) {
  const { store, request } = seedAuthorizedStore(t, requestOverrides);
  const { lines, logger } = captureLogger();
  const forwarded = [];
  const patched = [];
  const dedupeKeys = new Set();
  const dedupe = {
    checkAndAddMany(keys) {
      const present = keys.filter(Boolean);
      if (present.some((key) => dedupeKeys.has(key))) return false;
      present.forEach((key) => dedupeKeys.add(key));
      return true;
    },
  };
  const handler = createCardActionHandler({
    config: makeConfig({
      allowedSenderOpenIds: ['ou_owner11', 'ou_stranger', 'ou_anybodyx'],
      allowedOpenIds: ['ou_owner11', 'ou_stranger', 'ou_anybodyx'],
    }),
    dedupe,
    hitlStore: store,
    forwardToWebhook: async (payload) => {
      forwarded.push(payload);
      return { ok: true };
    },
    patchCard: async (args) => {
      patched.push(args);
    },
    logger,
    now: () => '2026-12-15T14:32:05.000Z',
    auditLog: auditRecorder,
  });
  return { handler, store, request, forwarded, patched, dedupeKeys, lines };
}

function cardEventFor(requestId = 'req_auth_1', operator = 'ou_owner11') {
  return {
    schema: '2.0',
    header: {
      event_id: 'evt_auth_1',
      event_type: 'card.action.trigger',
      create_time: '1765809000000',
    },
    event: {
      operator: { open_id: operator },
      token: 'card-callback-token',
      action: {
        tag: 'button',
        value: {
          protocol: 'agent_hitl_v1',
          request_id: requestId,
          source_bot: 'reporter',
          choice_id: 'plan_a',
        },
      },
      context: {
        open_message_id: 'om_card_1',
        open_chat_id: 'oc_chat_1',
      },
    },
  };
}

test('S2-T2: authorized actor resolves normally with full flow', async (t) => {
  const { handler, forwarded, patched } = authSetup(t);
  const response = await handler(cardEventFor('req_auth_1', 'ou_owner11'));
  assert.equal(response.toast.type, 'info');
  assert.equal(forwarded.length, 1, 'webhook forwarded once');
  assert.equal(patched.length, 1, 'card patched once');
});

test('S2-T2: restricted actor is rejected fail-closed with zero writes', async (t) => {
  const { handler, store, request, forwarded, patched, dedupeKeys } = authSetup(t);
  const revisionsBefore = countStoreRevisions(store, request.request_id);
  const response = await handler(cardEventFor('req_auth_1', 'ou_stranger'));
  assert.deepEqual(response, {
    toast: { type: 'warning', content: '仅指定审批人可操作此决策' },
  });
  assert.equal(forwarded.length, 0, 'no webhook forward');
  assert.equal(patched.length, 0, 'no card patch');
  assert.equal(dedupeKeys.size, 0, 'dedupe cache untouched');
  assert.equal(
    countStoreRevisions(store, request.request_id),
    revisionsBefore,
    'store revision count unchanged (zero writes)',
  );
  assert.equal(store.get(request.request_id).status, 'pending', 'still pending');
});

test('S2-T2: missing open_id actor is rejected fail-closed (zero writes)', async (t) => {
  const { handler, store, request, forwarded, patched } = authSetup(t);
  const event = cardEventFor('req_auth_1', undefined);
  delete event.event.operator.open_id;
  const revisionsBefore = countStoreRevisions(store, request.request_id);
  const response = await handler(event);
  assert.equal(response.toast.type, 'warning', 'fail-closed warning toast');
  assert.ok(
    !JSON.stringify(response).includes('ou_owner11'),
    'toast never echoes the allowlist',
  );
  assert.equal(forwarded.length, 0);
  assert.equal(patched.length, 0);
  assert.equal(
    countStoreRevisions(store, request.request_id),
    revisionsBefore,
    'store revision count unchanged',
  );
});

test('S2-T2: rejection emits exactly one unauthorized_attempt audit event carrying actor open_id', async (t) => {
  const recorded = [];
  const auditLog = {
    record: (event) => recorded.push(event),
  };
  const { handler } = authSetup(t, { auditRecorder: auditLog });
  await handler(cardEventFor('req_auth_1', 'ou_stranger'));
  assert.equal(recorded.length, 1, 'exactly one audit append');
  const event = recorded[0];
  assert.equal(event.event, 'unauthorized_attempt');
  assert.equal(event.request_id, 'req_auth_1');
  assert.equal(event.actor_open_id, 'ou_stranger', 'raw actor open_id handed to the audit log for HMAC');
});

test('S2-T2: real audit log hashes the actor and never persists the raw open_id', async (t) => {
  const dir = tmpDir(t);
  const auditPath = path.join(dir, 'audit.jsonl');
  const auditLog = createAuditLog({ filePath: auditPath, salt: 'r2salt-auth' });
  const { handler } = authSetup(t, { auditRecorder: auditLog });
  await handler(cardEventFor('req_auth_1', 'ou_stranger'));
  const events = auditLog.readEvents();
  assert.equal(events.length, 1, 'exactly one persisted event');
  const event = events[0];
  assert.equal(event.event, 'unauthorized_attempt');
  assert.equal(event.request_id, 'req_auth_1');
  assert.match(event.actor_hash, /^[0-9a-f]{64}$/, 'HMAC-SHA256 hex actor_hash');
  assert.equal(event.actor_open_id_display, 'ou_s****nger');
  assert.ok(
    !JSON.stringify(event).includes('ou_stranger'),
    'raw open_id never persisted',
  );
});

test('S2-T2: request without allowed_approvers lets any allowlisted actor proceed', async (t) => {
  const { handler, forwarded } = authSetup(t, {
    requestOverrides: { allowed_approvers: undefined },
  });
  // Seed store drops the field when undefined; re-register without it.
  const response = await handler(cardEventFor('req_auth_1', 'ou_owner11'));
  assert.equal(response.toast.type, 'info');
  assert.equal(forwarded.length, 1);
});

test('S2-T2: rejection on an already-resolved card also fails closed before terminal reads', async (t) => {
  const { handler, store, request } = authSetup(t);
  store.resolve(request.request_id, {
    choice_id: 'plan_a',
    operator_id: 'ou_owner',
    operator_name: 'Owner',
    at: '2026-12-15T14:31:00.000Z',
  });
  const revisionsBefore = countStoreRevisions(store, request.request_id);
  const response = await handler(cardEventFor('req_auth_1', 'ou_stranger'));
  assert.deepEqual(response, {
    toast: { type: 'warning', content: '仅指定审批人可操作此决策' },
  });
  assert.ok(
    !JSON.stringify(response).includes('ou_owner'),
    'toast never echoes the allowlist',
  );
  assert.equal(countStoreRevisions(store, request.request_id), revisionsBefore);
});

test('S2-T2: rejection toast never echoes allowlist contents, ids or count', async (t) => {
  const { handler } = authSetup(t);
  const response = await handler(cardEventFor('req_auth_1', 'ou_stranger'));
  const text = JSON.stringify(response);
  assert.ok(!text.includes('ou_aaaa11'));
  assert.ok(!text.includes('ou_owner'));
  assert.ok(!text.includes('2'), 'no count leak');
  assert.ok(text.includes('仅指定审批人可操作此决策'));
});
