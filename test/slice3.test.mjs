import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_PROCESSING_LEASE_MS,
  HitlRequestStore,
  HitlStoreError,
  buildActionValue,
  createCardActionHandler,
  normalizeDecisionRequest,
  parseActionValue,
  renderCancelledDecisionCard,
  renderDecisionCard,
  renderInvalidatedDecisionCard,
  sendDecisionRequest,
  validateDecisionRequest,
} from '../src/index.mjs';
import { updateDecisionLifecycle } from '../src/decision-send.mjs';
import { main } from '../src/decision-send-cli.mjs';
import { compilePrReviewInput } from '../src/templates/pr-review.mjs';
import { createMcpServer, MCP_TOOLS } from '../src/mcp-server.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-slice3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureIo() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (chunk) => (out += chunk) },
    stderr: { write: (chunk) => (err += chunk) },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

function approval(overrides = {}) {
  return {
    request_id: 'req_s3_1',
    source_bot: 'router',
    kind: 'approval',
    title: 'Slice 3 decision',
    summary: 'Review this change.',
    ...overrides,
  };
}

function normalized(overrides = {}) {
  return normalizeDecisionRequest(approval(overrides));
}

function interactiveNodes(node) {
  const tags = new Set(['button', 'form', 'input', 'select_static', 'select_person']);
  if (Array.isArray(node)) return node.some(interactiveNodes);
  if (!node || typeof node !== 'object') return false;
  if (tags.has(node.tag)) return true;
  return Object.values(node).some(interactiveNodes);
}

function collectByTag(node, tag, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) collectByTag(item, tag, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  if (node.tag === tag) out.push(node);
  for (const value of Object.values(node)) collectByTag(value, tag, out);
  return out;
}

function assertStrictFeishuResponse(response) {
  const keys = Object.keys(response).sort();
  assert.deepEqual(
    keys.filter((key) => key !== 'toast' && key !== 'card'),
    [],
  );
  assert.ok(keys.includes('toast'));
}

function makeConfig() {
  return { allowedSenderOpenIds: ['ou_owner'], allowedOpenIds: ['ou_owner'] };
}

function cardActionEvent({
  requestId = 'req_s3_1',
  choiceId = 'approve',
  eventId = 'evt_s3_1',
  operator = 'ou_owner',
  valueOverrides = {},
} = {}) {
  return {
    schema: '2.0',
    header: { event_id: eventId, event_type: 'card.action.trigger' },
    event: {
      operator: { open_id: operator },
      action: {
        tag: 'button',
        value: {
          protocol: 'agent_hitl_v1',
          request_id: requestId,
          source_bot: 'router',
          choice_id: choiceId,
          ...valueOverrides,
        },
      },
      context: { open_message_id: 'om_s3_1', open_chat_id: 'oc_chat_s3' },
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Subject & revision binding
// ---------------------------------------------------------------------------

test('protocol accepts optional trimmed subject_id and subject_revision', () => {
  const result = validateDecisionRequest(
    approval({
      subject_id: '  pr:acme/service#7  ',
      subject_revision: '  abcdef123456  ',
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.request.subject_id, 'pr:acme/service#7');
  assert.equal(result.request.subject_revision, 'abcdef123456');

  const bare = validateDecisionRequest(approval());
  assert.equal(bare.ok, true);
  assert.equal('subject_id' in bare.request, false);
  assert.equal('subject_revision' in bare.request, false);
});

test('protocol rejects malformed subject_id and subject_revision', () => {
  for (const field of ['subject_id', 'subject_revision']) {
    for (const [label, value] of /** @type {any[]} */ ([
      ['number', 42],
      ['blank', '   '],
      ['too long', 'x'.repeat(201)],
      ['C0 control', 'abc\u0001def'],
      ['C1 control', 'abc\u0085def'],
    ])) {
      const result = validateDecisionRequest(approval({ [field]: value }));
      assert.equal(result.ok, false, `${field} ${label} must be rejected`);
      assert.ok(
        result.errors.some((entry) => entry.path === `$.${field}`),
        `${field} ${label} error path`,
      );
    }
  }
});

test('buildActionValue and parseActionValue carry subject_revision only when present', () => {
  const withSubject = normalized({
    subject_id: 'pr:acme/service#7',
    subject_revision: 'abc1234',
  });
  const value = buildActionValue(withSubject, 'approve');
  assert.equal(value.subject_revision, 'abc1234');
  const parsed = parseActionValue(value);
  assert.equal(/** @type {any} */ (parsed).subject_revision, 'abc1234');

  const bare = normalized();
  const bareValue = buildActionValue(bare, 'approve');
  assert.equal('subject_revision' in bareValue, false);
  const bareParsed = parseActionValue(bareValue);
  assert.equal('subject_revision' in bareParsed, false);

  const legacy = parseActionValue({
    protocol: 'orca_hitl_v1',
    request_id: 'req_legacy',
    choice_id: 'approve',
    source_bot: 'router',
  });
  assert.deepEqual(legacy, {
    protocol: 'orca_hitl_v1',
    request_id: 'req_legacy',
    choice_id: 'approve',
    source_bot: 'router',
    item_id: null,
    goal_id: null,
  });
});

test('pr-review template populates subject_id and subject_revision and buttons bind revision', () => {
  const compiled = compilePrReviewInput({
    request_id: 'req_pr_s3',
    source_bot: 'pr-reviewer',
    pr: {
      repo: 'acme/service',
      number: 7,
      title: 'Fix race',
      url: 'https://github.com/acme/service/pull/7',
      head_sha: 'abcdef1234567890',
    },
    verdict_summary: 'LGTM',
    ci_status: { state: 'passed', summary: 'ok' },
  });
  assert.equal(compiled.ok, true);
  assert.equal(compiled.request.subject_id, 'pr:acme/service#7');
  assert.equal(compiled.request.subject_revision, 'abcdef1234567890');
  const buttons = collectByTag(compiled.card, 'button');
  assert.ok(buttons.length > 0);
  for (const button of buttons) {
    assert.equal(button.behaviors[0].value.subject_revision, 'abcdef1234567890');
  }
});

test('renderDecisionCard embeds subject_revision in interactive action values', () => {
  const request = normalized({ subject_revision: 'rev42' });
  const card = renderDecisionCard(request);
  const buttons = collectByTag(card, 'button');
  assert.ok(buttons.length > 0);
  for (const button of buttons) {
    assert.equal(button.behaviors[0].value.subject_revision, 'rev42');
    assert.equal(button.value.subject_revision, 'rev42');
  }
});

// ---------------------------------------------------------------------------
// 2. invalidated / cancelled states + superseding
// ---------------------------------------------------------------------------

test('invalidate transitions pending -> invalidated, is idempotent and records metadata', (t) => {
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'r.json'),
    now: () => new Date('2026-12-17T01:00:00.000Z'),
  });
  store.register(normalized(), { message_id: 'om_old', chat_id: 'oc_chat_s3' });

  const first = store.invalidate('req_s3_1', {
    reason: 'new revision',
    superseded_by: 'req_s3_2',
    now: '2026-12-17T02:00:00.000Z',
  });
  assert.equal(first.ok, true);
  assert.equal(first.record.status, 'invalidated');
  assert.equal(first.record.invalidated_at, '2026-12-17T02:00:00.000Z');
  assert.equal(first.record.invalidated_reason, 'new revision');
  assert.equal(first.record.superseded_by, 'req_s3_2');

  const second = store.invalidate('req_s3_1', { reason: 'again' });
  assert.equal(second.ok, true);
  assert.equal(second.record.invalidated_reason, 'new revision');
});

test('invalidate and cancel never overwrite resolved decisions', (t) => {
  const store = new HitlRequestStore({ filePath: path.join(tmpDir(t), 'r.json') });
  store.register(normalized(), { message_id: 'om_1', chat_id: 'oc_1' });
  store.resolve('req_s3_1', { choice_id: 'approve' });

  const invalidated = store.invalidate('req_s3_1', { reason: 'late' });
  assert.equal(invalidated.ok, false);
  assert.equal(invalidated.reason, 'already_resolved');
  assert.equal(invalidated.record.status, 'resolved');

  const cancelled = store.cancel('req_s3_1', { reason: 'late' });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.reason, 'already_resolved');
  assert.equal(store.get('req_s3_1').status, 'resolved');
});

test('cancel transitions pending -> cancelled and is idempotent', (t) => {
  const store = new HitlRequestStore({ filePath: path.join(tmpDir(t), 'r.json') });
  store.register(normalized(), { message_id: 'om_1', chat_id: 'oc_1' });
  const first = store.cancel('req_s3_1', {
    reason: 'withdrawn',
    now: '2026-12-17T03:00:00.000Z',
  });
  assert.equal(first.ok, true);
  assert.equal(first.record.status, 'cancelled');
  assert.equal(first.record.cancelled_reason, 'withdrawn');
  assert.equal(first.record.cancelled_at, '2026-12-17T03:00:00.000Z');

  const second = store.cancel('req_s3_1');
  assert.equal(second.ok, true);
  assert.equal(second.record.cancelled_reason, 'withdrawn');
  assert.equal(store.beginProcessing('req_s3_1').reason, 'cancelled');
  assert.equal(store.resolve('req_s3_1', { choice_id: 'approve' }).reason, 'cancelled');
  assert.equal(store.markExpired('req_s3_1').ok, false);
});

test('invalidated requests reject processing, resolution and expiry', (t) => {
  const store = new HitlRequestStore({ filePath: path.join(tmpDir(t), 'r.json') });
  store.register(normalized(), { message_id: 'om_1', chat_id: 'oc_1' });
  store.invalidate('req_s3_1', { reason: 'stale' });
  assert.equal(store.beginProcessing('req_s3_1').reason, 'invalidated');
  assert.equal(store.resolve('req_s3_1', { choice_id: 'approve' }).reason, 'invalidated');
  assert.equal(store.markExpired('req_s3_1').ok, false);
  assert.equal(store.get('req_s3_1').status, 'invalidated');
});

test('invalidateSuperseded marks older revisions of the same subject and persists once', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'r.json');
  const store = new HitlRequestStore({ filePath: file });
  store.register(
    normalized({
      request_id: 'req_old',
      subject_id: 'pr:acme/service#7',
      subject_revision: 'rev1',
    }),
    { message_id: 'om_old', chat_id: 'oc_1' },
  );
  store.register(
    normalized({
      request_id: 'req_same',
      subject_id: 'pr:acme/service#7',
      subject_revision: 'rev2',
    }),
    { message_id: 'om_same', chat_id: 'oc_1' },
  );
  store.register(
    normalized({
      request_id: 'req_other_subject',
      subject_id: 'pr:acme/service#8',
      subject_revision: 'rev1',
    }),
    { message_id: 'om_other', chat_id: 'oc_1' },
  );
  store.register(
    normalized({
      request_id: 'req_resolved',
      subject_id: 'pr:acme/service#7',
      subject_revision: 'rev0',
    }),
    { message_id: 'om_resolved', chat_id: 'oc_1' },
  );
  store.resolve('req_resolved', { choice_id: 'approve' });

  const invalidated = store.invalidateSuperseded('pr:acme/service#7', 'rev2', {
    superseded_by: 'req_same',
    reason: '对象版本已更新',
    now: '2026-12-17T04:00:00.000Z',
  });
  assert.deepEqual(
    invalidated.map((entry) => entry.request_id),
    ['req_old'],
  );
  assert.equal(invalidated[0].message_id, 'om_old');
  assert.equal(invalidated[0].chat_id, 'oc_1');
  assert.equal(invalidated[0].request.request_id, 'req_old');
  assert.equal(invalidated[0].record.status, 'invalidated');
  assert.equal(invalidated[0].record.superseded_by, 'req_same');

  const reopened = new HitlRequestStore({ filePath: file });
  assert.equal(reopened.get('req_old').status, 'invalidated');
  assert.equal(reopened.get('req_same').status, 'pending');
  assert.equal(reopened.get('req_other_subject').status, 'pending');
  assert.equal(reopened.get('req_resolved').status, 'resolved');

  // Nothing new to supersede on a repeat call.
  assert.deepEqual(
    store.invalidateSuperseded('pr:acme/service#7', 'rev2', {
      superseded_by: 'req_same',
    }),
    [],
  );
});

test('legacy v0.5.1 store records remain readable and can be invalidated', (t) => {
  const file = path.join(tmpDir(t), 'legacy.json');
  const legacyRecord = {
    request_id: 'req_legacy',
    status: 'pending',
    request: normalized({ request_id: 'req_legacy' }),
    message_id: 'om_legacy',
    chat_id: 'oc_legacy',
    created_at: '2026-12-16T00:00:00.000Z',
    expires_at: null,
    resolution: null,
    updated_at: '2026-12-16T00:00:00.000Z',
  };
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, updated_at: legacyRecord.updated_at, requests: { req_legacy: legacyRecord } }),
    'utf8',
  );
  const store = new HitlRequestStore({ filePath: file });
  assert.equal(store.get('req_legacy').status, 'pending');
  const result = store.cancel('req_legacy', { reason: 'legacy cleanup' });
  assert.equal(result.ok, true);
  assert.equal(store.get('req_legacy').status, 'cancelled');
});

// ---------------------------------------------------------------------------
// 3. processing crash-recovery lease
// ---------------------------------------------------------------------------

test('DEFAULT_PROCESSING_LEASE_MS is 2 minutes and invalid lease configs fail closed', (t) => {
  assert.equal(DEFAULT_PROCESSING_LEASE_MS, 120_000);
  for (const bad of [0, -1, 1.5, NaN, Infinity, '1000', null]) {
    assert.throws(
      () =>
        new HitlRequestStore({ filePath: path.join(tmpDir(t), 'r.json'), processingLeaseMs: /** @type {any} */ (bad) }),
      HitlStoreError,
    );
  }
  assert.throws(
    () =>
      createCardActionHandler({
        config: makeConfig(),
        hitlStore: new HitlRequestStore(),
        forwardToWebhook: async () => ({ ok: true }),
        processingLeaseMs: 0,
      }),
    /processingLeaseMs/,
  );
});

test('isProcessingStale and reclaimStaleProcessing recover crashed reservations', (t) => {
  const file = path.join(tmpDir(t), 'r.json');
  const store = new HitlRequestStore({
    filePath: file,
    now: () => new Date('2026-12-17T05:00:00.000Z'),
  });
  store.register(normalized(), { message_id: 'om_1', chat_id: 'oc_1' });
  store.beginProcessing(
    'req_s3_1',
    { choice_id: 'approve', choice_label: '批准', started_at: '2026-12-17T04:57:00.000Z' },
    '2026-12-17T04:57:00.000Z',
  );
  const record = store.get('req_s3_1');
  assert.equal(store.isProcessingStale(record, '2026-12-17T04:58:00.000Z'), false);
  assert.equal(store.isProcessingStale(record, '2026-12-17T05:00:00.001Z'), true);
  assert.equal(store.isProcessingStale(record, '2026-12-17T05:00:00.001Z', 60_000), true);
  assert.equal(store.isProcessingStale({ ...record, processing: {} }, '2026-12-17T04:57:01.000Z'), true);

  assert.deepEqual(store.reclaimStaleProcessing('2026-12-17T04:58:00.000Z'), []);
  assert.deepEqual(store.reclaimStaleProcessing('2026-12-17T05:00:00.000Z'), ['req_s3_1']);
  const reclaimed = store.get('req_s3_1');
  assert.equal(reclaimed.status, 'pending');
  assert.equal(reclaimed.processing, null);
  assert.equal(reclaimed.last_recovered_at, '2026-12-17T05:00:00.000Z');

  const reopened = new HitlRequestStore({ filePath: file });
  assert.equal(reopened.get('req_s3_1').status, 'pending');
});

test('beginProcessing reclaims a stale reservation but blocks an active one', (t) => {
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'r.json'),
    now: () => new Date('2026-12-17T06:00:00.000Z'),
    processingLeaseMs: 10_000,
  });
  store.register(normalized(), { message_id: 'om_1', chat_id: 'oc_1' });
  store.beginProcessing(
    'req_s3_1',
    { choice_id: 'approve', started_at: '2026-12-17T05:59:50.000Z' },
    '2026-12-17T05:59:50.000Z',
  );

  const blocked = store.beginProcessing('req_s3_1', { choice_id: 'reject' }, '2026-12-17T05:59:55.000Z');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'already_processing');

  const recovered = store.beginProcessing(
    'req_s3_1',
    { choice_id: 'reject', started_at: '2026-12-17T06:00:05.000Z' },
    '2026-12-17T06:00:05.000Z',
  );
  assert.equal(recovered.ok, true);
  assert.equal(recovered.record.status, 'processing');
  assert.equal(recovered.record.processing.choice_id, 'reject');
});

// ---------------------------------------------------------------------------
// 4. Locked invalidated / cancelled cards
// ---------------------------------------------------------------------------

test('renderInvalidatedDecisionCard is locked, orange and shows reason + superseded_by', () => {
  const request = normalized({
    subject_id: 'pr:acme/service#7',
    subject_revision: 'rev2',
  });
  const card = renderInvalidatedDecisionCard(
    request,
    {
      reason: '对象版本已更新',
      superseded_by: 'req_new',
      at: '2026-12-17T06:00:00.000Z',
    },
    { timeZone: 'UTC' },
  );
  const parsed = JSON.parse(JSON.stringify(card));
  assert.equal(parsed.schema, '2.0');
  assert.equal(parsed.header.template, 'orange');
  assert.match(parsed.header.title.content, /已失效/);
  assert.equal(interactiveNodes(parsed), false);
  const text = JSON.stringify(parsed.body);
  assert.match(text, /该决策已失效（对象版本已更新）/);
  assert.match(text, /对象版本已更新/);
  assert.match(text, /req\\\\_new/);
  assert.match(text, /2026-12-17/);
});

test('renderCancelledDecisionCard is locked, grey and shows the cancellation reason', () => {
  const card = renderCancelledDecisionCard(normalized(), {
    reason: '用户撤回',
    at: '2026-12-17T06:00:00.000Z',
  });
  const parsed = JSON.parse(JSON.stringify(card));
  assert.equal(parsed.header.template, 'grey');
  assert.match(parsed.header.title.content, /已取消/);
  assert.equal(interactiveNodes(parsed), false);
  const text = JSON.stringify(parsed.body);
  assert.match(text, /该决策已取消/);
  assert.match(text, /用户撤回/);
});

// ---------------------------------------------------------------------------
// 5. Callback handler lifecycle + revision guard + lease recovery
// ---------------------------------------------------------------------------

/**
 * @param {any} t
 * @param {{ requestOverrides?: Record<string, any>, handlerOptions?: { storeOptions?: Record<string, any>, handler?: Record<string, any> }, seed?: (store: HitlRequestStore) => void }} [options]
 */
function setupCallback(t, { requestOverrides = {}, handlerOptions = {}, seed = undefined } = {}) {
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'r.json'),
    now: () => new Date('2026-12-17T06:00:00.000Z'),
    ...(handlerOptions.storeOptions ?? {}),
  });
  const request = normalized(requestOverrides);
  store.register(request, { message_id: 'om_s3_1', chat_id: 'oc_chat_s3' });
  if (seed) seed(store);
  const forwarded = [];
  const patched = [];
  const handler = createCardActionHandler({
    config: makeConfig(),
    hitlStore: store,
    forwardToWebhook: async (payload) => {
      forwarded.push(payload);
      return { ok: true };
    },
    patchCard: async (args) => {
      patched.push(args);
    },
    logger: { warn() {}, info() {}, error() {}, debug() {} },
    now: () => '2026-12-17T06:00:01.000Z',
    ...(handlerOptions.handler ?? {}),
  });
  return { store, request, handler, forwarded, patched };
}

test('callback handler returns locked invalidated card with zero webhook calls', async (t) => {
  const { handler, forwarded } = setupCallback(t, {
    seed(store) {
      store.invalidate('req_s3_1', {
        reason: '对象版本已更新',
        superseded_by: 'req_new',
        now: '2026-12-17T06:00:00.000Z',
      });
    },
  });
  const response = await handler(cardActionEvent());
  assertStrictFeishuResponse(response);
  assert.equal(response.toast.content, '该决策已失效（对象版本已更新）');
  assert.equal(response.card.type, 'raw');
  assert.equal(interactiveNodes(response.card.data), false);
  assert.match(JSON.stringify(response.card.data), /req\\\\_new/);
  assert.equal(forwarded.length, 0);
});

test('callback handler returns locked cancelled card with zero webhook calls', async (t) => {
  const { handler, forwarded } = setupCallback(t, {
    seed(store) {
      store.cancel('req_s3_1', { reason: '撤回', now: '2026-12-17T06:00:00.000Z' });
    },
  });
  const response = await handler(cardActionEvent());
  assertStrictFeishuResponse(response);
  assert.equal(response.toast.content, '该决策已取消');
  assert.equal(interactiveNodes(response.card.data), false);
  assert.match(JSON.stringify(response.card.data), /撤回/);
  assert.equal(forwarded.length, 0);
});

test('callback handler fails closed on subject_revision mismatch', async (t) => {
  const { handler, forwarded, store } = setupCallback(t, {
    requestOverrides: {
      subject_id: 'pr:acme/service#7',
      subject_revision: 'rev2',
    },
  });
  const response = await handler(cardActionEvent({ valueOverrides: { subject_revision: 'rev1' } }));
  assertStrictFeishuResponse(response);
  assert.equal(response.toast.type, 'warning');
  assert.match(response.toast.content, /对象版本已更新/);
  assert.equal(interactiveNodes(response.card.data), false);
  assert.equal(forwarded.length, 0);
  assert.equal(store.get('req_s3_1').status, 'pending');

  const matching = await handler(
    cardActionEvent({
      eventId: 'evt_s3_match',
      valueOverrides: { subject_revision: 'rev2' },
    }),
  );
  assert.equal(matching.toast.type, 'info');
  await handler.waitForIdle();
  assert.equal(forwarded.length, 1);
  assert.equal(store.get('req_s3_1').status, 'resolved');
});

test('callback handler reclaims a stale processing reservation and delivers', async (t) => {
  const { handler, forwarded, store } = setupCallback(t, {
    seed(store) {
      store.beginProcessing(
        'req_s3_1',
        {
          operator_id: 'ou_other',
          event_id: 'evt_crashed',
          choice_id: 'approve',
          choice_label: '批准',
          started_at: '2026-12-17T05:50:00.000Z',
        },
        '2026-12-17T05:50:00.000Z',
      );
    },
  });
  assert.equal(store.get('req_s3_1').status, 'processing');

  const response = await handler(cardActionEvent({ choiceId: 'reject' }));
  assert.equal(response.toast.type, 'info');
  assert.match(response.toast.content, /已收到选择/);
  await handler.waitForIdle();
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].choice_id, 'reject');
  assert.equal(store.get('req_s3_1').status, 'resolved');
});

test('callback handler honors a custom shorter processingLeaseMs', async (t) => {
  const { handler, forwarded, store } = setupCallback(t, {
    handlerOptions: { handler: { processingLeaseMs: 5_000 } },
    seed(store) {
      store.beginProcessing(
        'req_s3_1',
        {
          operator_id: 'ou_other',
          choice_id: 'approve',
          choice_label: '批准',
          started_at: '2026-12-17T05:59:50.000Z',
        },
        '2026-12-17T05:59:50.000Z',
      );
    },
  });
  // 11s elapsed at the handler clock (>5s custom lease) => stale and recoverable.
  const response = await handler(cardActionEvent());
  assert.match(response.toast.content, /已收到选择/);
  await handler.waitForIdle();
  assert.equal(forwarded.length, 1);
  assert.equal(store.get('req_s3_1').status, 'resolved');
});

// ---------------------------------------------------------------------------
// 6. CLI / sendDecisionRequest lifecycle + superseding
// ---------------------------------------------------------------------------

function mockClient({ patchImpl = undefined } = {}) {
  const created = [];
  const patched = [];
  return {
    created,
    patched,
    client: {
      im: {
        message: {
          create: async (args) => {
            created.push(args);
            return { code: 0, data: { message_id: `om_new_${created.length}` } };
          },
          patch: async (args) => {
            patched.push(args);
            if (patchImpl) return patchImpl(args);
            return { code: 0 };
          },
        },
      },
    },
  };
}

test('sendDecisionRequest supersedes older revisions and patches old cards best-effort', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const now = () => '2026-12-17T07:00:00.000Z';
  const store = new HitlRequestStore({ filePath: storePath, now });
  store.register(
    normalized({
      request_id: 'req_rev1',
      subject_id: 'pr:acme/service#7',
      subject_revision: 'rev1',
    }),
    { message_id: 'om_rev1', chat_id: 'oc_chat_s3' },
  );

  const { client, created, patched } = mockClient();
  const result = await sendDecisionRequest({
    client,
    request: normalized({
      request_id: 'req_rev2',
      subject_id: 'pr:acme/service#7',
      subject_revision: 'rev2',
    }),
    chatId: 'oc_chat_s3',
    storePath,
    now,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.superseded_request_ids, ['req_rev1']);
  assert.equal(created.length, 1);
  assert.equal(patched.length, 1);
  assert.equal(patched[0].path.message_id, 'om_rev1');
  const patchedCard = JSON.parse(patched[0].data.content);
  assert.equal(patchedCard.header.template, 'orange');
  assert.match(JSON.stringify(patchedCard.body), /req\\\\_rev2/);
  assert.equal(interactiveNodes(patchedCard), false);

  const reopened = new HitlRequestStore({ filePath: storePath });
  assert.equal(reopened.get('req_rev1').status, 'invalidated');
  assert.equal(reopened.get('req_rev2').status, 'pending');
});

test('superseding patch failure never fails the new card send', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const now = () => '2026-12-17T07:00:00.000Z';
  const store = new HitlRequestStore({ filePath: storePath, now });
  store.register(
    normalized({
      request_id: 'req_rev1',
      subject_id: 'pr:acme/service#7',
      subject_revision: 'rev1',
    }),
    { message_id: 'om_rev1', chat_id: 'oc_chat_s3' },
  );
  const { client } = mockClient({
    patchImpl: async () => {
      throw new Error('patch unavailable');
    },
  });
  const result = await sendDecisionRequest({
    client,
    request: normalized({
      request_id: 'req_rev2',
      subject_id: 'pr:acme/service#7',
      subject_revision: 'rev2',
    }),
    chatId: 'oc_chat_s3',
    storePath,
    now,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.superseded_request_ids, ['req_rev1']);
});

test('sendDecisionRequest keeps legacy results unchanged when no subject is present', async (t) => {
  const dir = tmpDir(t);
  const { client } = mockClient();
  const result = await sendDecisionRequest({
    client,
    request: normalized({ request_id: 'req_plain' }),
    chatId: 'oc_chat_s3',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-17T07:00:00.000Z',
  });
  assert.deepEqual(result, {
    ok: true,
    request_id: 'req_plain',
    message_id: 'om_new_1',
    card_schema: '2.0',
  });
});

test('updateDecisionLifecycle invalidates/cancels store records and patches cards', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const now = () => '2026-12-17T08:00:00.000Z';
  const store = new HitlRequestStore({ filePath: storePath, now });
  store.register(normalized({ request_id: 'req_inv' }), {
    message_id: 'om_inv',
    chat_id: 'oc_chat_s3',
  });
  store.register(normalized({ request_id: 'req_can' }), {
    message_id: 'om_can',
    chat_id: 'oc_chat_s3',
  });
  const { client, patched } = mockClient();

  const invalidated = await updateDecisionLifecycle({
    client,
    storePath,
    requestId: 'req_inv',
    action: 'invalidate',
    reason: '版本已更新',
    now,
  });
  assert.equal(invalidated.ok, true);
  assert.equal(invalidated.status, 'invalidated');
  assert.equal(invalidated.patched, true);
  assert.equal(patched[0].path.message_id, 'om_inv');

  const cancelled = await updateDecisionLifecycle({
    client,
    storePath,
    requestId: 'req_can',
    action: 'cancel',
    reason: '撤回',
    now,
  });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(patched[1].path.message_id, 'om_can');
  const cancelledCard = JSON.parse(patched[1].data.content);
  assert.equal(cancelledCard.header.template, 'grey');
  assert.match(JSON.stringify(cancelledCard.body), /撤回/);
});

test('CLI --invalidate / --cancel support dry-run and live patching', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const store = new HitlRequestStore({ filePath: storePath });
  store.register(normalized({ request_id: 'req_cli_inv' }), {
    message_id: 'om_cli_inv',
    chat_id: 'oc_chat_s3',
  });
  store.register(normalized({ request_id: 'req_cli_can' }), {
    message_id: 'om_cli_can',
    chat_id: 'oc_chat_s3',
  });

  const dryIo = captureIo();
  let code = await main(
    ['--invalidate', 'req_cli_inv', '--reason', '新版本', '--store', storePath, '--dry-run', '--json'],
    { env: {}, stdout: dryIo.stdout, stderr: dryIo.stderr },
  );
  assert.equal(code, 0, dryIo.err);
  const preview = JSON.parse(dryIo.out);
  assert.equal(preview.ok, true);
  assert.equal(preview.dry_run, true);
  assert.equal(preview.status, 'invalidated');
  assert.equal(preview.card.header.template, 'orange');
  // Dry-run must not mutate the store.
  assert.equal(new HitlRequestStore({ filePath: storePath }).get('req_cli_inv').status, 'pending');

  const { client, patched } = mockClient();
  const liveIo = captureIo();
  code = await main(['--cancel', 'req_cli_can', '--reason', '撤回', '--store', storePath, '--json'], {
    env: {},
    client,
    stdout: liveIo.stdout,
    stderr: liveIo.stderr,
  });
  assert.equal(code, 0, liveIo.err);
  const live = JSON.parse(liveIo.out);
  assert.equal(live.ok, true);
  assert.equal(live.status, 'cancelled');
  assert.equal(live.patched, true);
  assert.equal(patched[0].path.message_id, 'om_cli_can');
  assert.equal(new HitlRequestStore({ filePath: storePath }).get('req_cli_can').status, 'cancelled');

  const badIo = captureIo();
  code = await main(['--invalidate', 'req_x', '--cancel', 'req_y'], {
    env: {},
    stdout: badIo.stdout,
    stderr: badIo.stderr,
  });
  assert.equal(code, 2);
});

test('CLI --cancel refuses to overwrite a resolved decision', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const store = new HitlRequestStore({ filePath: storePath });
  store.register(normalized({ request_id: 'req_done' }), {
    message_id: 'om_done',
    chat_id: 'oc_chat_s3',
  });
  store.resolve('req_done', { choice_id: 'approve' });
  const io = captureIo();
  const code = await main(['--cancel', 'req_done', '--store', storePath, '--json'], {
    env: {},
    client: mockClient().client,
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 1);
  const result = JSON.parse(io.out);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'ALREADY_RESOLVED');
  assert.equal(new HitlRequestStore({ filePath: storePath }).get('req_done').status, 'resolved');
});

// ---------------------------------------------------------------------------
// 7. MCP tools
// ---------------------------------------------------------------------------

function parseToolResponse(response) {
  assert.ok(response && !response.error, JSON.stringify(response));
  const payload = response.result.structuredContent ?? JSON.parse(response.result.content[0].text);
  return { result: response.result, payload };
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

test('MCP exposes invalidate_decision_card and cancel_decision_card with dry-run previews', async (t) => {
  assert.ok(MCP_TOOLS.some((tool) => tool.name === 'invalidate_decision_card'));
  assert.ok(MCP_TOOLS.some((tool) => tool.name === 'cancel_decision_card'));

  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const store = new HitlRequestStore({ filePath: storePath });
  store.register(normalized({ request_id: 'req_mcp_life' }), {
    message_id: 'om_mcp_life',
    chat_id: 'oc_chat_s3',
  });
  const server = createMcpServer({ env: {}, storePath });

  const preview = await callTool(server, 1, 'invalidate_decision_card', {
    request_id: 'req_mcp_life',
    reason: '对象版本已更新',
    dry_run: true,
  });
  assert.equal(preview.payload.ok, true);
  assert.equal(preview.payload.dry_run, true);
  assert.equal(preview.payload.status, 'invalidated');
  assert.equal(preview.payload.card.header.template, 'orange');
  assert.equal(new HitlRequestStore({ filePath: storePath }).get('req_mcp_life').status, 'pending');

  const cancelPreview = await callTool(server, 2, 'cancel_decision_card', {
    request_id: 'req_mcp_life',
    dry_run: true,
  });
  assert.equal(cancelPreview.payload.ok, true);
  assert.equal(cancelPreview.payload.status, 'cancelled');
  assert.equal(cancelPreview.payload.card.header.template, 'grey');
});

test('MCP invalidate_decision_card live updates the store and patches the card', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const store = new HitlRequestStore({ filePath: storePath });
  store.register(normalized({ request_id: 'req_mcp_live' }), {
    message_id: 'om_mcp_live',
    chat_id: 'oc_chat_s3',
  });
  const { client, patched } = mockClient();
  const server = createMcpServer({
    env: { LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret_test' },
    client,
    storePath,
  });
  const result = await callTool(server, 1, 'invalidate_decision_card', {
    request_id: 'req_mcp_live',
    reason: 'superseded',
  });
  assert.equal(result.payload.ok, true);
  assert.equal(result.payload.status, 'invalidated');
  assert.equal(result.payload.patched, true);
  assert.equal(patched[0].path.message_id, 'om_mcp_live');
  assert.equal(new HitlRequestStore({ filePath: storePath }).get('req_mcp_live').status, 'invalidated');
});

test('MCP lifecycle tools fail closed on invalid args and resolved records', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const store = new HitlRequestStore({ filePath: storePath });
  store.register(normalized({ request_id: 'req_mcp_done' }), {
    message_id: 'om_mcp_done',
    chat_id: 'oc_chat_s3',
  });
  store.resolve('req_mcp_done', { choice_id: 'approve' });
  const server = createMcpServer({ env: {}, storePath });

  for (const [label, name, args] of /** @type {any[]} */ ([
    ['missing request_id', 'invalidate_decision_card', {}],
    ['extra key', 'invalidate_decision_card', { request_id: 'req_x', extra: true }],
    ['bad request_id', 'cancel_decision_card', { request_id: '!bad!' }],
    ['wrong dry_run type', 'cancel_decision_card', { request_id: 'req_x', dry_run: 'true' }],
    ['blank reason', 'invalidate_decision_card', { request_id: 'req_x', reason: '   ' }],
    ['control reason', 'invalidate_decision_card', { request_id: 'req_x', reason: 'a\u0001b' }],
  ])) {
    const called = await callTool(server, 1, name, args);
    assert.equal(called.result.isError, true, label);
    assert.equal(called.payload.ok, false, label);
    assert.equal(called.payload.code, 'INVALID_TOOL_ARGUMENTS', label);
  }

  const resolved = await callTool(server, 2, 'cancel_decision_card', {
    request_id: 'req_mcp_done',
    dry_run: true,
  });
  assert.equal(resolved.result.isError, true);
  assert.equal(resolved.payload.ok, false);
  assert.equal(resolved.payload.code, 'ALREADY_RESOLVED');
  assert.equal(store.get('req_mcp_done').status, 'resolved');

  const missing = await callTool(server, 3, 'invalidate_decision_card', {
    request_id: 'req_missing',
    dry_run: true,
  });
  assert.equal(missing.result.isError, true);
  assert.equal(missing.payload.code, 'NOT_FOUND');
});

test('MCP lifecycle patch errors scrub secrets and never leak them', async (t) => {
  const dir = tmpDir(t);
  const secret = 'mcp-slice3-super-secret';
  const storePath = path.join(dir, 'store.json');
  const store = new HitlRequestStore({ filePath: storePath });
  store.register(normalized({ request_id: 'req_mcp_secret' }), {
    message_id: 'om_mcp_secret',
    chat_id: 'oc_chat_s3',
  });
  const client = {
    im: {
      message: {
        patch: async () => {
          throw new Error(`patch failed with ${secret}`);
        },
      },
    },
  };
  const server = createMcpServer({
    env: { LARK_APP_ID: 'app_test', LARK_APP_SECRET: secret },
    client,
    storePath,
  });
  const result = await callTool(server, 1, 'invalidate_decision_card', {
    request_id: 'req_mcp_secret',
    reason: 'cleanup',
  });
  assert.equal(result.payload.ok, true);
  assert.equal(result.payload.patched, false);
  assert.match(result.payload.patch_error, /\[REDACTED\]/);
  assert.equal(JSON.stringify(result.response).includes(secret), false);
  assert.equal(store.get('req_mcp_secret').status, 'invalidated');
});
