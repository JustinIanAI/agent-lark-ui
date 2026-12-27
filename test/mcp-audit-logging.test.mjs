import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createAuditLog } from '../src/audit-metrics.mjs';
import {
  resolveDecisionAuditPath,
  resolveDecisionAuditStore,
  updateDecisionExecution,
  updateDecisionLifecycle,
} from '../src/decision-delivery.mjs';
import { main as sendMain } from '../src/decision-send-cli.mjs';
import { executeLiveDecisionSend } from '../src/decision-send-service.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { createMcpServer } from '../src/mcp-server.mjs';

const TEST_CREDS = { LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret_test' };

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-audit-central-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeFeishuClient() {
  let seq = 0;
  const created = [];
  const patched = [];
  return {
    created,
    patched,
    im: {
      message: {
        async create(req) {
          seq += 1;
          created.push(req);
          return { code: 0, data: { message_id: `om_audit_${seq}` } };
        },
        async patch(req) {
          patched.push(req);
          return { code: 0, data: {} };
        },
      },
    },
  };
}

function makeRawDecision(requestId, overrides = {}) {
  return {
    request_id: requestId,
    kind: 'approval',
    title: `Approve ${requestId}`,
    summary: `Summary for ${requestId}`,
    source_bot: 'audit-test-bot',
    options: [
      { id: 'approve', label: 'Approve', style: 'primary' },
      { id: 'reject', label: 'Reject', style: 'danger' },
    ],
    ...overrides,
  };
}

async function callTool(server, id, name, args) {
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  assert.ok(response && !response.error, JSON.stringify(response));
  const result = response.result;
  assert.ok(result && Array.isArray(result.content), JSON.stringify(response));
  const payload = result.structuredContent ?? JSON.parse(result.content[0].text);
  return { result, payload };
}

function makeSteppingClock(startIso, stepMs = 5_000) {
  let current = Date.parse(startIso);
  return () => {
    const iso = new Date(current).toISOString();
    current += stepMs;
    return iso;
  };
}

test('resolveDecisionAuditPath enforces canonical precedence across all sources', (t) => {
  const dir = makeTmpDir(t);
  const envFile = path.join(dir, '.env');
  const explicitPath = path.join(dir, 'explicit.jsonl');
  const primaryEnvPath = path.join(dir, 'primary-env.jsonl');
  const aliasEnvPath = path.join(dir, 'alias-env.jsonl');
  const configPath = path.join(dir, 'config.jsonl');
  const envFilePath = path.join(dir, 'envfile.jsonl');

  fs.writeFileSync(envFile, `FEISHU_AUDIT_PATH=${envFilePath}\n`, 'utf8');

  // 1. explicit auditPath wins over everything
  assert.equal(
    resolveDecisionAuditPath({
      auditPath: explicitPath,
      env: { AGENT_LARK_AUDIT_PATH: primaryEnvPath, FEISHU_AUDIT_PATH: aliasEnvPath },
      config: { auditPath: configPath },
      envFile,
      cwd: dir,
    }),
    explicitPath,
  );

  // 2. AGENT_LARK_AUDIT_PATH wins over FEISHU_AUDIT_PATH, config.auditPath, and envFile
  assert.equal(
    resolveDecisionAuditPath({
      env: { AGENT_LARK_AUDIT_PATH: primaryEnvPath, FEISHU_AUDIT_PATH: aliasEnvPath },
      config: { auditPath: configPath },
      envFile,
      cwd: dir,
    }),
    primaryEnvPath,
  );

  // 3. FEISHU_AUDIT_PATH wins over config.auditPath and envFile
  assert.equal(
    resolveDecisionAuditPath({
      env: { FEISHU_AUDIT_PATH: aliasEnvPath },
      config: { auditPath: configPath },
      envFile,
      cwd: dir,
    }),
    aliasEnvPath,
  );

  // 4. config.auditPath wins over envFile
  assert.equal(
    resolveDecisionAuditPath({
      env: {},
      config: { auditPath: configPath },
      envFile,
      cwd: dir,
    }),
    configPath,
  );

  // 5. envFile fallback (via resolveAuditPath) when higher sources are unset
  assert.equal(
    resolveDecisionAuditPath({
      env: {},
      config: null,
      envFile,
      cwd: dir,
    }),
    envFilePath,
  );

  // 6. missing envFile fails gracefully (returns null)
  assert.equal(
    resolveDecisionAuditPath({
      env: {},
      config: null,
      envFile: path.join(dir, 'missing.env'),
      cwd: dir,
    }),
    null,
  );
});

test('MCP full workflow records decision_sent and decision_applied and get_decision_metrics reports non-zero closed_loop_rate without reconcile', async (t) => {
  const dir = makeTmpDir(t);
  const storePath = path.join(dir, 'hitl-store.json');
  const auditPath = path.join(dir, 'audit.jsonl');
  const client = makeFakeFeishuClient();
  const clock = makeSteppingClock('2026-12-26T10:00:00.000Z', 10_000);

  const server = createMcpServer({
    client,
    storePath,
    now: clock,
    env: {
      ...TEST_CREDS,
      AGENT_LARK_AUDIT_PATH: auditPath,
      FEISHU_CHAT_ID: 'oc_audit_e2e',
    },
  });

  // 1. send_decision_card -> records decision_sent (one closed-loop, one still pending)
  const sent = await callTool(server, 1, 'send_decision_card', {
    request: makeRawDecision('req_mcp_loop_1'),
    chat_id: 'oc_audit_e2e',
  });
  assert.equal(sent.result.isError, false, JSON.stringify(sent.payload));
  assert.equal(sent.payload.ok, true);

  const sentPending = await callTool(server, 4, 'send_decision_card', {
    request: makeRawDecision('req_mcp_loop_pending'),
    chat_id: 'oc_audit_e2e',
  });
  assert.equal(sentPending.result.isError, false, JSON.stringify(sentPending.payload));
  assert.equal(sentPending.payload.ok, true);

  // 2. Simulate human approval in the HITL store + audit resolved event (as bridge does)
  const store = new HitlRequestStore({ filePath: storePath, now: clock });
  const begin = store.beginProcessing('req_mcp_loop_1', { now: clock() });
  assert.equal(begin.ok, true);
  const resolvedAt = clock();
  const resolved = store.resolve('req_mcp_loop_1', {
    choice_id: 'approve',
    choice_label: 'Approve',
    actor_open_id: 'ou_approver_loop_1',
    resolved_at: resolvedAt,
    now: resolvedAt,
  });
  assert.equal(resolved.ok, true);
  const auditReader = createAuditLog({ filePath: auditPath, now: clock });
  auditReader.record({
    event: 'decision_resolved',
    event_ts: resolvedAt,
    request_id: 'req_mcp_loop_1',
    created_at: resolved.record.created_at,
    resolved_at: resolvedAt,
    outcome: 'resolved',
    actor_open_id: 'ou_approver_loop_1',
    kind: 'approval',
    choice_id: 'approve',
    data: {},
  });

  // 3. mark_decision_applied -> records decision_applied
  const applied = await callTool(server, 2, 'mark_decision_applied', {
    request_id: 'req_mcp_loop_1',
    summary: 'Deployed release v1.2.3',
    execution_id: 'exec_loop_1',
  });
  assert.equal(applied.result.isError, false, JSON.stringify(applied.payload));
  assert.equal(applied.payload.ok, true);

  // 4. Verify raw JSONL events include decision_sent and decision_applied
  const events = auditReader.readEvents();
  const kinds = events.map((e) => e.event);
  assert.ok(kinds.includes('decision_sent'), `expected decision_sent in ${JSON.stringify(kinds)}`);
  assert.ok(kinds.includes('decision_applied'), `expected decision_applied in ${JSON.stringify(kinds)}`);

  // 5. get_decision_metrics WITHOUT reconcile: true reports accurate counts, closed_loop_rate > 0, and execution_latency_ms
  const metricsRes = await callTool(server, 3, 'get_decision_metrics', {});
  assert.equal(metricsRes.result.isError, false, JSON.stringify(metricsRes.payload));
  assert.equal(metricsRes.payload.counts_by_state.sent, 1);
  assert.equal(metricsRes.payload.counts_by_state.resolved, 1);
  assert.equal(metricsRes.payload.counts_by_state.applied, 1);
  assert.ok(
    metricsRes.payload.closed_loop_rate > 0,
    `expected closed_loop_rate > 0, got ${metricsRes.payload.closed_loop_rate}`,
  );
  assert.equal(metricsRes.payload.closed_loop_rate, 1);
  assert.equal(typeof metricsRes.payload.execution_latency_ms?.p50, 'number');
  assert.ok(metricsRes.payload.execution_latency_ms.p50 > 0);
});

test('all five MCP write tools emit expected audit events when FEISHU_AUDIT_PATH is configured', async (t) => {
  const dir = makeTmpDir(t);
  const storePath = path.join(dir, 'hitl-store.json');
  const auditPath = path.join(dir, 'feishu-audit.jsonl');
  const client = makeFakeFeishuClient();
  const clock = makeSteppingClock('2026-12-26T11:00:00.000Z', 2_000);

  const server = createMcpServer({
    client,
    storePath,
    now: clock,
    env: {
      ...TEST_CREDS,
      FEISHU_AUDIT_PATH: auditPath,
      FEISHU_CHAT_ID: 'oc_audit_all5',
    },
  });

  // Send 4 decisions so we can exercise cancel, invalidate, apply, and fail
  for (const [idx, reqId] of ['req_a_cancel', 'req_a_invalidate', 'req_a_apply', 'req_a_fail'].entries()) {
    const res = await callTool(server, idx + 1, 'send_decision_card', {
      request: makeRawDecision(reqId),
      chat_id: 'oc_audit_all5',
    });
    assert.equal(res.result.isError, false, JSON.stringify(res.payload));
  }

  // cancel_decision_card
  const cancelled = await callTool(server, 10, 'cancel_decision_card', {
    request_id: 'req_a_cancel',
    reason: 'No longer needed',
  });
  assert.equal(cancelled.result.isError, false, JSON.stringify(cancelled.payload));

  // invalidate_decision_card
  const invalidated = await callTool(server, 11, 'invalidate_decision_card', {
    request_id: 'req_a_invalidate',
    reason: 'Superseded by new plan',
  });
  assert.equal(invalidated.result.isError, false, JSON.stringify(invalidated.payload));

  // Resolve req_a_apply and req_a_fail in store
  const store = new HitlRequestStore({ filePath: storePath, now: clock });
  for (const reqId of ['req_a_apply', 'req_a_fail']) {
    assert.equal(store.beginProcessing(reqId, { now: clock() }).ok, true);
    assert.equal(
      store.resolve(reqId, {
        choice_id: 'approve',
        choice_label: 'Approve',
        actor_open_id: 'ou_approver_all5',
        resolved_at: clock(),
        now: clock(),
      }).ok,
      true,
    );
  }

  // mark_decision_applied
  const applied = await callTool(server, 12, 'mark_decision_applied', {
    request_id: 'req_a_apply',
    summary: 'Applied successfully',
    execution_id: 'exec_all5_ok',
  });
  assert.equal(applied.result.isError, false, JSON.stringify(applied.payload));

  // mark_decision_failed
  const failed = await callTool(server, 13, 'mark_decision_failed', {
    request_id: 'req_a_fail',
    summary: 'Rollback triggered',
    execution_id: 'exec_all5_fail',
  });
  assert.equal(failed.result.isError, false, JSON.stringify(failed.payload));

  const events = createAuditLog({ filePath: auditPath }).readEvents();
  const byEvent = new Map();
  for (const ev of events) {
    byEvent.set(ev.event, (byEvent.get(ev.event) ?? 0) + 1);
  }
  assert.equal(byEvent.get('decision_sent'), 4);
  assert.equal(byEvent.get('decision_cancelled'), 1);
  assert.equal(byEvent.get('decision_invalidated'), 1);
  assert.equal(byEvent.get('decision_applied'), 1);
  assert.equal(byEvent.get('decision_failed'), 1);
});

test('send_decision_card with feed_dedup suppression records one feed_suppressed audit event', async (t) => {
  const dir = makeTmpDir(t);
  const storePath = path.join(dir, 'hitl-store.json');
  const auditPath = path.join(dir, 'audit-feed.jsonl');
  const feedDedupFile = path.join(dir, 'feed-dedup.json');
  const client = makeFakeFeishuClient();
  const clock = makeSteppingClock('2026-12-26T12:00:00.000Z', 1_000);

  const server = createMcpServer({
    client,
    storePath,
    cwd: dir,
    now: clock,
    env: {
      ...TEST_CREDS,
      AGENT_LARK_AUDIT_PATH: auditPath,
      AGENT_HITL_STORE: storePath,
      FEISHU_CHAT_ID: 'oc_audit_feed',
    },
  });

  const first = await callTool(server, 1, 'send_decision_card', {
    request: makeRawDecision('req_feed_1', { kind: 'single_choice', urgency: 'normal' }),
    chat_id: 'oc_audit_feed',
    feed_dedup: {
      file_path: feedDedupFile,
      dedup_key: 'deploy-alert-key',
      cooldown_ms: 60_000,
    },
  });
  assert.equal(first.result.isError, false, JSON.stringify(first.payload));
  assert.equal(first.payload.ok, true);

  const second = await callTool(server, 2, 'send_decision_card', {
    request: makeRawDecision('req_feed_2', { kind: 'single_choice', urgency: 'normal' }),
    chat_id: 'oc_audit_feed',
    feed_dedup: {
      file_path: feedDedupFile,
      dedup_key: 'deploy-alert-key',
      cooldown_ms: 60_000,
    },
  });
  assert.equal(second.result.isError, false, JSON.stringify(second.payload));
  assert.equal(second.payload.ok, true);
  assert.ok(
    Array.isArray(second.payload.warnings) &&
      second.payload.warnings.some((w) => w.code === 'FEED_SUPPRESSED' || w.code === 'FEED_COALESCED'),
    `expected FEED_SUPPRESSED/FEED_COALESCED warning, got ${JSON.stringify(second.payload)}`,
  );

  const events = createAuditLog({ filePath: auditPath }).readEvents();
  const sentEvents = events.filter((e) => e.event === 'decision_sent');
  const suppressedEvents = events.filter((e) => e.event === 'feed_suppressed');
  assert.equal(sentEvents.length, 1);
  assert.equal(suppressedEvents.length, 1);
  assert.equal(suppressedEvents[0].request_id, 'req_feed_2');
});

test('MCP audit writes scrub configured secrets and stay best-effort on audit I/O errors', async (t) => {
  const dir = makeTmpDir(t);
  const storePath = path.join(dir, 'hitl-store.json');
  const auditPath = path.join(dir, 'audit-scrub.jsonl');
  const secretToken = 'cli_super_secret_audit_987654';
  const client = makeFakeFeishuClient();
  const clock = makeSteppingClock('2026-12-26T13:00:00.000Z', 1_000);

  const server = createMcpServer({
    client,
    storePath,
    now: clock,
    env: {
      AGENT_LARK_AUDIT_PATH: auditPath,
      FEISHU_APP_ID: 'cli_test_app_id',
      FEISHU_APP_SECRET: secretToken,
      FEISHU_CHAT_ID: 'oc_audit_scrub',
    },
  });

  const sent = await callTool(server, 1, 'send_decision_card', {
    request: makeRawDecision('req_scrub_1'),
    chat_id: 'oc_audit_scrub',
  });
  assert.equal(sent.result.isError, false, JSON.stringify(sent.payload));

  const cancelled = await callTool(server, 2, 'cancel_decision_card', {
    request_id: 'req_scrub_1',
    reason: `Cancelled because ${secretToken} rotated`,
  });
  assert.equal(cancelled.result.isError, false, JSON.stringify(cancelled.payload));

  const rawJsonl = fs.readFileSync(auditPath, 'utf8');
  assert.equal(rawJsonl.includes(secretToken), false, 'configured secret must never appear in audit JSONL');

  // Best-effort I/O: pointing audit path to an existing directory must never fail live writes
  const badAuditDir = path.join(dir, 'audit-is-a-directory');
  fs.mkdirSync(badAuditDir);
  const resilientServer = createMcpServer({
    client,
    storePath,
    now: clock,
    env: {
      ...TEST_CREDS,
      AGENT_LARK_AUDIT_PATH: badAuditDir,
      FEISHU_CHAT_ID: 'oc_audit_scrub',
    },
  });

  const resilientSend = await callTool(resilientServer, 3, 'send_decision_card', {
    request: makeRawDecision('req_resilient_1'),
    chat_id: 'oc_audit_scrub',
  });
  assert.equal(resilientSend.result.isError, false, JSON.stringify(resilientSend.payload));
  assert.equal(resilientSend.payload.ok, true);

  const resilientCancel = await callTool(resilientServer, 4, 'cancel_decision_card', {
    request_id: 'req_resilient_1',
    reason: 'Best-effort audit test',
  });
  assert.equal(resilientCancel.result.isError, false, JSON.stringify(resilientCancel.payload));
  assert.equal(resilientCancel.payload.ok, true);
});

test('dry_run: true and explicit auditStore: null perform zero audit writes across MCP, CLI, and delivery functions', async (t) => {
  const dir = makeTmpDir(t);
  const storePath = path.join(dir, 'hitl-store.json');
  const auditPath = path.join(dir, 'must-not-exist.jsonl');
  const client = makeFakeFeishuClient();
  const clock = makeSteppingClock('2026-12-26T14:00:00.000Z', 1_000);

  // Seed one pending and one resolved decision in the store directly (no audit)
  const store = new HitlRequestStore({ filePath: storePath, now: clock });
  store.register(normalizeDecisionRequest(makeRawDecision('req_dry_pending')), {
    message_id: 'om_dry_1',
    chat_id: 'oc_dry',
    now: clock(),
  });
  store.register(normalizeDecisionRequest(makeRawDecision('req_dry_resolved')), {
    message_id: 'om_dry_2',
    chat_id: 'oc_dry',
    now: clock(),
  });
  store.beginProcessing('req_dry_resolved', { now: clock() });
  store.resolve('req_dry_resolved', {
    choice_id: 'approve',
    choice_label: 'Approve',
    actor_open_id: 'ou_dry_1',
    resolved_at: clock(),
    now: clock(),
  });

  const env = { AGENT_LARK_AUDIT_PATH: auditPath, FEISHU_CHAT_ID: 'oc_dry' };
  const server = createMcpServer({ client, storePath, now: clock, env });

  // MCP dry_run writes
  const drySend = await callTool(server, 1, 'send_decision_card', {
    request: makeRawDecision('req_dry_new'),
    dry_run: true,
  });
  assert.equal(drySend.result.isError, false);
  const dryCancel = await callTool(server, 2, 'cancel_decision_card', {
    request_id: 'req_dry_pending',
    dry_run: true,
  });
  assert.equal(dryCancel.result.isError, false);
  const dryApply = await callTool(server, 3, 'mark_decision_applied', {
    request_id: 'req_dry_resolved',
    summary: 'Dry run apply',
    dry_run: true,
  });
  assert.equal(dryApply.result.isError, false);
  assert.equal(fs.existsSync(auditPath), false, 'MCP dry_run must not create audit file');

  // Direct delivery calls with explicit auditStore: null opt-out
  assert.equal(resolveDecisionAuditStore({ auditStore: null, env }), null);
  assert.equal(resolveDecisionAuditStore({ dryRun: true, env }), null);

  let receivedAuditStore = 'unset';
  await executeLiveDecisionSend({
    channel: {
      async sendDecisionCard(opts) {
        receivedAuditStore = opts.auditStore;
        return { ok: true, request_id: 'req_optout_send', message_id: 'om_optout_1' };
      },
    },
    request: makeRawDecision('req_optout_send'),
    chatId: 'oc_dry',
    storePath,
    env,
    auditStore: null,
  });
  assert.equal(receivedAuditStore, undefined, 'auditStore: null must opt out of auto-resolution');

  const cancelOptOut = await updateDecisionLifecycle({
    client,
    storePath,
    requestId: 'req_dry_pending',
    action: 'cancel',
    reason: 'Opt-out test',
    dryRun: false,
    now: clock,
    env,
    auditStore: null,
  });
  assert.equal(cancelOptOut.ok, true);

  const applyOptOut = await updateDecisionExecution({
    client,
    storePath,
    requestId: 'req_dry_resolved',
    action: 'apply',
    summary: 'Opt-out apply',
    dryRun: false,
    now: clock,
    env,
    auditStore: null,
  });
  assert.equal(applyOptOut.ok, true);
  assert.equal(fs.existsSync(auditPath), false, 'auditStore: null must perform zero audit writes');
});

test('CLI modes in decision-send-modes honor FEISHU_AUDIT_PATH identically to get_decision_metrics', async (t) => {
  const dir = makeTmpDir(t);
  const storePath = path.join(dir, 'cli-store.json');
  const auditPath = path.join(dir, 'cli-feishu-audit.jsonl');
  const reqFile = path.join(dir, 'request.json');
  const client = makeFakeFeishuClient();
  const clock = makeSteppingClock('2026-12-26T15:00:00.000Z', 3_000);

  fs.writeFileSync(reqFile, JSON.stringify(makeRawDecision('req_cli_feishu_1')), 'utf8');

  const env = {
    ...TEST_CREDS,
    FEISHU_AUDIT_PATH: auditPath,
    FEISHU_CHAT_ID: 'oc_cli_feishu',
  };

  const makeIo = () => {
    let out = '';
    let err = '';
    return {
      env,
      client,
      now: clock,
      stdout: { write: (s) => (out += s) },
      stderr: { write: (s) => (err += s) },
      getOut: () => out,
      getErr: () => err,
    };
  };

  // 1. CLI dry-run must NOT create audit file
  const dryIo = makeIo();
  const dryCode = await sendMain(['--request', reqFile, '--store', storePath, '--dry-run', '--json'], dryIo);
  assert.equal(dryCode, 0, dryIo.getErr());
  assert.equal(fs.existsSync(auditPath), false, 'CLI dry-run must not create audit file');

  // 2. CLI live send with FEISHU_AUDIT_PATH -> records decision_sent
  const sendIo = makeIo();
  const sendCode = await sendMain(
    ['--request', reqFile, '--chat-id', 'oc_cli_feishu', '--store', storePath, '--json'],
    sendIo,
  );
  assert.equal(sendCode, 0, sendIo.getErr());

  // 3. CLI cancel with FEISHU_AUDIT_PATH -> records decision_cancelled
  const cancelIo = makeIo();
  const cancelCode = await sendMain(
    ['--cancel', 'req_cli_feishu_1', '--reason', 'CLI cancel test', '--store', storePath, '--json'],
    cancelIo,
  );
  assert.equal(cancelCode, 0, cancelIo.getErr());

  // 4. CLI --metrics with FEISHU_AUDIT_PATH -> reads the same audit log
  const metricsIo = makeIo();
  const metricsCode = await sendMain(['--metrics', '--store', storePath, '--json'], metricsIo);
  assert.equal(metricsCode, 0, metricsIo.getErr());
  const metrics = JSON.parse(metricsIo.getOut());
  assert.equal(metrics.counts_by_state.sent, 0);
  assert.equal(metrics.counts_by_state.cancelled, 1);

  const events = createAuditLog({ filePath: auditPath }).readEvents();
  assert.deepEqual(
    events.map((e) => e.event),
    ['decision_sent', 'decision_cancelled'],
  );
});
