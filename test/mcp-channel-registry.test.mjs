import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CHANNEL_INTERFACE_VERSION, createChannelRegistry, defineChannelAdapter } from '../src/channels/contract.mjs';
import { sendDecisionRequest, updateDecisionExecution, updateDecisionLifecycle } from '../src/decision-delivery.mjs';
import { validateDecisionRequest } from '../src/hitl-protocol.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { createInboundInbox } from '../src/inbound-inbox.mjs';
import { createMcpServer } from '../src/mcp-server.mjs';

async function callTool(server, id, name, args) {
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return {
    response,
    result: response.result,
    payload: response.result?.structuredContent,
  };
}

function makeCustomAdapter(id, overrides = {}) {
  const calls = {
    sendCard: [],
    sendDecisionCard: [],
    patchCard: [],
    reply: [],
    addReaction: [],
    removeReaction: [],
    completeReaction: [],
  };
  const adapter = defineChannelAdapter({
    id,
    capabilities: {
      channel: id,
      display_name: `Custom ${id}`,
      interface_version: CHANNEL_INTERFACE_VERSION,
      card_schema: '2.0',
      protocols: ['agent_hitl_v1'],
      features: {
        send_card: true,
        patch_card: true,
        reply: true,
        reactions: true,
        decision_cards: true,
        images: false,
        tables: false,
        forms: false,
      },
    },
    async sendCard(options) {
      calls.sendCard.push(options);
      return { ok: true, channel: id, message_id: `om_${id}_card_${calls.sendCard.length}` };
    },
    async sendDecisionCard(options) {
      calls.sendDecisionCard.push(options);
      if (overrides.sendDecisionCard) {
        return overrides.sendDecisionCard(options);
      }
      return {
        ok: true,
        request_id: options.request.request_id,
        message_id: `om_${id}_dec_${calls.sendDecisionCard.length}`,
        card_schema: '2.0',
      };
    },
    async patchCard(options) {
      calls.patchCard.push(options);
      if (overrides.patchCard) {
        return overrides.patchCard(options);
      }
      return { ok: true, channel: id, message_id: options.messageId };
    },
    async reply(options) {
      calls.reply.push(options);
      return { ok: true, chunks: 1, message_ids: [`om_${id}_reply_1`] };
    },
    async addReaction(messageId, emojiType) {
      calls.addReaction.push({ messageId, emojiType });
      return { code: 0 };
    },
    async removeReaction(messageId, reactionId) {
      calls.removeReaction.push({ messageId, reactionId });
      return { code: 0 };
    },
    async completeReaction(options) {
      calls.completeReaction.push(options);
      if (overrides.completeReaction) {
        return overrides.completeReaction(options);
      }
      return { ok: true, removed: 1, added: 1, errors: [] };
    },
  });
  return { adapter, calls };
}

function seedPendingDecision(storePath, requestId, messageId = 'om_seed_1') {
  const store = new HitlRequestStore({
    filePath: storePath,
    now: () => '2026-12-20T00:00:00.000Z',
  });
  store.register(
    {
      request_id: requestId,
      source_bot: 'router',
      kind: 'approval',
      title: 'Approve deploy',
      summary: 'Deploy v1.2.0 to staging',
      options: [
        { id: 'approve', label: 'Approve', style: 'primary' },
        { id: 'reject', label: 'Reject', style: 'danger' },
      ],
      allow_input: false,
      urgency: 'normal',
    },
    {
      message_id: messageId,
      chat_id: 'oc_test_chat',
      created_at: '2026-12-20T00:00:00.000Z',
    },
  );
  return store;
}

function seedResolvedDecision(storePath, requestId, messageId = 'om_resolved_1') {
  const store = seedPendingDecision(storePath, requestId, messageId);
  const begin = store.beginProcessing(requestId, {
    actor_open_id: 'ou_approver_1',
    now: '2026-12-20T00:01:00.000Z',
  });
  assert.equal(begin.ok, true);
  const resolved = store.commitResolved(
    requestId,
    {
      choice_id: 'approve',
      choice_label: 'Approve',
      actor_open_id: 'ou_approver_1',
      resolved_at: '2026-12-20T00:01:01.000Z',
    },
    {
      lease_id: begin.record.processing.lease_id,
      now: '2026-12-20T00:01:01.000Z',
    },
  );
  assert.equal(resolved.ok, true);
  return store;
}

test('layering boundaries: feishu adapter and MCP handlers have zero forbidden imports', () => {
  const feishuSource = fs.readFileSync(new URL('../src/channels/feishu.mjs', import.meta.url), 'utf8');
  const feishuImports = [...feishuSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]).sort();
  assert.deepEqual(feishuImports, [
    '../decision-delivery.mjs',
    '../internal/utils.mjs',
    '../reactions.mjs',
    '../recall-delivery.mjs',
    '../reply-delivery.mjs',
    '../secret-scrub.mjs',
    './contract.mjs',
  ]);

  for (const rel of ['../src/mcp/handlers/send.mjs', '../src/mcp/handlers/lifecycle.mjs']) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(src.includes('/sdk.mjs'), false, `${rel} must not import sdk.mjs`);
    assert.equal(src.includes('/channels/feishu.mjs'), false, `${rel} must not import channels/feishu.mjs`);
  }
});

test('MCP send_decision_card dispatches sendDecisionCard and completeReaction via injected custom channelRegistry', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-chreg-send-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const storePath = path.join(dir, 'store.json');
  const inboxDir = path.join(dir, 'inbox');
  const inbox = createInboundInbox({
    dir: inboxDir,
    now: () => 1_700_000_000_000,
    coalesceMs: 0,
    scrubber: (text) => String(text ?? ''),
  });
  const at = 1_700_000_000_000;
  inbox.enqueue({
    message_id: 'om_inbound_ack_1',
    chat_id: 'oc_custom_chat',
    chat_type: 'p2p',
    sender_open_id: 'ou_user_1',
    message_type: 'text',
    text: 'Please send approval',
    raw_content: JSON.stringify({ text: 'Please send approval' }),
    mentions: [],
  });
  inbox.claimEnrichment('om_inbound_ack_1', { at });
  inbox.completeEnrichment('om_inbound_ack_1', { text: 'Please send approval', at });
  const claimed = inbox.claimBatch('oc_custom_chat', { at });
  const member = claimed.find((entry) => entry.message_id === 'om_inbound_ack_1');
  assert.ok(member);
  inbox.markDispatched(['om_inbound_ack_1'], {
    batchId: member.batch_id,
    leaseId: member.lease_id,
    at,
  });

  const { adapter, calls } = makeCustomAdapter('wecom');
  const registry = createChannelRegistry([adapter]);
  const server = createMcpServer({
    env: {},
    config: {
      appId: 'cli_unused',
      appSecret: 'sec_custom_send_secret',
      webhookUrl: '',
      hitlStorePath: storePath,
      inboundInboxDir: inboxDir,
      ackEmoji: 'OnIt',
      doneEmoji: 'DONE',
    },
    channelRegistry: registry,
    inboxNow: () => 1_700_000_000_100,
  });

  const res = await callTool(server, 1, 'send_decision_card', {
    request: {
      request_id: 'req_custom_send_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Custom Channel Approval',
      summary: 'Dispatch through WeCom adapter',
    },
    chat_id: 'oc_custom_chat',
    ack_message_id: 'om_inbound_ack_1',
    ack_lease_id: member.lease_id,
    dry_run: false,
  });

  assert.equal(res.result.isError, false, JSON.stringify(res.payload));
  assert.equal(res.payload.ok, true);
  assert.equal(res.payload.message_id, 'om_wecom_dec_1');
  assert.equal(res.payload.ack.ok, true);
  assert.equal(res.payload.reaction.ok, true);
  assert.equal(calls.sendDecisionCard.length, 1);
  assert.equal(calls.sendDecisionCard[0].chatId, 'oc_custom_chat');
  assert.equal(calls.completeReaction.length, 1);
  assert.equal(calls.completeReaction[0].messageId, 'om_inbound_ack_1');
  assert.equal(calls.completeReaction[0].workingEmoji, 'OnIt');
  assert.equal(calls.completeReaction[0].doneEmoji, 'DONE');
});

test('MCP lifecycle and execution tools patch cards via injected custom channelRegistry without Feishu credentials', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-chreg-life-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const storePath = path.join(dir, 'store.json');
  seedPendingDecision(storePath, 'req_life_inv_1', 'om_life_inv_1');
  seedPendingDecision(storePath, 'req_life_can_1', 'om_life_can_1');
  seedResolvedDecision(storePath, 'req_exec_app_1', 'om_exec_app_1');
  seedResolvedDecision(storePath, 'req_exec_fail_1', 'om_exec_fail_1');

  const { adapter, calls } = makeCustomAdapter('dingtalk');
  const registry = createChannelRegistry([adapter]);
  // Zero Feishu credentials in env or config; custom registry alone handles live patches.
  const server = createMcpServer({
    env: {},
    storePath,
    channelRegistry: registry,
    now: () => '2026-12-20T00:05:00.000Z',
  });

  // dry_run does not invoke channel.patchCard
  const dryInv = await callTool(server, 1, 'invalidate_decision_card', {
    request_id: 'req_life_inv_1',
    reason: 'Preview invalidation',
    dry_run: true,
  });
  assert.equal(dryInv.result.isError, false);
  assert.equal(dryInv.payload.dry_run, true);
  assert.equal(calls.patchCard.length, 0);

  const dryApp = await callTool(server, 2, 'mark_decision_applied', {
    request_id: 'req_exec_app_1',
    summary: 'Preview apply',
    dry_run: true,
  });
  assert.equal(dryApp.result.isError, false);
  assert.equal(dryApp.payload.dry_run, true);
  assert.equal(calls.patchCard.length, 0);

  // Live invalidate + cancel
  const liveInv = await callTool(server, 3, 'invalidate_decision_card', {
    request_id: 'req_life_inv_1',
    reason: 'Superseded by newer plan',
  });
  assert.equal(liveInv.result.isError, false, JSON.stringify(liveInv.payload));
  assert.equal(liveInv.payload.patched, true);
  assert.equal(liveInv.payload.status, 'invalidated');

  const liveCan = await callTool(server, 4, 'cancel_decision_card', {
    request_id: 'req_life_can_1',
    reason: 'Withdrawn',
  });
  assert.equal(liveCan.result.isError, false, JSON.stringify(liveCan.payload));
  assert.equal(liveCan.payload.patched, true);
  assert.equal(liveCan.payload.status, 'cancelled');

  // Live mark_decision_applied + mark_decision_failed
  const liveApp = await callTool(server, 5, 'mark_decision_applied', {
    request_id: 'req_exec_app_1',
    summary: 'Deployed commit abc123',
    execution_id: 'exec-1',
    reported_by: 'ci-bot',
  });
  assert.equal(liveApp.result.isError, false, JSON.stringify(liveApp.payload));
  assert.equal(liveApp.payload.patched, true);
  assert.equal(liveApp.payload.status, 'applied');

  const liveFail = await callTool(server, 6, 'mark_decision_failed', {
    request_id: 'req_exec_fail_1',
    summary: 'Health check failed',
    execution_id: 'exec-2',
    reported_by: 'ci-bot',
  });
  assert.equal(liveFail.result.isError, false, JSON.stringify(liveFail.payload));
  assert.equal(liveFail.payload.patched, true);
  assert.equal(liveFail.payload.status, 'failed');

  assert.deepEqual(
    calls.patchCard.map((c) => c.messageId),
    ['om_life_inv_1', 'om_life_can_1', 'om_exec_app_1', 'om_exec_fail_1'],
  );
});

test('MCP channel registry preserves secret scrubbing and structured errors', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-chreg-err-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const storePath = path.join(dir, 'store.json');
  seedPendingDecision(storePath, 'req_scrub_1', 'om_scrub_1');
  const secret = 'super-secret-token-xyz-987';

  // 1. Unregistered explicit channelId -> CHANNEL_INIT_ERROR
  const missingChannelServer = createMcpServer({
    env: { LARK_APP_ID: 'cli_a', LARK_APP_SECRET: secret },
    storePath,
    channelRegistry: createChannelRegistry(),
    channelId: 'wecom',
  });
  const missingSend = await callTool(missingChannelServer, 1, 'send_decision_card', {
    request: {
      request_id: 'req_missing_ch',
      source_bot: 'router',
      kind: 'approval',
      title: 'Test',
      summary: 'Test',
    },
    chat_id: 'oc_test_chat',
    dry_run: false,
  });
  assert.equal(missingSend.result.isError, true);
  assert.equal(missingSend.payload.code, 'CHANNEL_INIT_ERROR');
  assert.match(missingSend.payload.message, /wecom/);

  const missingLife = await callTool(missingChannelServer, 2, 'invalidate_decision_card', {
    request_id: 'req_scrub_1',
  });
  assert.equal(missingLife.result.isError, true);
  assert.equal(missingLife.payload.code, 'CHANNEL_INIT_ERROR');

  // 2. Adapter errors scrub secrets in SEND_FAILED and patch_error
  const { adapter } = makeCustomAdapter('feishu', {
    async sendDecisionCard() {
      throw new Error(`upstream failure leaked ${secret}`);
    },
    async patchCard() {
      throw new Error(`patch failed with ${secret}`);
    },
  });
  const failingServer = createMcpServer({
    env: { LARK_APP_ID: 'cli_a', LARK_APP_SECRET: secret },
    storePath,
    channelRegistry: createChannelRegistry([adapter]),
  });

  const failedSend = await callTool(failingServer, 3, 'send_decision_card', {
    request: {
      request_id: 'req_fail_scrub',
      source_bot: 'router',
      kind: 'approval',
      title: 'Test',
      summary: 'Test',
    },
    chat_id: 'oc_test_chat',
    dry_run: false,
  });
  assert.equal(failedSend.result.isError, true);
  assert.equal(failedSend.payload.code, 'SEND_FAILED');
  assert.equal(JSON.stringify(failedSend.payload).includes(secret), false);

  const failedPatch = await callTool(failingServer, 4, 'invalidate_decision_card', {
    request_id: 'req_scrub_1',
  });
  assert.equal(failedPatch.result.isError, false);
  assert.equal(failedPatch.payload.patched, false);
  assert.equal(typeof failedPatch.payload.patch_error, 'string');
  assert.equal(failedPatch.payload.patch_error.includes(secret), false);
});

test('updateDecisionLifecycle and updateDecisionExecution support both channel adapter and legacy raw client', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dec-delivery-ch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const storePath = path.join(dir, 'store.json');
  seedPendingDecision(storePath, 'req_ch_life', 'om_ch_life');
  seedPendingDecision(storePath, 'req_cli_life', 'om_cli_life');
  seedResolvedDecision(storePath, 'req_ch_exec', 'om_ch_exec');
  seedResolvedDecision(storePath, 'req_cli_exec', 'om_cli_exec');

  const { adapter, calls } = makeCustomAdapter('feishu');
  const legacyPatches = [];
  const legacyClient = {
    im: {
      message: {
        async patch(req) {
          legacyPatches.push(req);
          return { code: 0 };
        },
      },
    },
  };

  const r1 = await updateDecisionLifecycle({
    channel: adapter,
    storePath,
    requestId: 'req_ch_life',
    action: 'invalidate',
    reason: 'via channel',
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.patched, true);

  const r2 = await updateDecisionLifecycle({
    client: legacyClient,
    storePath,
    requestId: 'req_cli_life',
    action: 'cancel',
    reason: 'via legacy client',
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.patched, true);

  const r3 = await updateDecisionExecution({
    channel: adapter,
    storePath,
    requestId: 'req_ch_exec',
    action: 'apply',
    summary: 'applied via channel',
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.patched, true);

  const r4 = await updateDecisionExecution({
    client: legacyClient,
    storePath,
    requestId: 'req_cli_exec',
    action: 'fail',
    summary: 'failed via legacy client',
  });
  assert.equal(r4.ok, true);
  assert.equal(r4.patched, true);

  assert.deepEqual(
    calls.patchCard.map((c) => c.messageId),
    ['om_ch_life', 'om_ch_exec'],
  );
  assert.deepEqual(
    legacyPatches.map((p) => p.path.message_id),
    ['om_cli_life', 'om_cli_exec'],
  );
});

test('concurrent MCP calls lazily register default Feishu adapter in shared channelRegistry without racing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-chreg-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const storePath = path.join(dir, 'store.json');
  seedPendingDecision(storePath, 'req_race_1', 'om_race_1');
  seedPendingDecision(storePath, 'req_race_2', 'om_race_2');

  const registry = createChannelRegistry();
  let clientCreated = 0;
  const patchedIds = [];
  const fakeSdk = {
    Domain: { Feishu: 'https://open.feishu.cn', Lark: 'https://open.larksuite.com' },
    Client: class FakeClient {
      constructor() {
        clientCreated += 1;
        this.im = {
          message: {
            patch: async (req) => {
              patchedIds.push(req.path.message_id);
              return { code: 0 };
            },
          },
        };
      }
    },
  };

  const server = createMcpServer({
    env: {},
    config: {
      appId: 'cli_race',
      appSecret: 'sec_race',
      webhookUrl: '',
      hitlStorePath: storePath,
    },
    sdk: fakeSdk,
    channelRegistry: registry,
  });

  const [res1, res2] = await Promise.all([
    callTool(server, 1, 'invalidate_decision_card', { request_id: 'req_race_1' }),
    callTool(server, 2, 'cancel_decision_card', { request_id: 'req_race_2' }),
  ]);

  assert.equal(res1.result.isError, false, JSON.stringify(res1.payload));
  assert.equal(res2.result.isError, false, JSON.stringify(res2.payload));
  assert.equal(res1.payload.patched, true);
  assert.equal(res2.payload.patched, true);
  assert.equal(registry.has('feishu'), true);
  assert.equal(clientCreated, 1, 'concurrent init must deduplicate Feishu client creation');
  assert.deepEqual(patchedIds.sort(), ['om_race_1', 'om_race_2']);
});

test('transport-only adapter (6 required methods + ID validators, no sendDecisionCard) succeeds on live MCP send with non-Feishu IDs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-chreg-transport-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const storePath = path.join(dir, 'store.json');
  const calls = { sendCard: [], patchCard: [] };
  const wecomAdapter = defineChannelAdapter({
    id: 'wecom',
    capabilities: {
      channel: 'wecom',
      display_name: 'WeCom',
      interface_version: CHANNEL_INTERFACE_VERSION,
      card_schema: '2.0',
      protocols: ['agent_hitl_v1'],
      features: {
        send_card: true,
        patch_card: true,
        reply: true,
        reactions: true,
        decision_cards: true,
        images: false,
        tables: false,
        forms: false,
      },
    },
    async sendCard(options) {
      calls.sendCard.push(options);
      return { ok: true, channel: 'wecom', message_id: `wm_msg_${calls.sendCard.length}` };
    },
    async patchCard(options) {
      calls.patchCard.push(options);
      return { ok: true, channel: 'wecom', message_id: options.messageId };
    },
    async reply() {
      return { ok: true, chunks: 1, message_ids: ['wm_reply_1'] };
    },
    async addReaction() {
      return { code: 0 };
    },
    async removeReaction() {
      return { code: 0 };
    },
    async completeReaction() {
      return { ok: true, removed: 0, added: 0, errors: [] };
    },
    validateChatId(chatId) {
      return typeof chatId === 'string' && /^wecom_chat_[a-z0-9_]+$/.test(chatId);
    },
    validateApproverId(approverId) {
      return typeof approverId === 'string' && /^wecom_user_[a-z0-9_]+$/.test(approverId);
    },
  });

  assert.equal(wecomAdapter.sendDecisionCard, undefined, 'transport-only adapter omits sendDecisionCard');

  const server = createMcpServer({
    env: {},
    storePath,
    channelRegistry: createChannelRegistry([wecomAdapter]),
    now: () => '2026-12-20T01:00:00.000Z',
  });

  // Live send with non-Feishu chat_id and top-level allowed_approvers succeeds via sendCard
  const okSend = await callTool(server, 1, 'send_decision_card', {
    request: {
      request_id: 'req_wecom_live_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'WeCom Deploy Approval',
      summary: 'Approve deployment on WeCom',
    },
    chat_id: 'wecom_chat_ops_1',
    allowed_approvers: ['wecom_user_alice', 'wecom_user_bob'],
    dry_run: false,
  });

  assert.equal(okSend.result.isError, false, JSON.stringify(okSend.payload));
  assert.equal(okSend.payload.ok, true);
  assert.equal(okSend.payload.message_id, 'wm_msg_1');
  assert.equal(calls.sendCard.length, 1);
  assert.equal(calls.sendCard[0].chatId, 'wecom_chat_ops_1');

  const store = new HitlRequestStore({ filePath: storePath });
  const persisted = store.get('req_wecom_live_1');
  assert.ok(persisted, 'HITL store persisted transport-only send');
  assert.equal(persisted.message_id, 'wm_msg_1');
  assert.equal(persisted.chat_id, 'wecom_chat_ops_1');
  assert.deepEqual(persisted.request.allowed_approvers, ['wecom_user_alice', 'wecom_user_bob']);

  // Non-Feishu chat_id rejected by adapter validator fails closed with INVALID_TOOL_ARGUMENTS
  const badChat = await callTool(server, 2, 'send_decision_card', {
    request: {
      request_id: 'req_wecom_bad_chat',
      source_bot: 'router',
      kind: 'approval',
      title: 'Bad chat',
      summary: 'Should fail validation',
    },
    chat_id: 'oc_feishu_chat_not_allowed',
    dry_run: false,
  });
  assert.equal(badChat.result.isError, true);
  assert.equal(badChat.payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(badChat.payload.errors.some((e) => e.path === 'arguments.chat_id'));
  assert.equal(calls.sendCard.length, 1, 'sendCard must not be called on invalid chat_id');

  // Invalid approver ID rejected by adapter validator fails closed with INVALID_TOOL_ARGUMENTS
  const badApprover = await callTool(server, 3, 'send_decision_card', {
    request: {
      request_id: 'req_wecom_bad_approver',
      source_bot: 'router',
      kind: 'approval',
      title: 'Bad approver',
      summary: 'Should fail approver validation',
    },
    chat_id: 'wecom_chat_ops_1',
    allowed_approvers: ['ou_feishu_user_1'],
    dry_run: false,
  });
  assert.equal(badApprover.result.isError, true);
  assert.equal(badApprover.payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(badApprover.payload.errors.some((e) => e.path === 'arguments.allowed_approvers'));
  assert.equal(calls.sendCard.length, 1, 'sendCard must not be called on invalid approver');

  // Dry-run stays offline and validates with pre-registered channel validator
  const dryOk = await callTool(server, 4, 'send_decision_card', {
    request: {
      request_id: 'req_wecom_dry_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Dry preview',
      summary: 'Offline preview with WeCom approver',
    },
    allowed_approvers: ['wecom_user_alice'],
    dry_run: true,
  });
  assert.equal(dryOk.result.isError, false, JSON.stringify(dryOk.payload));
  assert.equal(dryOk.payload.dry_run, true);
  assert.deepEqual(dryOk.payload.request.allowed_approvers, ['wecom_user_alice']);
  assert.equal(calls.sendCard.length, 1);
});

test('adapter with capabilities.features.decision_cards=false fails closed before sendCard or store write', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-chreg-unsupported-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const storePath = path.join(dir, 'store.json');
  let sendCardCalls = 0;
  const unsupportedAdapter = defineChannelAdapter({
    id: 'dingtalk',
    capabilities: {
      channel: 'dingtalk',
      display_name: 'DingTalk (text only)',
      interface_version: CHANNEL_INTERFACE_VERSION,
      card_schema: '2.0',
      protocols: ['agent_hitl_v1'],
      features: {
        send_card: true,
        patch_card: true,
        reply: true,
        reactions: false,
        decision_cards: false,
        images: false,
        tables: false,
        forms: false,
      },
    },
    async sendCard() {
      sendCardCalls += 1;
      return { ok: true, channel: 'dingtalk', message_id: 'dt_msg_1' };
    },
    async patchCard() {
      return { ok: true, channel: 'dingtalk', message_id: 'dt_msg_1' };
    },
    async reply() {
      return { ok: true, chunks: 1, message_ids: ['dt_reply_1'] };
    },
    async addReaction() {
      return { code: 0 };
    },
    async removeReaction() {
      return { code: 0 };
    },
    async completeReaction() {
      return { ok: true, removed: 0, added: 0, errors: [] };
    },
    validateChatId: (id) => typeof id === 'string' && id.startsWith('dt_'),
  });

  const server = createMcpServer({
    env: {},
    storePath,
    channelRegistry: createChannelRegistry([unsupportedAdapter]),
  });

  const res = await callTool(server, 1, 'send_decision_card', {
    request: {
      request_id: 'req_dt_unsupported',
      source_bot: 'router',
      kind: 'approval',
      title: 'Unsupported Channel',
      summary: 'Must fail closed',
    },
    chat_id: 'dt_chat_1',
    dry_run: false,
  });

  assert.equal(res.result.isError, true);
  assert.equal(res.payload.ok, false);
  assert.equal(res.payload.code, 'CHANNEL_UNSUPPORTED_FEATURE');
  assert.equal(sendCardCalls, 0, 'sendCard must not be invoked when decision_cards is false');
  assert.equal(fs.existsSync(storePath), false, 'HITL store must not be written when decision_cards is false');
});

test('sendDecisionRequest({ channel }) routes orphan locking and superseded card patching through channel.patchCard', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dec-delivery-channel-patch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const storePath = path.join(dir, 'store.json');
  const sendCalls = [];
  const patchCalls = [];
  const channel = defineChannelAdapter({
    id: 'wecom',
    capabilities: {
      channel: 'wecom',
      display_name: 'WeCom',
      interface_version: CHANNEL_INTERFACE_VERSION,
      card_schema: '2.0',
      protocols: ['agent_hitl_v1'],
      features: {
        send_card: true,
        patch_card: true,
        reply: true,
        reactions: true,
        decision_cards: true,
        images: false,
        tables: false,
        forms: false,
      },
    },
    async sendCard(options) {
      sendCalls.push(options);
      return { ok: true, channel: 'wecom', message_id: `wm_card_${sendCalls.length}` };
    },
    async patchCard(options) {
      patchCalls.push(options);
      return { ok: true, channel: 'wecom', message_id: options.messageId };
    },
    async reply() {
      return { ok: true, chunks: 1, message_ids: [] };
    },
    async addReaction() {
      return { code: 0 };
    },
    async removeReaction() {
      return { code: 0 };
    },
    async completeReaction() {
      return { ok: true, removed: 0, added: 0, errors: [] };
    },
    validateApproverId: (id) => typeof id === 'string' && id.startsWith('wecom_u_'),
  });

  // 1. Superseded card patching invokes channel.patchCard
  const r1 = await sendDecisionRequest({
    channel,
    request: {
      request_id: 'req_sup_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'PR #10 rev 1',
      summary: 'First revision',
      subject_id: 'pr:acme/repo#10',
      subject_revision: 'rev-1',
    },
    chatId: 'wecom_chat_1',
    storePath,
    allowedApprovers: ['wecom_u_alice'],
    now: () => '2026-12-20T02:00:00.000Z',
  });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r1.message_id, 'wm_card_1');

  const r2 = await sendDecisionRequest({
    channel,
    request: {
      request_id: 'req_sup_2',
      source_bot: 'router',
      kind: 'approval',
      title: 'PR #10 rev 2',
      summary: 'Second revision supersedes first',
      subject_id: 'pr:acme/repo#10',
      subject_revision: 'rev-2',
    },
    chatId: 'wecom_chat_1',
    storePath,
    now: () => '2026-12-20T02:01:00.000Z',
  });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.deepEqual(r2.superseded_request_ids, ['req_sup_1']);
  assert.deepEqual(r2.superseded_patch_errors, []);
  assert.equal(patchCalls.length, 1);
  assert.equal(patchCalls[0].messageId, 'wm_card_1');

  // 2. Orphan card locking (persist failure) invokes channel.patchCard
  const orphanRes = await sendDecisionRequest({
    channel,
    request: {
      request_id: 'req_orphan_ch',
      source_bot: 'router',
      kind: 'approval',
      title: 'Orphan test',
      summary: 'Store persist fails',
    },
    chatId: 'wecom_chat_1',
    storePath,
    storeFactory: () => ({
      registerAndSupersede() {
        throw new Error('disk full');
      },
    }),
    now: () => '2026-12-20T02:02:00.000Z',
  });
  assert.equal(orphanRes.ok, false);
  assert.equal(orphanRes.delivery, 'orphan');
  assert.equal(orphanRes.orphan_card_patched, true);
  assert.equal(patchCalls.length, 2);
  assert.equal(patchCalls[1].messageId, 'wm_card_3');
});

test('validateDecisionRequest supports optional validateApproverId callback while preserving Feishu default and universal guards', () => {
  const base = {
    request_id: 'req_val_approver_1',
    source_bot: 'router',
    kind: 'approval',
    title: 'Approve',
    summary: 'Check approver ID validation',
  };

  // Default options keep Feishu ou_ validation
  assert.equal(validateDecisionRequest({ ...base, allowed_approvers: ['ou_valid_user_1'] }).ok, true);
  assert.equal(validateDecisionRequest({ ...base, allowed_approvers: ['wecom_user_1'] }).ok, false);

  // Custom validateApproverId accepts non-Feishu IDs approved by callback
  const wecomValidator = (id) => /^wecom_user_[a-z0-9]+$/.test(id);
  const customOk = validateDecisionRequest(
    { ...base, allowed_approvers: [' wecom_user_1 ', 'wecom_user_2', 'wecom_user_1'] },
    { validateApproverId: wecomValidator },
  );
  assert.equal(customOk.ok, true);
  assert.deepEqual(customOk.request.allowed_approvers, ['wecom_user_1', 'wecom_user_2']);

  // Custom validator rejects non-matching IDs and throwing validators fail closed
  assert.equal(
    validateDecisionRequest({ ...base, allowed_approvers: ['ou_valid_user_1'] }, { validateApproverId: wecomValidator })
      .ok,
    false,
  );
  assert.equal(
    validateDecisionRequest(
      { ...base, allowed_approvers: ['any_id'] },
      {
        validateApproverId: () => {
          throw new Error('validator boom');
        },
      },
    ).ok,
    false,
  );

  // Universal guards: control chars, blank strings, and >32 items rejected even with permissive callback
  const allowAll = () => true;
  assert.equal(
    validateDecisionRequest({ ...base, allowed_approvers: ['   '] }, { validateApproverId: allowAll }).ok,
    false,
  );
  assert.equal(
    validateDecisionRequest({ ...base, allowed_approvers: ['user\nbad'] }, { validateApproverId: allowAll }).ok,
    false,
  );
  const thirtyThree = Array.from({ length: 33 }, (_, i) => `user_${i}`);
  assert.equal(
    validateDecisionRequest({ ...base, allowed_approvers: thirtyThree }, { validateApproverId: allowAll }).ok,
    false,
  );
});

test('MCP lifecycle and execution dry-run and live tools succeed on non-Feishu allowed_approvers without Feishu credentials', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-chreg-non-feishu-life-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const storePath = path.join(dir, 'store.json');
  const calls = { sendCard: [], patchCard: [] };
  const slackAdapter = defineChannelAdapter({
    id: 'slack',
    capabilities: {
      channel: 'slack',
      display_name: 'Slack',
      interface_version: CHANNEL_INTERFACE_VERSION,
      card_schema: '2.0',
      protocols: ['agent_hitl_v1'],
      features: {
        send_card: true,
        patch_card: true,
        reply: true,
        reactions: true,
        decision_cards: true,
        images: false,
        tables: false,
        forms: false,
      },
    },
    async sendCard(options) {
      calls.sendCard.push(options);
      return { ok: true, channel: 'slack', message_id: `sl_msg_${calls.sendCard.length}` };
    },
    async patchCard(options) {
      calls.patchCard.push(options);
      return { ok: true, channel: 'slack', message_id: options.messageId };
    },
    async reply() {
      return { ok: true, chunks: 1, message_ids: ['sl_reply_1'] };
    },
    async addReaction() {
      return { code: 0 };
    },
    async removeReaction() {
      return { code: 0 };
    },
    async completeReaction() {
      return { ok: true, removed: 0, added: 0, errors: [] };
    },
    validateChatId: (id) => typeof id === 'string' && /^C[A-Z0-9]{8,12}$/.test(id),
    validateApproverId: (id) => typeof id === 'string' && /^U[A-Z0-9]{8,12}$/.test(id),
  });

  const server = createMcpServer({
    env: {},
    storePath,
    channelRegistry: createChannelRegistry([slackAdapter]),
    now: () => '2026-12-20T04:00:00.000Z',
  });

  // Seed 4 non-Feishu decisions via send_decision_card
  for (const reqId of ['req_mcp_sl_can', 'req_mcp_sl_inv', 'req_mcp_sl_app', 'req_mcp_sl_fail']) {
    const sent = await callTool(server, 1, 'send_decision_card', {
      request: {
        request_id: reqId,
        source_bot: 'router',
        kind: 'approval',
        title: `Slack ${reqId}`,
        summary: 'Approve Slack decision',
      },
      chat_id: 'C0123456789',
      allowed_approvers: ['U0123456789'],
      dry_run: false,
    });
    assert.equal(sent.result.isError, false, JSON.stringify(sent.payload));
  }

  // Resolve the two execution targets
  const store = new HitlRequestStore({ filePath: storePath, now: () => '2026-12-20T04:01:00.000Z' });
  for (const reqId of ['req_mcp_sl_app', 'req_mcp_sl_fail']) {
    const begun = store.beginProcessing(reqId, {
      operator_id: 'U0123456789',
      choice_id: 'approve',
      choice_label: 'Approve',
      started_at: '2026-12-20T04:01:00.000Z',
    });
    assert.equal(begun.ok, true);
    const resolved = store.commitResolved(
      reqId,
      {
        choice_id: 'approve',
        choice_label: 'Approve',
        operator_id: 'U0123456789',
        resolved_at: '2026-12-20T04:01:01.000Z',
      },
      { lease_id: begun.record.processing.lease_id },
    );
    assert.equal(resolved.ok, true);
  }

  // Dry-run previews succeed without Feishu credentials and without calling patchCard
  const dryCancel = await callTool(server, 2, 'cancel_decision_card', {
    request_id: 'req_mcp_sl_can',
    reason: 'Dry cancel',
    dry_run: true,
  });
  assert.equal(dryCancel.result.isError, false, JSON.stringify(dryCancel.payload));
  assert.equal(dryCancel.payload.dry_run, true);
  assert.equal(dryCancel.payload.card.schema, '2.0');

  const dryInv = await callTool(server, 3, 'invalidate_decision_card', {
    request_id: 'req_mcp_sl_inv',
    reason: 'Dry invalidate',
    dry_run: true,
  });
  assert.equal(dryInv.result.isError, false, JSON.stringify(dryInv.payload));
  assert.equal(dryInv.payload.dry_run, true);
  assert.equal(dryInv.payload.card.schema, '2.0');

  const dryApply = await callTool(server, 4, 'mark_decision_applied', {
    request_id: 'req_mcp_sl_app',
    summary: 'Dry apply',
    execution_id: 'exec-sl-1',
    reported_by: 'ci-bot',
    dry_run: true,
  });
  assert.equal(dryApply.result.isError, false, JSON.stringify(dryApply.payload));
  assert.equal(dryApply.payload.dry_run, true);
  assert.equal(dryApply.payload.card.schema, '2.0');

  const dryFail = await callTool(server, 5, 'mark_decision_failed', {
    request_id: 'req_mcp_sl_fail',
    summary: 'Dry fail',
    execution_id: 'exec-sl-2',
    reported_by: 'ci-bot',
    dry_run: true,
  });
  assert.equal(dryFail.result.isError, false, JSON.stringify(dryFail.payload));
  assert.equal(dryFail.payload.dry_run, true);
  assert.equal(dryFail.payload.card.schema, '2.0');
  assert.equal(calls.patchCard.length, 0, 'dry-run tools must not call patchCard');

  // Live calls succeed and patch through slackAdapter
  const liveCancel = await callTool(server, 6, 'cancel_decision_card', {
    request_id: 'req_mcp_sl_can',
    reason: 'Live cancel',
  });
  assert.equal(liveCancel.result.isError, false, JSON.stringify(liveCancel.payload));
  assert.equal(liveCancel.payload.patched, true);

  const liveInv = await callTool(server, 7, 'invalidate_decision_card', {
    request_id: 'req_mcp_sl_inv',
    reason: 'Live invalidate',
  });
  assert.equal(liveInv.result.isError, false, JSON.stringify(liveInv.payload));
  assert.equal(liveInv.payload.patched, true);

  const liveApply = await callTool(server, 8, 'mark_decision_applied', {
    request_id: 'req_mcp_sl_app',
    summary: 'Live apply',
    execution_id: 'exec-sl-1',
    reported_by: 'ci-bot',
  });
  assert.equal(liveApply.result.isError, false, JSON.stringify(liveApply.payload));
  assert.equal(liveApply.payload.patched, true);

  const liveFail = await callTool(server, 9, 'mark_decision_failed', {
    request_id: 'req_mcp_sl_fail',
    summary: 'Live fail',
    execution_id: 'exec-sl-2',
    reported_by: 'ci-bot',
  });
  assert.equal(liveFail.result.isError, false, JSON.stringify(liveFail.payload));
  assert.equal(liveFail.payload.patched, true);
  assert.equal(calls.patchCard.length, 4);
});
