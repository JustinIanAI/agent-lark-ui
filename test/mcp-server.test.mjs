import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { BLOCKS_SCHEMA } from '../src/blocks.mjs';
import { getTemplate, registerTemplate } from '../src/index.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';
import { createAuditLog } from '../src/audit-metrics.mjs';
import { MCP_SERVER_NAME, MCP_TOOLS, createMcpServer, runMcpStdio } from '../src/mcp-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_BIN = path.join(ROOT, 'bin', 'agent-lark-mcp.mjs');

function baseInput(overrides = {}) {
  return {
    request_id: 'req_mcp_1',
    source_bot: 'pr-reviewer',
    pr: {
      repo: 'acme/service',
      number: 7,
      title: 'Fix race condition',
      url: 'https://github.com/acme/service/pull/7',
      head_sha: 'abcdef1234567890',
    },
    verdict_summary: '建议合并：测试通过。',
    ci_status: { state: 'passed', summary: 'All checks passed.' },
    ...overrides,
  };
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

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('MCP server handles initialize, notifications, ping and tools/list', async () => {
  const server = createMcpServer({ env: {} });
  const init = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0' },
    },
  });
  assert.equal(init.jsonrpc, '2.0');
  assert.equal(init.id, 1);
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.equal(init.result.serverInfo.name, MCP_SERVER_NAME);
  assert.equal(init.result.capabilities.tools.listChanged, false);
  assert.ok(typeof init.result.instructions === 'string' && init.result.instructions.length > 0);

  assert.equal(
    await server.handleMessage({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }),
    null,
  );

  const ping = await server.handleMessage({
    jsonrpc: '2.0',
    id: 'ping-1',
    method: 'ping',
  });
  assert.deepEqual(ping, { jsonrpc: '2.0', id: 'ping-1', result: {} });

  const listed = /** @type {any} */ (
    await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }))
  );
  const names = listed.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    'ack_inbound_messages',
    'cancel_decision_card',
    'claim_inbound_batch',
    'get_decision_metrics',
    'get_decision_status',
    'get_decision_template_schema',
    'get_ui_blocks_schema',
    'invalidate_decision_card',
    'list_decision_templates',
    'mark_decision_applied',
    'mark_decision_failed',
    'peek_inbound_inbox',
    'send_decision_card',
    'wait_for_decision',
  ]);
  assert.deepEqual(MCP_TOOLS.map((tool) => tool.name).sort(), names);
  for (const tool of listed.result.tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0);
  }
});

test('MCP schema tools expose templates and blocks from single sources', async () => {
  const server = createMcpServer({ env: {} });

  const lists = await callTool(server, 1, 'list_decision_templates', {});
  assert.equal(lists.result.isError, false);
  assert.equal(lists.payload.ok, true);
  const prEntry = lists.payload.templates.find((item) => item.name === 'pr-review');
  assert.ok(prEntry);
  assert.equal(prEntry.version, '1.0');
  assert.equal(typeof prEntry.description, 'string');

  const templateSchema = await callTool(server, 2, 'get_decision_template_schema', { template: 'pr-review' });
  assert.equal(templateSchema.result.isError, false);
  assert.equal(templateSchema.payload.ok, true);
  assert.equal(templateSchema.payload.template, 'pr-review');
  assert.deepEqual(templateSchema.payload.json_schema, getTemplate('pr-review').getSchema().json_schema);
  assert.deepEqual(templateSchema.payload.minimal_example, getTemplate('pr-review').getSchema().minimal_example);

  const unknown = await callTool(server, 3, 'get_decision_template_schema', {
    template: 'ghost',
  });
  assert.equal(unknown.result.isError, true);
  assert.equal(unknown.payload.ok, false);
  assert.equal(unknown.payload.code, 'UNKNOWN_TEMPLATE');
  assert.equal(unknown.payload.template, 'ghost');
  assert.deepEqual(unknown.payload.available_templates, [
    'contract-change',
    'execution-blocked',
    'info-request',
    'pr-review',
    'release-approval',
    'resource-coordination',
    'risk-authorization',
    'tech-decision',
  ]);

  const blocks = await callTool(server, 4, 'get_ui_blocks_schema', {});
  assert.equal(blocks.result.isError, false);
  assert.equal(blocks.payload.ok, true);
  assert.deepEqual(blocks.payload.blocks_schema, BLOCKS_SCHEMA);
});

test('MCP send_decision_card supports zero-credential template and raw dry-run previews', async () => {
  const server = createMcpServer({ env: {} });
  const templatePreview = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: baseInput(),
    dry_run: true,
  });
  assert.equal(templatePreview.result.isError, false);
  assert.equal(templatePreview.payload.ok, true);
  assert.equal(templatePreview.payload.dry_run, true);
  assert.equal(templatePreview.payload.template, 'pr-review');
  assert.equal(templatePreview.payload.request_id, 'req_mcp_1');
  assert.equal(templatePreview.payload.card_schema, '2.0');
  assert.equal(templatePreview.payload.card.schema, '2.0');
  assert.ok(Array.isArray(templatePreview.payload.blocks));
  assert.equal(templatePreview.payload.request.allow_input, false);

  const rawRequest = {
    request_id: 'req_mcp_raw_1',
    source_bot: 'router',
    kind: 'approval',
    title: 'Approve deploy',
    summary: 'Deploy slice 2',
  };
  const rawPreview = await callTool(server, 2, 'send_decision_card', {
    request: rawRequest,
    dry_run: true,
  });
  assert.equal(rawPreview.result.isError, false);
  assert.equal(rawPreview.payload.ok, true);
  assert.equal(rawPreview.payload.dry_run, true);
  assert.equal(rawPreview.payload.request_id, 'req_mcp_raw_1');
  assert.equal(rawPreview.payload.card_schema, '2.0');
  assert.equal(rawPreview.payload.card.schema, '2.0');
  assert.equal(rawPreview.payload.request.allow_input, false);
});

test('MCP send_decision_card returns structured MISSING_REQUIRED_EVIDENCE and unknown template errors', async () => {
  const server = createMcpServer({ env: {} });
  const missing = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: { request_id: 'req_partial', verdict_summary: 'LGTM' },
    dry_run: true,
  });
  assert.equal(missing.result.isError, true);
  assert.equal(missing.payload.ok, false);
  assert.equal(missing.payload.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.equal(missing.payload.template, 'pr-review');
  assert.ok(Array.isArray(missing.payload.missing) && missing.payload.missing.length > 0);

  const unknown = await callTool(server, 2, 'send_decision_card', {
    template: 'ghost',
    input: baseInput(),
    dry_run: true,
  });
  assert.equal(unknown.result.isError, true);
  assert.equal(unknown.payload.ok, false);
  assert.equal(unknown.payload.code, 'UNKNOWN_TEMPLATE');
  assert.equal(unknown.payload.template, 'ghost');
  assert.deepEqual(unknown.payload.available_templates, [
    'contract-change',
    'execution-blocked',
    'info-request',
    'pr-review',
    'release-approval',
    'resource-coordination',
    'risk-authorization',
    'tech-decision',
  ]);
});

test('MCP tool arguments fail closed and JSON-RPC errors are structured', async () => {
  const server = createMcpServer({ env: {} });

  const invalidCases = /** @type {any[]} */ ([
    ['extra key', 'send_decision_card', { template: 'pr-review', input: baseInput(), dry_run: true, extra: true }],
    ['missing payload', 'send_decision_card', { template: 'pr-review', dry_run: true }],
    [
      'both payload aliases',
      'send_decision_card',
      { template: 'pr-review', input: baseInput(), request: baseInput(), dry_run: true },
    ],
    ['wrong boolean type', 'send_decision_card', { template: 'pr-review', input: baseInput(), dry_run: 'true' }],
    ['missing template', 'get_decision_template_schema', {}],
    ['unexpected argument', 'get_ui_blocks_schema', { extra: 1 }],
    ['unexpected list argument', 'list_decision_templates', { extra: 1 }],
  ]);
  let id = 1;
  for (const [label, name, args] of invalidCases) {
    const { result, payload } = await callTool(server, id, name, args);
    id += 1;
    assert.equal(result.isError, true, label);
    assert.equal(payload.ok, false, label);
    assert.equal(payload.code, 'INVALID_TOOL_ARGUMENTS', label);
    assert.equal(payload.tool, name, label);
    assert.ok(Array.isArray(payload.errors) && payload.errors.length > 0, label);
  }

  const missingChat = await callTool(server, 20, 'send_decision_card', {
    template: 'pr-review',
    input: baseInput(),
  });
  assert.equal(missingChat.result.isError, true);
  assert.equal(missingChat.payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(missingChat.payload.errors.some((entry) => entry.path.includes('chat_id')));

  const unknownTool = await server.handleMessage({
    jsonrpc: '2.0',
    id: 21,
    method: 'tools/call',
    params: { name: 'not-a-tool', arguments: {} },
  });
  assert.equal(unknownTool.error.code, -32602);

  const unknownMethod = await server.handleMessage({
    jsonrpc: '2.0',
    id: 22,
    method: 'unknown/method',
  });
  assert.equal(unknownMethod.error.code, -32601);

  const badJson = await server.handleLine('{not valid json');
  assert.equal(badJson.jsonrpc, '2.0');
  assert.equal(badJson.id, null);
  assert.equal(badJson.error.code, -32700);

  const badRequest = await server.handleLine(JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'ping' }));
  assert.equal(badRequest.error.code, -32600);
});

test('MCP stdio framing handles partial packets, multiple messages, malformed JSON and EOF tail', async () => {
  const init = JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05' },
  });
  const bad = '{not json';
  const ping1 = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const ping2 = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' });
  const full = `${init}\r\n${bad}\n${ping1}\n${ping2}`;
  const bytes = Buffer.from(full, 'utf8');
  async function* chunks() {
    yield bytes.subarray(0, 5);
    yield bytes.subarray(5, 37);
    yield bytes.subarray(37, bytes.length - 2);
    yield bytes.subarray(bytes.length - 2);
  }
  let out = '';
  const code = await runMcpStdio({
    stdin: chunks(),
    stdout: {
      write(chunk) {
        out += chunk;
        return true;
      },
    },
    env: {},
  });
  assert.equal(code, 0);
  const responses = out
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(responses.length, 4);
  const byId = new Map(responses.map((response) => [response.id, response]));
  assert.equal(byId.get(3)?.result.serverInfo.name, MCP_SERVER_NAME);
  assert.equal(byId.get(null)?.error.code, -32700);
  assert.deepEqual(byId.get(1), {
    jsonrpc: '2.0',
    id: 1,
    result: {},
  });
  assert.deepEqual(byId.get(2), {
    jsonrpc: '2.0',
    id: 2,
    result: {},
  });

  const zhLine = JSON.stringify({
    jsonrpc: '2.0',
    id: 'zh',
    method: 'tools/call',
    params: {
      name: 'send_decision_card',
      arguments: {
        template: 'pr-review',
        input: baseInput(),
        dry_run: true,
      },
    },
  });
  const zhBytes = Buffer.from(zhLine, 'utf8');
  async function* zhChunks() {
    for (let index = 0; index < zhBytes.length; index += 7) {
      yield zhBytes.subarray(index, Math.min(index + 7, zhBytes.length));
    }
  }
  let zhOut = '';
  const zhCode = await runMcpStdio({
    stdin: zhChunks(),
    stdout: {
      write(chunk) {
        zhOut += chunk;
        return true;
      },
    },
    env: {},
  });
  assert.equal(zhCode, 0);
  const zhResponse = JSON.parse(zhOut.trim());
  assert.equal(zhResponse.id, 'zh');
  const zhPayload = parseToolResponse(zhResponse).payload;
  assert.equal(zhPayload.ok, true);
  assert.equal(zhPayload.request.summary, '建议合并：测试通过。');
});

test('MCP send errors and logs never leak secrets', async (t) => {
  const dir = tmpDir(t);
  const secret = 'super-secret-token-value';
  const env = {
    LARK_APP_ID: 'cli_test_app',
    LARK_APP_SECRET: secret,
  };

  const throwingClient = {
    im: {
      message: {
        async create() {
          throw new Error(`transport failed using ${secret}`);
        },
      },
    },
  };
  const throwingServer = createMcpServer({
    env,
    client: throwingClient,
    storePath: path.join(dir, 'store-throw.json'),
  });
  const thrown = await callTool(throwingServer, 1, 'send_decision_card', {
    template: 'pr-review',
    input: baseInput(),
    chat_id: 'oc_test_chat',
  });
  assert.equal(thrown.result.isError, true);
  assert.equal(thrown.payload.ok, false);
  assert.equal(typeof thrown.payload.code, 'string');
  assert.ok(thrown.payload.code.length > 0);
  assert.match(thrown.payload.message, /\[REDACTED\]/);
  assert.equal(JSON.stringify(thrown.response).includes(secret), false);
  assert.equal(/\n\s+at\s/.test(JSON.stringify(thrown.response)), false);

  const rejectingClient = {
    im: {
      message: {
        async create() {
          return { code: 999, msg: `rejected with ${secret}` };
        },
      },
    },
  };
  const rejectingServer = createMcpServer({
    env,
    client: rejectingClient,
    storePath: path.join(dir, 'store-reject.json'),
  });
  const rejected = await callTool(rejectingServer, 2, 'send_decision_card', {
    template: 'pr-review',
    input: baseInput(),
    chat_id: 'oc_test_chat',
  });
  assert.equal(rejected.result.isError, true);
  assert.equal(rejected.payload.ok, false);
  assert.equal(JSON.stringify(rejected.response).includes(secret), false);
  assert.match(rejected.payload.message, /\[REDACTED\]/);
});

test('MCP bin is wired in package metadata and works over real stdio', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.bin['agent-lark-mcp'], './bin/agent-lark-mcp.mjs');
  assert.ok(pkg.files.includes('skills'));

  const input =
    [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05' },
      }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    ].join('\n') + '\n';
  const result = spawnSync(process.execPath, [MCP_BIN], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {},
    input,
  });
  assert.equal(result.status, 0, result.stderr);
  const responses = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(responses.length, 3);
  assert.equal(responses[0].result.serverInfo.name, MCP_SERVER_NAME);
  assert.deepEqual(responses[1].result, {});
  assert.equal(responses[2].result.tools.length, 14);
  assert.equal(/\n\s+at\s/.test(result.stderr), false);
});

function makeReceiptRequest(id) {
  return normalizeDecisionRequest({
    request_id: id,
    source_bot: 'router',
    kind: 'approval',
    title: 'MCP execution receipt test',
    summary: 'Verify MCP receipt tools.',
  });
}

function seedResolvedStore(t, id = 'req_mcp_receipt') {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const store = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date('2026-12-17T12:00:00.000Z'),
  });
  store.register(makeReceiptRequest(id), {
    message_id: `om_${id}`,
    chat_id: 'oc_mcp_receipt',
  });
  store.resolve(id, {
    choice_id: 'approve',
    choice_label: '批准',
    operator_id: 'ou_mcp_operator',
    resolved_at: '2026-12-17T11:59:00.000Z',
    event_id: 'evt_mcp_seed',
  });
  return { dir, storePath, id };
}

function snapshotDir(dir) {
  const out = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full);
      else {
        out.push({
          rel: path.relative(dir, full),
          ino: stat.ino,
          mtimeMs: stat.mtimeMs,
          content: fs.readFileSync(full, 'utf8'),
        });
      }
    }
  };
  walk(dir);
  return out;
}

function mockPatchClient() {
  const calls = [];
  return {
    calls,
    client: {
      im: {
        message: {
          patch: async (args) => {
            calls.push(args);
            return { code: 0 };
          },
        },
      },
    },
  };
}

test('S2-T6.1 MCP registers 11 tools with strict receipt schemas and updated instructions', async () => {
  const server = createMcpServer({ env: {} });
  const listed = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
  });
  assert.equal(listed.result.tools.length, 14);
  const byName = new Map(listed.result.tools.map((tool) => [tool.name, tool]));
  for (const name of ['mark_decision_applied', 'mark_decision_failed']) {
    const tool = byName.get(name);
    assert.ok(tool, name);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(tool.inputSchema.required, ['request_id']);
    for (const key of ['request_id', 'summary', 'execution_id', 'reported_by', 'store_path', 'dry_run']) {
      assert.ok(tool.inputSchema.properties[key], `${name}.${key}`);
    }
    assert.equal(tool.inputSchema.properties.dry_run.type, 'boolean');
  }
  const statusTool = byName.get('get_decision_status');
  assert.ok(statusTool);
  assert.equal(statusTool.inputSchema.additionalProperties, false);
  assert.deepEqual(statusTool.inputSchema.required, ['request_id']);
  assert.deepEqual(Object.keys(statusTool.inputSchema.properties).sort(), ['request_id', 'store_path']);

  const init = await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'initialize',
  });
  const instructions = init.result.instructions;
  assert.match(instructions, /mark_decision_applied/);
  assert.match(instructions, /mark_decision_failed/);
  assert.match(instructions, /get_decision_status/);
  assert.match(instructions, /not execution success/i);
});

test('S2-T6.1 MCP mark receipt tools transition, patch idempotently and map conflicts', async (t) => {
  const { storePath, id } = seedResolvedStore(t);
  const { client, calls } = mockPatchClient();
  const server = createMcpServer({
    env: { LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret_test' },
    client,
    storePath,
    now: () => '2026-12-17T12:00:00.000Z',
  });

  const applied = await callTool(server, 1, 'mark_decision_applied', {
    request_id: id,
    summary: '部署完成',
    execution_id: 'exec-mcp-1',
    reported_by: 'ci-bot',
  });
  assert.equal(applied.result.isError, false);
  assert.equal(applied.payload.ok, true);
  assert.equal(applied.payload.action, 'apply');
  assert.equal(applied.payload.request_id, id);
  assert.equal(applied.payload.status, 'applied');
  assert.equal(applied.payload.patched, true);
  assert.equal(applied.payload.execution.outcome, 'applied');
  assert.equal(applied.payload.execution.summary, '部署完成');
  assert.equal(applied.payload.execution.execution_id, 'exec-mcp-1');
  assert.equal(applied.payload.execution.reported_by, 'ci-bot');
  assert.equal(calls.length, 1);
  assert.match(calls[0].data.content, /已执行/);
  const stored = new HitlRequestStore({ filePath: storePath }).get(id);
  assert.equal(stored.status, 'applied');
  assert.equal(stored.execution.card_patched_at, '2026-12-17T12:00:00.000Z');

  const replay = await callTool(server, 2, 'mark_decision_applied', {
    request_id: id,
    summary: '部署完成',
    execution_id: 'exec-mcp-1',
    reported_by: 'ci-bot',
  });
  assert.equal(replay.result.isError, false);
  assert.equal(replay.payload.ok, true);
  assert.equal(replay.payload.idempotent, true);
  assert.equal(replay.payload.already, true);
  assert.equal(replay.payload.patched, false);
  assert.equal(calls.length, 1);

  const conflict = await callTool(server, 3, 'mark_decision_applied', {
    request_id: id,
    execution_id: 'exec-mcp-2',
  });
  assert.equal(conflict.result.isError, true);
  assert.equal(conflict.payload.ok, false);
  assert.equal(conflict.payload.code, 'EXECUTION_CONFLICT');
  assert.equal(conflict.payload.tool, 'mark_decision_applied');
  assert.equal(conflict.payload.request_id, id);

  const opposite = await callTool(server, 4, 'mark_decision_failed', {
    request_id: id,
    summary: 'would fail',
  });
  assert.equal(opposite.result.isError, true);
  assert.equal(opposite.payload.code, 'ALREADY_APPLIED');
  assert.equal(opposite.payload.tool, 'mark_decision_failed');

  const missing = await callTool(server, 5, 'mark_decision_failed', {
    request_id: 'req_missing',
  });
  assert.equal(missing.result.isError, true);
  assert.equal(missing.payload.code, 'NOT_FOUND');

  const pendingDir = tmpDir(t);
  const pendingPath = path.join(pendingDir, 'store.json');
  const pendingStore = new HitlRequestStore({ filePath: pendingPath });
  pendingStore.register(makeReceiptRequest('req_mcp_pending'), {
    message_id: 'om_pending',
    chat_id: 'oc_mcp_receipt',
  });
  const pendingServer = createMcpServer({
    env: { LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret_test' },
    client,
    storePath: pendingPath,
    now: () => '2026-12-17T12:00:00.000Z',
  });
  const pending = await callTool(pendingServer, 6, 'mark_decision_applied', {
    request_id: 'req_mcp_pending',
  });
  assert.equal(pending.result.isError, true);
  assert.equal(pending.payload.code, 'NOT_RESOLVED');
  assert.equal(pending.payload.status, 'pending');
});

test('S2-T6.1 MCP mark tools reject invalid args, support credential-free dry_run and scrub secrets', async (t) => {
  const { dir, storePath, id } = seedResolvedStore(t);
  const invalidServer = createMcpServer({ env: {}, storePath });
  for (const [label, name, args] of /** @type {any[]} */ ([
    ['missing request_id', 'mark_decision_applied', {}],
    ['extra key', 'mark_decision_applied', { request_id: id, extra: true }],
    ['bad request_id', 'mark_decision_failed', { request_id: '!bad!' }],
    ['wrong dry_run type', 'mark_decision_applied', { request_id: id, dry_run: 'true' }],
    ['blank summary', 'mark_decision_applied', { request_id: id, summary: '   ' }],
    ['control summary', 'mark_decision_failed', { request_id: id, summary: 'a\u0001b' }],
    ['bad execution_id', 'mark_decision_applied', { request_id: id, execution_id: 'bad id!' }],
    ['too long reported_by', 'mark_decision_applied', { request_id: id, reported_by: 'x'.repeat(129) }],
    ['extra status key', 'get_decision_status', { request_id: id, extra: true }],
  ])) {
    const called = await callTool(invalidServer, 1, name, args);
    assert.equal(called.result.isError, true, label);
    assert.equal(called.payload.ok, false, label);
    assert.equal(called.payload.code, 'INVALID_TOOL_ARGUMENTS', label);
  }

  const options = { env: {}, storePath };
  Object.defineProperty(options, 'sdk', {
    enumerable: true,
    get() {
      throw new Error('sdk should not be loaded for dry_run');
    },
  });
  const dryServer = createMcpServer(options);
  const preview = await callTool(dryServer, 1, 'mark_decision_applied', {
    request_id: id,
    summary: 'dry run summary',
    execution_id: 'exec-dry',
    reported_by: 'dry-bot',
    dry_run: true,
  });
  assert.equal(preview.result.isError, false);
  assert.equal(preview.payload.ok, true);
  assert.equal(preview.payload.dry_run, true);
  assert.equal(preview.payload.action, 'apply');
  assert.equal(preview.payload.status, 'applied');
  assert.equal(preview.payload.card.header.template, 'green');
  assert.match(JSON.stringify(preview.payload.card), /已执行/);
  assert.equal(new HitlRequestStore({ filePath: storePath }).get(id).status, 'resolved');

  const secret = 'mcp-receipt-secret-123';
  const failingClient = {
    im: {
      message: {
        patch: async () => {
          throw new Error(`patch failed ${secret}\n    at stack (/tmp/stack.mjs:1:1)`);
        },
      },
    },
  };
  const secretServer = createMcpServer({
    env: { LARK_APP_ID: 'app_test', LARK_APP_SECRET: secret },
    client: failingClient,
    storePath,
    now: () => '2026-12-17T12:00:00.000Z',
  });
  const marked = await callTool(secretServer, 2, 'mark_decision_failed', {
    request_id: id,
    summary: `failed because ${secret}`,
    reported_by: `bot ${secret}`,
  });
  assert.equal(marked.result.isError, false);
  assert.equal(marked.payload.ok, true);
  assert.equal(marked.payload.status, 'failed');
  assert.equal(marked.payload.patched, false);
  assert.match(marked.payload.patch_error, /\[REDACTED\]/);
  assert.equal(marked.payload.patch_error.includes('\n'), false);
  assert.equal(JSON.stringify(marked.response).includes(secret), false);
  const rawStore = snapshotDir(dir)
    .map((entry) => entry.content)
    .join('\n');
  assert.equal(rawStore.includes(secret), false);
  const stored = new HitlRequestStore({ filePath: storePath }).get(id);
  assert.equal(stored.status, 'failed');
  assert.match(stored.execution.summary, /\[REDACTED\]/);
  assert.match(stored.execution.reported_by, /\[REDACTED\]/);
  assert.equal(stored.execution.card_patched_at, null);
  assert.match(stored.execution.card_patch_error, /\[REDACTED\]/);
});

test('S2-T6.1 MCP get_decision_status is pure-read zero-write and credential/network free', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const store = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date('2026-12-17T12:00:00.000Z'),
  });
  store.register(makeReceiptRequest('req_mcp_status'), {
    message_id: 'om_status',
    chat_id: 'oc_mcp_status',
  });
  store.resolve('req_mcp_status', {
    choice_id: 'approve',
    choice_label: '批准',
    operator_id: 'ou_mcp_operator',
    resolved_at: '2026-12-17T11:59:00.000Z',
    event_id: 'evt_mcp_status',
  });
  assert.equal(
    store.recordExecution('req_mcp_status', {
      outcome: 'applied',
      summary: 'done',
      execution_id: 'exec-status-1',
      reported_by: 'status-bot',
      now: '2026-12-17T12:00:00.000Z',
    }).ok,
    true,
  );
  const before = snapshotDir(dir);
  const options = { env: {}, storePath };
  Object.defineProperty(options, 'sdk', {
    enumerable: true,
    get() {
      throw new Error('sdk should not be loaded for status');
    },
  });
  const server = createMcpServer(options);
  const found = await callTool(server, 1, 'get_decision_status', {
    request_id: 'req_mcp_status',
  });
  assert.equal(found.result.isError, false);
  assert.equal(found.payload.ok, true);
  assert.equal(found.payload.found, true);
  assert.equal(found.payload.request_id, 'req_mcp_status');
  assert.equal(found.payload.status, 'applied');
  assert.equal(found.payload.decision_resolved, true);
  assert.equal(found.payload.execution.outcome, 'applied');
  assert.equal(found.payload.execution.execution_id, 'exec-status-1');
  assert.equal(found.payload.message_id, 'om_status');
  assert.equal(found.payload.chat_id, 'oc_mcp_status');
  assert.deepEqual(snapshotDir(dir), before);

  const missing = await callTool(server, 2, 'get_decision_status', {
    request_id: 'req_mcp_no_such',
  });
  assert.equal(missing.result.isError, true);
  assert.equal(missing.payload.ok, false);
  assert.equal(missing.payload.code, 'NOT_FOUND');
  assert.equal(missing.payload.tool, 'get_decision_status');
  assert.equal(missing.payload.request_id, 'req_mcp_no_such');
  assert.equal(typeof missing.payload.message, 'string');
  assert.deepEqual(snapshotDir(dir), before);

  const emptyDir = tmpDir(t);
  const emptyPath = path.join(emptyDir, 'empty-store.json');
  const emptyServer = createMcpServer({ env: {}, storePath: emptyPath });
  const empty = await callTool(emptyServer, 3, 'get_decision_status', {
    request_id: 'req_missing',
  });
  assert.equal(empty.payload.code, 'NOT_FOUND');
  assert.deepEqual(fs.readdirSync(emptyDir), []);
});

test('R1-F2/F3 MCP receipt response and persisted metadata contain no controls or percent-encoded secrets', async (t) => {
  const { dir, storePath, id } = seedResolvedStore(t);
  const client = {
    im: {
      message: {
        patch: async () => {
          throw new Error('first\u0001second\u0002tail\u0003end abc%2fdef');
        },
      },
    },
  };
  const server = createMcpServer({
    env: { LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'abc/def' },
    client,
    storePath,
    now: () => '2026-12-17T12:00:00.000Z',
  });
  const marked = await callTool(server, 1, 'mark_decision_applied', {
    request_id: id,
    summary: 'leak abc%2fdef and %61bc%2Fdef',
    reported_by: 'bot abc%2Fdef',
  });
  assert.equal(marked.result.isError, false);
  assert.equal(marked.payload.ok, true);
  assert.equal(marked.payload.patched, false);
  assert.match(marked.payload.patch_error, /first/);
  assert.match(marked.payload.patch_error, /end/);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(marked.payload.patch_error), false);
  assert.equal(JSON.stringify(marked.response).toLowerCase().includes('abc%2fdef'), false);
  assert.equal(marked.payload.patch_error.toLowerCase().includes('abc%2fdef'), false);
  assert.equal(marked.payload.execution.summary.toLowerCase().includes('abc%2fdef'), false);
  assert.equal(marked.payload.execution.reported_by.toLowerCase().includes('abc%2fdef'), false);
  assert.match(marked.payload.execution.summary, /\[REDACTED\]/);
  assert.match(marked.payload.execution.reported_by, /\[REDACTED\]/);
  const rawStore = snapshotDir(dir)
    .map((entry) => entry.content)
    .join('\n')
    .toLowerCase();
  assert.equal(rawStore.includes('abc%2fdef'), false);
  const stored = new HitlRequestStore({ filePath: storePath }).get(id);
  assert.equal(stored.execution.card_patched_at, null);
  assert.equal(stored.execution.card_patch_error, marked.payload.patch_error);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(stored.execution.card_patch_error), false);
  assert.equal(JSON.stringify(stored).toLowerCase().includes('abc%2fdef'), false);
});

test('MCP built-in contract-change and tech-decision schemas and dry-run previews', async () => {
  const server = createMcpServer({ env: {} });
  const lists = await callTool(server, 1, 'list_decision_templates', {});
  assert.equal(lists.result.isError, false);
  assert.deepEqual(
    lists.payload.templates.map((entry) => [entry.name, entry.source]),
    [
      ['contract-change', 'builtin'],
      ['execution-blocked', 'builtin'],
      ['info-request', 'builtin'],
      ['pr-review', 'builtin'],
      ['release-approval', 'builtin'],
      ['resource-coordination', 'builtin'],
      ['risk-authorization', 'builtin'],
      ['tech-decision', 'builtin'],
    ],
  );

  for (const [id, name, optionId] of /** @type {any[]} */ ([
    [2, 'contract-change', 'approve_contract'],
    [3, 'tech-decision', 'approve_decision'],
  ])) {
    const schema = await callTool(server, id, 'get_decision_template_schema', {
      template: name,
    });
    assert.equal(schema.result.isError, false, name);
    assert.equal(schema.payload.ok, true, name);
    assert.deepEqual(schema.payload.json_schema, getTemplate(name).getSchema().json_schema);
    assert.deepEqual(schema.payload.minimal_example, getTemplate(name).getSchema().minimal_example);
    assert.equal(getTemplate(name).compile(schema.payload.minimal_example).ok, true);

    const preview = await callTool(server, id + 10, 'send_decision_card', {
      template: name,
      input: schema.payload.minimal_example,
      dry_run: true,
    });
    assert.equal(preview.result.isError, false, name);
    assert.equal(preview.payload.ok, true, name);
    assert.equal(preview.payload.dry_run, true, name);
    assert.equal(preview.payload.template, name, name);
    assert.equal(preview.payload.card.schema, '2.0', name);
    assert.equal(preview.payload.request.allow_input, false, name);
    assert.equal(preview.payload.request.options[0].id, optionId, name);
    assert.ok(Array.isArray(preview.payload.blocks), name);
  }
});

test('MCP custom template catalog source, schema errors and fail-closed bounds scrub secrets', async () => {
  const secret = 'mcp-custom-secret-value';
  const env = { LARK_APP_SECRET: secret };
  const validRequest = {
    request_id: 'req_mcp_custom_1',
    source_bot: 'mcp-custom-bot',
    kind: 'approval',
    title: 'Custom MCP decision',
    summary: 'Custom summary',
    options: [
      { id: 'approve', label: 'Approve', style: 'primary' },
      { id: 'reject', label: 'Reject', style: 'danger' },
    ],
  };
  const validCard = {
    schema: '2.0',
    header: { title: { tag: 'plain_text', content: 'Custom card' } },
    body: { elements: [] },
  };
  registerTemplate({
    name: 'mcp-s1-custom',
    version: '1.2',
    description: `Custom description ${secret} token=abc`,
    getSchema(context) {
      if (context?.secrets?.includes(secret)) {
        return {
          template: 'mcp-s1-custom',
          schema_version: '1.0',
          json_schema: {
            $schema: 'https://example.test/custom-schema.json',
            type: 'object',
            description: `schema ${secret} token=abc`,
          },
          minimal_example: {},
        };
      }
      throw new Error(`schema missing secrets ${secret}`);
    },
    compile(input, context) {
      if (input?.mode === 'throw') {
        throw new Error(`custom compile boom ${secret}\n    at leak (/tmp/x.mjs:1:1)`);
      }
      if (input?.mode === 'bad-request') {
        return { ok: true, request: { kind: 'approval' }, card: validCard };
      }
      if (input?.mode === 'bad-blocks') {
        return { ok: true, request: validRequest, card: validCard, blocks: { bad: true } };
      }
      if (input?.mode === 'bad-card-title') {
        return {
          ok: true,
          request: validRequest,
          blocks: [{ type: 'summary', markdown: 'ok' }],
          card: {
            ...validCard,
            header: { title: { tag: 'plain_text', content: 'X'.repeat(201) } },
          },
        };
      }
      return {
        ok: true,
        template: 'mcp-s1-custom',
        request: {
          ...validRequest,
          summary: `Custom summary ${secret} token=abc Bearer bearer-extra`,
        },
        blocks: [{ type: 'summary', markdown: `Summary ${secret} token=abc ${context.secrets?.length ?? 0}` }],
        card: validCard,
        extra: {
          echo: `echo ${secret}`,
          url: 'https://user:pass@example.test/a?token=abc#frag',
          schema: { $schema: 'https://example.test/custom-schema.json', $id: 'urn:x' },
        },
      };
    },
  });

  const server = createMcpServer({ env });
  const lists = await callTool(server, 1, 'list_decision_templates', {});
  assert.equal(lists.result.isError, false);
  const custom = lists.payload.templates.find((entry) => entry.name === 'mcp-s1-custom');
  assert.ok(custom);
  assert.equal(custom.source, 'custom');
  assert.equal(custom.version, '1.2');
  assert.equal(JSON.stringify(lists.payload).includes(secret), false);
  assert.equal(JSON.stringify(lists.payload).includes('token=abc'), false);

  const schema = await callTool(server, 2, 'get_decision_template_schema', {
    template: 'mcp-s1-custom',
  });
  assert.equal(schema.result.isError, false);
  assert.equal(schema.payload.ok, true);
  assert.equal(schema.payload.json_schema.$schema, 'https://example.test/custom-schema.json');
  assert.equal(JSON.stringify(schema.payload).includes(secret), false);
  assert.equal(JSON.stringify(schema.payload).includes('token=abc'), false);

  const preview = await callTool(server, 3, 'send_decision_card', {
    template: 'mcp-s1-custom',
    input: {},
    dry_run: true,
  });
  assert.equal(preview.result.isError, false);
  assert.equal(preview.payload.ok, true);
  assert.equal(JSON.stringify(preview.payload).includes(secret), false);
  assert.equal(JSON.stringify(preview.payload).includes('token=abc'), false);
  assert.equal(JSON.stringify(preview.payload).includes('user:pass'), false);
  assert.equal(JSON.stringify(preview.payload).includes('bearer-extra'), false);
  assert.equal(preview.payload.extra, undefined);
  assert.match(preview.payload.blocks[0].markdown, /\[REDACTED\]/);
  assert.match(preview.payload.request.summary, /\[REDACTED\]/);
  assert.equal(JSON.stringify(preview.response).includes(secret), false);

  for (const [id, mode] of /** @type {any[]} */ ([
    [4, 'bad-request'],
    [5, 'bad-blocks'],
    [6, 'bad-card-title'],
    [7, 'throw'],
  ])) {
    const response = await callTool(server, id, 'send_decision_card', {
      template: 'mcp-s1-custom',
      input: { mode },
      dry_run: true,
    });
    assert.equal(response.result.isError, true, mode);
    assert.equal(response.payload.ok, false, mode);
    assert.ok(
      response.payload.code === 'INTERNAL_ERROR' || response.payload.code === 'TEMPLATE_COMPILE_ERROR',
      `${mode}: ${response.payload.code}`,
    );
    const text = JSON.stringify(response.response);
    assert.equal(text.includes(secret), false, mode);
    assert.equal(/\n\s+at\s/.test(text), false, mode);
    assert.equal(text.includes('\n'), false, mode);
  }

  const unknown = await callTool(server, 8, 'get_decision_template_schema', {
    template: `ghost-${secret}`,
  });
  assert.equal(unknown.result.isError, true);
  assert.equal(unknown.payload.code, 'UNKNOWN_TEMPLATE');
  assert.equal(JSON.stringify(unknown.response).includes(secret), false);
  assert.equal(/\n/.test(unknown.payload.template), false);
});

// ---------------------------------------------------------------------------
// S2-T5 / S2-T6 (Slice 2): additive allowed_approvers + get_decision_metrics
// ---------------------------------------------------------------------------

test('S2-T5: SEND_DECISION_CARD_SCHEMA gains exactly one additive allowed_approvers property', () => {
  const schema = MCP_TOOLS.find((tool) => tool.name === 'send_decision_card').inputSchema;
  assert.equal(schema.additionalProperties, false);
  assert.ok(schema.properties.allowed_approvers, 'additive property present');
  assert.equal(schema.properties.allowed_approvers.type, 'array');
  assert.equal(schema.properties.allowed_approvers.minItems, 1);
  assert.equal(schema.properties.allowed_approvers.maxItems, 32);
  // required unchanged
  assert.deepEqual(schema.oneOf, [{ required: ['input'] }, { required: ['request'] }]);
  // the other 13 schemas stay strict objects without the property
  const others = MCP_TOOLS.filter((tool) => tool.name !== 'send_decision_card');
  assert.equal(others.length, 13);
  for (const tool of others) {
    const properties = tool.inputSchema.properties ?? {};
    assert.equal(
      Object.prototype.hasOwnProperty.call(properties, 'allowed_approvers'),
      false,
      `${tool.name} must not gain allowed_approvers`,
    );
  }
});

test('S2-T5: send_decision_card dry-run attaches allowed_approvers on the template branch', async () => {
  const server = createMcpServer({ env: {} });
  const result = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: baseInput(),
    allowed_approvers: ['ou_aaaa11', 'ou_bbbb22'],
    dry_run: true,
  });
  assert.equal(result.result.isError, false);
  const parsed = result.payload;
  assert.ok(Array.isArray(parsed.request?.allowed_approvers), 'dry-run preview carries the attached allowlist');
  assert.deepEqual(parsed.request.allowed_approvers, ['ou_aaaa11', 'ou_bbbb22']);
  const cardJson = JSON.stringify(parsed.card);
  assert.ok(!/ou_[A-Za-z0-9_-]{6,64}/.test(cardJson), 'no raw open_id in card JSON');
});

test('S2-T5: send_decision_card rejects an empty allowed_approvers array', async () => {
  const server = createMcpServer({ env: {} });
  const result = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: {
      repo: 'acme/service',
      number: 8,
      title: 'Empty allowlist',
      author: 'dev',
      base: 'main',
      head: 'feat/x',
      body_markdown: 'x',
      changed_files: [],
      commits: [],
      ci_status: 'success',
      review_comments: [],
      approvals: [],
      requested_reviewers: [],
    },
    allowed_approvers: [],
  });
  assert.equal(result.result.isError, true);
  const payload = result.payload;
  assert.equal(payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(
    payload.errors.some((entry) => typeof entry?.path === 'string' && entry.path.includes('allowed_approvers')),
    'error points at allowed_approvers',
  );
});

test('S2-T5: send_decision_card rejects an invalid open_id in allowed_approvers', async () => {
  const server = createMcpServer({ env: {} });
  const result = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: {
      repo: 'acme/service',
      number: 9,
      title: 'Bad allowlist',
      author: 'dev',
      base: 'main',
      head: 'feat/y',
      body_markdown: 'x',
      changed_files: [],
      commits: [],
      ci_status: 'success',
      review_comments: [],
      approvals: [],
      requested_reviewers: [],
    },
    allowed_approvers: ['not-an-open-id'],
  });
  assert.equal(result.result.isError, true);
  const payload = result.payload;
  assert.equal(payload.code, 'INVALID_TOOL_ARGUMENTS');
});

test('S2-T6: get_decision_metrics returns the computeDecisionMetrics envelope read-only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-metrics-'));
  const auditPath = path.join(dir, 'audit.jsonl');
  const storePath = path.join(dir, 'hitl-requests.json');
  const audit = createAuditLog({ filePath: auditPath, salt: 'metrics-salt-1' });
  audit.record({
    event: 'unauthorized_attempt',
    event_ts: '2026-12-18T00:00:05.000Z',
    request_id: 'req_metrics_1',
    subject_id: null,
    execution_id: null,
    created_at: null,
    resolved_at: null,
    reported_at: null,
    outcome: 'rejected',
    actor_open_id: 'ou_badactor1',
    kind: 'approval',
    choice_id: null,
    data: {},
  });
  audit.record({
    event: 'decision_sent',
    event_ts: '2026-12-18T00:00:10.000Z',
    request_id: 'req_metrics_1',
    subject_id: null,
    execution_id: null,
    created_at: null,
    resolved_at: null,
    reported_at: null,
    outcome: 'rejected',
    actor_open_id: 'ou_badactor1',
    kind: 'approval',
    choice_id: null,
    data: {},
  });
  const store = new HitlRequestStore({ filePath: storePath });
  store.register(
    normalizeDecisionRequest({
      request_id: 'req_metrics_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Metrics test',
      summary: 'Seed a store record for reconcile.',
    }),
    { message_id: 'om_metrics_1', chat_id: 'oc_metrics_chat' },
  );

  const server = createMcpServer({
    env: { AGENT_LARK_AUDIT_PATH: auditPath },
    storePath,
    now: () => '2026-12-18T00:10:00.000Z',
  });
  const result = await callTool(server, 1, 'get_decision_metrics', {});
  assert.equal(result.result.isError, false);
  const payload = result.payload;
  assert.equal(payload.tool, 'get_decision_metrics');
  assert.equal(payload.counts_by_state.sent, 1);
  assert.equal(payload.unauthorized_attempts, 1);
  assert.equal(payload.outbox.backlog, 0);

  // since: filters events below the bound (the sent event is at 00:00:10)
  const filtered = await callTool(server, 2, 'get_decision_metrics', {
    since: '2026-12-18T00:00:03.000Z',
  });
  const filteredPayload = filtered.payload;
  assert.equal(filteredPayload.counts_by_state.sent, 1, 'sent event is after the bound');
  assert.equal(filteredPayload.unauthorized_attempts, 1);
  const none = await callTool(server, 3, 'get_decision_metrics', {
    since: '2026-12-18T00:00:20.000Z',
  });
  assert.equal(none.payload.counts_by_state.sent, 0, 'no events after the bound');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('S2-T6: get_decision_metrics rejects an unparseable since', async () => {
  const server = createMcpServer({ env: {} });
  const result = await callTool(server, 1, 'get_decision_metrics', {
    since: 'not-a-timestamp',
  });
  assert.equal(result.result.isError, true);
  const payload = result.payload;
  assert.equal(payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(
    payload.errors.some((entry) => typeof entry?.path === 'string' && entry.path.includes('since')),
    'error points at since',
  );
});

test('S2-T6: get_decision_metrics reconcile backfills missing terminal events', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-reconcile-'));
  const auditPath = path.join(dir, 'audit.jsonl');
  const storePath = path.join(dir, 'hitl-requests.json');
  const audit = createAuditLog({ filePath: auditPath, salt: 'reconcile-salt-1' });
  const store = new HitlRequestStore({ filePath: storePath, now: () => '2026-12-18T00:00:00.000Z' });
  store.register(
    normalizeDecisionRequest({
      request_id: 'req_reconcile_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Reconcile test',
      summary: 'Resolved in store, missing from audit.',
    }),
    { message_id: 'om_reconcile_1', chat_id: 'oc_reconcile_chat' },
  );
  store.resolve('req_reconcile_1', {
    choice_id: 'approve',
    operator_id: 'ou_owner11',
    operator_name: 'Owner',
    at: '2026-12-18T00:00:10.000Z',
  });

  const server = createMcpServer({
    env: { AGENT_LARK_AUDIT_PATH: auditPath },
    storePath,
    now: () => '2026-12-18T00:10:00.000Z',
  });
  const result = await callTool(server, 1, 'get_decision_metrics', {
    reconcile: true,
  });
  assert.equal(result.result.isError, false);
  const payload = result.payload;
  assert.ok(payload.counts_by_state.resolved >= 1, 'reconciled resolved event counted');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// BLOCK-6 (Codex R1): validate-before-side-effects + real read-only outbox
// ---------------------------------------------------------------------------

test('BLOCK-6: invalid since + reconcile fails BEFORE any disk write', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-blk6-'));
  const auditPath = path.join(dir, 'audit.jsonl');
  const storePath = path.join(dir, 'hitl-requests.json');
  const audit = createAuditLog({ filePath: auditPath, salt: 'blk6-salt' });
  audit.record({
    event: 'decision_sent',
    event_ts: '2026-12-18T00:00:10.000Z',
    request_id: 'req_blk6_1',
    subject_id: null,
    execution_id: null,
    created_at: null,
    resolved_at: null,
    reported_at: null,
    outcome: 'sent',
    actor_open_id: null,
    kind: 'approval',
    choice_id: null,
    data: {},
  });
  const before = fs.statSync(auditPath).mtimeMs;
  const server = createMcpServer({
    env: { AGENT_LARK_AUDIT_PATH: auditPath },
    storePath,
    now: () => '2026-12-18T00:10:00.000Z',
  });
  const result = await callTool(server, 1, 'get_decision_metrics', {
    since: 'bad-time',
    reconcile: true,
  });
  assert.equal(result.result.isError, true);
  const payload = result.payload;
  assert.equal(payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(
    payload.errors.some((e) => typeof e?.path === 'string' && e.path.includes('since')),
    'error points at since',
  );
  // ZERO disk writes: the audit file mtime must not move, and reconcile must
  // not have touched the store (no store file created).
  const after = fs.statSync(auditPath).mtimeMs;
  assert.equal(after, before, 'audit file untouched on invalid args');
  assert.equal(fs.existsSync(storePath), false, 'store never opened');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('BLOCK-6: non-boolean reconcile is rejected before side effects', async () => {
  const server = createMcpServer({ env: {} });
  const result = await callTool(server, 1, 'get_decision_metrics', {
    reconcile: 'yes',
  });
  assert.equal(result.result.isError, true);
  const payload = result.payload;
  assert.equal(payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(
    payload.errors.some((e) => typeof e?.path === 'string' && e.path.includes('reconcile')),
    'error points at reconcile',
  );
});

test('BLOCK-6: real read-only outbox counts flow into metrics', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-blk6-out-'));
  const auditPath = path.join(dir, 'audit.jsonl');
  const outboxPath = path.join(dir, 'outbox.json');
  const audit = createAuditLog({ filePath: auditPath, salt: 'blk6-out-salt' });
  audit.record({
    event: 'decision_sent',
    event_ts: '2026-12-18T00:00:10.000Z',
    request_id: 'req_blk6_out',
    subject_id: null,
    execution_id: null,
    created_at: null,
    resolved_at: null,
    reported_at: null,
    outcome: 'sent',
    actor_open_id: null,
    kind: 'approval',
    choice_id: null,
    data: {},
  });
  // Seed a REAL outbox store (Slice 1) with one pending entry.
  const { createOutboxStore } = await import('../src/outbox-store.mjs');
  const store = createOutboxStore({ filePath: outboxPath });
  store.enqueueUnique('card_patch', {
    request_id: 'req_blk6_out',
    message_id: 'om_blk6_out',
    target_state: 'invalidated',
    card_revision: '1',
  });
  const pendingBefore = store.status().pending;
  assert.ok(pendingBefore >= 1, 'seed produced a pending entry');

  const server = createMcpServer({
    env: { AGENT_LARK_AUDIT_PATH: auditPath, AGENT_OUTBOX_PATH: outboxPath },
    now: () => '2026-12-18T00:10:00.000Z',
  });
  const result = await callTool(server, 1, 'get_decision_metrics', {});
  assert.equal(result.result.isError, false);
  const payload = result.payload;
  assert.ok(
    payload.outbox && payload.outbox.pending >= 1,
    `real outbox pending count flows into metrics (got ${JSON.stringify(payload.outbox)})`,
  );
  // readOnly: the metrics read must NOT drain or modify the outbox.
  const after = createOutboxStore({ filePath: outboxPath });
  assert.equal(after.status().pending, pendingBefore, 'outbox untouched by metrics read');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── Slice 2 (REQ-CU-012): composer MCP surface ──

test('MCP send_decision_card layout_hint threads into template composition', async () => {
  const richInput = baseInput({
    review: { status: 'approved', reviewer: 'alice', summary: 'LGTM' },
    risks: ['竞态窗口已关闭'],
    diff_summary: '收敛锁顺序',
    evidence_markdown: '## 证据\n\n- race 已修',
  });
  const server = createMcpServer({ env: {} });
  const compact = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: richInput,
    dry_run: true,
    layout_hint: 'compact',
  });
  assert.equal(compact.result.isError, false, JSON.stringify(compact.result));
  assert.equal(compact.payload.ok, true);
  assert.deepEqual(
    compact.payload.blocks.map((block) => block.type),
    ['summary', 'actions'],
    'compact folds the CI callout away (ADR-CU-007 rule table)',
  );

  const executive = await callTool(server, 2, 'send_decision_card', {
    template: 'pr-review',
    input: richInput,
    dry_run: true,
    layout_hint: 'executive',
  });
  assert.equal(executive.result.isError, false);
  assert.equal(executive.payload.ok, true);
  assert.deepEqual(
    executive.payload.blocks.map((block) => block.type),
    ['summary', 'callout', 'collapsible', 'actions'],
  );

  const invalid = await callTool(server, 3, 'send_decision_card', {
    template: 'pr-review',
    input: baseInput(),
    dry_run: true,
    layout_hint: 'ultra',
  });
  assert.equal(invalid.result.isError, true);
  assert.equal(invalid.payload.ok, false);
  assert.equal(invalid.payload.code, 'INVALID_TOOL_ARGUMENTS');
});

test('MCP send_decision_card composer_adapter_name unknown fails closed UNKNOWN_COMPOSER_ADAPTER', async () => {
  const server = createMcpServer({ env: {} });
  const unknown = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: baseInput(),
    dry_run: true,
    composer_adapter_name: 'ghost-adapter',
  });
  assert.equal(unknown.result.isError, true);
  assert.equal(unknown.payload.ok, false);
  assert.equal(unknown.payload.code, 'UNKNOWN_COMPOSER_ADAPTER');
  assert.equal(unknown.payload.message.includes('ghost-adapter'), true);
});

test('MCP send_decision_card runs registered async ComposerAdapter for info-request via catalog compileTemplateAsync', async () => {
  const { registerComposerAdapter } = await import('../src/ui-composer.mjs');
  const { INFO_REQUEST_MINIMAL_EXAMPLE } = await import('../src/templates/info-request.mjs');
  const adapterName = 'mcp-info-request-async-adapter';
  let invoked = false;
  registerComposerAdapter({
    name: adapterName,
    async compose(blocks) {
      invoked = true;
      await new Promise((resolve) => setTimeout(resolve, 5));
      const actionsBlock = blocks.find((b) => b.type === 'actions');
      return [{ type: 'summary', markdown: 'MCP async info-request adapter summary' }, actionsBlock];
    },
  });
  const server = createMcpServer({ env: {} });
  const res = await callTool(server, 1, 'send_decision_card', {
    template: 'info-request',
    input: INFO_REQUEST_MINIMAL_EXAMPLE,
    dry_run: true,
    composer_adapter_name: adapterName,
  });
  assert.equal(invoked, true);
  assert.equal(res.result.isError, false, JSON.stringify(res.payload));
  assert.equal(res.payload.ok, true);
  assert.equal(JSON.stringify(res.payload.card).includes('MCP async info-request adapter summary'), true);
});

test('MCP send_decision_card SEND_DECISION_CARD_SCHEMA gains exactly layout_hint + composer_adapter_name', async () => {
  const server = createMcpServer({ env: {} });
  const listed = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
  });
  const sendTool = listed.result.tools.find((tool) => tool.name === 'send_decision_card');
  assert.ok(sendTool, 'send_decision_card must be listed');
  const properties = Object.keys(sendTool.inputSchema.properties).sort();
  assert.deepEqual(properties, [
    'ack_lease_id',
    'ack_message_id',
    'allowed_approvers',
    'chat_id',
    'composer_adapter_name',
    'dry_run',
    'feed_dedup',
    'input',
    'intent',
    'layout_hint',
    'request',
    'store_path',
    'template',
  ]);
  assert.deepEqual(sendTool.inputSchema.properties.layout_hint.enum, ['compact', 'executive', 'detailed']);
  assert.equal(sendTool.inputSchema.properties.composer_adapter_name.maxLength, 64);
  assert.equal(listed.result.tools.length, 14, 'tool count stays 14');
});

// ── Codex Round 1 review probes (P1-1) ──

test('MCP composer_adapter_name resolves a registered adapter end-to-end (P1-1)', async () => {
  const { createMcpServer: createServer } = await import('../src/mcp-server.mjs');
  const { registerComposerAdapter } = await import('../src/ui-composer.mjs');
  registerComposerAdapter({
    name: 'probe-pr24-mcp-adapter',
    compose: () => [{ type: 'summary', markdown: 'ADAPTER-PROBE-MARKER' }],
  });
  const server = createServer({ env: {} });
  const probe = await callTool(server, 90, 'send_decision_card', {
    template: 'pr-review',
    input: baseInput(),
    dry_run: true,
    composer_adapter_name: 'probe-pr24-mcp-adapter',
  });
  assert.equal(probe.payload.ok, true);
  const markerCard = JSON.stringify(probe.payload.card);
  assert.ok(markerCard.includes('ADAPTER-PROBE-MARKER'), 'the registered adapter output must reach the compiled card');
});

test('MCP adapter timeout falls back to core with a structured fallback warning (P1-1)', async () => {
  const { createMcpServer: createServer } = await import('../src/mcp-server.mjs');
  const { registerComposerAdapter } = await import('../src/ui-composer.mjs');
  registerComposerAdapter({
    name: 'probe-pr24-mcp-slow-adapter',
    compose: () => new Promise((resolve) => setTimeout(() => resolve([{ type: 'summary', markdown: 'LATE' }]), 400)),
  });
  const server = createServer({ env: {} });
  const probe = await callTool(server, 91, 'send_decision_card', {
    template: 'pr-review',
    input: baseInput(),
    dry_run: true,
    composer_adapter_name: 'probe-pr24-mcp-slow-adapter',
  });
  assert.equal(probe.payload.ok, true);
  assert.ok(
    probe.payload.warnings?.some((w) => w.code === 'COMPOSER_ADAPTER_FALLBACK' && w.reason === 'timeout'),
    'an explicit adapter timeout must warn, never run core silently',
  );
});

// ── Codex Round 2 review probes (P2-3c) ──

test('P2-3c: MCP live send response carries an explicit adapter fallback warning', async () => {
  const { createMcpServer: createServer } = await import('../src/mcp-server.mjs');
  const { registerComposerAdapter } = await import('../src/ui-composer.mjs');
  registerComposerAdapter({
    name: 'probe-r2-live-warning-adapter',
    compose: () => {
      throw new Error('live adapter boom');
    },
  });
  const created = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          created.push(args);
          return { code: 0, data: { message_id: 'om_live_warning' } };
        },
      },
    },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-live-warning-'));
  const storePath = path.join(dir, 'store.json');
  const server = createServer({
    env: { LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret_test' },
    client,
    storePath,
    now: () => '2026-12-20T00:00:00.000Z',
  });
  const probe = await callTool(server, 99, 'send_decision_card', {
    template: 'pr-review',
    input: baseInput(),
    dry_run: false,
    chat_id: 'oc_live_warning',
    composer_adapter_name: 'probe-r2-live-warning-adapter',
  });
  assert.equal(probe.payload.ok, true, JSON.stringify(probe.payload).slice(0, 500));
  assert.ok(
    probe.payload.warnings?.some((entry) => entry.code === 'COMPOSER_ADAPTER_FALLBACK' && entry.reason === 'error'),
    'the live send response must carry the adapter fallback warning',
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('async-metrics: 10 MiB get_decision_metrics with reconcile=true reads each generation once and lets concurrent MCP requests progress', async (t) => {
  const fsPromises = await import('node:fs/promises');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-10mib-metrics-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auditPath = path.join(dir, 'audit.jsonl');
  const storePath = path.join(dir, 'hitl-requests.json');

  // Seed a 10 MiB audit log (~40k JSONL lines).
  const line = `${JSON.stringify({
    event: 'decision_resolved',
    event_ts: '2026-12-18T00:00:00.000Z',
    request_id: 'req_bulk_000001',
    subject_id: null,
    execution_id: null,
    created_at: '2026-12-17T23:59:00.000Z',
    resolved_at: '2026-12-18T00:00:00.000Z',
    reported_at: null,
    outcome: 'resolved',
    actor_hash: 'a'.repeat(64),
    actor_open_id_display: 'ou_a****1234',
    kind: 'approval',
    choice_id: 'approve',
    data: { pad: 'x'.repeat(64) },
  })}\n`;
  const targetBytes = 10 * 1024 * 1024;
  const repeats = Math.ceil(targetBytes / Buffer.byteLength(line, 'utf8'));
  const chunk = line.repeat(500);
  const fd = fs.openSync(auditPath, 'w');
  try {
    let remaining = repeats;
    while (remaining > 0) {
      const count = Math.min(500, remaining);
      fs.writeSync(fd, count === 500 ? chunk : line.repeat(count), null, 'utf8');
      remaining -= count;
    }
  } finally {
    fs.closeSync(fd);
  }
  assert.ok(fs.statSync(auditPath).size >= targetBytes, 'seeded >= 10 MiB audit log');

  // Seed a store record that needs reconciliation into the audit log.
  const store = new HitlRequestStore({ filePath: storePath, now: () => '2026-12-18T00:00:00.000Z' });
  store.register(
    normalizeDecisionRequest({
      request_id: 'req_reconcile_10mib',
      source_bot: 'router',
      kind: 'approval',
      title: '10 MiB reconcile',
      summary: 'Verify single-pass merge in memory',
    }),
    { message_id: 'om_10mib', chat_id: 'oc_10mib' },
  );
  store.resolve('req_reconcile_10mib', {
    choice_id: 'approve',
    operator_id: 'ou_owner11',
    operator_name: 'Owner',
    at: '2026-12-18T00:00:10.000Z',
  });

  // Count how many times the active audit file is opened for reading.
  const origOpen = fsPromises.default.open;
  let activeReadOpens = 0;
  fsPromises.default.open = async (targetPath, flags, mode) => {
    if (
      String(targetPath) === auditPath &&
      typeof flags === 'number' &&
      (flags & fs.constants.O_WRONLY) === 0 &&
      (flags & fs.constants.O_RDWR) === 0
    ) {
      activeReadOpens += 1;
    }
    return origOpen.call(fsPromises.default, targetPath, flags, mode);
  };

  try {
    const server = createMcpServer({
      env: { AGENT_LARK_AUDIT_PATH: auditPath, AGENT_LARK_AUDIT_SALT: 'salt-10mib' },
      storePath,
      now: () => '2026-12-18T00:10:00.000Z',
    });

    const completionOrder = [];
    const metricsPromise = callTool(server, 101, 'get_decision_metrics', {
      reconcile: true,
    }).then((res) => {
      completionOrder.push('metrics');
      return res;
    });

    // Fire a concurrent MCP request on the same server while the 10 MiB scan runs.
    const concurrentPromise = server
      .handleMessage({ jsonrpc: '2.0', id: 102, method: 'tools/list', params: {} })
      .then((res) => {
        completionOrder.push('tools/list');
        return res;
      });

    const [metricsRes, listRes] = await Promise.all([metricsPromise, concurrentPromise]);
    assert.equal(metricsRes.result.isError, false);
    assert.ok(listRes?.result?.tools?.length > 0, 'concurrent tools/list succeeded');
    assert.equal(
      completionOrder[0],
      'tools/list',
      `concurrent MCP request must progress before 10 MiB metrics scan completes (order: ${completionOrder.join(' -> ')})`,
    );
    assert.equal(
      activeReadOpens,
      1,
      `active audit file must be opened for reading at most once with reconcile=true (got ${activeReadOpens})`,
    );
    assert.equal(
      metricsRes.payload.counts_by_state.resolved,
      2,
      'both existing bulk request_id and reconciled request_id must be counted',
    );
  } finally {
    fsPromises.default.open = origOpen;
  }
});

test('lifecycle tools align INVALID_TOOL_ARGUMENTS fields, client-injection config guard, and STORE_ERROR code', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-lifecycle-align-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl-requests.json');
  const store = new HitlRequestStore({ filePath: storePath });
  store.register(
    normalizeDecisionRequest({
      request_id: 'req_lc_align_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Lifecycle alignment',
      summary: 'Verify lifecycle tools align error envelopes and client injection.',
    }),
    { message_id: 'om_lc_align_1', chat_id: 'oc_lc_align_1' },
  );

  let patchCalls = 0;
  const fakeClient = {
    im: {
      message: {
        patch: async () => {
          patchCalls += 1;
          return { code: 0 };
        },
      },
    },
  };

  // Client injection without env credentials must succeed (no CONFIG_ERROR), matching mark_decision_applied.
  const server = createMcpServer({ env: {}, client: fakeClient, storePath, cwd: dir });

  for (const toolName of ['invalidate_decision_card', 'cancel_decision_card']) {
    const schemaInvalid = await callTool(server, 1, toolName, {
      request_id: 'req_lc_align_1',
      extra_field: true,
    });
    assert.equal(schemaInvalid.result.isError, true, toolName);
    assert.equal(schemaInvalid.payload.code, 'INVALID_TOOL_ARGUMENTS', toolName);
    assert.equal(schemaInvalid.payload.request_id, 'req_lc_align_1', toolName);
    assert.equal(schemaInvalid.payload.message, 'Invalid tool arguments.', toolName);

    const pathInvalid = await callTool(server, 2, toolName, {
      request_id: 'req_lc_align_1',
      store_path: '/etc/passwd',
    });
    assert.equal(pathInvalid.result.isError, true, toolName);
    assert.equal(pathInvalid.payload.code, 'INVALID_TOOL_ARGUMENTS', toolName);
    assert.equal(pathInvalid.payload.request_id, 'req_lc_align_1', toolName);
    assert.equal(pathInvalid.payload.message, 'Invalid tool arguments.', toolName);

    const reasonInvalid = await callTool(server, 3, toolName, {
      request_id: 'req_lc_align_1',
      reason: '   ',
    });
    assert.equal(reasonInvalid.result.isError, true, toolName);
    assert.equal(reasonInvalid.payload.code, 'INVALID_TOOL_ARGUMENTS', toolName);
    assert.equal(reasonInvalid.payload.request_id, 'req_lc_align_1', toolName);
    assert.match(reasonInvalid.payload.message, /reason/, toolName);
  }

  const cancelled = await callTool(server, 4, 'cancel_decision_card', {
    request_id: 'req_lc_align_1',
    reason: 'no longer needed',
  });
  assert.equal(cancelled.result.isError, false, JSON.stringify(cancelled.payload));
  assert.equal(cancelled.payload.ok, true);
  assert.equal(cancelled.payload.status, 'cancelled');
  assert.equal(patchCalls, 1);

  // Live store error returns STORE_ERROR (not LIFECYCLE_FAILED).
  const badStoreServer = createMcpServer({
    env: {},
    client: fakeClient,
    storePath: '/dev/null/unreachable-store.json',
  });
  const storeErr = await callTool(badStoreServer, 5, 'invalidate_decision_card', {
    request_id: 'req_lc_align_1',
  });
  assert.equal(storeErr.result.isError, true);
  assert.equal(storeErr.payload.ok, false);
  assert.equal(storeErr.payload.code, 'STORE_ERROR');
  assert.equal(storeErr.payload.tool, 'invalidate_decision_card');
  assert.equal(storeErr.payload.request_id, 'req_lc_align_1');
});

test('async-metrics: concurrent MCP calls complete while get_decision_metrics scans populated HITL and outbox stores', async (t) => {
  const { createHash } = await import('node:crypto');
  const { createOutboxStore } = await import('../src/outbox-store.mjs');
  const sha256 = (value) => createHash('sha256').update(value).digest('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-async-store-scans-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auditPath = path.join(dir, 'audit.jsonl');
  const storePath = path.join(dir, 'hitl-requests.json');
  const outboxPath = path.join(dir, 'outbox.json');
  const baseNow = '2026-12-18T00:00:00.000Z';

  // Seed canonical resolved (i=0) and pending (i=50) HITL records via the real API,
  // then replicate the remaining records directly with fs.writeFileSync to avoid
  // ~2,100 fsyncSync syscalls starving parallel timing-sensitive test suites.
  const hitlStore = new HitlRequestStore({ filePath: storePath, now: () => baseNow });
  for (const i of [0, 50]) {
    const reqId = `req_scan_${String(i).padStart(4, '0')}`;
    hitlStore.register(
      normalizeDecisionRequest({
        request_id: reqId,
        source_bot: 'router',
        kind: 'approval',
        title: `Decision ${i}`,
        summary: `Async scan regression ${i}`,
      }),
      { message_id: `om_${i}`, chat_id: 'oc_scan' },
    );
    if (i < 50) {
      hitlStore.resolve(reqId, {
        choice_id: 'approve',
        operator_id: 'ou_owner11',
        operator_name: 'Owner',
        at: '2026-12-18T00:01:00.000Z',
      });
    }
  }
  const hitlActiveDir = path.join(`${storePath}.d`, 'active');
  const resolvedHash0 = sha256('req_scan_0000');
  const pendingHash50 = sha256('req_scan_0050');
  const resolvedTemplate = JSON.parse(
    fs.readFileSync(path.join(hitlActiveDir, resolvedHash0.slice(0, 2), `r-${resolvedHash0}.r000002.json`), 'utf8'),
  );
  const pendingTemplate = JSON.parse(
    fs.readFileSync(path.join(hitlActiveDir, pendingHash50.slice(0, 2), `r-${pendingHash50}.r000001.json`), 'utf8'),
  );
  for (let i = 1; i < 250; i += 1) {
    if (i === 50) continue;
    const reqId = `req_scan_${String(i).padStart(4, '0')}`;
    const hash = sha256(reqId);
    const shardDir = path.join(hitlActiveDir, hash.slice(0, 2));
    fs.mkdirSync(shardDir, { recursive: true });
    const isResolved = i < 50;
    const template = isResolved ? resolvedTemplate : pendingTemplate;
    const envelope = {
      ...template,
      write_id: `w-seed-${i}`,
      record: {
        ...template.record,
        request_id: reqId,
        request: { ...template.record.request, request_id: reqId, title: `Decision ${i}` },
      },
    };
    const rev = isResolved ? 'r000002' : 'r000001';
    fs.writeFileSync(path.join(shardDir, `r-${hash}.${rev}.json`), JSON.stringify(envelope), 'utf8');
  }

  // Seed canonical 3-revision delivered outbox entry (i=0) via the real API,
  // then replicate the remaining 249 3-revision entries with fs.writeFileSync.
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => baseNow });
  const seedEnqueued = outboxStore.enqueueUnique('webhook', {
    request_id: 'req_scan_0000',
    execution_id: null,
  });
  const seedClaimed = outboxStore.claimNext(baseNow);
  outboxStore.markDelivered(seedClaimed.outbox_id, seedClaimed.lease_id);
  const outboxDir = `${outboxPath}.d`;
  const outboxTemplates = [1, 2, 3].map((rev) =>
    JSON.parse(fs.readFileSync(path.join(outboxDir, `${seedEnqueued.outbox_id}-r00000${rev}.json`), 'utf8')),
  );
  for (let i = 1; i < 250; i += 1) {
    const reqId = `req_scan_${String(i).padStart(4, '0')}`;
    const outboxId = `o-${sha256(`outbox:${reqId}`)}`;
    for (let rev = 1; rev <= 3; rev += 1) {
      const tpl = outboxTemplates[rev - 1];
      const cloned = {
        ...tpl,
        outbox_id: outboxId,
        identity: { ...tpl.identity, request_id: reqId },
      };
      fs.writeFileSync(path.join(outboxDir, `${outboxId}-r00000${rev}.json`), JSON.stringify(cloned), 'utf8');
    }
  }

  const server = createMcpServer({
    env: {
      AGENT_LARK_AUDIT_PATH: auditPath,
      AGENT_LARK_AUDIT_SALT: 'salt-async-scans',
      AGENT_OUTBOX_PATH: outboxPath,
    },
    storePath,
    now: () => '2026-12-18T00:10:00.000Z',
  });

  for (const reconcile of [false, true]) {
    const completionOrder = [];
    const metricsPromise = callTool(server, reconcile ? 201 : 101, 'get_decision_metrics', {
      reconcile,
    }).then((res) => {
      completionOrder.push('metrics');
      return res;
    });
    const listPromise = server
      .handleMessage({ jsonrpc: '2.0', id: reconcile ? 202 : 102, method: 'tools/list', params: {} })
      .then((res) => {
        completionOrder.push('tools/list');
        return res;
      });
    const statusPromise = callTool(server, reconcile ? 203 : 103, 'get_decision_status', {
      request_id: 'req_scan_0000',
    }).then((res) => {
      completionOrder.push('get_decision_status');
      return res;
    });

    const [metricsRes, listRes, statusRes] = await Promise.all([metricsPromise, listPromise, statusPromise]);
    assert.equal(metricsRes.result.isError, false, `reconcile=${reconcile}`);
    assert.ok(listRes?.result?.tools?.length > 0, `tools/list succeeded (reconcile=${reconcile})`);
    assert.equal(statusRes.result.isError, false, `get_decision_status succeeded (reconcile=${reconcile})`);
    assert.equal(statusRes.payload.request_id, 'req_scan_0000');
    assert.equal(metricsRes.payload.outbox.delivered, 250, `outbox count matches (reconcile=${reconcile})`);
    if (reconcile) {
      assert.equal(metricsRes.payload.counts_by_state.resolved, 50);
    }
    const metricsIdx = completionOrder.indexOf('metrics');
    assert.ok(
      completionOrder.indexOf('tools/list') < metricsIdx && completionOrder.indexOf('get_decision_status') < metricsIdx,
      `concurrent MCP calls must complete while get_decision_metrics scans stores (reconcile=${reconcile}, order: ${completionOrder.join(' -> ')})`,
    );
  }
});
