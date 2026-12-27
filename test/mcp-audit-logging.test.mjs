import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createAuditLog } from '../src/audit-metrics.mjs';
import { main as runDecisionSendCli } from '../src/decision-send-cli.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { createMcpServer } from '../src/mcp-server.mjs';

function tmpDir(t, prefix = 'agent-lark-mcp-audit-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function parseToolResponse(response) {
  assert.ok(response && !response.error, JSON.stringify(response));
  const result = response.result;
  assert.ok(result && Array.isArray(result.content), JSON.stringify(response));
  const text = result.content[0]?.text;
  const payload = result.structuredContent ?? JSON.parse(text);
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

function mockClient() {
  let seq = 0;
  const created = [];
  const patched = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          seq += 1;
          created.push(args);
          return {
            code: 0,
            msg: 'ok',
            data: { message_id: `om_audit_${seq}` },
          };
        },
        patch: async (args) => {
          patched.push(args);
          return { code: 0, msg: 'ok', data: {} };
        },
      },
    },
  };
  return { client, created, patched };
}

function sampleRequest(requestId, overrides = {}) {
  return {
    request_id: requestId,
    source_bot: 'test-bot',
    kind: 'approval',
    title: `Deploy ${requestId}`,
    summary: `Summary for ${requestId}`,
    options: [
      { id: 'approve', label: 'Approve', style: 'primary' },
      { id: 'reject', label: 'Reject', style: 'danger' },
    ],
    ...overrides,
  };
}

function readAuditEvents(auditPath) {
  return createAuditLog({ filePath: auditPath }).readEventsWithStats().events;
}

test('MCP write tools emit decision_sent, decision_applied, decision_failed and populate default get_decision_metrics', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl-store.json');
  const auditPath = path.join(dir, 'audit.jsonl');
  const { client } = mockClient();

  const timestamps = [
    '2026-12-26T10:00:00.000Z', // send req_1 created_at / decision_sent
    '2026-12-26T10:00:01.000Z',
    '2026-12-26T10:00:02.000Z',
    '2026-12-26T10:00:05.000Z', // send req_2
    '2026-12-26T10:00:06.000Z',
    '2026-12-26T10:00:07.000Z',
    '2026-12-26T10:00:20.000Z', // mark_decision_applied req_1
    '2026-12-26T10:00:25.000Z', // mark_decision_failed req_2
  ];
  let idx = 0;
  const now = () => timestamps[Math.min(idx++, timestamps.length - 1)];

  const server = createMcpServer({
    client,
    storePath,
    now,
    env: {
      AGENT_LARK_AUDIT_PATH: auditPath,
      FEISHU_CHAT_ID: 'oc_test_chat_audit_1',
    },
    config: {
      appId: 'test_app_id',
      appSecret: 'test_app_secret_value_001',
      defaultChatId: 'oc_test_chat_audit_1',
      hitlStorePath: storePath,
    },
  });

  // 1. Send two decision cards via MCP.
  const send1 = await callTool(server, 1, 'send_decision_card', {
    request: sampleRequest('req_mcp_audit_1'),
    dry_run: false,
  });
  assert.equal(send1.result.isError, false, JSON.stringify(send1.payload));
  assert.equal(send1.payload.ok, true);

  const send2 = await callTool(server, 2, 'send_decision_card', {
    request: sampleRequest('req_mcp_audit_2'),
    dry_run: false,
  });
  assert.equal(send2.result.isError, false, JSON.stringify(send2.payload));
  assert.equal(send2.payload.ok, true);

  // 2. Simulate local HITL resolution in the shared store and audit log.
  const store = new HitlRequestStore({
    filePath: storePath,
    now: () => '2026-12-26T10:00:10.000Z',
  });
  const res1 = store.resolve('req_mcp_audit_1', {
    choice_id: 'approve',
    actor_open_id: 'ou_test_approver_1',
    resolved_at: '2026-12-26T10:00:10.000Z',
  });
  assert.equal(res1.record?.status, 'resolved');

  const res2 = store.resolve('req_mcp_audit_2', {
    choice_id: 'approve',
    actor_open_id: 'ou_test_approver_1',
    resolved_at: '2026-12-26T10:00:15.000Z',
  });
  assert.equal(res2.record?.status, 'resolved');

  // Record decision_resolved events as bridge does on callback.
  const bridgeAudit = createAuditLog({ filePath: auditPath });
  bridgeAudit.record({
    event: 'decision_resolved',
    event_ts: '2026-12-26T10:00:10.000Z',
    request_id: 'req_mcp_audit_1',
    subject_id: null,
    execution_id: null,
    created_at: '2026-12-26T10:00:00.000Z',
    resolved_at: '2026-12-26T10:00:10.000Z',
    reported_at: null,
    outcome: 'resolved',
    actor_open_id: 'ou_test_approver_1',
    kind: 'approval',
    choice_id: 'approve',
    data: {},
  });
  bridgeAudit.record({
    event: 'decision_resolved',
    event_ts: '2026-12-26T10:00:15.000Z',
    request_id: 'req_mcp_audit_2',
    subject_id: null,
    execution_id: null,
    created_at: '2026-12-26T10:00:05.000Z',
    resolved_at: '2026-12-26T10:00:15.000Z',
    reported_at: null,
    outcome: 'resolved',
    actor_open_id: 'ou_test_approver_1',
    kind: 'approval',
    choice_id: 'approve',
    data: {},
  });

  // 3. Mark req_1 applied and req_2 failed via MCP.
  const applied = await callTool(server, 3, 'mark_decision_applied', {
    request_id: 'req_mcp_audit_1',
    summary: 'Deployed cleanly without leaking test_app_secret_value_001',
    execution_id: 'exec_audit_1',
    dry_run: false,
  });
  assert.equal(applied.result.isError, false, JSON.stringify(applied.payload));
  assert.equal(applied.payload.ok, true);

  const failed = await callTool(server, 4, 'mark_decision_failed', {
    request_id: 'req_mcp_audit_2',
    summary: 'Health check timed out',
    execution_id: 'exec_audit_2',
    dry_run: false,
  });
  assert.equal(failed.result.isError, false, JSON.stringify(failed.payload));
  assert.equal(failed.payload.ok, true);

  // 4. Verify audit file contents and secret scrubbing.
  const rawAudit = fs.readFileSync(auditPath, 'utf8');
  assert.equal(rawAudit.includes('test_app_secret_value_001'), false, 'audit log must scrub configured secrets');

  const events = readAuditEvents(auditPath);
  const eventKinds = events.map((e) => `${e.request_id}:${e.event}`);
  assert.ok(eventKinds.includes('req_mcp_audit_1:decision_sent'), JSON.stringify(eventKinds));
  assert.ok(eventKinds.includes('req_mcp_audit_2:decision_sent'), JSON.stringify(eventKinds));
  assert.ok(eventKinds.includes('req_mcp_audit_1:decision_applied'), JSON.stringify(eventKinds));
  assert.ok(eventKinds.includes('req_mcp_audit_2:decision_failed'), JSON.stringify(eventKinds));

  // 5. Verify default get_decision_metrics (without reconcile: true).
  const metrics = await callTool(server, 5, 'get_decision_metrics', {});
  assert.equal(metrics.result.isError, false, JSON.stringify(metrics.payload));
  assert.equal(metrics.payload.closed_loop_rate, 1);
  assert.equal(metrics.payload.counts_by_state.applied, 1);
  assert.equal(metrics.payload.counts_by_state.failed, 1);
  assert.ok(
    metrics.payload.execution_latency_ms && typeof metrics.payload.execution_latency_ms.p50 === 'number',
    JSON.stringify(metrics.payload.execution_latency_ms),
  );
  assert.ok(metrics.payload.execution_latency_ms.p50 > 0);
});

test('MCP cancel_decision_card and invalidate_decision_card emit audit events with FEISHU_AUDIT_PATH alias', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl-store.json');
  const auditPath = path.join(dir, 'feishu-audit.jsonl');
  const { client } = mockClient();

  const server = createMcpServer({
    client,
    storePath,
    now: () => '2026-12-26T11:00:00.000Z',
    env: {
      FEISHU_AUDIT_PATH: auditPath,
      FEISHU_CHAT_ID: 'oc_test_chat_audit_2',
    },
    config: {
      appId: 'test_app_id',
      appSecret: 'test_app_secret_value_002',
      defaultChatId: 'oc_test_chat_audit_2',
      hitlStorePath: storePath,
    },
  });

  const s1 = await callTool(server, 1, 'send_decision_card', {
    request: sampleRequest('req_cancel_1'),
    dry_run: false,
  });
  assert.equal(s1.payload.ok, true);

  const s2 = await callTool(server, 2, 'send_decision_card', {
    request: sampleRequest('req_invalidate_1'),
    dry_run: false,
  });
  assert.equal(s2.payload.ok, true);

  const cancelRes = await callTool(server, 3, 'cancel_decision_card', {
    request_id: 'req_cancel_1',
    reason: 'Withdrawn by author',
    dry_run: false,
  });
  assert.equal(cancelRes.result.isError, false, JSON.stringify(cancelRes.payload));
  assert.equal(cancelRes.payload.ok, true);

  const invRes = await callTool(server, 4, 'invalidate_decision_card', {
    request_id: 'req_invalidate_1',
    reason: 'Superseded by newer plan',
    dry_run: false,
  });
  assert.equal(invRes.result.isError, false, JSON.stringify(invRes.payload));
  assert.equal(invRes.payload.ok, true);

  const events = readAuditEvents(auditPath);
  const pairs = events.map((e) => `${e.request_id}:${e.event}`);
  assert.ok(pairs.includes('req_cancel_1:decision_sent'), JSON.stringify(pairs));
  assert.ok(pairs.includes('req_cancel_1:decision_cancelled'), JSON.stringify(pairs));
  assert.ok(pairs.includes('req_invalidate_1:decision_sent'), JSON.stringify(pairs));
  assert.ok(pairs.includes('req_invalidate_1:decision_invalidated'), JSON.stringify(pairs));
});

test('MCP send_decision_card feed suppression emits feed_suppressed audit event', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl-store.json');
  const auditPath = path.join(dir, 'feed-audit.jsonl');
  const feedDedupPath = path.join(dir, 'feed-dedup.json');
  const { client } = mockClient();

  const server = createMcpServer({
    client,
    storePath,
    now: () => '2026-12-26T12:00:00.000Z',
    env: {
      AGENT_LARK_AUDIT_PATH: auditPath,
      FEISHU_CHAT_ID: 'oc_test_chat_audit_3',
    },
    config: {
      appId: 'test_app_id',
      appSecret: 'test_app_secret_value_003',
      defaultChatId: 'oc_test_chat_audit_3',
      hitlStorePath: storePath,
    },
  });

  const feedDedup = {
    file_path: feedDedupPath,
    dedup_key: 'build-status-key',
    cooldown_ms: 60_000,
    burst_window_ms: 300_000,
    burst_cap_per_window: 3,
  };

  const first = await callTool(server, 1, 'send_decision_card', {
    request: sampleRequest('req_feed_1', { kind: 'single_choice' }),
    feed_dedup: feedDedup,
    dry_run: false,
  });
  assert.equal(first.result.isError, false, JSON.stringify(first.payload));
  assert.equal(first.payload.ok, true);

  const second = await callTool(server, 2, 'send_decision_card', {
    request: sampleRequest('req_feed_2', { kind: 'single_choice' }),
    feed_dedup: feedDedup,
    dry_run: false,
  });
  assert.equal(second.result.isError, false, JSON.stringify(second.payload));
  assert.equal(second.payload.ok, true);
  assert.equal(second.payload.warnings?.[0]?.code, 'FEED_SUPPRESSED');

  const events = readAuditEvents(auditPath);
  const sent = events.filter((e) => e.event === 'decision_sent');
  const suppressed = events.filter((e) => e.event === 'feed_suppressed');
  assert.equal(sent.length, 1);
  assert.equal(suppressed.length, 1);
  assert.equal(suppressed[0].request_id, 'req_feed_2');
});

test('MCP write tools succeed best-effort when audit path is unwritable (directory path)', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl-store.json');
  const badAuditPath = path.join(dir, 'audit-is-a-dir');
  fs.mkdirSync(badAuditPath, { recursive: true });
  const { client } = mockClient();

  const server = createMcpServer({
    client,
    storePath,
    now: () => '2026-12-26T13:00:00.000Z',
    env: {
      AGENT_LARK_AUDIT_PATH: badAuditPath,
      FEISHU_CHAT_ID: 'oc_test_chat_audit_4',
    },
    config: {
      appId: 'test_app_id',
      appSecret: 'test_app_secret_value_004',
      defaultChatId: 'oc_test_chat_audit_4',
      hitlStorePath: storePath,
    },
  });

  const sent = await callTool(server, 1, 'send_decision_card', {
    request: sampleRequest('req_bad_audit_1'),
    dry_run: false,
  });
  assert.equal(sent.result.isError, false, JSON.stringify(sent.payload));
  assert.equal(sent.payload.ok, true);

  const cancelled = await callTool(server, 2, 'cancel_decision_card', {
    request_id: 'req_bad_audit_1',
    reason: 'Cleanup',
    dry_run: false,
  });
  assert.equal(cancelled.result.isError, false, JSON.stringify(cancelled.payload));
  assert.equal(cancelled.payload.ok, true);
});

test('MCP dry_run: true calls perform zero audit writes and never create an audit file', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl-store.json');
  const auditPath = path.join(dir, 'dry-run-audit.jsonl');
  const { client } = mockClient();

  // Seed one pending and one resolved request in the store so dry-run previews succeed.
  const store = new HitlRequestStore({
    filePath: storePath,
    now: () => '2026-12-26T14:00:00.000Z',
  });
  store.register(sampleRequest('req_dry_pending'), {
    chat_id: 'oc_test_chat_audit_5',
    message_id: 'om_dry_1',
  });
  store.register(sampleRequest('req_dry_resolved'), {
    chat_id: 'oc_test_chat_audit_5',
    message_id: 'om_dry_2',
  });
  store.resolve('req_dry_resolved', {
    choice_id: 'approve',
    actor_open_id: 'ou_test_approver_1',
    resolved_at: '2026-12-26T14:00:05.000Z',
  });

  const server = createMcpServer({
    client,
    storePath,
    now: () => '2026-12-26T14:00:10.000Z',
    env: {
      AGENT_LARK_AUDIT_PATH: auditPath,
      FEISHU_CHAT_ID: 'oc_test_chat_audit_5',
    },
  });

  const r1 = await callTool(server, 1, 'send_decision_card', {
    request: sampleRequest('req_dry_send'),
    dry_run: true,
  });
  assert.equal(r1.payload.ok, true);
  assert.equal(r1.payload.dry_run, true);

  const r2 = await callTool(server, 2, 'cancel_decision_card', {
    request_id: 'req_dry_pending',
    dry_run: true,
  });
  assert.equal(r2.payload.ok, true);

  const r3 = await callTool(server, 3, 'invalidate_decision_card', {
    request_id: 'req_dry_pending',
    dry_run: true,
  });
  assert.equal(r3.payload.ok, true);

  const r4 = await callTool(server, 4, 'mark_decision_applied', {
    request_id: 'req_dry_resolved',
    summary: 'Dry run apply',
    dry_run: true,
  });
  assert.equal(r4.payload.ok, true);

  const r5 = await callTool(server, 5, 'mark_decision_failed', {
    request_id: 'req_dry_resolved',
    summary: 'Dry run fail',
    dry_run: true,
  });
  assert.equal(r5.payload.ok, true);

  assert.equal(fs.existsSync(auditPath), false, 'dry_run calls must never create the audit file');
});

test('MCP write tools resolve audit path from serverOptions.envFile and CLI honors FEISHU_AUDIT_PATH', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl-store.json');
  const auditPath = path.join(dir, 'envfile-audit.jsonl');
  const envFile = path.join(dir, 'test.env');
  fs.writeFileSync(
    envFile,
    [
      'FEISHU_APP_ID=cli_test_app_id',
      'FEISHU_APP_SECRET=your_app_secret',
      `FEISHU_AUDIT_PATH=${auditPath}`,
      `FEISHU_HITL_STORE=${storePath}`,
      'FEISHU_CHAT_ID=oc_test_chat_audit_6',
    ].join('\n'),
    'utf8',
  );

  const { client } = mockClient();
  const server = createMcpServer({
    client,
    env: {},
    envFile,
    now: () => '2026-12-26T15:00:00.000Z',
  });

  const sent = await callTool(server, 1, 'send_decision_card', {
    request: sampleRequest('req_envfile_1'),
    dry_run: false,
  });
  assert.equal(sent.result.isError, false, JSON.stringify(sent.payload));
  assert.equal(sent.payload.ok, true);

  // Now cancel via CLI using FEISHU_AUDIT_PATH alias (no AGENT_LARK_AUDIT_PATH).
  let stdout = '';
  let stderr = '';
  const cliAuditPath = path.join(dir, 'cli-feishu-audit.jsonl');
  const exitCode = await runDecisionSendCli(
    ['--cancel', 'req_envfile_1', '--store', storePath, '--reason', 'CLI cancel', '--json'],
    {
      client,
      env: { FEISHU_AUDIT_PATH: cliAuditPath },
      now: () => '2026-12-26T15:01:00.000Z',
      stdout: {
        write(chunk) {
          stdout += String(chunk);
        },
      },
      stderr: {
        write(chunk) {
          stderr += String(chunk);
        },
      },
    },
  );
  assert.equal(exitCode, 0, stderr);
  assert.equal(JSON.parse(stdout).ok, true);

  const mcpEvents = readAuditEvents(auditPath);
  assert.ok(
    mcpEvents.some((e) => e.request_id === 'req_envfile_1' && e.event === 'decision_sent'),
    JSON.stringify(mcpEvents),
  );

  const cliEvents = readAuditEvents(cliAuditPath);
  assert.ok(
    cliEvents.some((e) => e.request_id === 'req_envfile_1' && e.event === 'decision_cancelled'),
    JSON.stringify(cliEvents),
  );
});
