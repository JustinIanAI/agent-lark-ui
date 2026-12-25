import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createMcpServer } from '../src/mcp-server.mjs';
import { createCardActionHandler } from '../src/hitl-callback.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { DedupeCache } from '../src/dedupe.mjs';
import { loadConfig } from '../src/config.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-local-loop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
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

function rawDecisionRequest(requestId) {
  return {
    request_id: requestId,
    source_bot: 'local-loop-bot',
    kind: 'single_choice',
    title: '选择发布方案',
    summary: '请选择本周发布方案。',
    item_id: 17,
    goal_id: 'goal_local_loop',
    options: [
      { id: 'plan_a', label: '方案 A', style: 'primary' },
      { id: 'plan_b', label: '方案 B', style: 'default' },
    ],
  };
}

function cardActionEvent({
  requestId = undefined,
  choiceId = 'plan_b',
  eventId = 'evt_loop_card_action_1',
  operator = 'ou_user',
  messageId = 'om_loop_card',
  chatId = 'oc_loop_chat',
} = {}) {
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
        value: {
          protocol: 'agent_hitl_v1',
          request_id: requestId,
          source_bot: 'local-loop-bot',
          choice_id: choiceId,
        },
      },
      context: {
        open_message_id: messageId,
        open_chat_id: chatId,
      },
    },
  };
}

function setupLoop(t, { requestId = undefined, envOverrides = {} } = {}) {
  const dir = tempDir(t);
  const storePath = path.join(dir, 'hitl-requests.json');
  const env = {
    LARK_APP_ID: 'cli_loop_app',
    LARK_APP_SECRET: 'loop-secret-sentinel',
    ALLOWED_USER_IDS: 'ou_user',
    AGENT_HITL_STORE: storePath,
    ...envOverrides,
  };
  assert.equal('AGENT_WEBHOOK_URL' in env, false);

  const sendCalls = [];
  const mcpPatches = [];
  const mcpClient = {
    im: {
      message: {
        create: async (args) => {
          sendCalls.push(args);
          return { code: 0, data: { message_id: 'om_loop_card' } };
        },
        patch: async (args) => {
          mcpPatches.push(args);
          return { code: 0 };
        },
      },
    },
  };
  const server = createMcpServer({ env, client: mcpClient });

  const seeded = requestId
    ? (() => {
        const store = new HitlRequestStore({ filePath: storePath });
        store.register(rawDecisionRequest(requestId), {
          message_id: 'om_loop_card',
          chat_id: 'oc_loop_chat',
        });
        return { store, storePath };
      })()
    : { store: null, storePath };

  const config = loadConfig({ env, localHitl: true });
  assert.equal(config.localHitl, true);
  assert.equal(config.webhookUrl, '');
  assert.equal(config.hitlStorePath, storePath);

  const forwardCalls = [];
  const patches = [];
  const outboxCalls = [];
  const auditEvents = [];
  const { lines, logger, output } = captureLogger();
  const callbackStore = new HitlRequestStore({ filePath: config.hitlStorePath });
  const handler = createCardActionHandler({
    config,
    dedupe: new DedupeCache(),
    hitlStore: callbackStore,
    forwardToWebhook: async (payload, context) => {
      forwardCalls.push({ payload, context });
      throw new Error('webhook must never be called in the zero-webhook local loop');
    },
    patchCard: async (args) => {
      patches.push(args);
    },
    logger,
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
  });

  return {
    dir,
    env,
    storePath,
    server,
    mcpClient,
    sendCalls,
    mcpPatches,
    config,
    forwardCalls,
    patches,
    outboxCalls,
    auditEvents,
    lines,
    logger,
    output,
    handler,
    callbackStore,
    seeded,
  };
}

test('zero-webhook local loop: live send_decision_card → card click commits locally → wait_for_decision resolves', async (t) => {
  const loop = setupLoop(t);
  const requestId = 'req_loop_1';
  assert.equal(loop.sendCalls.length, 0);

  const sent = await callTool(loop.server, 1, 'send_decision_card', {
    input: rawDecisionRequest(requestId),
    chat_id: 'oc_loop_chat',
  });
  assert.equal(sent.result.isError, false);
  assert.equal(sent.payload.ok, true);
  assert.equal(sent.payload.dry_run, false);
  assert.equal(sent.payload.request_id, requestId);
  assert.equal(sent.payload.message_id, 'om_loop_card');
  assert.equal(loop.sendCalls.length, 1);
  assert.equal(loop.sendCalls[0].data.receive_id, 'oc_loop_chat');

  // The shared store on disk now holds the pending request; nothing else.
  const store = new HitlRequestStore({ filePath: loop.storePath });
  const pendingRecord = store.get(requestId);
  assert.equal(pendingRecord.status, 'pending');
  assert.equal(pendingRecord.message_id, 'om_loop_card');
  assert.equal(pendingRecord.chat_id, 'oc_loop_chat');
  assert.equal(pendingRecord.resolution, null);
  assert.equal(pendingRecord.processing, null);

  // Start waiting before the simulated click, with short real timers.
  const waiting = callTool(loop.server, 2, 'wait_for_decision', {
    request_id: requestId,
    timeout_ms: 1000,
    poll_interval_ms: 10,
  });
  await new Promise((resolve) => setTimeout(resolve, 25));

  const toast = await loop.handler(
    cardActionEvent({
      requestId,
      choiceId: 'plan_b',
      eventId: 'evt_loop_click_1',
      operator: 'ou_user',
      messageId: 'om_loop_card',
      chatId: 'oc_loop_chat',
    }),
  );
  assert.equal(toast.toast.type, 'info');
  await loop.handler.waitForIdle();

  const waited = await waiting;
  assert.equal(waited.result.isError, false);
  assert.equal(waited.payload.ok, true);
  assert.equal(waited.payload.tool, 'wait_for_decision');
  assert.equal(waited.payload.found, true);
  assert.equal(waited.payload.timed_out, false);
  assert.equal(waited.payload.status, 'resolved');
  assert.equal(waited.payload.decision_resolved, true);
  assert.equal(waited.payload.request_id, requestId);
  assert.equal(waited.payload.resolution.choice_id, 'plan_b');
  assert.equal(waited.payload.resolution.choice_label, '方案 B');
  assert.equal(waited.payload.resolution.operator_id, 'ou_user');
  assert.equal('code' in waited.payload, false);

  // Store is terminal with no lingering processing lease.
  const terminal = store.get(requestId);
  assert.equal(terminal.status, 'resolved');
  assert.equal(terminal.resolution.choice_id, 'plan_b');
  assert.equal(terminal.resolution.operator_id, 'ou_user');
  assert.equal(terminal.processing, null);
  assert.equal(terminal.last_error ?? null, null);

  // Exactly one resolved card patch; no webhook, outbox, or MCP client patch.
  assert.equal(loop.patches.length, 1);
  assert.equal(loop.patches[0].messageId, 'om_loop_card');
  assert.equal(loop.patches[0].card.schema, '2.0');
  assert.match(JSON.stringify(loop.patches[0].card), /已决策/);
  assert.match(JSON.stringify(loop.patches[0].card), /方案 B/);
  assert.equal(loop.mcpPatches.length, 0);
  assert.equal(loop.sendCalls.length, 1);
  assert.equal(loop.forwardCalls.length, 0);
  assert.equal(loop.outboxCalls.length, 0);
  assert.equal(loop.auditEvents.length, 1);
  assert.equal(loop.auditEvents[0].event, 'decision_resolved');
  assert.equal(loop.auditEvents[0].choice_id, 'plan_b');
  assert.match(loop.output(), /Resolved agent_hitl_v1 decision locally \(local-hitl\)/);
  assert.equal(loop.output().includes('loop-secret-sentinel'), false);
});

test('zero-webhook local loop negative: non-allowlisted click cannot commit; wait times out with TIMEOUT pending', async (t) => {
  const loop = setupLoop(t);
  const requestId = 'req_loop_neg_1';

  const sent = await callTool(loop.server, 1, 'send_decision_card', {
    input: rawDecisionRequest(requestId),
    chat_id: 'oc_loop_chat',
  });
  assert.equal(sent.payload.ok, true);
  assert.equal(sent.payload.request_id, requestId);
  assert.equal(loop.sendCalls.length, 1);

  const waiting = callTool(loop.server, 2, 'wait_for_decision', {
    request_id: requestId,
    timeout_ms: 120,
    poll_interval_ms: 10,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const denied = await loop.handler(
    cardActionEvent({
      requestId,
      choiceId: 'plan_b',
      eventId: 'evt_loop_denied_1',
      operator: 'ou_intruder',
      messageId: 'om_loop_card',
      chatId: 'oc_loop_chat',
    }),
  );
  assert.equal(denied.toast.type, 'warning');
  assert.equal(denied.toast.content, '无权限操作此决策卡片');
  await loop.handler.waitForIdle();

  const waited = await waiting;
  assert.equal(waited.result.isError, false);
  assert.equal(waited.payload.ok, true);
  assert.equal(waited.payload.timed_out, true);
  assert.equal(waited.payload.code, 'TIMEOUT');
  assert.equal(waited.payload.tool, 'wait_for_decision');
  assert.equal(waited.payload.request_id, requestId);
  assert.equal(waited.payload.found, true);
  assert.equal(waited.payload.status, 'pending');
  assert.equal(waited.payload.decision_resolved, false);
  assert.equal(waited.payload.resolution, null);
  assert.equal(waited.payload.waited_ms <= 1000, true);

  const store = new HitlRequestStore({ filePath: loop.storePath });
  const record = store.get(requestId);
  assert.equal(record.status, 'pending');
  assert.equal(record.resolution, null);
  assert.equal(record.processing, null);
  assert.equal(loop.patches.length, 0);
  assert.equal(loop.mcpPatches.length, 0);
  assert.equal(loop.forwardCalls.length, 0);
  assert.equal(loop.outboxCalls.length, 0);
  assert.equal(
    loop.auditEvents.some((event) => event.event === 'decision_resolved'),
    false,
  );
  assert.equal(
    loop.lines.some(
      (line) =>
        line.level === 'warn' && line.message === 'Feishu card action rejected: operator is not in ALLOWED_USER_IDS',
    ),
    true,
  );
});
