import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { BLOCKS_SCHEMA } from '../src/blocks.mjs';
import { getTemplate } from '../src/index.mjs';
import {
  MCP_SERVER_NAME,
  MCP_TOOLS,
  createMcpServer,
  runMcpStdio,
} from '../src/mcp-server.mjs';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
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

  const listed = await server.handleLine(
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  );
  const names = listed.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    'cancel_decision_card',
    'get_decision_template_schema',
    'get_ui_blocks_schema',
    'invalidate_decision_card',
    'list_decision_templates',
    'send_decision_card',
  ]);
  assert.deepEqual(
    MCP_TOOLS.map((tool) => tool.name).sort(),
    names,
  );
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
  const prEntry = lists.payload.templates.find(
    (item) => item.name === 'pr-review',
  );
  assert.ok(prEntry);
  assert.equal(prEntry.version, '1.0');
  assert.equal(typeof prEntry.description, 'string');

  const templateSchema = await callTool(
    server,
    2,
    'get_decision_template_schema',
    { template: 'pr-review' },
  );
  assert.equal(templateSchema.result.isError, false);
  assert.equal(templateSchema.payload.ok, true);
  assert.equal(templateSchema.payload.template, 'pr-review');
  assert.deepEqual(
    templateSchema.payload.json_schema,
    getTemplate('pr-review').getSchema().json_schema,
  );
  assert.deepEqual(
    templateSchema.payload.minimal_example,
    getTemplate('pr-review').getSchema().minimal_example,
  );

  const unknown = await callTool(server, 3, 'get_decision_template_schema', {
    template: 'ghost',
  });
  assert.equal(unknown.result.isError, true);
  assert.equal(unknown.payload.ok, false);
  assert.equal(unknown.payload.code, 'UNKNOWN_TEMPLATE');
  assert.equal(unknown.payload.template, 'ghost');
  assert.deepEqual(unknown.payload.available_templates, ['pr-review']);

  const blocks = await callTool(server, 4, 'get_ui_blocks_schema', {});
  assert.equal(blocks.result.isError, false);
  assert.equal(blocks.payload.ok, true);
  assert.deepEqual(blocks.payload.blocks_schema, BLOCKS_SCHEMA);
});

test('MCP send_decision_card supports zero-credential template and raw dry-run previews', async () => {
  const server = createMcpServer({ env: {} });
  const templatePreview = await callTool(
    server,
    1,
    'send_decision_card',
    {
      template: 'pr-review',
      input: baseInput(),
      dry_run: true,
    },
  );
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
  const rawPreview = await callTool(
    server,
    2,
    'send_decision_card',
    {
      request: rawRequest,
      dry_run: true,
    },
  );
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
  assert.ok(
    Array.isArray(missing.payload.missing) && missing.payload.missing.length > 0,
  );

  const unknown = await callTool(server, 2, 'send_decision_card', {
    template: 'ghost',
    input: baseInput(),
    dry_run: true,
  });
  assert.equal(unknown.result.isError, true);
  assert.equal(unknown.payload.ok, false);
  assert.equal(unknown.payload.code, 'UNKNOWN_TEMPLATE');
  assert.equal(unknown.payload.template, 'ghost');
  assert.deepEqual(unknown.payload.available_templates, ['pr-review']);
});

test('MCP tool arguments fail closed and JSON-RPC errors are structured', async () => {
  const server = createMcpServer({ env: {} });

  const invalidCases = [
    ['extra key', 'send_decision_card', { template: 'pr-review', input: baseInput(), dry_run: true, extra: true }],
    ['missing payload', 'send_decision_card', { template: 'pr-review', dry_run: true }],
    ['both payload aliases', 'send_decision_card', { template: 'pr-review', input: baseInput(), request: baseInput(), dry_run: true }],
    ['wrong boolean type', 'send_decision_card', { template: 'pr-review', input: baseInput(), dry_run: 'true' }],
    ['missing template', 'get_decision_template_schema', {}],
    ['unexpected argument', 'get_ui_blocks_schema', { extra: 1 }],
    ['unexpected list argument', 'list_decision_templates', { extra: 1 }],
  ];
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
  assert.ok(
    missingChat.payload.errors.some((entry) =>
      entry.path.includes('chat_id'),
    ),
  );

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
  assert.equal(responses[0].id, 3);
  assert.equal(responses[0].result.serverInfo.name, MCP_SERVER_NAME);
  assert.equal(responses[1].id, null);
  assert.equal(responses[1].error.code, -32700);
  assert.deepEqual(responses[2], {
    jsonrpc: '2.0',
    id: 1,
    result: {},
  });
  assert.deepEqual(responses[3], {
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
  const pkg = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'),
  );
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
  assert.equal(responses[2].result.tools.length, 6);
  assert.equal(/\n\s+at\s/.test(result.stderr), false);
});
