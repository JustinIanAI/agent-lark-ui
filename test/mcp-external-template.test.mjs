import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as mcpModule from '../src/mcp-server.mjs';
import { getTemplate, listTemplates } from '../src/templates/index.mjs';
import { AGENT_LARK_TEMPLATES_ENV } from '../src/templates/external-loader.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';

const { MCP_TOOLS, MCP_SERVER_NAME, createMcpServer, runMcpStdio } = mcpModule;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_BIN = path.join(ROOT, 'bin', 'agent-lark-mcp.mjs');

const tempDirs = [];
function makeTempDir(prefix = 'agent-lark-mcp-ext-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  }
});

function definition(overrides = {}) {
  return {
    template_schema_version: '1.0',
    template: 'alpha-release',
    version: '1.0.0',
    description: 'Release readiness approval for external MCP loading.',
    kind: 'approval',
    title_template: 'Release {{service}} {{version}}',
    summary_template: '**{{service}} {{version}}**\n\n{{release_summary}}',
    fields: [
      {
        name: 'service',
        type: 'string',
        required: true,
        single_line: true,
        max_length: 100,
        hint: 'Service name.',
      },
      {
        name: 'version',
        type: 'string',
        required: true,
        single_line: true,
        max_length: 64,
        hint: 'Version.',
      },
      {
        name: 'release_summary',
        type: 'string',
        required: true,
        max_length: 4000,
        hint: 'Summary.',
      },
    ],
    blocks: [
      {
        type: 'summary',
        markdown: '**{{service}} {{version}}**\n\n{{release_summary}}',
      },
    ],
    minimal_example: {
      request_id: 'req_mcp_external_example_001',
      source_bot: 'release-bot',
      service: 'lark-bridge',
      version: 'v1.4.0',
      release_summary: 'Adds external template loading.',
    },
    ...overrides,
  };
}

function exampleInput(overrides = {}) {
  return {
    request_id: 'req_mcp_external_001',
    source_bot: 'release-bot',
    service: 'lark-bridge',
    version: 'v1.4.0',
    release_summary: 'Adds external template loading.',
    ...overrides,
  };
}

function writeTemplate(dir, filename, def = definition()) {
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, JSON.stringify(def, null, 2));
  return filePath;
}

function writeRaw(dir, filename, content) {
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, content);
  return filePath;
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

async function listServer(server) {
  const listed = await callTool(server, 1, 'list_decision_templates', {});
  assert.equal(listed.result.isError, false, JSON.stringify(listed.response));
  assert.equal(listed.payload.ok, true);
  return listed.payload.templates;
}

test('MCP external sources: explicit file/dir and env loading are isolated per server and never touch global registry', async () => {
  assert.equal(mcpModule.ExternalTemplateLoadError?.name, 'ExternalTemplateLoadError');
  const dir = makeTempDir();
  const fileDir = path.join(dir, 'files');
  const betaDir = path.join(dir, 'beta');
  const envDir = path.join(dir, 'env');
  fs.mkdirSync(fileDir);
  fs.mkdirSync(betaDir);
  fs.mkdirSync(envDir);
  const alphaFile = writeTemplate(fileDir, 'alpha.json');
  writeTemplate(betaDir, 'beta.json', definition({ template: 'beta-release', version: '2.0.0' }));
  writeTemplate(envDir, 'env.json', definition({ template: 'env-release', version: '3.0.0' }));

  const alphaServer = createMcpServer({ env: {}, templateFile: alphaFile });
  const betaServer = createMcpServer({ env: {}, templatesDir: betaDir });
  const baseServer = createMcpServer({ env: {} });
  const envServer = createMcpServer({ env: { [AGENT_LARK_TEMPLATES_ENV]: envDir } });
  const overrideServer = createMcpServer({
    env: { [AGENT_LARK_TEMPLATES_ENV]: path.join(dir, 'missing-env-dir') },
    templateFile: alphaFile,
  });
  const emptyEnvServer = createMcpServer({ env: { [AGENT_LARK_TEMPLATES_ENV]: '' } });

  const alphaDescriptors = await listServer(alphaServer);
  assert.deepEqual(
    alphaDescriptors.map((entry) => [entry.name, entry.source, entry.version]),
    [
      ['alpha-release', 'external', '1.0.0'],
      ['contract-change', 'builtin', '1.0'],
      ['execution-blocked', 'builtin', '1.0'],
      ['info-request', 'builtin', '1.0'],
      ['pr-review', 'builtin', '1.0'],
      ['release-approval', 'builtin', '1.0'],
      ['resource-coordination', 'builtin', '1.0'],
      ['risk-authorization', 'builtin', '1.0'],
      ['tech-decision', 'builtin', '1.0'],
    ],
  );
  for (const entry of alphaDescriptors) {
    assert.deepEqual(Object.keys(entry).sort(), ['description', 'name', 'source', 'version']);
  }
  assert.equal(
    alphaDescriptors.find((entry) => entry.name === 'alpha-release').description,
    'Release readiness approval for external MCP loading.',
  );

  assert.deepEqual(
    (await listServer(betaServer)).map((entry) => entry.name),
    [
      'beta-release',
      'contract-change',
      'execution-blocked',
      'info-request',
      'pr-review',
      'release-approval',
      'resource-coordination',
      'risk-authorization',
      'tech-decision',
    ],
  );
  assert.deepEqual(
    (await listServer(baseServer)).map((entry) => entry.name),
    [
      'contract-change',
      'execution-blocked',
      'info-request',
      'pr-review',
      'release-approval',
      'resource-coordination',
      'risk-authorization',
      'tech-decision',
    ],
  );
  assert.deepEqual(
    (await listServer(envServer)).map((entry) => [entry.name, entry.source]),
    [
      ['contract-change', 'builtin'],
      ['env-release', 'external'],
      ['execution-blocked', 'builtin'],
      ['info-request', 'builtin'],
      ['pr-review', 'builtin'],
      ['release-approval', 'builtin'],
      ['resource-coordination', 'builtin'],
      ['risk-authorization', 'builtin'],
      ['tech-decision', 'builtin'],
    ],
  );
  assert.deepEqual(
    (await listServer(overrideServer)).map((entry) => entry.name),
    [
      'alpha-release',
      'contract-change',
      'execution-blocked',
      'info-request',
      'pr-review',
      'release-approval',
      'resource-coordination',
      'risk-authorization',
      'tech-decision',
    ],
  );
  assert.deepEqual(
    (await listServer(emptyEnvServer)).map((entry) => entry.name),
    [
      'contract-change',
      'execution-blocked',
      'info-request',
      'pr-review',
      'release-approval',
      'resource-coordination',
      'risk-authorization',
      'tech-decision',
    ],
  );
  assert.deepEqual(listTemplates(), [
    'contract-change',
    'execution-blocked',
    'info-request',
    'pr-review',
    'release-approval',
    'resource-coordination',
    'risk-authorization',
    'tech-decision',
  ]);
  assert.equal(getTemplate('alpha-release'), null);
  assert.equal(getTemplate('env-release'), null);
});

test('MCP external schema, dry-run, unknown-template availability and compile failures keep existing envelopes', async () => {
  const dir = makeTempDir();
  const alphaFile = writeTemplate(dir, 'alpha.json');
  const server = createMcpServer({ env: {}, templateFile: alphaFile });

  const schema = await callTool(server, 1, 'get_decision_template_schema', {
    template: 'alpha-release',
  });
  assert.equal(schema.result.isError, false);
  assert.equal(schema.payload.ok, true);
  assert.equal(schema.payload.template, 'alpha-release');
  assert.equal(schema.payload.schema_version, '1.0');
  assert.equal(schema.payload.json_schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.deepEqual(schema.payload.minimal_example, definition().minimal_example);

  const preview = await callTool(server, 2, 'send_decision_card', {
    template: 'alpha-release',
    input: exampleInput(),
    dry_run: true,
  });
  assert.equal(preview.result.isError, false);
  assert.equal(preview.payload.ok, true);
  assert.equal(preview.payload.dry_run, true);
  assert.equal(preview.payload.template, 'alpha-release');
  assert.equal(preview.payload.request.request_id, 'req_mcp_external_001');
  assert.equal(preview.payload.request.allow_input, false);
  assert.equal(preview.payload.request.kind, 'approval');
  assert.equal(preview.payload.request.title, 'Release lark-bridge v1.4.0');
  assert.equal(preview.payload.card.schema, '2.0');
  assert.ok(Array.isArray(preview.payload.blocks) && preview.payload.blocks.length >= 1);

  for (const [id, name, args] of [
    [3, 'get_decision_template_schema', { template: 'ghost' }],
    [4, 'send_decision_card', { template: 'ghost', input: exampleInput(), dry_run: true }],
  ]) {
    const unknown = await callTool(server, id, name, args);
    assert.equal(unknown.result.isError, true);
    assert.equal(unknown.payload.ok, false);
    assert.equal(unknown.payload.code, 'UNKNOWN_TEMPLATE');
    assert.equal(unknown.payload.template, 'ghost');
    assert.deepEqual(unknown.payload.available_templates, [
      'alpha-release',
      'contract-change',
      'execution-blocked',
      'info-request',
      'pr-review',
      'release-approval',
      'resource-coordination',
      'risk-authorization',
      'tech-decision',
    ]);
  }

  const missing = await callTool(server, 5, 'send_decision_card', {
    template: 'alpha-release',
    input: { request_id: 'req_mcp_external_missing', source_bot: 'release-bot' },
    dry_run: true,
  });
  assert.equal(missing.result.isError, true);
  assert.equal(missing.payload.ok, false);
  assert.equal(missing.payload.code, 'MISSING_REQUIRED_EVIDENCE');
  assert.equal(missing.payload.template, 'alpha-release');
  assert.ok(Array.isArray(missing.payload.missing));
  for (const field of ['service', 'version', 'release_summary']) {
    const entry = missing.payload.missing.find((item) => item.field === field);
    assert.ok(entry, field);
    assert.equal(entry.code, 'MISSING_FIELD');
    assert.equal(typeof entry.why, 'string');
    assert.equal(typeof entry.hint, 'string');
  }
});

test('MCP external templates redact active env secrets in descriptors, schema, dry-run, live send and errors', async (t) => {
  const dir = makeTempDir();
  const secret = 'mcp-external-secret-value-123';
  const env = { LARK_APP_ID: 'app_test', LARK_APP_SECRET: secret };
  const file = writeTemplate(
    dir,
    'alpha.json',
    definition({
      description: `Release readiness for ${secret} team.`,
      minimal_example: {
        request_id: 'req_mcp_external_example_001',
        source_bot: 'release-bot',
        service: 'lark-bridge',
        version: 'v1.4.0',
        release_summary: `Example summary ${secret}`,
      },
    }),
  );
  const sent = [];
  const client = {
    im: {
      message: {
        async create(args) {
          sent.push(args);
          return { code: 0, data: { message_id: 'om_ext_live_1' } };
        },
      },
    },
  };
  const storePath = path.join(dir, 'store.json');
  const server = createMcpServer({
    env,
    templateFile: file,
    client,
    storePath,
    now: () => '2026-12-18T00:00:00.000Z',
  });

  const descriptors = await listServer(server);
  assert.equal(JSON.stringify(descriptors).includes(secret), false);
  assert.match(descriptors.find((entry) => entry.name === 'alpha-release').description, /\[REDACTED\]/);

  const schema = await callTool(server, 2, 'get_decision_template_schema', {
    template: 'alpha-release',
  });
  assert.equal(schema.result.isError, false);
  assert.equal(schema.payload.json_schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(JSON.stringify(schema.payload).includes(secret), false);

  const preview = await callTool(server, 3, 'send_decision_card', {
    template: 'alpha-release',
    input: exampleInput({
      release_summary: `Summary containing ${secret} and token=literal-secret`,
    }),
    dry_run: true,
  });
  assert.equal(preview.result.isError, false);
  assert.equal(preview.payload.ok, true);
  const previewText = JSON.stringify(preview.response);
  assert.equal(previewText.includes(secret), false);
  assert.equal(previewText.includes('literal-secret'), false);
  assert.match(preview.payload.request.summary, /\[REDACTED\]/);

  const live = await callTool(server, 4, 'send_decision_card', {
    template: 'alpha-release',
    input: exampleInput({
      release_summary: `Live summary ${secret}`,
    }),
    chat_id: 'oc_external_chat',
  });
  assert.equal(live.result.isError, false, JSON.stringify(live.response));
  assert.equal(live.payload.ok, true);
  assert.equal(live.payload.dry_run, false);
  assert.equal(live.payload.template, 'alpha-release');
  assert.equal(live.payload.request_id, 'req_mcp_external_001');
  assert.equal(live.payload.message_id, 'om_ext_live_1');
  assert.equal(sent.length, 1);
  assert.equal(JSON.stringify(sent[0]).includes(secret), false);
  assert.deepEqual(JSON.parse(sent[0].data.content).schema, '2.0');
  const stored = new HitlRequestStore({ filePath: storePath }).get('req_mcp_external_001');
  assert.ok(stored);
  assert.equal(JSON.stringify(stored).includes(secret), false);

  const unknown = await callTool(server, 5, 'get_decision_template_schema', {
    template: `ghost-${secret}`,
  });
  assert.equal(unknown.result.isError, true);
  assert.equal(unknown.payload.code, 'UNKNOWN_TEMPLATE');
  assert.equal(JSON.stringify(unknown.response).includes(secret), false);

  const compileError = await callTool(server, 6, 'send_decision_card', {
    template: 'alpha-release',
    input: { request_id: 'req_missing', source_bot: `bot-${secret}` },
    dry_run: true,
  });
  assert.equal(compileError.result.isError, true);
  assert.equal(JSON.stringify(compileError.response).includes(secret), false);
});

test('MCP external startup fails closed with ExternalTemplateLoadError and scrubbed fields', () => {
  const dir = makeTempDir();
  const secret = 'mcp-startup-secret-789';
  const broken = writeRaw(dir, 'broken.json', `{"description":"${secret}","broken":`);
  const ErrorClass = mcpModule.ExternalTemplateLoadError;
  assert.equal(typeof ErrorClass, 'function');

  let thrown;
  try {
    createMcpServer({
      env: { LARK_APP_SECRET: secret },
      templateFile: broken,
    });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof ErrorClass);
  assert.ok(thrown instanceof Error);
  assert.equal(thrown.name, 'ExternalTemplateLoadError');
  assert.equal(thrown.code, 'EXTERNAL_TEMPLATE_LOAD_ERROR');
  assert.equal(thrown.cause_code, 'INVALID_JSON');
  assert.equal(thrown.message, 'external template load failed (INVALID_JSON)');
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(thrown.message), false);
  assert.ok(Array.isArray(thrown.errors));
  assert.equal(thrown.errors.length >= 1, true);
  const entry = thrown.errors[0];
  assert.equal(entry.code, 'INVALID_JSON');
  assert.equal(entry.source, 'file');
  assert.equal(entry.basename, 'broken.json');
  assert.equal(entry.detail_code, 'INVALID_JSON');
  assert.equal(typeof entry.why, 'string');
  assert.equal(typeof entry.hint, 'string');
  const serializedErrors = JSON.stringify(thrown.errors);
  assert.equal(serializedErrors.includes(secret), false);
  assert.equal(serializedErrors.includes(dir), false);
  assert.equal(serializedErrors.includes(os.tmpdir()), false);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(serializedErrors), false);
  assert.equal(String(thrown).includes(secret), false);
  assert.equal(String(thrown).includes(dir), false);

  const missingDir = path.join(dir, 'no-such-dir');
  let envThrown;
  try {
    createMcpServer({
      env: { [AGENT_LARK_TEMPLATES_ENV]: missingDir },
    });
  } catch (error) {
    envThrown = error;
  }
  assert.ok(envThrown instanceof ErrorClass);
  assert.equal(envThrown.cause_code, 'TEMPLATE_IO_ERROR');
  assert.equal(envThrown.message, 'external template load failed (TEMPLATE_IO_ERROR)');
  assert.equal(JSON.stringify(envThrown.errors).includes(missingDir), false);
  assert.equal(JSON.stringify(envThrown.errors).includes(secret), false);
  assert.equal(envThrown.errors[0].source, 'env');
});

test('runMcpStdio catches external startup failures with stderr-only diagnostic and unchanged success path', async () => {
  const dir = makeTempDir();
  const secret = 'stdio-startup-secret-456';
  const broken = writeRaw(dir, 'broken.json', `{"secret":"${secret}"`);
  const env = { LARK_APP_SECRET: secret };

  async function* emptyInput() {}

  let stdout = '';
  let stderr = '';
  const code = await runMcpStdio({
    stdin: emptyInput(),
    stdout: {
      write(chunk) {
        stdout += chunk;
        return true;
      },
    },
    stderr: {
      write(chunk) {
        stderr += chunk;
        return true;
      },
    },
    env,
    templateFile: broken,
  });
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.equal(stderr.endsWith('\n'), true);
  const lines = stderr.split('\n').filter((line) => line.length > 0);
  assert.equal(lines.length, 1);
  assert.equal(lines[0], 'agent-lark-mcp: external template load failed (INVALID_JSON)');
  assert.equal(lines[0].length <= 300, true);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(lines[0]), false);
  assert.equal(stderr.includes(secret), false);
  assert.equal(stderr.includes(dir), false);

  const validDir = path.join(dir, 'valid');
  fs.mkdirSync(validDir);
  writeTemplate(validDir, 'alpha.json');
  async function* pingInput() {
    yield `${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' })}\n`;
  }
  let successOut = '';
  let successErr = '';
  const successCode = await runMcpStdio({
    stdin: pingInput(),
    stdout: {
      write(chunk) {
        successOut += chunk;
        return true;
      },
    },
    stderr: {
      write(chunk) {
        successErr += chunk;
        return true;
      },
    },
    env: { [AGENT_LARK_TEMPLATES_ENV]: validDir },
  });
  assert.equal(successCode, 0);
  assert.equal(successErr, '');
  assert.deepEqual(JSON.parse(successOut.trim()), {
    jsonrpc: '2.0',
    id: 7,
    result: {},
  });
});

test('MCP bin propagates startup failure exit code and still loads valid env external templates', () => {
  const dir = makeTempDir();
  const brokenDir = path.join(dir, 'broken-dir');
  fs.mkdirSync(brokenDir);
  writeRaw(brokenDir, 'broken.json', '{');
  const failed = spawnSync(process.execPath, [MCP_BIN], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { [AGENT_LARK_TEMPLATES_ENV]: brokenDir },
    input: '',
  });
  assert.equal(failed.status, 1, failed.stderr);
  assert.equal(failed.stdout, '');
  const lines = failed.stderr.split('\n').filter((line) => line.length > 0);
  assert.equal(lines.length, 1);
  assert.equal(lines[0], 'agent-lark-mcp: external template load failed (INVALID_JSON)');
  assert.equal(lines[0].length <= 300, true);
  assert.equal(failed.stderr.includes(dir), false);

  const validDir = path.join(dir, 'valid');
  fs.mkdirSync(validDir);
  writeTemplate(validDir, 'alpha.json');
  const input = `${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'list_decision_templates', arguments: {} },
  })}\n`;
  const succeeded = spawnSync(process.execPath, [MCP_BIN], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { [AGENT_LARK_TEMPLATES_ENV]: validDir },
    input,
  });
  assert.equal(succeeded.status, 0, succeeded.stderr);
  assert.equal(succeeded.stderr, '');
  const responses = succeeded.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(responses.length, 1);
  const payload = parseToolResponse(responses[0]).payload;
  assert.deepEqual(
    payload.templates.map((entry) => [entry.name, entry.source]),
    [
      ['alpha-release', 'external'],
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
});

test('MCP tool surface stays byte-identical with external templates configured and exposes no reload/path controls', async () => {
  const dir = makeTempDir();
  const alphaFile = writeTemplate(dir, 'alpha.json');
  const base = createMcpServer({ env: {} });
  const withExternal = createMcpServer({ env: {}, templateFile: alphaFile });
  const left = await base.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const right = await withExternal.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(right.result.tools.length, 14);
  assert.deepEqual(right.result.tools, left.result.tools);
  assert.deepEqual(MCP_TOOLS.map((tool) => tool.name).sort(), [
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
  for (const tool of right.result.tools) {
    const serialized = JSON.stringify(tool);
    assert.equal(/template_?file|templates_?dir|AGENT_LARK_TEMPLATES/i.test(serialized), false, tool.name);
  }
});
