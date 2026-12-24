import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MCP_TOOLS,
  SEND_DECISION_CARD_SCHEMA,
  WAIT_FOR_DECISION_SCHEMA,
} from '../src/mcp/schemas.mjs';
import { validateSchema } from '../src/mcp/validator.mjs';
import { createMcpServer } from '../src/mcp-server.mjs';
import {
  AUTHORIZATION_INDICATOR,
  attachAuthorizationBadgeToCard,
} from '../src/hitl-card.mjs';
import { resolveAuditPath, resolveOutboxPath } from '../src/config.mjs';
import { createAuditLog } from '../src/audit-metrics.mjs';
import { createOutboxStore } from '../src/outbox-store.mjs';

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

test('validateSchema enforces enum, minimum, and maximum keywords', () => {
  const enumErrors = validateSchema(
    { type: 'string', enum: ['compact', 'executive', 'detailed'] },
    'wide',
    'arguments.layout_hint',
  );
  assert.equal(enumErrors.length, 1);
  assert.equal(enumErrors[0].path, 'arguments.layout_hint');
  assert.match(enumErrors[0].why, /compact, executive, detailed/);

  const minErrors = validateSchema(
    { type: 'integer', minimum: 10, maximum: 5000 },
    5,
    'arguments.poll_interval_ms',
  );
  assert.equal(minErrors.length, 1);
  assert.equal(minErrors[0].path, 'arguments.poll_interval_ms');
  assert.match(minErrors[0].why, />= 10/);

  const maxErrors = validateSchema(
    { type: 'integer', minimum: 0, maximum: 600000 },
    600001,
    'arguments.timeout_ms',
  );
  assert.equal(maxErrors.length, 1);
  assert.equal(maxErrors[0].path, 'arguments.timeout_ms');
  assert.match(maxErrors[0].why, /<= 600000/);

  assert.deepEqual(
    validateSchema(
      { type: 'string', enum: ['compact', 'executive', 'detailed'] },
      'compact',
      'arguments.layout_hint',
    ),
    [],
  );
  assert.deepEqual(
    validateSchema(
      { type: 'integer', minimum: 10, maximum: 5000 },
      10,
      'arguments.poll_interval_ms',
    ),
    [],
  );
  assert.deepEqual(
    validateSchema(
      { type: 'integer', minimum: 10, maximum: 5000 },
      5000,
      'arguments.poll_interval_ms',
    ),
    [],
  );
});

test('MCP schema boundary rejects invalid enum and out-of-range integer bounds', async () => {
  const server = createMcpServer({ env: {} });

  const badLayout = await callTool(server, 1, 'send_decision_card', {
    request: {
      request_id: 'req_enum_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Test',
      summary: 'Test',
    },
    layout_hint: 'invalid_density',
    dry_run: true,
  });
  assert.equal(badLayout.result.isError, true);
  assert.equal(badLayout.payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(
    badLayout.payload.errors.some((e) => e.path === 'arguments.layout_hint'),
  );

  const badTimeout = await callTool(server, 2, 'wait_for_decision', {
    request_id: 'req_bounds_1',
    timeout_ms: -1,
  });
  assert.equal(badTimeout.result.isError, true);
  assert.equal(badTimeout.payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(
    badTimeout.payload.errors.some((e) => e.path === 'arguments.timeout_ms'),
  );

  const highPoll = await callTool(server, 3, 'wait_for_decision', {
    request_id: 'req_bounds_2',
    poll_interval_ms: 999999,
  });
  assert.equal(highPoll.result.isError, true);
  assert.equal(highPoll.payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(
    highPoll.payload.errors.some((e) => e.path === 'arguments.poll_interval_ms'),
  );
});

test('SEND_DECISION_CARD_SCHEMA chat_id description documents env fallback', () => {
  assert.match(
    SEND_DECISION_CARD_SCHEMA.properties.chat_id.description,
    /FEISHU_CHAT_ID/,
  );
  assert.match(
    SEND_DECISION_CARD_SCHEMA.properties.chat_id.description,
    /LARK_CHAT_ID/,
  );
  assert.equal(MCP_TOOLS.length, 14);
  assert.equal(WAIT_FOR_DECISION_SCHEMA.properties.timeout_ms.minimum, 0);
});

function prReviewInput(overrides = {}) {
  return {
    request_id: 'req_tpl_badge_1',
    source_bot: 'pr-reviewer',
    pr: {
      repo: 'acme/service',
      number: 42,
      title: 'Modularize MCP server',
      url: 'https://github.com/acme/service/pull/42',
      head_sha: 'abcdef1234567890',
    },
    verdict_summary: '建议合并：测试通过。',
    ci_status: { state: 'passed', summary: 'All 1750 tests green' },
    ...overrides,
  };
}

test('attachAuthorizationBadgeToCard is pure, idempotent, and preserves all elements', () => {
  const original = {
    schema: '2.0',
    header: { template: 'green', title: { tag: 'plain_text', content: '[PR Review · bot] Title' } },
    body: {
      elements: [
        { tag: 'markdown', content: 'Summary block' },
        { tag: 'hr' },
      ],
    },
  };
  const badged = attachAuthorizationBadgeToCard(original);
  assert.notEqual(badged, original);
  assert.equal(original.body.elements.length, 2, 'original card must not be mutated');
  assert.equal(badged.body.elements.length, 3);
  assert.equal(badged.body.elements[0].content, AUTHORIZATION_INDICATOR);
  assert.deepEqual(badged.body.elements.slice(1), original.body.elements);
  assert.equal(badged.header.title.content, '[PR Review · bot] Title');

  const twice = attachAuthorizationBadgeToCard(badged);
  assert.equal(twice, badged, 'second call must be idempotent');
});

test('send_decision_card with template + allowed_approvers preserves template Card 2.0 elements in dry-run and live paths', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-tpl-badge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const server = createMcpServer({ env: {} });
  const baseline = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: prReviewInput({ request_id: 'req_tpl_base' }),
    dry_run: true,
  });
  assert.equal(baseline.result.isError, false);

  const dryRunWithApprovers = await callTool(server, 2, 'send_decision_card', {
    template: 'pr-review',
    input: prReviewInput({ request_id: 'req_tpl_base' }),
    allowed_approvers: ['ou_approver_1', 'ou_approver_2'],
    dry_run: true,
  });
  assert.equal(dryRunWithApprovers.result.isError, false);
  const dryCard = dryRunWithApprovers.payload.card;
  assert.equal(
    dryCard.header.title.content,
    baseline.payload.card.header.title.content,
    'template header must not be overwritten by renderDecisionCard',
  );
  assert.equal(
    dryCard.body.elements[0].content,
    AUTHORIZATION_INDICATOR,
  );
  assert.deepEqual(
    dryCard.body.elements.slice(1),
    baseline.payload.card.body.elements,
    'all template-compiled Card 2.0 elements must be preserved',
  );
  const dryJson = JSON.stringify(dryCard);
  assert.ok(!dryJson.includes('ou_approver_1'), 'must not leak open_id');
  assert.ok(!dryJson.includes('ou_approver_2'), 'must not leak open_id');

  const sentPayloads = [];
  const fakeClient = {
    im: {
      message: {
        create: async (req) => {
          sentPayloads.push(req);
          return { code: 0, data: { message_id: 'om_live_tpl_1' } };
        },
        patch: async () => ({ code: 0 }),
      },
    },
  };
  const liveServer = createMcpServer({
    env: {},
    config: {
      appId: 'cli_test_app',
      appSecret: 'sec_test_value',
      webhookUrl: '',
      hitlStorePath: path.join(dir, 'store.json'),
    },
    client: fakeClient,
    sdk: {},
  });
  const liveRes = await callTool(liveServer, 3, 'send_decision_card', {
    template: 'pr-review',
    input: prReviewInput({ request_id: 'req_tpl_live_1' }),
    chat_id: 'oc_live_badge_chat',
    allowed_approvers: ['ou_approver_1'],
    dry_run: false,
  });
  assert.equal(liveRes.result.isError, false, JSON.stringify(liveRes.payload));
  assert.equal(sentPayloads.length, 1);
  const liveCard = JSON.parse(sentPayloads[0].data.content);
  assert.equal(
    liveCard.header.title.content,
    baseline.payload.card.header.title.content,
    'live template card header must be preserved',
  );
  assert.equal(liveCard.body.elements[0].content, AUTHORIZATION_INDICATOR);
  assert.equal(
    liveCard.body.elements.length,
    baseline.payload.card.body.elements.length + 1,
    'live template card must retain all compiled elements plus badge',
  );
  const liveJson = JSON.stringify(liveCard);
  assert.ok(!liveJson.includes('ou_approver_1'), 'must not leak open_id');
});

test('resolveAuditPath, resolveOutboxPath, and get_decision_metrics work with .env and FEISHU_* aliases without credentials', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-metrics-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const auditFile = path.join(dir, 'audit.jsonl');
  const outboxFile = path.join(dir, 'outbox.json');
  const storeFile = path.join(dir, 'store.json');
  const envFile = path.join(dir, 'local.env');

  // Seed audit event and outbox record.
  const audit = createAuditLog({ filePath: auditFile, salt: 'test-salt' });
  audit.record({
    event: 'decision_resolved',
    event_ts: '2026-12-20T00:00:00.000Z',
    request_id: 'req_env_metrics_1',
    subject_id: null,
    execution_id: null,
    created_at: '2026-12-20T00:00:00.000Z',
    resolved_at: '2026-12-20T00:00:05.000Z',
    reported_at: null,
    outcome: 'resolved',
    actor_open_id: 'ou_approver1',
    kind: 'approval',
    choice_id: 'approve',
    data: {},
  });
  const outbox = createOutboxStore({ filePath: outboxFile });
  outbox.enqueueUnique('card_patch', {
    request_id: 'req_env_metrics_1',
    message_id: 'om_env_metrics_1',
    target_state: 'invalidated',
    card_revision: '1',
  });

  fs.writeFileSync(
    envFile,
    [
      `FEISHU_AUDIT_PATH=${auditFile}`,
      `FEISHU_OUTBOX_PATH=${outboxFile}`,
      `FEISHU_HITL_STORE=${storeFile}`,
    ].join('\n'),
    'utf8',
  );

  assert.equal(resolveAuditPath({ env: {}, envFile }), auditFile);
  assert.equal(resolveOutboxPath({ env: {}, envFile }), outboxFile);

  // Zero Feishu credentials in env or envFile.
  const server = createMcpServer({ env: {}, envFile });
  const res = await callTool(server, 1, 'get_decision_metrics', {});
  assert.equal(res.result.isError, false, JSON.stringify(res.payload));
  assert.equal(res.payload.tool, 'get_decision_metrics');
  assert.equal(res.payload.counts_by_state.resolved, 1);
  assert.equal(res.payload.outbox.pending, 1);
});

test('wait_for_decision returns normalized storeErrorPayload on store-path resolution errors', async () => {
  const server = createMcpServer({
    env: {},
    envFile: '/nonexistent/path/to/missing.env',
  });
  const res = await callTool(server, 1, 'wait_for_decision', {
    request_id: 'req_store_err_1',
  });
  assert.equal(res.result.isError, true);
  const p = res.payload;
  assert.equal(p.ok, false);
  assert.equal(p.code, 'STORE_ERROR');
  assert.equal(p.tool, 'wait_for_decision');
  assert.equal(p.found, false);
  assert.equal(p.request_id, 'req_store_err_1');
  assert.equal(p.status, null);
  assert.equal(p.decision_resolved, false);
  assert.equal(p.resolution, null);
  assert.equal(p.execution, null);
  assert.equal(p.message_id, null);
  assert.equal(p.chat_id, null);
  assert.equal(p.created_at, null);
  assert.equal(p.expires_at, null);
  assert.equal(p.updated_at, null);
  assert.equal(p.timed_out, false);
  assert.equal(p.expired, false);
  assert.equal(p.waited_ms, 0);
  assert.equal(p.poll_count, 0);
  assert.equal(typeof p.message, 'string');
});

test('src/index.mjs preserves all 7 public MCP exports from src/mcp-server.mjs', async () => {
  const indexMod = await import('../src/index.mjs');
  const serverMod = await import('../src/mcp-server.mjs');
  for (const name of [
    'MCP_SERVER_NAME',
    'MCP_SERVER_VERSION',
    'MAX_MCP_LINE_BYTES',
    'MCP_TOOLS',
    'ExternalTemplateLoadError',
    'createMcpServer',
    'runMcpStdio',
  ]) {
    assert.equal(indexMod[name], serverMod[name], `export ${name} must match`);
    assert.notEqual(indexMod[name], undefined, `export ${name} must be defined`);
  }
});
