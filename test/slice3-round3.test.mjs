import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  HitlRequestStore,
  HitlStoreError,
  createCardActionHandler,
  normalizeDecisionRequest,
  renderCancelledDecisionCard,
  renderExpiredDecisionCard,
  renderInvalidatedDecisionCard,
  sendDecisionRequest,
} from '../src/index.mjs';
import { createMcpServer } from '../src/mcp-server.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-s3r3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function approval(overrides = {}) {
  return {
    request_id: 'req_r3',
    source_bot: 'router',
    kind: 'approval',
    title: 'Round 3 regression',
    summary: 'Review this decision.',
    ...overrides,
  };
}

function normalized(overrides = {}) {
  return normalizeDecisionRequest(approval(overrides));
}

function markdownText(node, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) markdownText(item, out);
    return out.join('\n');
  }
  if (!node || typeof node !== 'object') return out.join('\n');
  if (node.tag === 'markdown' && typeof node.content === 'string') {
    out.push(node.content);
  }
  for (const value of Object.values(node)) markdownText(value, out);
  return out.join('\n');
}

function cardActionEvent({ requestId = 'req_r3', choiceId = 'approve', eventId = 'evt_r3' } = {}) {
  return {
    schema: '2.0',
    header: { event_id: eventId, event_type: 'card.action.trigger' },
    event: {
      operator: { open_id: 'ou_owner' },
      action: {
        tag: 'button',
        value: {
          protocol: 'agent_hitl_v1',
          request_id: requestId,
          source_bot: 'router',
          choice_id: choiceId,
        },
      },
      context: { open_message_id: 'om_r3', open_chat_id: 'oc_chat_r3' },
    },
  };
}

async function callTool(server, id, name, args) {
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const payload = response.result?.structuredContent ?? JSON.parse(response.result.content[0].text);
  return { response, payload };
}

// ---------------------------------------------------------------------------
// P2-1: handleCardAction degrades safely on store lock/busy errors
// ---------------------------------------------------------------------------

function makeCallback(t, { storeMutator = undefined } = {}) {
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'requests.json'),
    now: () => new Date('2026-12-17T16:10:00.000Z'),
  });
  store.register(normalized(), { message_id: 'om_r3', chat_id: 'oc_chat_r3' });
  if (storeMutator) storeMutator(store);
  const forwarded = [];
  const handler = createCardActionHandler({
    config: { allowedSenderOpenIds: ['ou_owner'], allowedOpenIds: ['ou_owner'] },
    hitlStore: store,
    forwardToWebhook: async (payload) => {
      forwarded.push(payload);
      return { ok: true };
    },
    patchCard: async () => {},
    logger: { warn() {}, info() {}, error() {}, debug() {} },
    now: () => '2026-12-17T16:10:01.000Z',
  });
  return { store, handler, forwarded };
}

test('P2-1 handleCardAction returns a safe warning toast on store lock timeout', async (t) => {
  const { store, handler, forwarded } = makeCallback(t, {
    storeMutator(instance) {
      instance.beginProcessing = () => {
        throw new HitlStoreError('Timed out waiting for HITL request store lock (/tmp/requests.json.lock).');
      };
    },
  });
  const response = await handler(cardActionEvent());
  assert.deepEqual(response, {
    toast: { type: 'warning', content: '系统繁忙，请稍后重试' },
  });
  assert.equal(forwarded.length, 0);
  assert.equal(store.get('req_r3').status, 'pending');
});

test('P2-1 handleCardAction catches HitlStoreError from synchronous reads', async (t) => {
  const { handler, forwarded } = makeCallback(t, {
    storeMutator(instance) {
      instance.get = () => {
        throw new HitlStoreError('Timed out waiting for HITL request store lock');
      };
    },
  });
  const response = await handler(cardActionEvent());
  assert.deepEqual(response, {
    toast: { type: 'warning', content: '系统繁忙，请稍后重试' },
  });
  assert.equal(forwarded.length, 0);
});

// ---------------------------------------------------------------------------
// P2-2: locked card timestamp fields are escaped
// ---------------------------------------------------------------------------

const BAD_STAMP = '2026-12-17 [click](https://evil.example) **x** <b>';

test('P2-2 invalidated and cancelled cards escape abnormal timestamp text', () => {
  const request = normalized();
  const invalidated = renderInvalidatedDecisionCard(request, {
    reason: 'stale',
    superseded_by: 'req_new',
    at: BAD_STAMP,
  });
  const invalidatedBody = markdownText(invalidated.body);
  assert.equal(invalidatedBody.includes('](https://evil.example)'), false);
  assert.equal(invalidatedBody.includes('<b>'), false);
  assert.ok(invalidatedBody.includes('\\[click\\]'), invalidatedBody);

  const cancelled = renderCancelledDecisionCard(request, {
    reason: 'withdrawn',
    cancelled_at: BAD_STAMP,
  });
  const cancelledBody = markdownText(cancelled.body);
  assert.equal(cancelledBody.includes('](https://evil.example)'), false);
  assert.equal(cancelledBody.includes('<b>'), false);
  assert.ok(cancelledBody.includes('\\[click\\]'), cancelledBody);
});

test('P2-2 expired locked card escapes abnormal timestamp and reason text', () => {
  const card = renderExpiredDecisionCard(normalized(), {
    reason: 'reason [click](https://evil.example) <b>',
    at: BAD_STAMP,
  });
  const body = markdownText(card.body);
  assert.equal(body.includes('](https://evil.example)'), false);
  assert.equal(body.includes('<b>'), false);
  assert.ok(body.includes('\\[click\\]'), body);
});

// ---------------------------------------------------------------------------
// P2-3: partial result when card send succeeded but store persist failed
// ---------------------------------------------------------------------------

test('P2-3 sendDecisionRequest returns scrubbed partial result when store persist fails after create', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const secret = 'partial-secret-98765';
  const client = {
    im: {
      message: {
        create: async () => ({ code: 0, data: { message_id: 'om_partial' } }),
        patch: async () => ({ code: 0 }),
      },
    },
  };
  const originalLink = fs.linkSync;
  fs.linkSync = () => {
    const error = new Error(`persist failed while handling ${secret}`);
    /** @type {any} */ (error).code = 'EIO';
    throw error;
  };
  let result;
  try {
    result = await sendDecisionRequest({
      client,
      request: normalized({ request_id: 'req_partial' }),
      chatId: 'oc_chat_r3',
      storePath,
      now: () => '2026-12-17T16:20:00.000Z',
      secrets: [secret],
    });
  } finally {
    fs.linkSync = originalLink;
  }
  assert.equal(result.ok, false);
  assert.equal(result.persisted, false);
  assert.equal(result.request_id, 'req_partial');
  assert.equal(result.message_id, 'om_partial');
  assert.equal(result.chat_id, 'oc_chat_r3');
  assert.equal(result.error.code, 'STORE_PERSIST_FAILED');
  assert.ok(result.error.message.includes('[REDACTED]'));
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test('P2-3 MCP send_decision_card preserves partial result fields and scrubs secrets', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const secret = 'mcp-partial-secret-12345';
  const client = {
    im: {
      message: {
        create: async () => ({
          code: 0,
          data: { message_id: 'om_mcp_partial' },
        }),
        patch: async () => ({ code: 0 }),
      },
    },
  };
  const server = createMcpServer({
    env: { LARK_APP_ID: 'app_test', LARK_APP_SECRET: secret },
    client,
    storePath,
  });
  const originalLink = fs.linkSync;
  fs.linkSync = () => {
    const error = new Error(`persist failed while handling ${secret}`);
    /** @type {any} */ (error).code = 'EIO';
    throw error;
  };
  let payload;
  try {
    ({ payload } = await callTool(server, 1, 'send_decision_card', {
      input: {
        request_id: 'req_mcp_partial',
        source_bot: 'router',
        kind: 'approval',
        title: 'Partial result',
        summary: 'hello',
      },
      chat_id: 'oc_chat_r3',
    }));
  } finally {
    fs.linkSync = originalLink;
  }
  assert.equal(payload.ok, false);
  assert.equal(payload.persisted, false);
  assert.equal(payload.request_id, 'req_mcp_partial');
  assert.equal(payload.message_id, 'om_mcp_partial');
  assert.equal(payload.chat_id, 'oc_chat_r3');
  assert.equal(payload.code, 'STORE_PERSIST_FAILED');
  assert.ok(payload.message.includes('[REDACTED]'));
  assert.equal(JSON.stringify(payload).includes(secret), false);
});
