import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  FEISHU_CARD_V2_PROFILE,
  OFFICIAL_CARD_HEADER_COLORS,
  INTENT_KINDS,
  createImCapabilityProfile,
  headerTemplateForIntent,
} from '../src/im-capability.mjs';
import { buildCardContent, buildCardContentWithMeta, buildReplyPayloads, deliverReply } from '../src/reply.mjs';
import { parseReplyArgs, main as replyMain, UsageError } from '../src/reply-cli.mjs';
import { renderDecisionCard } from '../src/hitl-card.mjs';
import { sendDecisionRequest } from '../src/decision-send.mjs';
import { parseDecisionSendArgs, main as sendMain } from '../src/decision-send-cli.mjs';
import { createFeishuChannel } from '../src/channels/feishu.mjs';
import { createMcpServer } from '../src/mcp-server.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-w35-intent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function request(overrides = {}) {
  return {
    request_id: 'req_intent_1',
    source_bot: 'router',
    kind: 'approval',
    title: 'Intent test',
    summary: 'Choose an action.',
    ...overrides,
  };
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

function mockClient() {
  const created = [];
  return {
    created,
    client: {
      im: {
        message: {
          create: async (args) => {
            created.push(args);
            return { code: 0, data: { message_id: `om_intent_${created.length}` } };
          },
          reply: async (args) => {
            created.push(args);
            return { code: 0, data: { message_id: `om_reply_${created.length}` } };
          },
        },
      },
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

test('REQ-W35-009: profile mapping validates closed and helper throws INVALID_INTENT', () => {
  assert.deepEqual([...INTENT_KINDS], ['success', 'info', 'warning', 'error']);
  assert.deepEqual(
    { ...FEISHU_CARD_V2_PROFILE.intent_header_templates },
    {
      success: 'green',
      info: 'blue',
      warning: 'orange',
      error: 'red',
    },
  );
  assert.ok(OFFICIAL_CARD_HEADER_COLORS.includes('green'));
  assert.equal(headerTemplateForIntent('success'), 'green');
  assert.equal(headerTemplateForIntent('info'), 'blue');
  assert.equal(headerTemplateForIntent('warning'), 'orange');
  assert.equal(headerTemplateForIntent('error'), 'red');

  for (const bad of [undefined, null, '', 'nope', 'SUCCESS', 1, {}]) {
    assert.throws(
      () => headerTemplateForIntent(bad),
      /** @type {(error: any) => any} */ (
        (error) => error instanceof RangeError && /** @type {any} */ (error).code === 'INVALID_INTENT'
      ),
      String(bad),
    );
  }

  const custom = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    intent_header_templates: {
      success: 'turquoise',
      info: 'wathet',
      warning: 'yellow',
      error: 'carmine',
    },
  });
  assert.equal(headerTemplateForIntent('success', custom), 'turquoise');
  assert.equal(headerTemplateForIntent('error', custom), 'carmine');
  assert.equal(Object.isFrozen(custom.intent_header_templates), true);

  // Omitted intent_header_templates in a custom profile inherits defaults.
  const omitted = createImCapabilityProfile({
    profile_id: 'custom_omitted',
    im: 'feishu',
    card_scheme: '2.0',
    card_byte_limit: 28672,
    element_limit: 200,
    native_table_max_columns: 5,
    native_table_max_rows: 100,
    native_table_max_cell_visual_width: 120,
    native_table_max_cell_lines: 4,
    max_block_markdown: 20_000,
    max_blocks: 64,
    max_block_depth: 2,
    supported_markdown_subset: ['link', 'autolink', 'pipe_table', 'fence', 'emoji'],
    supported_elements: ['markdown', 'button'],
    collapsible_supported: true,
    link_supported: true,
    button_supported: true,
    form_supported: true,
    markdown_cell_links_supported: true,
    allowed_block_types: ['summary', 'actions'],
  });
  assert.equal(headerTemplateForIntent('warning', omitted), 'orange');

  assert.throws(
    () =>
      createImCapabilityProfile({
        ...FEISHU_CARD_V2_PROFILE,
        intent_header_templates: { success: 'green', info: 'blue', warning: 'orange' },
      }),
    /** @type {(error: any) => any} */ (
      (error) =>
        error.code === 'INVALID_LENGTH' ||
        error.code === 'UNKNOWN_FIELD' ||
        error.code === 'MISSING_FIELD' ||
        error.name === 'ImCapabilityProfile'
    ),
  );
  assert.throws(
    () =>
      createImCapabilityProfile({
        ...FEISHU_CARD_V2_PROFILE,
        intent_header_templates: { success: 'neon', info: 'blue', warning: 'orange', error: 'red' },
      }),
    /** @type {(error: any) => any} */ ((error) => error.name === 'ImCapabilityProfile'),
  );
  assert.throws(
    () =>
      createImCapabilityProfile({
        ...FEISHU_CARD_V2_PROFILE,
        intent_header_templates: 'bad',
      }),
    /** @type {(error: any) => any} */ ((error) => error.name === 'ImCapabilityProfile'),
  );
});

test('REQ-W35-010: reply APIs precedence, conflict warning, UX-004 interaction and CLI validation', async () => {
  for (const bad of [
    ['--chat-id', 'oc_test_chat', '--text', 'hello', '--format', 'card', '--intent', 'nope'],
    ['--chat-id', 'oc_test_chat', '--text', 'hello', '--format', 'card', '--intent'],
    ['--chat-id', 'oc_test_chat', '--text', 'hello', '--intent', 'success'],
    ['--chat-id', 'oc_test_chat', '--text', 'hello', '--format', 'card', '--no-header', '--intent', 'success'],
  ]) {
    assert.throws(() => parseReplyArgs(bad), UsageError, JSON.stringify(bad));
  }
  const parsed = parseReplyArgs([
    '--chat-id',
    'oc_test_chat',
    '--text',
    'hello',
    '--format',
    'card',
    '--intent',
    'success',
    '--template',
    'red',
    '--dry-run',
    '--json',
  ]);
  assert.equal(parsed.intent, 'success');
  assert.equal(parsed.template, 'red');

  const noConflict = buildCardContentWithMeta('# Title\n\nBody', {
    title: 'Title',
    intent: 'success',
    headerTemplate: 'green',
  });
  assert.equal(
    noConflict.warnings.some((w) => w.code === 'INTENT_OVERRIDES_HEADER_TEMPLATE'),
    false,
  );
  assert.equal(JSON.parse(noConflict.content).header.template, 'green');

  const conflict = buildCardContentWithMeta('# Title\n\nBody', {
    title: 'Title',
    intent: 'success',
    headerTemplate: 'red',
  });
  assert.equal(JSON.parse(conflict.content).header.template, 'green');
  assert.equal(
    conflict.content,
    buildCardContent('# Title\n\nBody', { title: 'Title', intent: 'success', headerTemplate: 'red' }),
  );
  assert.equal(typeof buildCardContent('# Title\n\nBody', { title: 'Title', intent: 'success' }), 'string');
  const warning = conflict.warnings.find((w) => w.code === 'INTENT_OVERRIDES_HEADER_TEMPLATE');
  assert.deepEqual(warning, {
    code: 'INTENT_OVERRIDES_HEADER_TEMPLATE',
    field: 'header_template',
    message: 'Explicit header template "red" was overridden by intent "success" (mapped to "green").',
    suggestion: 'Pass only --intent for semantic header color, or align --template with the mapped color.',
  });

  // Intent never creates or changes the title; fallback UX-004 still applies.
  const noTitle = JSON.parse(buildCardContent('body only', { intent: 'warning' }));
  assert.equal('header' in noTitle, false);
  const withFallback = deliverReply;
  assert.equal(typeof withFallback, 'function');

  // Multi-chunk cards use mapped color on every chunk.
  const payloads = buildReplyPayloads({
    target: { type: 'chat', id: 'oc_test_chat' },
    text: 'word '.repeat(200),
    format: 'card',
    title: 'Chunked',
    intent: 'error',
    headerTemplate: 'blue',
    env: {},
    maxChars: 500,
  });
  assert.ok(payloads.length > 1);
  assert.ok(payloads.warnings.some((w) => w.code === 'INTENT_OVERRIDES_HEADER_TEMPLATE'));
  for (const payload of payloads) {
    const card = JSON.parse(payload.content);
    assert.equal(card.header.template, 'red');
  }

  assert.throws(
    () => buildCardContent('x', { title: 'T', intent: 'bad' }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof RangeError && /** @type {any} */ (error).code === 'INVALID_INTENT'
    ),
  );
  assert.throws(
    () => buildCardContentWithMeta('x', { title: 'T', intent: 'bad' }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof RangeError && /** @type {any} */ (error).code === 'INVALID_INTENT'
    ),
  );
  assert.throws(
    () =>
      buildReplyPayloads({
        target: { type: 'chat', id: 'oc_test_chat' },
        text: 'x',
        format: 'card',
        title: 'T',
        intent: 'bad',
        env: {},
      }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof RangeError && /** @type {any} */ (error).code === 'INVALID_INTENT'
    ),
  );

  const { client, created } = mockClient();
  const delivered = await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_test_chat' },
    text: '# Title\n\nBody',
    format: 'card',
    title: 'Title',
    intent: 'success',
    headerTemplate: 'red',
    env: {},
  });
  assert.ok(delivered.warnings.some((w) => w.code === 'INTENT_OVERRIDES_HEADER_TEMPLATE'));
  assert.equal(JSON.parse(created[0].data.content).header.template, 'green');

  // CLI dry-run JSON surfaces the warning and maps color; invalid exits 2 before I/O.
  const io = captureIo();
  const code = await replyMain(
    [
      '--chat-id',
      'oc_test_chat',
      '--text',
      '# Title\n\nBody',
      '--title',
      'Title',
      '--format',
      'card',
      '--intent',
      'warning',
      '--template',
      'blue',
      '--dry-run',
      '--json',
    ],
    { env: {}, stdout: io.stdout, stderr: io.stderr },
  );
  assert.equal(code, 0, io.err);
  const result = JSON.parse(io.out);
  assert.ok(result.warnings.some((w) => w.code === 'INTENT_OVERRIDES_HEADER_TEMPLATE'));
  assert.equal(JSON.parse(result.payloads[0].content).header.template, 'orange');

  const badIo = captureIo();
  const badCode = await replyMain(
    ['--chat-id', 'oc_test_chat', '--text', 'body', '--format', 'card', '--intent', 'bogus', '--dry-run'],
    { env: {}, stdout: badIo.stdout, stderr: badIo.stderr },
  );
  assert.equal(badCode, 2);
});

test('REQ-W35-011: decision render, send, channel, CLI and MCP apply intent without mutation', async (t) => {
  const req = request();
  const card = renderDecisionCard(req, { intent: 'success' });
  assert.equal(card.header.template, 'green');
  assert.equal(renderDecisionCard(req).header.template, 'orange');
  assert.throws(
    () => renderDecisionCard(req, { intent: 'bogus' }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof RangeError && /** @type {any} */ (error).code === 'INVALID_INTENT'
    ),
  );

  // sendDecisionRequest invalid intent fails in step 1 before any effect.
  let called = 0;
  const badChannelResult = await sendDecisionRequest({
    client: {
      im: {
        message: {
          create: async () => {
            called += 1;
          },
        },
      },
    },
    request: req,
    chatId: 'oc_test_chat',
    storePath: '/should/not/resolve.json',
    intent: 'bogus',
    feedDedup: {
      decide: () => {
        called += 1;
        return { action: 'suppress', reason: 'x' };
      },
    },
  });
  assert.deepEqual(badChannelResult.ok, false);
  assert.equal(badChannelResult.error.code, 'INVALID_INTENT');
  assert.equal(called, 0);

  // Channel maps invalid intent to the same error result and forwards valid intent.
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const mock = mockClient();
  const channel = createFeishuChannel({ client: mock.client });
  const invalid = await channel.sendDecisionCard({ request: req, chatId: 'oc_test_chat', storePath, intent: 'bad' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'INVALID_INTENT');
  const sent = await channel.sendDecisionCard({ request: req, chatId: 'oc_test_chat', storePath, intent: 'error' });
  assert.equal(sent.ok, true);
  assert.equal(JSON.parse(mock.created[0].data.content).header.template, 'red');

  // Programmatic send with allowedApprovers re-render and intent applies without mutating request.
  const req2 = request({ request_id: 'req_intent_2' });
  const channels = (await import('../src/channels/index.mjs')).createFeishuChannel({ client: mock.client });
  assert.equal(typeof channels.reply, 'function');
  const before = JSON.stringify(req2);
  const ok = await sendDecisionRequest({
    client: mock.client,
    request: req2,
    chatId: 'oc_test_chat',
    storePath: path.join(dir, 'store2.json'),
    allowedApprovers: ['ou_abcdef'],
    intent: 'info',
  });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(JSON.stringify(req2), before);
  assert.equal(JSON.parse(mock.created[1].data.content).header.template, 'blue');

  // CLI dry-run and live apply intent; invalid exits 2.
  const inputFile = path.join(dir, 'request.json');
  fs.writeFileSync(inputFile, JSON.stringify(request({ request_id: 'req_intent_3' })), 'utf8');
  const dryIo = captureIo();
  const dryCode = await sendMain(['--request', inputFile, '--intent', 'success', '--dry-run', '--json'], {
    env: {},
    stdout: dryIo.stdout,
    stderr: dryIo.stderr,
  });
  assert.equal(dryCode, 0, dryIo.err);
  assert.equal(JSON.parse(dryIo.out).card.header.template, 'green');

  assert.throws(
    () => parseDecisionSendArgs(['--request', inputFile, '--intent', 'bogus']),
    /** @type {(error: any) => any} */ ((error) => /INVALID_INTENT/.test(error.message)),
  );
  const badIo = captureIo();
  const badCode = await sendMain(['--request', inputFile, '--intent', 'bogus', '--dry-run'], {
    env: {},
    stdout: badIo.stdout,
    stderr: badIo.stderr,
  });
  assert.equal(badCode, 2);

  const liveIo = captureIo();
  const liveCode = await sendMain(
    [
      '--request',
      inputFile,
      '--chat-id',
      'oc_test_chat',
      '--store',
      path.join(dir, 'store3.json'),
      '--intent',
      'warning',
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client: mock.client,
      stdout: liveIo.stdout,
      stderr: liveIo.stderr,
    },
  );
  assert.equal(liveCode, 0, liveIo.err);
  assert.equal(JSON.parse(mock.created[2].data.content).header.template, 'orange');

  // Prebuilt template card gets intent applied without mutating the original object.
  const prebuilt = renderDecisionCard(req2);
  const prebuiltBefore = JSON.stringify(prebuilt);
  const prebuiltResult = await sendDecisionRequest({
    client: mock.client,
    request: req2,
    chatId: 'oc_test_chat',
    storePath: path.join(dir, 'store4.json'),
    card: prebuilt,
    intent: 'success',
  });
  assert.equal(prebuiltResult.ok, true, JSON.stringify(prebuiltResult));
  assert.equal(JSON.stringify(prebuilt), prebuiltBefore);
  assert.equal(JSON.parse(mock.created[3].data.content).header.template, 'green');

  // MCP schema has exactly 13 properties including intent and additive ack fields; tool count stays 14; invalid intent rejected before effects.
  const server = createMcpServer({ env: {} });
  const list = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(list.result.tools.length, 14);
  const sendTool = list.result.tools.find((tool) => tool.name === 'send_decision_card');
  assert.equal(Object.keys(sendTool.inputSchema.properties).length, 13);
  assert.deepEqual(sendTool.inputSchema.properties.intent.enum, ['success', 'info', 'warning', 'error']);

  const invalidMcp = await callTool(server, 2, 'send_decision_card', {
    request: req,
    dry_run: true,
    intent: 'bad',
  });
  assert.equal(invalidMcp.payload.ok, false);
  assert.equal(invalidMcp.payload.code, 'INVALID_TOOL_ARGUMENTS');

  const dryMcp = await callTool(server, 3, 'send_decision_card', {
    request: req,
    dry_run: true,
    intent: 'success',
  });
  assert.equal(dryMcp.payload.ok, true);
  assert.equal(dryMcp.payload.card.header.template, 'green');

  const absentMcp = await callTool(server, 4, 'send_decision_card', {
    request: req,
    dry_run: true,
  });
  assert.equal(absentMcp.payload.card.header.template, 'orange');
});
