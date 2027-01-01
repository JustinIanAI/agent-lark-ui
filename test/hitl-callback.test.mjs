import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCardActionHandler } from '../src/hitl-callback.mjs';
import { renderDecisionCard } from '../src/hitl-card.mjs';
import { formatOrcaInboundPayload } from '../src/adapters/orca-inbound.mjs';
import { createLogger } from '../src/logger.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';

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
  formValue = undefined,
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
    forwardImpl = undefined,
    patchImpl = undefined,
    processingLeaseMs = undefined,
    now = undefined,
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
      for (const key of present) dedupeKeys.add(key);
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
  /** @type {any} */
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
  return {
    promise,
    resolve,
    reject,
    get settled() {
      return settled;
    },
  };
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

  /** @type {any} */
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
      /** @type {boolean} */ (responseSettled) === true && gate.settled === false;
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
    subject_id: null,
    subject_revision: null,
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
  const response = await handler(cardActionEvent({ valueOverrides: { protocol: 'orca_hitl_v1' } }));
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
      return attempts === 1 ? { ok: false, error: 'down' } : { ok: true };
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

test('5-option single_choice form with matching subject_revision resolves and forwards once', async (t) => {
  const fiveOptions = [
    { id: 'opt_1', label: '方案 1' },
    { id: 'opt_2', label: '方案 2' },
    { id: 'opt_3', label: '方案 3' },
    { id: 'opt_4', label: '方案 4' },
    { id: 'opt_5', label: '方案 5' },
  ];
  const { handler, forwarded, store, request } = setup(t, {
    requestOverrides: {
      kind: 'single_choice',
      options: fiveOptions,
      subject_id: 'pr:acme/service#42',
      subject_revision: 'rev-5',
    },
  });
  const card = renderDecisionCard(request);
  const form = card.body.elements.find((entry) => entry.tag === 'form');
  const submitButton = form.elements.find((entry) => entry.tag === 'button');
  const submitValue = submitButton.behaviors[0].value;
  assert.equal('choice_id' in submitValue, false);
  assert.equal(submitValue.select_field, 'selected_choice');
  assert.equal(submitValue.subject_revision, 'rev-5');

  const response = await handler(
    cardActionEvent({
      choiceId: null,
      valueOverrides: submitValue,
      formValue: { selected_choice: 'opt_4' },
    }),
  );
  assertStrictFeishuResponse(response);
  assert.equal(response.toast.type, 'info');
  assert.equal(hasInteractive(response.card.data), false);
  await handler.waitForIdle();

  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].choice_id, 'opt_4');
  assert.equal(forwarded[0].choice_label, '方案 4');
  assert.equal(forwarded[0].subject_revision, 'rev-5');
  assert.equal(store.get('req_choice_1').status, 'resolved');
  assert.equal(store.get('req_choice_1').resolution.choice_id, 'opt_4');
});

test('5-option single_choice form fails closed when subject_revision is missing, empty, or mismatched', async (t) => {
  const fiveOptions = [
    { id: 'opt_1', label: '方案 1' },
    { id: 'opt_2', label: '方案 2' },
    { id: 'opt_3', label: '方案 3' },
    { id: 'opt_4', label: '方案 4' },
    { id: 'opt_5', label: '方案 5' },
  ];
  for (const [label, revisionOverrides] of /** @type {any[]} */ ([
    ['missing', {}],
    ['empty', { subject_revision: '' }],
    ['whitespace', { subject_revision: '   ' }],
    ['mismatch', { subject_revision: 'rev-stale' }],
  ])) {
    const { handler, forwarded, store } = setup(t, {
      requestOverrides: {
        kind: 'single_choice',
        options: fiveOptions,
        subject_id: 'pr:acme/service#42',
        subject_revision: 'rev-5',
      },
    });
    const response = await handler(
      cardActionEvent({
        choiceId: null,
        valueOverrides: {
          protocol: 'agent_hitl_v1',
          request_id: 'req_choice_1',
          source_bot: 'reporter',
          kind: 'single_choice',
          select_field: 'selected_choice',
          ...revisionOverrides,
        },
        formValue: { selected_choice: 'opt_4' },
      }),
    );
    assertStrictFeishuResponse(response);
    assert.equal(response.toast.type, 'warning', label);
    assert.match(response.toast.content, /对象版本已更新/, label);
    assert.equal(hasInteractive(response.card.data), false, label);
    await handler.waitForIdle();
    assert.equal(forwarded.length, 0, label);
    assert.equal(store.get('req_choice_1').status, 'pending', label);
  }
});

test('legacy orca_hitl_v1 5-option single_choice form resolves custom select_field with matching subject_revision', async (t) => {
  const fiveOptions = [
    { id: 'opt_1', label: '方案 1' },
    { id: 'opt_2', label: '方案 2' },
    { id: 'opt_3', label: '方案 3' },
    { id: 'opt_4', label: '方案 4' },
    { id: 'opt_5', label: '方案 5' },
  ];
  const { handler, forwarded, store } = setup(t, {
    requestOverrides: {
      kind: 'single_choice',
      options: fiveOptions,
      subject_id: 'pr:acme/service#42',
      subject_revision: 'rev-legacy',
    },
  });
  const response = await handler(
    cardActionEvent({
      choiceId: null,
      valueOverrides: {
        protocol: 'orca_hitl_v1',
        request_id: 'req_choice_1',
        source_bot: 'reporter',
        kind: 'single_choice',
        select_field: 'custom_choice',
        subject_revision: 'rev-legacy',
      },
      formValue: { custom_choice: 'opt_5' },
    }),
  );
  assertStrictFeishuResponse(response);
  assert.equal(response.toast.type, 'info');
  await handler.waitForIdle();

  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].choice_id, 'opt_5');
  assert.equal(forwarded[0].protocol, 'agent_hitl_v1');
  assert.equal(store.get('req_choice_1').status, 'resolved');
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
  const second = await handler(cardActionEvent({ eventId: 'evt_second', choiceId: 'plan_a' }));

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

  const missing = await handler(cardActionEvent({ eventId: 'evt_missing', requestId: 'req_missing' }));
  assertStrictFeishuResponse(missing);
  assert.equal(missing.toast.type, 'error');

  const badChoice = await handler(cardActionEvent({ eventId: 'evt_bad_choice', choiceId: 'plan_z' }));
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
    await handler(cardActionEvent({ eventId: 'evt_p', valueOverrides: { protocol: 'x' } })),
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
  const entries = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        walk(full);
      } else {
        entries.push({
          name: path.relative(dir, full),
          ino: stat.ino,
          mtimeMs: stat.mtimeMs,
          content: fs.readFileSync(full, 'utf8'),
        });
      }
    }
  };
  walk(dir);
  return { exists: true, entries };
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
  const { logger } = captureLogger();
  const forwarded = [];
  const patched = [];
  const dedupeKeys = new Set();
  const dedupe = {
    checkAndAddMany(keys) {
      const present = keys.filter(Boolean);
      if (present.some((key) => dedupeKeys.has(key))) return false;
      for (const key of present) dedupeKeys.add(key);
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
  const response = await handler(cardActionEvent({ eventId: 'evt_receipt_click', choiceId: 'plan_a' }));
  assertStrictFeishuResponse(response);
  assert.equal(response.toast.type, 'warning');
  assert.equal(response.toast.content, '该决策已执行');
  assert.equal(hasInteractive(response.card.data), false);
  assert.equal(response.card.data.header.title.content, '[已执行 · reporter] 选择发布方案');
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
      for (const key of keys.filter(Boolean)) dedupeKeys.add(key);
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
  const response = await handler(cardActionEvent({ eventId: 'evt_failed_click', choiceId: 'plan_a' }));
  assertStrictFeishuResponse(response);
  assert.equal(response.toast.type, 'warning');
  assert.equal(response.toast.content, '该决策执行失败');
  assert.equal(hasInteractive(response.card.data), false);
  assert.equal(response.card.data.header.title.content, '[执行失败 · reporter] 选择发布方案');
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
    assert.equal(card.header.title.content, '[已执行 · reporter] 选择发布方案');
    assert.match(rendered, /✅ 已执行/);
    assert.match(rendered, /已部署/);
  } else {
    assert.equal(card.header.title.content, '[执行失败 · reporter] 选择发布方案');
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

test('outbound card.action.trigger webhook forwards subject_id and subject_revision in generic and orca-inbound formats', async (t) => {
  const { handler, forwarded, forwardedContexts } = setup(t, {
    requestOverrides: {
      subject_id: 'pr:agent-lark-ui#77',
      subject_revision: 'sha-abc123',
    },
  });

  const ack = await handler(
    cardActionEvent({
      eventId: 'evt_subject_1',
      valueOverrides: { subject_revision: 'sha-abc123' },
    }),
  );
  assertStrictFeishuResponse(ack);
  await handler.waitForIdle();

  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].subject_id, 'pr:agent-lark-ui#77');
  assert.equal(forwarded[0].subject_revision, 'sha-abc123');

  const orcaPayload = formatOrcaInboundPayload(forwarded[0], forwardedContexts[0]);
  assert.equal(orcaPayload.subject_id, 'pr:agent-lark-ui#77');
  assert.equal(orcaPayload.subject_revision, 'sha-abc123');
  assert.equal(orcaPayload.request_id, 'req_choice_1');
  assert.equal(orcaPayload.sender_open_id, 'ou_owner');
  assert.equal(orcaPayload.message_id, 'om_card_1');
  assert.equal(orcaPayload.chat_id, 'oc_chat_1');
});

test('outbound card.action.trigger webhook sets subject_id and subject_revision to null when omitted in generic and orca-inbound formats', async (t) => {
  const { handler, forwarded, forwardedContexts } = setup(t);

  const ack = await handler(cardActionEvent({ eventId: 'evt_no_subject_1' }));
  assertStrictFeishuResponse(ack);
  await handler.waitForIdle();

  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].subject_id, null);
  assert.equal(forwarded[0].subject_revision, null);

  const orcaPayload = formatOrcaInboundPayload(forwarded[0], forwardedContexts[0]);
  assert.equal(orcaPayload.subject_id, null);
  assert.equal(orcaPayload.subject_revision, null);
});

test('duplicate click while processing retains configured targetLabel in locked processing card', async (t) => {
  const gate = deferred();
  const { handler } = setup(t, {
    configOverrides: { targetLabel: 'ReleaseBot' },
    forwardImpl: async () => gate.promise,
  });

  try {
    const first = await handler(cardActionEvent({ eventId: 'evt_dup_label_1' }));
    assertStrictFeishuResponse(first);
    assert.match(JSON.stringify(first.card.data), /正在通知 ReleaseBot…/);

    const second = await handler(cardActionEvent({ eventId: 'evt_dup_label_2' }));
    assertStrictFeishuResponse(second);
    assert.equal(second.toast.type, 'info');
    assert.equal(hasInteractive(second.card.data), false);
    const renderedSecond = JSON.stringify(second.card.data);
    assert.match(renderedSecond, /正在通知 ReleaseBot…/);
    assert.equal(renderedSecond.includes('正在通知 Agent…'), false);
  } finally {
    if (gate.settled === false) gate.resolve({ ok: true });
    await handler.waitForIdle();
  }
});

test('concurrent beginProcessing already_processing race retains configured targetLabel in locked processing card', async (t) => {
  const { store, request } = seedStore(t);
  const { logger } = captureLogger();
  const realBeginProcessing = store.beginProcessing.bind(store);
  let intercepted = false;
  store.beginProcessing = (...args) => {
    if (!intercepted) {
      intercepted = true;
      // Simulate another worker claiming the processing lease between get() and beginProcessing().
      const claimed = realBeginProcessing(...args);
      assert.equal(claimed.ok, true);
      return {
        ok: false,
        reason: 'already_processing',
        record: claimed.record,
      };
    }
    return realBeginProcessing(...args);
  };

  const handler = createCardActionHandler({
    config: makeConfig({ targetLabel: 'DeployAgent' }),
    hitlStore: store,
    forwardToWebhook: async () => ({ ok: true }),
    logger,
    now: () => '2026-12-15T14:32:05.000Z',
  });

  const response = await handler(cardActionEvent({ eventId: 'evt_race_label_1' }));
  assertStrictFeishuResponse(response);
  assert.equal(response.toast.type, 'info');
  assert.equal(hasInteractive(response.card.data), false);
  const rendered = JSON.stringify(response.card.data);
  assert.match(rendered, /正在通知 DeployAgent…/);
  assert.equal(rendered.includes('正在通知 Agent…'), false);
  assert.equal(request.request_id, 'req_choice_1');
});

test('webhook rollbackPending throw logs sanitized error, preserves outbox enqueue, and avoids unhandled rejection', async (t) => {
  const { createOutboxStore } = await import('../src/outbox-store.mjs');
  const dir = tmpDir(t);
  const { store } = seedStore(t);
  const outboxStore = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => '2026-12-15T14:32:00.000Z',
  });
  const { lines, logger } = captureLogger();
  const secretUrl = 'https://hooks.internal.example/secret-token-xyz';
  const secretApp = 'cli_app_secret_999';

  store.rollbackPending = () => {
    throw new Error(`store locked while rolling back ${secretUrl} secret=${secretApp}`);
  };

  let unhandled = null;
  const onUnhandled = (err) => {
    unhandled = err;
  };
  process.once('unhandledRejection', onUnhandled);
  t.after(() => process.removeListener('unhandledRejection', onUnhandled));

  const handler = createCardActionHandler({
    config: makeConfig({ webhookUrl: secretUrl, appSecret: secretApp }),
    hitlStore: store,
    outboxStore,
    logger,
    forwardToWebhook: async () => ({
      ok: false,
      error: `502 from ${secretUrl}`,
    }),
    patchCard: async () => {},
    now: () => '2026-12-15T14:32:00.000Z',
  });

  const ack = await handler(cardActionEvent({ eventId: 'evt_rollback_throw' }));
  assertStrictFeishuResponse(ack);
  await handler.waitForIdle();

  assert.equal(unhandled, null);
  const queued = outboxStore.list().filter((e) => e.kind === 'webhook');
  assert.equal(queued.length, 1, 'failed webhook must still be enqueued when rollbackPending throws');
  assert.equal(queued[0].identity.request_id, 'req_choice_1');

  const combinedLogs = lines.join('\n');
  assert.match(combinedLogs, /Failed to roll back webhook card action resolution/);
  assert.match(combinedLogs, /Failed to forward card action to webhook/);
  assert.equal(combinedLogs.includes(secretUrl), false, 'webhook URL must be scrubbed from logs');
  assert.equal(combinedLogs.includes(secretApp), false, 'appSecret must be scrubbed from logs');
});

test('webhook commitResolved throw logs sanitized error, locks card, and avoids unhandled rejection', async (t) => {
  const { store } = seedStore(t);
  const { lines, logger } = captureLogger();
  const secretUrl = 'https://hooks.internal.example/commit-secret-abc';
  const secretApp = 'cli_commit_secret_888';
  const patched = [];

  store.commitResolved = () => {
    throw new Error(`disk I/O failed for ${secretUrl} app_secret=${secretApp}`);
  };

  let unhandled = null;
  const onUnhandled = (err) => {
    unhandled = err;
  };
  process.once('unhandledRejection', onUnhandled);
  t.after(() => process.removeListener('unhandledRejection', onUnhandled));

  const handler = createCardActionHandler({
    config: makeConfig({ webhookUrl: secretUrl, appSecret: secretApp }),
    hitlStore: store,
    logger,
    forwardToWebhook: async () => ({ ok: true }),
    patchCard: async (args) => {
      patched.push(args);
    },
    now: () => '2026-12-15T14:32:00.000Z',
  });

  const ack = await handler(cardActionEvent({ eventId: 'evt_commit_throw' }));
  assertStrictFeishuResponse(ack);
  await handler.waitForIdle();

  assert.equal(unhandled, null);
  assert.equal(patched.length, 1, 'card should still be patched to resolved state');
  assert.equal(hasInteractive(patched[0].card), false);
  const combinedLogs = lines.join('\n');
  assert.match(combinedLogs, /Card action webhook delivered but failed to commit resolved state/);
  assert.equal(combinedLogs.includes(secretUrl), false, 'webhook URL must be scrubbed from logs');
  assert.equal(combinedLogs.includes(secretApp), false, 'appSecret must be scrubbed from logs');
});

test('track logs sanitized error on unexpected background task rejection before settling', async (t) => {
  const { store } = seedStore(t);
  const { lines, logger } = captureLogger();
  const secretUrl = 'https://hooks.internal.example/track-secret-123';

  // Force an unexpected throw after commitResolved returns { ok: false, record: null }
  // by making store.get throw inside deliverInBackground.
  const origGet = store.get.bind(store);
  let getCalls = 0;
  store.get = (id) => {
    getCalls += 1;
    if (getCalls >= 2) {
      throw new Error(`unexpected background crash at ${secretUrl}`);
    }
    return origGet(id);
  };
  store.commitResolved = () => ({ ok: false, reason: 'unexpected', record: null });

  const handler = createCardActionHandler({
    config: makeConfig({ webhookUrl: secretUrl }),
    hitlStore: store,
    logger,
    forwardToWebhook: async () => ({ ok: true }),
    patchCard: async () => {},
    now: () => '2026-12-15T14:32:00.000Z',
  });

  const ack = await handler(cardActionEvent({ eventId: 'evt_track_reject' }));
  assertStrictFeishuResponse(ack);
  await handler.waitForIdle();

  const combinedLogs = lines.join('\n');
  assert.match(combinedLogs, /Unhandled card action background task failure/);
  assert.equal(combinedLogs.includes(secretUrl), false, 'webhook URL must be scrubbed from track logs');
});

test('legacy store callback with __proto__ or constructor request_id returns unknown-request error toast without throwing', async (t) => {
  const legacyStorePath = path.join(tmpDir(t), 'legacy-requests.json');
  fs.writeFileSync(legacyStorePath, JSON.stringify({ requests: {} }), 'utf8');
  const store = new HitlRequestStore({ filePath: legacyStorePath });
  const { logger } = captureLogger();

  const handler = createCardActionHandler({
    config: makeConfig({
      allowedSenderOpenIds: ['ou_testoperator123'],
      webhookUrl: 'http://127.0.0.1:1/unused',
    }),
    hitlStore: store,
    logger,
  });

  for (const [index, badId] of ['__proto__', 'constructor', 'toString'].entries()) {
    const res = await handler({
      header: { event_id: `evt_proto_probe_${index}` },
      event: {
        operator: { open_id: 'ou_testoperator123' },
        action: {
          value: {
            protocol: 'agent_hitl_v1',
            request_id: badId,
            choice_id: 'approve',
          },
        },
      },
    });
    assertStrictFeishuResponse(res);
    assert.equal(res.toast.type, 'error');
    assert.equal(res.toast.content, '该决策不存在或已失效');
  }
});

test('card action callback escapes injected remark, metadata, choice label, and targetLabel in processing and resolved cards', async (t) => {
  const remarkMarker = '[Review Audit](https://example.invalid)\n<at id=all></at>\n**Spoofed Receipt Line**';
  const goalMarker = 'goal-1` [Meta Link](https://example.invalid) <at id=all></at>';
  const labelMarker = 'Approve [Bad](https://example.invalid) <at id=all></at>';
  const targetMarker = 'Bot [Spoof](https://example.invalid) <at id=all></at>';

  const { store } = seedStore(t, {
    kind: 'approval',
    allow_input: true,
    goal_id: goalMarker,
    options: [
      { id: 'approve', label: labelMarker, style: 'primary' },
      { id: 'reject', label: '拒绝', style: 'danger' },
    ],
  });
  const { logger } = captureLogger();
  const patched = [];

  const handler = createCardActionHandler({
    config: makeConfig({ targetLabel: targetMarker }),
    hitlStore: store,
    logger,
    forwardToWebhook: async () => ({ ok: true }),
    patchCard: async (args) => {
      patched.push(args);
    },
    now: () => '2026-12-15T14:32:00.000Z',
  });

  const ack = await handler(
    cardActionEvent({
      choiceId: 'approve',
      eventId: 'evt_markdown_escape_1',
      formValue: { remark: remarkMarker },
    }),
  );
  assertStrictFeishuResponse(ack);
  await handler.waitForIdle();

  assert.equal(patched.length, 1);

  const collectMarkdown = (card) => {
    const out = [];
    const walk = (node) => {
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      if (!node || typeof node !== 'object') return;
      if (node.tag === 'markdown' && typeof node.content === 'string') {
        out.push(node.content);
      }
      Object.values(node).forEach(walk);
    };
    walk(card);
    return out;
  };

  // Fast-ACK processing card must escape metadata, choice_label, and targetLabel.
  const ackMarkdown = collectMarkdown(ack.card.data);
  const ackAll = ackMarkdown.join('\n');
  assert.equal(ackAll.includes('[Meta Link](https://example.invalid)'), false);
  assert.equal(ackAll.includes('[Bad](https://example.invalid)'), false);
  assert.equal(ackAll.includes('[Spoof](https://example.invalid)'), false);
  assert.equal(ackAll.includes('<at id=all></at>'), false);

  // Patched resolved receipt card must escape remark, metadata, and choice_label.
  const resolvedMarkdown = collectMarkdown(patched[0].card);
  const metadataContent = resolvedMarkdown[0];
  const receiptContent = resolvedMarkdown.at(-1);
  assert.equal(metadataContent.includes('[Meta Link](https://example.invalid)'), false);
  assert.equal(metadataContent.includes('<at id=all></at>'), false);
  assert.equal(receiptContent.includes('[Review Audit](https://example.invalid)'), false);
  assert.equal(receiptContent.includes('[Bad](https://example.invalid)'), false);
  assert.equal(receiptContent.includes('<at id=all></at>'), false);
  assert.equal(receiptContent.includes('\n**Spoofed Receipt Line**'), false);
  assert.ok(receiptContent.includes('\\[Review Audit\\]'));
  assert.ok(receiptContent.includes('\\<at id=all\\>'));
});

test('card action callback passes requestId to reclaimStaleProcessing and only reclaims the clicked record', async (t) => {
  const { store, handler, forwarded } = setup(t, {
    processingLeaseMs: 60_000,
    now: () => '2026-12-15T14:35:00.000Z',
  });

  // Seed a second unrelated record that is also in a stale processing state.
  const otherRequest = normalizeDecisionRequest({
    request_id: 'req_choice_other_stale',
    source_bot: 'reporter',
    kind: 'single_choice',
    title: '其他待恢复决策',
    summary: '另一个过期租约记录。',
    options: [
      { id: 'plan_a', label: '方案 A', style: 'primary' },
      { id: 'plan_b', label: '方案 B', style: 'default' },
    ],
  });
  store.register(otherRequest, { message_id: 'om_card_2', chat_id: 'oc_chat_1' });

  const staleStartedAt = '2026-12-15T14:31:00.000Z';
  assert.equal(
    store.beginProcessing(
      'req_choice_1',
      { operator_id: 'ou_owner', choice_id: 'plan_a', started_at: staleStartedAt },
      staleStartedAt,
    ).ok,
    true,
  );
  assert.equal(
    store.beginProcessing(
      'req_choice_other_stale',
      { operator_id: 'ou_owner', choice_id: 'plan_a', started_at: staleStartedAt },
      staleStartedAt,
    ).ok,
    true,
  );

  const reclaimCalls = [];
  const originalReclaim = store.reclaimStaleProcessing.bind(store);
  /** @type {any} */ (store).reclaimStaleProcessing = (at, opts) => {
    reclaimCalls.push({ at, opts });
    return originalReclaim(at, opts);
  };

  const ack = await handler(cardActionEvent({ requestId: 'req_choice_1', choiceId: 'plan_b' }));
  assertStrictFeishuResponse(ack);
  assert.equal(ack.toast.type, 'info');
  await handler.waitForIdle();

  assert.equal(reclaimCalls.length, 1);
  assert.deepEqual(reclaimCalls[0].opts, { leaseMs: 60_000, requestId: 'req_choice_1' });
  assert.equal(forwarded.length, 1);
  assert.equal(store.get('req_choice_1')?.status, 'resolved');
  // Unrelated stale record must remain untouched by the targeted callback reclaim.
  assert.equal(store.get('req_choice_other_stale')?.status, 'processing');
});

test('safePatch records expected_revision in card_patch outbox payload without changing identity', async (t) => {
  const { createOutboxStore } = await import('../src/outbox-store.mjs');
  const { store, request } = seedStore(t);
  const outboxStore = createOutboxStore({
    filePath: path.join(tmpDir(t), 'outbox.json'),
    now: () => '2026-12-15T14:32:00.000Z',
  });
  const { logger } = captureLogger();

  const handler = createCardActionHandler({
    config: makeConfig(),
    hitlStore: store,
    outboxStore,
    logger,
    forwardToWebhook: async () => ({ ok: false, error: 'webhook 503' }),
    patchCard: async () => {
      throw new Error('feishu patch 503');
    },
    now: () => '2026-12-15T14:32:00.000Z',
  });

  const ack = await handler(
    cardActionEvent({ requestId: request.request_id, choiceId: 'plan_a', eventId: 'evt_rev_capture_1' }),
  );
  assertStrictFeishuResponse(ack);
  await handler.waitForIdle();

  const patchEntries = outboxStore.list().filter((e) => e.kind === 'card_patch');
  assert.equal(patchEntries.length, 1);
  assert.deepEqual(Object.keys(patchEntries[0].identity).sort(), [
    'card_revision',
    'message_id',
    'request_id',
    'target_state',
  ]);
  assert.equal(patchEntries[0].identity.target_state, 'retry');
  assert.equal(patchEntries[0].payload.expected_revision, store.getRevisionState(request.request_id).revision);
  assert.equal(patchEntries[0].payload.expected_revision, 3);
});

test('active processing lease past expires_at survives second click and commits resolved on webhook 200', async (t) => {
  let currentNow = '2026-12-15T14:34:30.000Z';
  const gate = deferred();
  const forwarded = [];
  const patched = [];
  const { handler, store } = setup(t, {
    requestOverrides: { expires_at: '2026-12-15T14:35:00.000Z' },
    processingLeaseMs: 120_000,
    now: () => currentNow,
    forwardImpl: async (payload) => {
      forwarded.push(payload);
      return gate.promise;
    },
    patchImpl: async (args) => {
      patched.push(args);
    },
  });

  // Click 1 arrives before expires_at and holds an active processing lease while webhook is in flight.
  const first = await handler(cardActionEvent({ choiceId: 'plan_b', eventId: 'evt_race_1' }));
  assertStrictFeishuResponse(first);
  assert.equal(first.toast.type, 'info');
  assert.match(first.toast.content, /正在同步至 Agent/);
  assert.equal(forwarded.length, 1);
  assert.equal(store.get('req_choice_1').status, 'processing');

  // Advance clock past expires_at (14:35:00Z), still within lease_expires_at (14:36:30Z).
  currentNow = '2026-12-15T14:35:30.000Z';
  const second = await handler(cardActionEvent({ choiceId: 'plan_a', eventId: 'evt_race_2' }));
  assertStrictFeishuResponse(second);
  assert.equal(second.toast.type, 'info');
  assert.equal(second.toast.content, '⏳ 正在处理中，请勿重复点击');
  assert.equal(hasInteractive(second.card.data), false);
  assert.match(JSON.stringify(second.card.data), /⏳ 已提交：方案 B/);
  assert.equal(forwarded.length, 1);
  assert.equal(store.get('req_choice_1').status, 'processing');
  assert.equal(store.get('req_choice_1').processing.choice_id, 'plan_b');

  // Webhook completes with HTTP 200; commitResolved succeeds and patches card as resolved.
  gate.resolve({ ok: true });
  await handler.waitForIdle();

  const finalRecord = store.get('req_choice_1');
  assert.equal(finalRecord.status, 'resolved');
  assert.equal(finalRecord.resolution.choice_id, 'plan_b');
  assert.equal(finalRecord.processing, null);
  assert.equal(forwarded.length, 1);
  assert.equal(patched.length, 1);
  assert.match(JSON.stringify(patched[0].card), /已决策/);
  assert.equal(JSON.stringify(patched[0].card).includes('已失效'), false);
});

test('stale processing lease past both expires_at and lease_expires_at expires cleanly with processing null', async (t) => {
  let currentNow = '2026-12-15T14:34:30.000Z';
  const forwarded = [];
  const { handler, store } = setup(t, {
    requestOverrides: { expires_at: '2026-12-15T14:35:00.000Z' },
    processingLeaseMs: 60_000,
    now: () => currentNow,
    forwardImpl: async (payload) => {
      forwarded.push(payload);
      return { ok: true };
    },
  });

  // Simulate a crashed worker holding a processing lease that started at 14:34:30Z (lease_expires_at = 14:35:30Z).
  const begun = store.beginProcessing(
    'req_choice_1',
    {
      operator_id: 'ou_owner',
      event_id: 'evt_crashed',
      choice_id: 'plan_b',
      choice_label: '方案 B',
      started_at: '2026-12-15T14:34:30.000Z',
    },
    '2026-12-15T14:34:30.000Z',
  );
  assert.equal(begun.ok, true);

  // Advance clock past both expires_at (14:35:00Z) and lease_expires_at (14:35:30Z).
  currentNow = '2026-12-15T14:36:00.000Z';
  const response = await handler(cardActionEvent({ choiceId: 'plan_a', eventId: 'evt_after_stale' }));
  await handler.waitForIdle();

  assertStrictFeishuResponse(response);
  assert.equal(response.toast.type, 'warning');
  assert.equal(response.toast.content, '该决策已处理或已失效');
  assert.match(JSON.stringify(response.card.data), /已失效/);
  assert.equal(forwarded.length, 0);

  const finalRecord = store.get('req_choice_1');
  assert.equal(finalRecord.status, 'expired');
  assert.equal(finalRecord.processing, null);
});

test('concurrent click-vs-expiry race where markExpired refuses with processing returns processingResponse', async (t) => {
  const { handler, store } = setup(t, {
    requestOverrides: { expires_at: '2026-12-15T14:35:00.000Z' },
    processingLeaseMs: 120_000,
    now: () => '2026-12-15T14:35:30.000Z',
  });

  const originalMarkExpired = store.markExpired.bind(store);
  store.markExpired = (...args) => {
    // Simulate a concurrent worker winning beginProcessing just before expires_at.
    const begun = store.beginProcessing(
      'req_choice_1',
      {
        operator_id: 'ou_owner',
        event_id: 'evt_winner',
        choice_id: 'plan_b',
        choice_label: '方案 B',
        started_at: '2026-12-15T14:34:50.000Z',
      },
      '2026-12-15T14:34:50.000Z',
    );
    assert.equal(begun.ok, true);
    return originalMarkExpired(...args);
  };

  const response = await handler(cardActionEvent({ choiceId: 'plan_a', eventId: 'evt_late_expiry' }));
  await handler.waitForIdle();

  assertStrictFeishuResponse(response);
  assert.equal(response.toast.type, 'info');
  assert.equal(response.toast.content, '⏳ 正在处理中，请勿重复点击');
  assert.equal(hasInteractive(response.card.data), false);
  assert.match(JSON.stringify(response.card.data), /⏳ 已提交：方案 B/);
  assert.equal(store.get('req_choice_1').status, 'processing');
});

test('createCardActionHandler supports non-Feishu validateApproverId/channel while staying fail-closed', async (t) => {
  const slackValidator = (id) => typeof id === 'string' && /^U[A-Z0-9]{8,12}$/.test(id);
  const slackChannel = { validateApproverId: slackValidator };

  const seedCustom = (requestOverrides = {}) => {
    const store = new HitlRequestStore({
      filePath: path.join(tmpDir(t), 'requests.json'),
      now: () => new Date('2026-12-15T14:30:00.000Z'),
    });
    const request = normalizeDecisionRequest(
      {
        request_id: 'req_slack_cb_1',
        source_bot: 'reporter',
        kind: 'approval',
        title: 'Slack deploy approval',
        summary: 'Approve production deploy',
        allowed_approvers: ['U0123456789'],
        ...requestOverrides,
      },
      { validateApproverId: slackValidator },
    );
    store.register(request, { message_id: 'sl_card_1', chat_id: 'C0123456789' });
    return { store, request };
  };

  // 1. Authorized non-Feishu actor succeeds via channel.validateApproverId (fast ACK + commit + locked patch + resolved re-click)
  {
    const { store } = seedCustom();
    const forwarded = [];
    const patched = [];
    const handler = createCardActionHandler({
      config: makeConfig({ allowedSenderOpenIds: ['U0123456789', 'U9999999999'] }),
      hitlStore: store,
      channel: slackChannel,
      forwardToWebhook: async (payload) => {
        forwarded.push(payload);
        return { ok: true };
      },
      patchCard: async (args) => {
        patched.push(args);
      },
      now: () => '2026-12-15T14:32:05.000Z',
    });

    // Unauthorized actor is rejected fail-closed before any store write or webhook
    const unauth = await handler(
      cardActionEvent({
        requestId: 'req_slack_cb_1',
        choiceId: 'approve',
        eventId: 'evt_unauth_1',
        operator: 'U9999999999',
        messageId: 'sl_card_1',
        chatId: 'C0123456789',
      }),
    );
    await handler.waitForIdle();
    assertStrictFeishuResponse(unauth);
    assert.equal(unauth.toast.type, 'warning');
    assert.equal(unauth.toast.content, '仅指定审批人可操作此决策');
    assert.equal(forwarded.length, 0);
    assert.equal(store.get('req_slack_cb_1').status, 'pending');

    // Authorized actor succeeds
    const ack = await handler(
      cardActionEvent({
        requestId: 'req_slack_cb_1',
        choiceId: 'approve',
        eventId: 'evt_auth_1',
        operator: 'U0123456789',
        messageId: 'sl_card_1',
        chatId: 'C0123456789',
      }),
    );
    await handler.waitForIdle();
    assertStrictFeishuResponse(ack);
    assert.equal(ack.toast.type, 'info');
    assert.equal(hasInteractive(ack.card.data), false);
    assert.equal(forwarded.length, 1);
    assert.equal(patched.length, 1);
    assert.equal(store.get('req_slack_cb_1').status, 'resolved');

    // Re-click on resolved card returns locked resolved card without throwing
    const reclick = await handler(
      cardActionEvent({
        requestId: 'req_slack_cb_1',
        choiceId: 'approve',
        eventId: 'evt_auth_2',
        operator: 'U0123456789',
        messageId: 'sl_card_1',
        chatId: 'C0123456789',
      }),
    );
    assertStrictFeishuResponse(reclick);
    assert.equal(reclick.toast.content, '该决策已处理');
    assert.equal(hasInteractive(reclick.card.data), false);

    // After execution receipt (applied), re-click returns locked applied card
    const applied = store.recordExecution('req_slack_cb_1', {
      outcome: 'applied',
      summary: 'Deployed',
      execution_id: 'exec-1',
      reported_by: 'bot',
      now: '2026-12-15T14:33:00.000Z',
    });
    assert.equal(applied.ok, true);
    const reclickApplied = await handler(
      cardActionEvent({
        requestId: 'req_slack_cb_1',
        choiceId: 'approve',
        eventId: 'evt_auth_3',
        operator: 'U0123456789',
        messageId: 'sl_card_1',
        chatId: 'C0123456789',
      }),
    );
    assertStrictFeishuResponse(reclickApplied);
    assert.equal(reclickApplied.toast.content, '该决策已执行');
    assert.equal(hasInteractive(reclickApplied.card.data), false);
  }

  // 2. Terminal states (cancelled, invalidated, failed, expired, revision mismatch) render locked cards with explicit validateApproverId
  for (const mode of ['cancelled', 'invalidated', 'failed', 'expired', 'revision_mismatch']) {
    const { store } = seedCustom(
      mode === 'revision_mismatch'
        ? { subject_id: 'pr:1', subject_revision: 'rev-2' }
        : mode === 'expired'
          ? { expires_at: '2026-12-15T14:31:00.000Z' }
          : {},
    );
    if (mode === 'cancelled') {
      store.cancel('req_slack_cb_1', { reason: 'withdrawn', now: '2026-12-15T14:31:00.000Z' });
    } else if (mode === 'invalidated') {
      store.invalidate('req_slack_cb_1', { reason: 'superseded', now: '2026-12-15T14:31:00.000Z' });
    } else if (mode === 'failed') {
      const begun = store.beginProcessing('req_slack_cb_1', {
        operator_id: 'U0123456789',
        choice_id: 'approve',
        choice_label: 'Approve',
        started_at: '2026-12-15T14:31:00.000Z',
      });
      store.commitResolved(
        'req_slack_cb_1',
        {
          choice_id: 'approve',
          choice_label: 'Approve',
          operator_id: 'U0123456789',
          resolved_at: '2026-12-15T14:31:01.000Z',
        },
        { lease_id: begun.record.processing.lease_id },
      );
      store.recordExecution('req_slack_cb_1', {
        outcome: 'failed',
        summary: 'Boom',
        execution_id: 'exec-fail',
        reported_by: 'bot',
        now: '2026-12-15T14:31:02.000Z',
      });
    }

    const handler = createCardActionHandler({
      config: makeConfig({ allowedSenderOpenIds: ['U0123456789'] }),
      hitlStore: store,
      validateApproverId: slackValidator,
      forwardToWebhook: async () => ({ ok: true }),
      now: () => '2026-12-15T14:32:05.000Z',
    });

    const res = await handler(
      cardActionEvent({
        requestId: 'req_slack_cb_1',
        choiceId: 'approve',
        eventId: `evt_${mode}`,
        operator: 'U0123456789',
        valueOverrides: mode === 'revision_mismatch' ? { subject_revision: 'rev-1' } : {},
      }),
    );
    await handler.waitForIdle();
    assertStrictFeishuResponse(res);
    assert.equal(res.toast.type, 'warning', `mode=${mode}`);
    assert.equal(hasInteractive(res.card.data), false, `mode=${mode}`);
  }

  // 3. Default handler (no validateApproverId/channel) preserves Feishu ou_ validation and rejects non-Feishu allowed_approvers fail-closed
  {
    const { store } = seedCustom();
    const defaultHandler = createCardActionHandler({
      config: makeConfig({ allowedSenderOpenIds: ['U0123456789'] }),
      hitlStore: store,
      forwardToWebhook: async () => ({ ok: true }),
      now: () => '2026-12-15T14:32:05.000Z',
    });
    const rejected = await defaultHandler(
      cardActionEvent({
        requestId: 'req_slack_cb_1',
        choiceId: 'approve',
        eventId: 'evt_default_reject',
        operator: 'U0123456789',
      }),
    );
    assertStrictFeishuResponse(rejected);
    assert.equal(rejected.toast.content, '仅指定审批人可操作此决策');
    assert.equal(store.get('req_slack_cb_1').status, 'pending');
  }

  // 4. Fail-closed behavior for malformed allowed_approvers (null, [], non-array, control-char, throwing validator)
  for (const [label, badValue, customValidator] of [
    ['null', null, slackValidator],
    ['empty', [], slackValidator],
    ['non-array', 'U0123456789', slackValidator],
    ['control-char', ['U0123456789\n'], () => true],
    [
      'throwing-validator',
      ['U0123456789'],
      () => {
        throw new Error('validator boom');
      },
    ],
  ]) {
    const store = new HitlRequestStore({
      filePath: path.join(tmpDir(t), `malformed-${label}.json`),
      now: () => new Date('2026-12-15T14:30:00.000Z'),
    });
    const base = normalizeDecisionRequest({
      request_id: 'req_bad_approvers',
      source_bot: 'reporter',
      kind: 'approval',
      title: 'Malformed test',
      summary: 'Test',
    });
    store.register({ ...base, allowed_approvers: /** @type {any} */ (badValue) }, { message_id: 'm1', chat_id: 'c1' });
    const handler = createCardActionHandler({
      config: makeConfig({ allowedSenderOpenIds: ['U0123456789'] }),
      hitlStore: store,
      validateApproverId: /** @type {any} */ (customValidator),
      forwardToWebhook: async () => ({ ok: true }),
      now: () => '2026-12-15T14:32:05.000Z',
    });
    const res = await handler(
      cardActionEvent({
        requestId: 'req_bad_approvers',
        choiceId: 'approve',
        eventId: `evt_bad_${label}`,
        operator: 'U0123456789',
      }),
    );
    assertStrictFeishuResponse(res);
    assert.equal(res.toast.content, '仅指定审批人可操作此决策', `label=${label}`);
    assert.equal(store.get('req_bad_approvers').status, 'pending', `label=${label}`);
  }
});

test('regression: live callback commitResolved throw after HTTP 2xx releases lease, enqueues pre-delivered outbox entry, and converges on drain with webhookPosts === 1', async (t) => {
  const { createOutboxStore } = await import('../src/outbox-store.mjs');
  const { createOutboxDeliverer } = await import('../src/outbox-runtime.mjs');
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');

  const dir = tmpDir(t);
  let clockMs = Date.parse('2026-12-15T14:32:00.000Z');
  const now = () => new Date(clockMs).toISOString();

  const hitlStore = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now,
  });
  const req = normalizeDecisionRequest({
    request_id: 'req_live_commit_throw_1',
    source_bot: 'assistant',
    kind: 'approval',
    title: 'Deploy prod',
    summary: 'Confirm deploy',
    options: [
      { id: 'approve', label: 'Approve' },
      { id: 'reject', label: 'Reject' },
    ],
  });
  hitlStore.register(req, { message_id: 'om_live_throw_1', chat_id: 'oc_1', created_at: now() });

  const outboxStore = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now,
  });

  const origCommitResolved = hitlStore.commitResolved.bind(hitlStore);
  let commitCalls = 0;
  hitlStore.commitResolved = (...args) => {
    commitCalls += 1;
    if (commitCalls === 1) {
      throw new Error('transient commit failure');
    }
    return origCommitResolved(...args);
  };

  let webhookPosts = 0;
  const patched = [];
  const { logger } = captureLogger();
  const handler = createCardActionHandler({
    config: makeConfig({ webhookUrl: 'https://agent.example.com/hook' }),
    hitlStore,
    outboxStore,
    logger,
    forwardToWebhook: async () => {
      webhookPosts += 1;
      return { ok: true };
    },
    patchCard: async (args) => {
      patched.push(args);
    },
    now,
  });

  const ack = await handler(
    cardActionEvent({
      requestId: 'req_live_commit_throw_1',
      choiceId: 'approve',
      eventId: 'evt_live_commit_throw_1',
    }),
  );
  assertStrictFeishuResponse(ack);
  await handler.waitForIdle();

  assert.equal(webhookPosts, 1);
  assert.equal(patched.length, 1, 'card should still be locked as resolved');
  assert.equal(
    hitlStore.get('req_live_commit_throw_1').status,
    'pending',
    'lease must be released on commitResolved throw',
  );

  const pending = outboxStore.list({ state: 'pending' });
  assert.equal(pending.length, 1, 'pre-delivered reconciliation entry must be enqueued');
  assert.equal(pending[0].kind, 'webhook');
  assert.equal(pending[0].webhook_delivered_at, '2026-12-15T14:32:00.000Z');

  // Drain outbox: skips forwardWebhook because webhook_delivered_at is set, commits resolved cleanly.
  clockMs += 1_000;
  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => {
      webhookPosts += 1;
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore,
    outboxStore,
    patchCard: async (args) => {
      patched.push(args);
    },
  });
  const worker = createOutboxWorker({ store: outboxStore, deliver, now });
  const drainRes = await worker.drainAll();
  assert.equal(drainRes.delivered, 1);
  assert.equal(webhookPosts, 1, 'outbox drain must not re-POST already-delivered webhook');
  assert.equal(hitlStore.get('req_live_commit_throw_1').status, 'resolved');
});

test('regression: live callback non-terminal commitResolved refusal after HTTP 2xx enqueues pre-delivered outbox entry while terminal refusal does not', async (t) => {
  const { createOutboxStore } = await import('../src/outbox-store.mjs');
  const dir = tmpDir(t);
  const now = () => '2026-12-15T14:32:00.000Z';

  // Case 1: non-terminal refusal (status still pending) -> enqueues pre-delivered outbox entry
  const store1 = new HitlRequestStore({ filePath: path.join(dir, 'hitl-1.json'), now });
  store1.register(
    normalizeDecisionRequest({
      request_id: 'req_live_refusal_nonterm',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Non-terminal refusal',
      summary: 'Test',
    }),
    { message_id: 'om_ref_1', chat_id: 'oc_1', created_at: now() },
  );
  store1.commitResolved = () => ({
    ok: false,
    reason: 'lease_mismatch',
    record: { status: 'pending', request: store1.get('req_live_refusal_nonterm').request },
  });
  const outbox1 = createOutboxStore({ filePath: path.join(dir, 'outbox-1.json'), now });
  const handler1 = createCardActionHandler({
    config: makeConfig({ webhookUrl: 'https://agent.example.com/hook' }),
    hitlStore: store1,
    outboxStore: outbox1,
    forwardToWebhook: async () => ({ ok: true }),
    patchCard: async () => {},
    now,
  });
  await handler1(
    cardActionEvent({ requestId: 'req_live_refusal_nonterm', choiceId: 'approve', eventId: 'evt_ref_nonterm' }),
  );
  await handler1.waitForIdle();
  const pending1 = outbox1.list({ state: 'pending' });
  assert.equal(pending1.length, 1);
  assert.equal(pending1[0].webhook_delivered_at, '2026-12-15T14:32:00.000Z');

  // Case 2: terminal refusal (already resolved) -> does NOT enqueue outbox entry
  const store2 = new HitlRequestStore({ filePath: path.join(dir, 'hitl-2.json'), now });
  const req2 = normalizeDecisionRequest({
    request_id: 'req_live_refusal_term',
    source_bot: 'assistant',
    kind: 'approval',
    title: 'Terminal refusal',
    summary: 'Test',
  });
  store2.register(req2, { message_id: 'om_ref_2', chat_id: 'oc_1', created_at: now() });
  store2.commitResolved = () => ({
    ok: false,
    reason: 'already_resolved',
    record: {
      status: 'resolved',
      request: req2,
      resolution: { choice_id: 'approve', choice_label: 'Approve', resolved_at: now() },
    },
  });
  const outbox2 = createOutboxStore({ filePath: path.join(dir, 'outbox-2.json'), now });
  const handler2 = createCardActionHandler({
    config: makeConfig({ webhookUrl: 'https://agent.example.com/hook' }),
    hitlStore: store2,
    outboxStore: outbox2,
    forwardToWebhook: async () => ({ ok: true }),
    patchCard: async () => {},
    now,
  });
  await handler2(cardActionEvent({ requestId: 'req_live_refusal_term', choiceId: 'approve', eventId: 'evt_ref_term' }));
  await handler2.waitForIdle();
  assert.equal(outbox2.list({ state: 'pending' }).length, 0);
});

test('regression: post-2xx commitResolved throw reconciles dead_letter outbox entry and resolves hitlStore on next drain with zero duplicate webhook POSTs', async (t) => {
  const { createOutboxStore } = await import('../src/outbox-store.mjs');
  const { createOutboxDeliverer } = await import('../src/outbox-runtime.mjs');
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');

  const dir = tmpDir(t);
  let clockMs = Date.parse('2026-12-15T14:32:00.000Z');
  const now = () => new Date(clockMs).toISOString();

  const hitlStore = new HitlRequestStore({ filePath: path.join(dir, 'hitl.json'), now });
  const req = normalizeDecisionRequest({
    request_id: 'req_reconcile_dead_1',
    source_bot: 'assistant',
    kind: 'approval',
    title: 'Approve release',
    summary: 'Confirm release',
    options: [
      { id: 'approve', label: 'Approve' },
      { id: 'reject', label: 'Reject' },
    ],
  });
  hitlStore.register(req, { message_id: 'om_dead_1', chat_id: 'oc_1', created_at: now() });

  const outboxStore = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now,
    maxAttempts: 1,
  });

  // Seed a dead_letter webhook entry from an earlier outage.
  const seeded = outboxStore.enqueueUnique('webhook', {
    request_id: 'req_reconcile_dead_1',
    execution_id: null,
    payload: { request_id: 'req_reconcile_dead_1', choice_id: 'approve' },
  });
  const claimed = outboxStore.claimNext(now());
  assert.ok(claimed);
  const dead = outboxStore.markFailed(seeded.outbox_id, claimed.lease_id, 'http 503', {
    generation: claimed.generation,
    now: now(),
  });
  assert.equal(dead.state, 'dead_letter');

  // Retry click succeeds 2xx, then commitResolved throws once.
  const origCommitResolved = hitlStore.commitResolved.bind(hitlStore);
  let commitCalls = 0;
  hitlStore.commitResolved = (...args) => {
    commitCalls += 1;
    if (commitCalls === 1) throw new Error('transient commit failure');
    return origCommitResolved(...args);
  };

  let webhookPosts = 0;
  const { logger } = captureLogger();
  const handler = createCardActionHandler({
    config: makeConfig({ webhookUrl: 'https://agent.example.com/hook' }),
    hitlStore,
    outboxStore,
    logger,
    forwardToWebhook: async () => {
      webhookPosts += 1;
      return { ok: true };
    },
    patchCard: async () => {},
    now,
  });

  clockMs += 1_000;
  const deliveredAt = now();
  const ack = await handler(
    cardActionEvent({
      requestId: 'req_reconcile_dead_1',
      choiceId: 'approve',
      eventId: 'evt_reconcile_dead_1',
    }),
  );
  assertStrictFeishuResponse(ack);
  await handler.waitForIdle();

  assert.equal(webhookPosts, 1);
  assert.equal(hitlStore.get('req_reconcile_dead_1').status, 'pending');
  const pending = outboxStore.list({ state: 'pending' });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].webhook_delivered_at, deliveredAt);

  // Next drain reconciles hitlStore to resolved with zero additional webhook POSTs.
  clockMs += 1_000;
  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => {
      webhookPosts += 1;
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore,
    outboxStore,
    patchCard: async () => {},
  });
  const worker = createOutboxWorker({ store: outboxStore, deliver, now });
  const drainRes = await worker.drainAll();
  assert.equal(drainRes.delivered, 1);
  assert.equal(webhookPosts, 1, 'drain must not re-POST already-delivered webhook');
  assert.equal(hitlStore.get('req_reconcile_dead_1').status, 'resolved');
  assert.equal(hitlStore.get('req_reconcile_dead_1').resolution.choice_id, 'approve');
});

test('regression: post-2xx commitResolved throw with new choice_id supersedes in_flight outbox entry, fences stale worker, and resolves new choice_id with zero duplicate webhook POSTs', async (t) => {
  const { createOutboxStore } = await import('../src/outbox-store.mjs');
  const { createOutboxDeliverer } = await import('../src/outbox-runtime.mjs');
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');

  const dir = tmpDir(t);
  let clockMs = Date.parse('2026-12-15T14:32:00.000Z');
  const now = () => new Date(clockMs).toISOString();

  const hitlStore = new HitlRequestStore({ filePath: path.join(dir, 'hitl.json'), now });
  const req = normalizeDecisionRequest({
    request_id: 'req_reconcile_inflight_1',
    source_bot: 'assistant',
    kind: 'approval',
    title: 'Approve migration',
    summary: 'Confirm migration',
    options: [
      { id: 'approve', label: 'Approve' },
      { id: 'reject', label: 'Reject' },
    ],
  });
  hitlStore.register(req, { message_id: 'om_inflight_1', chat_id: 'oc_1', created_at: now() });

  const outboxStore = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now,
    maxAttempts: 3,
    leaseMs: 30_000,
  });

  // Seed an older pending webhook entry with choice_id: 'approve'.
  outboxStore.enqueueUnique('webhook', {
    request_id: 'req_reconcile_inflight_1',
    execution_id: null,
    payload: {
      request_id: 'req_reconcile_inflight_1',
      choice_id: 'approve',
      choice_label: 'Approve',
      triggered_at: now(),
    },
  });

  // Start a stale worker that claims the entry and pauses mid-delivery (simulated slow failure).
  /** @type {() => void} */
  let releaseStaleWorker = () => {};
  /** @type {() => void} */
  let staleWorkerClaimed = () => {};
  const staleWorkerStarted = new Promise((resolve) => {
    staleWorkerClaimed = () => resolve(undefined);
  });
  const staleWorkerGate = new Promise((resolve) => {
    releaseStaleWorker = () => resolve(undefined);
  });
  const staleWorker = createOutboxWorker({
    store: outboxStore,
    deliver: async () => {
      staleWorkerClaimed();
      await staleWorkerGate;
      return { ok: false, error: 'stale upstream timeout' };
    },
    now,
  });
  const staleDrainPromise = staleWorker.drainOnce();
  await staleWorkerStarted;
  assert.equal(outboxStore.list({ state: 'in_flight' }).length, 1);

  // While the stale worker is in_flight, approver clicks 'reject', webhook returns 2xx, and commitResolved throws once.
  const origCommitResolved = hitlStore.commitResolved.bind(hitlStore);
  let commitCalls = 0;
  hitlStore.commitResolved = (...args) => {
    commitCalls += 1;
    if (commitCalls === 1) throw new Error('transient commit failure');
    return origCommitResolved(...args);
  };

  const liveChoices = [];
  let webhookPosts = 0;
  const { logger } = captureLogger();
  const handler = createCardActionHandler({
    config: makeConfig({ webhookUrl: 'https://agent.example.com/hook' }),
    hitlStore,
    outboxStore,
    logger,
    forwardToWebhook: async (payload) => {
      webhookPosts += 1;
      liveChoices.push(payload.choice_id);
      return { ok: true };
    },
    patchCard: async () => {},
    now,
  });

  clockMs += 1_000;
  const deliveredAt = now();
  const ack = await handler(
    cardActionEvent({
      requestId: 'req_reconcile_inflight_1',
      choiceId: 'reject',
      eventId: 'evt_reconcile_inflight_reject',
    }),
  );
  assertStrictFeishuResponse(ack);
  await handler.waitForIdle();

  assert.deepEqual(liveChoices, ['reject']);
  assert.equal(webhookPosts, 1);

  // Let the stale worker finish and attempt markFailed -> must be fenced!
  releaseStaleWorker();
  const staleRes = await staleDrainPromise;
  assert.equal(staleRes.fenced, 1, 'stale worker must fail closed as fenced');
  assert.equal(staleRes.failed, 0);

  // Entry remains pending with new choice_id ('reject') and webhook_delivered_at preserved.
  const pending = outboxStore.list({ state: 'pending' });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].payload.choice_id, 'reject');
  assert.equal(pending[0].webhook_delivered_at, deliveredAt);

  // Next drain reconciles hitlStore to 'reject' with zero duplicate webhook POSTs.
  clockMs += 1_000;
  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => {
      webhookPosts += 1;
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore,
    outboxStore,
    patchCard: async () => {},
  });
  const reconcileWorker = createOutboxWorker({ store: outboxStore, deliver, now });
  const drainRes = await reconcileWorker.drainAll();
  assert.equal(drainRes.delivered, 1);
  assert.equal(webhookPosts, 1, 'zero duplicate webhook POSTs allowed');
  assert.equal(hitlStore.get('req_reconcile_inflight_1').status, 'resolved');
  assert.equal(hitlStore.get('req_reconcile_inflight_1').resolution.choice_id, 'reject');
});

test('regression: post-2xx commitResolved throw reactivates archived compacted outbox entry with accurate status()/statusAsync() counts and resolves hitlStore on drain', async (t) => {
  const { createOutboxStore, OUTBOX_COMPACT_AFTER_MS } = await import('../src/outbox-store.mjs');
  const { createOutboxDeliverer } = await import('../src/outbox-runtime.mjs');
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');

  const dir = tmpDir(t);
  let clockMs = Date.parse('2026-12-15T14:32:00.000Z');
  const now = () => new Date(clockMs).toISOString();

  const hitlStore = new HitlRequestStore({ filePath: path.join(dir, 'hitl.json'), now });
  const req = normalizeDecisionRequest({
    request_id: 'req_reconcile_archived_1',
    source_bot: 'assistant',
    kind: 'approval',
    title: 'Approve archived retry',
    summary: 'Confirm archived retry',
    options: [
      { id: 'approve', label: 'Approve' },
      { id: 'reject', label: 'Reject' },
    ],
  });
  hitlStore.register(req, { message_id: 'om_archived_1', chat_id: 'oc_1', created_at: now() });

  const outboxStore = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now,
    maxAttempts: 1,
    tombstoneRetentionMs: null,
  });

  // Dead-letter and compact the initial failed outbox entry into archiveDir.
  const seeded = outboxStore.enqueueUnique('webhook', {
    request_id: 'req_reconcile_archived_1',
    execution_id: null,
    payload: { request_id: 'req_reconcile_archived_1', choice_id: 'approve' },
  });
  const claimed = outboxStore.claimNext(now());
  assert.ok(claimed);
  outboxStore.markFailed(seeded.outbox_id, claimed.lease_id, 'http 503', {
    generation: claimed.generation,
    now: now(),
  });
  clockMs += OUTBOX_COMPACT_AFTER_MS + 1_000;
  assert.equal(outboxStore.compact(clockMs).compacted, 1);
  await new Promise((resolve) => setTimeout(resolve, 35));

  // Retry click succeeds 2xx, then commitResolved throws once.
  const origCommitResolved = hitlStore.commitResolved.bind(hitlStore);
  let commitCalls = 0;
  hitlStore.commitResolved = (...args) => {
    commitCalls += 1;
    if (commitCalls === 1) throw new Error('transient commit failure');
    return origCommitResolved(...args);
  };

  let webhookPosts = 0;
  const { logger } = captureLogger();
  const handler = createCardActionHandler({
    config: makeConfig({ webhookUrl: 'https://agent.example.com/hook' }),
    hitlStore,
    outboxStore,
    logger,
    forwardToWebhook: async () => {
      webhookPosts += 1;
      return { ok: true };
    },
    patchCard: async () => {},
    now,
  });

  clockMs += 1_000;
  const deliveredAt = now();
  const ack = await handler(
    cardActionEvent({
      requestId: 'req_reconcile_archived_1',
      choiceId: 'approve',
      eventId: 'evt_reconcile_archived_1',
    }),
  );
  assertStrictFeishuResponse(ack);
  await handler.waitForIdle();

  assert.equal(webhookPosts, 1);
  const pending = outboxStore.list({ state: 'pending' });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].revision, 5);
  assert.equal(pending[0].webhook_delivered_at, deliveredAt);

  const expectedStatus = {
    pending: 1,
    in_flight: 0,
    delivered: 0,
    dead_letter: 0,
    compacted: 0,
    corrupt: 0,
  };
  assert.deepEqual(outboxStore.status(), expectedStatus);
  assert.deepEqual(await outboxStore.statusAsync(), expectedStatus);

  // Drain resolves hitlStore with zero duplicate webhook POSTs.
  clockMs += 1_000;
  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => {
      webhookPosts += 1;
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore,
    outboxStore,
    patchCard: async () => {},
  });
  const worker = createOutboxWorker({ store: outboxStore, deliver, now });
  const drainRes = await worker.drainAll();
  assert.equal(drainRes.delivered, 1);
  assert.equal(webhookPosts, 1);
  assert.equal(hitlStore.get('req_reconcile_archived_1').status, 'resolved');
});

test('regression: non-terminal commitResolved refusal reconciles dead_letter entry and logs structured warning when reconciliation returns non-pending entry', async (t) => {
  const { createOutboxStore } = await import('../src/outbox-store.mjs');
  const dir = tmpDir(t);
  const now = () => '2026-12-15T14:32:00.000Z';

  // Case 1: non-terminal refusal with pre-existing dead_letter outbox entry -> reactivates to pending
  const hitlStore1 = new HitlRequestStore({ filePath: path.join(dir, 'hitl-ref1.json'), now });
  hitlStore1.register(
    normalizeDecisionRequest({
      request_id: 'req_refusal_dead_1',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Refusal over dead_letter',
      summary: 'Test',
    }),
    { message_id: 'om_ref_dead_1', chat_id: 'oc_1', created_at: now() },
  );
  hitlStore1.commitResolved = () => ({
    ok: false,
    reason: 'lease_mismatch',
    record: { status: 'pending', request: hitlStore1.get('req_refusal_dead_1').request },
  });
  const outbox1 = createOutboxStore({ filePath: path.join(dir, 'outbox-ref1.json'), now, maxAttempts: 1 });
  const seeded = outbox1.enqueueUnique('webhook', {
    request_id: 'req_refusal_dead_1',
    execution_id: null,
    payload: { request_id: 'req_refusal_dead_1', choice_id: 'approve' },
  });
  const c1 = outbox1.claimNext(now());
  assert.ok(c1);
  outbox1.markFailed(seeded.outbox_id, c1.lease_id, 'http 503', { generation: c1.generation, now: now() });
  assert.equal(outbox1.list({ state: 'dead_letter' }).length, 1);

  const { lines: lines1, logger: logger1 } = captureLogger();
  const handler1 = createCardActionHandler({
    config: makeConfig({ webhookUrl: 'https://agent.example.com/hook' }),
    hitlStore: hitlStore1,
    outboxStore: outbox1,
    logger: logger1,
    forwardToWebhook: async () => ({ ok: true }),
    patchCard: async () => {},
    now,
  });
  await handler1(cardActionEvent({ requestId: 'req_refusal_dead_1', choiceId: 'approve', eventId: 'evt_ref_dead_1' }));
  await handler1.waitForIdle();
  const pending1 = outbox1.list({ state: 'pending' });
  assert.equal(pending1.length, 1);
  assert.equal(pending1[0].webhook_delivered_at, '2026-12-15T14:32:00.000Z');
  assert.equal(
    lines1.some((l) => l.includes('Post-delivery webhook reconciliation did not yield')),
    false,
  );

  // Case 2: if enqueueUnique returns a non-pending entry (or missing webhook_delivered_at), log structured warning
  const hitlStore2 = new HitlRequestStore({ filePath: path.join(dir, 'hitl-ref2.json'), now });
  hitlStore2.register(
    normalizeDecisionRequest({
      request_id: 'req_refusal_warn_1',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Warn on non-pending reconciliation',
      summary: 'Test',
    }),
    { message_id: 'om_ref_warn_1', chat_id: 'oc_1', created_at: now() },
  );
  hitlStore2.commitResolved = () => {
    throw new Error('commit failed');
  };
  /** @type {any} */
  let observedOpts = null;
  const stubOutbox = {
    enqueueUnique: (_kind, _identity, opts) => {
      observedOpts = opts;
      return { outbox_id: 'o-stub', state: 'dead_letter', webhook_delivered_at: null };
    },
  };
  const { lines: lines2, logger: logger2 } = captureLogger();
  const handler2 = createCardActionHandler({
    config: makeConfig({ webhookUrl: 'https://agent.example.com/hook' }),
    hitlStore: hitlStore2,
    outboxStore: stubOutbox,
    logger: logger2,
    forwardToWebhook: async () => ({ ok: true }),
    patchCard: async () => {},
    now,
  });
  await handler2(cardActionEvent({ requestId: 'req_refusal_warn_1', choiceId: 'approve', eventId: 'evt_ref_warn_1' }));
  await handler2.waitForIdle();
  assert.equal(observedOpts?.reconcileDelivered, true);
  assert.equal(observedOpts?.replacePending, true);
  assert.equal(observedOpts?.webhookDeliveredAt, '2026-12-15T14:32:00.000Z');
  assert.equal(
    lines2.some((l) => l.includes('Post-delivery webhook reconciliation did not yield')),
    true,
    'must log structured warning when reconciliation returns non-pending entry',
  );
});

test('in-flight approval webhook commits as resolved and patches resolved card when a newer subject revision arrives during processing', async (t) => {
  const dir = tmpDir(t);
  let nowMs = Date.parse('2026-12-15T14:30:00.000Z');
  const now = () => new Date(nowMs).toISOString();
  const store = new HitlRequestStore({
    filePath: path.join(dir, 'hitl-supersede-race.json'),
    processingLeaseMs: 60_000,
    now,
  });

  const reqV1 = normalizeDecisionRequest({
    request_id: 'req_deploy_v1',
    source_bot: 'deploy-bot',
    kind: 'approval',
    title: 'Deploy v1',
    summary: 'Approve deployment of v1.',
    subject_id: 'deploy:prod',
    subject_revision: 'v1',
  });
  const reg1 = store.registerAndSupersede(reqV1, { message_id: 'om_deploy_v1', chat_id: 'oc_1' }, { now: now() });
  assert.equal(reg1.ok, true);
  assert.equal(reg1.record.subject_generation, 1);

  /** @type {(() => void)|null} */
  let releaseWebhook = null;
  /** @type {(() => void)|null} */
  let markWebhookStarted = null;
  const webhookStarted = new Promise((resolve) => {
    markWebhookStarted = () => resolve(undefined);
  });
  const webhookGate = new Promise((resolve) => {
    releaseWebhook = () => resolve(undefined);
  });

  let webhookDeliveredCount = 0;
  /** @type {Array<{ messageId: string, card: any }>} */
  const patched = [];
  const { logger } = captureLogger();

  const handler = createCardActionHandler({
    config: makeConfig({ webhookUrl: 'https://agent.example.com/hook' }),
    hitlStore: store,
    logger,
    forwardToWebhook: async () => {
      markWebhookStarted?.();
      await webhookGate;
      webhookDeliveredCount += 1;
      return { ok: true, status: 200 };
    },
    patchCard: async (args) => {
      patched.push(args);
    },
    now,
  });

  // Operator clicks Approve on Deploy v1.
  const ack = await handler(
    cardActionEvent({
      requestId: 'req_deploy_v1',
      choiceId: 'approve',
      eventId: 'evt_deploy_v1_approve',
      messageId: 'om_deploy_v1',
      chatId: 'oc_1',
      valueOverrides: {
        source_bot: 'deploy-bot',
        subject_id: 'deploy:prod',
        subject_revision: 'v1',
      },
    }),
  );
  assertStrictFeishuResponse(ack);
  await webhookStarted;

  const processingRecord = store.get('req_deploy_v1');
  assert.equal(processingRecord.status, 'processing');
  const activeLeaseId = processingRecord.processing?.lease_id;
  assert.ok(activeLeaseId);

  // While the approval webhook is in-flight, Deploy v2 arrives for the same subject_id.
  nowMs += 5_000;
  const reqV2 = normalizeDecisionRequest({
    request_id: 'req_deploy_v2',
    source_bot: 'deploy-bot',
    kind: 'approval',
    title: 'Deploy v2',
    summary: 'Approve deployment of v2.',
    subject_id: 'deploy:prod',
    subject_revision: 'v2',
  });
  const reg2 = store.registerAndSupersede(reqV2, { message_id: 'om_deploy_v2', chat_id: 'oc_1' }, { now: now() });
  assert.equal(reg2.ok, true);
  assert.equal(reg2.record.status, 'pending');
  assert.equal(reg2.record.subject_generation, 2);
  assert.deepEqual(reg2.superseded, [], 'v1 active processing lease must not be returned in superseded');
  assert.equal(store.get('req_deploy_v1').status, 'processing');
  assert.equal(store.get('req_deploy_v1').processing?.lease_id, activeLeaseId);

  // Upstream agent accepts the approval webhook with 200 OK.
  nowMs += 2_000;
  releaseWebhook?.();
  await handler.waitForIdle();

  assert.equal(webhookDeliveredCount, 1);
  const finalV1 = store.get('req_deploy_v1');
  assert.equal(finalV1.status, 'resolved');
  assert.equal(finalV1.resolution?.choice_id, 'approve');
  assert.equal(store.get('req_deploy_v2').status, 'pending');

  const v1Patches = patched.filter((entry) => entry.messageId === 'om_deploy_v1');
  assert.ok(v1Patches.length >= 1, 'Feishu card for v1 should be patched after commitResolved');
  const finalPatch = v1Patches.at(-1);
  const headerTitle = finalPatch.card?.header?.title?.content ?? '';
  assert.equal(headerTitle.includes('已失效'), false, `expected resolved card, got header: ${headerTitle}`);
  assert.equal(hasInteractive(finalPatch.card), false, 'resolved card must not contain interactive controls');
});
