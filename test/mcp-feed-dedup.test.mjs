import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createFeishuChannel } from '../src/channels/feishu.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { MCP_TOOLS, createMcpServer } from '../src/mcp-server.mjs';
import { getTemplate, listTemplates } from '../src/templates/index.mjs';

function tmpDir(t, prefix = 'agent-lark-mcp-feed-') {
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

function collectByTag(node, tag, out = []) {
  if (Array.isArray(node)) {
    for (const entry of node) collectByTag(entry, tag, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  if (node.tag === tag) out.push(node);
  for (const value of Object.values(node)) collectByTag(value, tag, out);
  return out;
}

function snapshotDir(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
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

function mockClient() {
  const calls = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          calls.push(args);
          return {
            code: 0,
            msg: 'ok',
            data: { message_id: `om_feed_${calls.length}` },
          };
        },
      },
    },
  };
  return { calls, client };
}

const CREDS = { LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret_test' };
const FIXED_NOW = '2026-12-20T00:00:00.000Z';

function rawSingleChoice(overrides = {}) {
  return {
    request_id: 'req_feed_choice_1',
    source_bot: 'router',
    kind: 'single_choice',
    title: 'Pick a lane',
    summary: 'Choose the next action.',
    urgency: 'normal',
    options: [{ id: 'lane_a', label: 'Lane A' }],
    ...overrides,
  };
}

function rawApproval(overrides = {}) {
  return {
    request_id: 'req_feed_approval_raw',
    source_bot: 'router',
    kind: 'approval',
    title: 'Approve rollout',
    summary: 'Roll out the change.',
    ...overrides,
  };
}

function makeServer(t, options = {}) {
  const dir = options.dir ?? tmpDir(t);
  const mock = options.mock ?? mockClient();
  const nowIso = options.nowIso ?? FIXED_NOW;
  const server = createMcpServer({
    env: options.env ?? CREDS,
    ...(options.config ? { config: options.config } : {}),
    client: mock.client,
    cwd: dir,
    storePath: options.storePath ?? path.join(dir, 'store.json'),
    now: () => nowIso,
    ...(options.extra ?? {}),
  });
  return { server, dir, mock };
}

function feedFiles(_dir, filePath) {
  const stateDir = `${filePath}.d`;
  if (!fs.existsSync(stateDir)) return [];
  return fs
    .readdirSync(stateDir)
    .filter((name) => /^f-[0-9a-f]{64}-r\d{6}\.json$/.test(name))
    .sort()
    .map((name) => ({ name, entry: JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8')) }));
}

// ── S2-T8 schema and validation ────────────────────────────────────────────

test('S2-T8 schema adds exactly one optional feed_dedup property; tool count stays 14', () => {
  assert.equal(MCP_TOOLS.length, 14);
  const names = MCP_TOOLS.map((tool) => tool.name).sort();
  assert.equal(names.includes('send_decision_card'), true);
  const tool = MCP_TOOLS.find((entry) => entry.name === 'send_decision_card');
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), [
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
  const schema = tool.inputSchema.properties.feed_dedup;
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['file_path']);
  assert.deepEqual(Object.keys(schema.properties).sort(), [
    'burst_cap_per_window',
    'burst_window_ms',
    'cooldown_ms',
    'dedup_key',
    'file_path',
  ]);
  assert.deepEqual(schema.properties.file_path, { type: 'string', minLength: 1, maxLength: 4096 });
  assert.deepEqual(schema.properties.dedup_key, { type: 'string', minLength: 1, maxLength: 256 });
  assert.deepEqual(schema.properties.cooldown_ms, { type: 'integer', minimum: 0, maximum: 86400000 });
  assert.deepEqual(schema.properties.burst_window_ms, { type: 'integer', minimum: 0, maximum: 604800000 });
  assert.deepEqual(schema.properties.burst_cap_per_window, { type: 'integer', minimum: 1, maximum: 1000 });
});

test('S2-T8 invalid feed_dedup values fail closed with INVALID_TOOL_ARGUMENTS before any side effect', async (t) => {
  const dir = tmpDir(t);
  const mock = mockClient();
  const server = createMcpServer({
    env: CREDS,
    client: mock.client,
    cwd: dir,
    storePath: path.join(dir, 'store.json'),
    now: () => FIXED_NOW,
  });
  const before = snapshotDir(dir);
  const base = {
    template: 'ghost-template',
    input: {},
    chat_id: 'oc_feed_validation',
  };
  const cases = /** @type {any[]} */ ([
    ['wrong type string', { feed_dedup: 'feed.json' }, 'arguments.feed_dedup'],
    ['wrong type null', { feed_dedup: null }, 'arguments.feed_dedup'],
    ['wrong type array', { feed_dedup: [] }, 'arguments.feed_dedup'],
    ['missing file_path', { feed_dedup: {} }, 'arguments.feed_dedup.file_path'],
    ['empty file_path', { feed_dedup: { file_path: '' } }, 'arguments.feed_dedup.file_path'],
    ['blank file_path', { feed_dedup: { file_path: '   ' } }, 'arguments.feed_dedup.file_path'],
    ['non-string file_path', { feed_dedup: { file_path: 42 } }, 'arguments.feed_dedup.file_path'],
    ['oversized file_path', { feed_dedup: { file_path: 'x'.repeat(4097) } }, 'arguments.feed_dedup.file_path'],
    ['control char file_path', { feed_dedup: { file_path: 'feed\nstate.json' } }, 'arguments.feed_dedup.file_path'],
    ['unknown key', { feed_dedup: { file_path: 'feed.json', bogus: 1 } }, 'arguments.feed_dedup.bogus'],
    ['empty dedup_key', { feed_dedup: { file_path: 'feed.json', dedup_key: '' } }, 'arguments.feed_dedup.dedup_key'],
    ['blank dedup_key', { feed_dedup: { file_path: 'feed.json', dedup_key: '   ' } }, 'arguments.feed_dedup.dedup_key'],
    [
      'oversized dedup_key',
      { feed_dedup: { file_path: 'feed.json', dedup_key: 'k'.repeat(257) } },
      'arguments.feed_dedup.dedup_key',
    ],
    [
      'control char dedup_key',
      { feed_dedup: { file_path: 'feed.json', dedup_key: 'a\u0001b' } },
      'arguments.feed_dedup.dedup_key',
    ],
    [
      'negative cooldown',
      { feed_dedup: { file_path: 'feed.json', cooldown_ms: -1 } },
      'arguments.feed_dedup.cooldown_ms',
    ],
    [
      'fractional cooldown',
      { feed_dedup: { file_path: 'feed.json', cooldown_ms: 1.5 } },
      'arguments.feed_dedup.cooldown_ms',
    ],
    [
      'string cooldown',
      { feed_dedup: { file_path: 'feed.json', cooldown_ms: '100' } },
      'arguments.feed_dedup.cooldown_ms',
    ],
    [
      'oversized cooldown',
      { feed_dedup: { file_path: 'feed.json', cooldown_ms: 86400001 } },
      'arguments.feed_dedup.cooldown_ms',
    ],
    [
      'negative burst window',
      { feed_dedup: { file_path: 'feed.json', burst_window_ms: -1 } },
      'arguments.feed_dedup.burst_window_ms',
    ],
    [
      'fractional burst window',
      { feed_dedup: { file_path: 'feed.json', burst_window_ms: 2.5 } },
      'arguments.feed_dedup.burst_window_ms',
    ],
    [
      'oversized burst window',
      { feed_dedup: { file_path: 'feed.json', burst_window_ms: 604800001 } },
      'arguments.feed_dedup.burst_window_ms',
    ],
    [
      'zero burst cap',
      { feed_dedup: { file_path: 'feed.json', burst_cap_per_window: 0 } },
      'arguments.feed_dedup.burst_cap_per_window',
    ],
    [
      'oversized burst cap',
      { feed_dedup: { file_path: 'feed.json', burst_cap_per_window: 1001 } },
      'arguments.feed_dedup.burst_cap_per_window',
    ],
    [
      'fractional burst cap',
      { feed_dedup: { file_path: 'feed.json', burst_cap_per_window: 1.5 } },
      'arguments.feed_dedup.burst_cap_per_window',
    ],
    [
      'burst window less than cooldown',
      { feed_dedup: { file_path: 'feed.json', cooldown_ms: 2000, burst_window_ms: 1000 } },
      'arguments.feed_dedup.burst_window_ms',
    ],
  ]);
  let id = 1;
  for (const [label, overrides, expectedPath] of cases) {
    const { result, payload } = await callTool(server, id, 'send_decision_card', {
      ...base,
      ...overrides,
    });
    id += 1;
    assert.equal(result.isError, true, label);
    assert.equal(payload.ok, false, label);
    assert.equal(payload.code, 'INVALID_TOOL_ARGUMENTS', label);
    assert.equal(payload.tool, 'send_decision_card', label);
    assert.ok(
      payload.errors.some((entry) => entry.path === expectedPath),
      `${label}: expected path ${expectedPath}, got ${JSON.stringify(payload.errors)}`,
    );
  }

  const dryConflict = await callTool(server, id, 'send_decision_card', {
    template: 'ghost-template',
    input: {},
    dry_run: true,
    feed_dedup: { file_path: 'feed.json' },
  });
  assert.equal(dryConflict.result.isError, true);
  assert.equal(dryConflict.payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(
    dryConflict.payload.errors.some(
      (entry) => entry.path === 'arguments.feed_dedup' && entry.why === 'is not allowed with dry_run: true',
    ),
    JSON.stringify(dryConflict.payload.errors),
  );

  // A feed_dedup rejection must happen before compile/template resolution.
  const unknownWithFeed = await callTool(server, id + 1, 'send_decision_card', {
    template: 'ghost-template',
    input: {},
    chat_id: 'oc_feed_validation',
    feed_dedup: { file_path: 'feed.json', cooldown_ms: 2000, burst_window_ms: 1000 },
  });
  assert.equal(unknownWithFeed.payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.equal(mock.calls.length, 0);
  assert.deepEqual(snapshotDir(dir), before);
});

// ── S2-T8 live integration ────────────────────────────────────────────────

test('S2-T8 feed_dedup suppresses repeated normal sends without sending or persisting', async (t) => {
  const { server, dir, mock } = makeServer(t);
  const args = {
    request: rawSingleChoice({ request_id: 'req_feed_suppress' }),
    chat_id: 'oc_feed_suppress',
    feed_dedup: { file_path: 'feed/state.json' },
  };
  const first = await callTool(server, 1, 'send_decision_card', args);
  assert.equal(first.result.isError, false, JSON.stringify(first.payload));
  assert.equal(first.payload.ok, true);
  assert.equal(first.payload.dry_run, false);
  assert.equal(first.payload.template, null);
  assert.equal(first.payload.request_id, 'req_feed_suppress');
  assert.equal(first.payload.message_id, 'om_feed_1');
  assert.equal(first.payload.card_schema, '2.0');
  assert.equal('warnings' in first.payload, false);
  assert.equal(mock.calls.length, 1);

  const beforeSecond = snapshotDir(dir);
  const second = await callTool(server, 2, 'send_decision_card', args);
  assert.equal(second.result.isError, false, JSON.stringify(second.payload));
  assert.equal(second.payload.ok, true);
  assert.equal(second.payload.dry_run, false);
  assert.equal(second.payload.template, null);
  assert.equal(second.payload.request_id, 'req_feed_suppress');
  assert.equal(second.payload.card_schema, '2.0');
  assert.deepEqual(Object.keys(second.payload).sort(), [
    'card_schema',
    'dry_run',
    'ok',
    'request_id',
    'template',
    'warnings',
  ]);
  assert.equal('message_id' in second.payload, false);
  assert.equal(second.payload.warnings.length, 1);
  assert.deepEqual(second.payload.warnings[0], {
    code: 'FEED_SUPPRESSED',
    reason: 'cooldown_active',
    suppressed_count: 1,
    next_allowed_at: '2026-12-20T00:00:30.000Z',
  });
  assert.equal(mock.calls.length, 1);
  // Suppression performs no Feishu call, no HITL store write and no feed revision.
  assert.deepEqual(snapshotDir(dir), beforeSecond);

  const third = await callTool(server, 3, 'send_decision_card', args);
  assert.equal(third.payload.ok, true);
  assert.equal(third.payload.warnings.length, 1);
  assert.equal(third.payload.warnings[0].code, 'FEED_SUPPRESSED');
  assert.equal(third.payload.warnings[0].reason, 'cooldown_active');
  assert.equal(third.payload.warnings[0].next_allowed_at, '2026-12-20T00:00:30.000Z');
  assert.equal(mock.calls.length, 1);
  assert.deepEqual(snapshotDir(dir), beforeSecond);
});

test('S2-T8 feed_dedup coalesces over burst cap with FEED_COALESCED and no persistence', async (t) => {
  const { server, dir, mock } = makeServer(t);
  const feed = {
    file_path: 'feed/state.json',
    cooldown_ms: 0,
    burst_window_ms: 60000,
    burst_cap_per_window: 1,
  };
  const first = await callTool(server, 1, 'send_decision_card', {
    request: rawSingleChoice({ request_id: 'req_feed_coalesce_1' }),
    chat_id: 'oc_feed_coalesce',
    feed_dedup: { ...feed, dedup_key: 'key-one' },
  });
  assert.equal(first.payload.ok, true, JSON.stringify(first.payload));
  assert.equal(first.payload.message_id, 'om_feed_1');
  assert.equal(mock.calls.length, 1);

  const beforeSecond = snapshotDir(dir);
  const second = await callTool(server, 2, 'send_decision_card', {
    request: rawSingleChoice({ request_id: 'req_feed_coalesce_2' }),
    chat_id: 'oc_feed_coalesce',
    feed_dedup: { ...feed, dedup_key: 'key-two' },
  });
  assert.equal(second.result.isError, false, JSON.stringify(second.payload));
  assert.equal(second.payload.ok, true);
  assert.equal(second.payload.dry_run, false);
  assert.equal(second.payload.template, null);
  assert.equal(second.payload.request_id, 'req_feed_coalesce_2');
  assert.equal(second.payload.card_schema, '2.0');
  assert.equal(second.payload.warnings.length, 1);
  assert.deepEqual(second.payload.warnings[0], {
    code: 'FEED_COALESCED',
    reason: 'burst_cap_exceeded',
    suppressed_count: 1,
    next_allowed_at: FIXED_NOW,
  });
  assert.equal('message_id' in second.payload, false);
  assert.equal(mock.calls.length, 1);
  assert.deepEqual(snapshotDir(dir), beforeSecond);
  const store = new HitlRequestStore({ filePath: path.join(dir, 'store.json') });
  assert.ok(store.get('req_feed_coalesce_1'));
  assert.equal(store.get('req_feed_coalesce_2'), null);
});

test('S2-T8 default MCP dedup key follows subject/request/kind formula and custom dedup_key is trimmed', async (t) => {
  const { server, dir, mock } = makeServer(t);
  const request = rawSingleChoice({
    request_id: 'req_feed_default_key',
    subject_id: 'subject_feed_1',
    subject_revision: 'rev_1',
    urgency: 'warning',
  });
  const sent = await callTool(server, 1, 'send_decision_card', {
    request,
    chat_id: 'oc_feed_key',
    feed_dedup: { file_path: 'feed/default.json' },
  });
  assert.equal(sent.payload.ok, true, JSON.stringify(sent.payload));
  assert.equal(mock.calls.length, 1);
  const expectedKey = 'mcp:subject_feed_1:req_feed_default_key:single_choice';
  const expectedHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(['oc_feed_key', expectedKey]), 'utf8')
    .digest('hex');
  const files = feedFiles(dir, path.join(dir, 'feed/default.json'));
  assert.equal(files.length, 1);
  assert.equal(files[0].name, `f-${expectedHash}-r000001.json`);
  assert.equal(files[0].entry.canonical_key, expectedHash);

  const mock2 = mockClient();
  const dir2 = tmpDir(t);
  const server2 = createMcpServer({
    env: CREDS,
    client: mock2.client,
    cwd: dir2,
    storePath: path.join(dir2, 'store.json'),
    now: () => FIXED_NOW,
  });
  const custom = await callTool(server2, 1, 'send_decision_card', {
    request: rawSingleChoice({ request_id: 'req_feed_custom_key' }),
    chat_id: 'oc_feed_key',
    feed_dedup: { file_path: 'feed/custom.json', dedup_key: '  custom-feed-key  ' },
  });
  assert.equal(custom.payload.ok, true, JSON.stringify(custom.payload));
  const customHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(['oc_feed_key', 'custom-feed-key']), 'utf8')
    .digest('hex');
  const customFiles = feedFiles(dir2, path.join(dir2, 'feed/custom.json'));
  assert.equal(customFiles.length, 1);
  assert.equal(customFiles[0].entry.canonical_key, customHash);
});

test('S2-T8 approval priority bypasses feed_dedup suppression and burst cap', async (t) => {
  const { server, dir, mock } = makeServer(t);
  const feed = {
    file_path: 'feed/approval.json',
    cooldown_ms: 60000,
    burst_window_ms: 300000,
    burst_cap_per_window: 1,
  };
  const schema = await callTool(server, 1, 'get_decision_template_schema', {
    template: 'pr-review',
  });
  assert.equal(schema.payload.ok, true);
  const input1 = { ...schema.payload.minimal_example, request_id: 'req_feed_approval_1' };
  const input2 = { ...schema.payload.minimal_example, request_id: 'req_feed_approval_2' };
  const first = await callTool(server, 2, 'send_decision_card', {
    template: 'pr-review',
    input: input1,
    chat_id: 'oc_feed_approval',
    feed_dedup: feed,
  });
  assert.equal(first.payload.ok, true, JSON.stringify(first.payload));
  assert.equal(first.payload.template, 'pr-review');
  assert.equal(first.payload.message_id, 'om_feed_1');
  assert.equal('warnings' in first.payload, false);
  const second = await callTool(server, 3, 'send_decision_card', {
    template: 'pr-review',
    input: input2,
    chat_id: 'oc_feed_approval',
    feed_dedup: feed,
  });
  assert.equal(second.payload.ok, true, JSON.stringify(second.payload));
  assert.equal(second.payload.message_id, 'om_feed_2');
  assert.equal(
    (second.payload.warnings ?? []).some(
      (entry) => entry.code === 'FEED_SUPPRESSED' || entry.code === 'FEED_COALESCED',
    ),
    false,
  );
  assert.equal(mock.calls.length, 2);
  assert.deepEqual(feedFiles(dir, path.join(dir, 'feed/approval.json')), []);
});

test('S2-T8 absent feed_dedup keeps normal shape and ignores env/config feed dedup', async (t) => {
  const dir = tmpDir(t);
  const envFeed = path.join(dir, 'env-feed.json');
  const configFeed = path.join(dir, 'config-feed.json');
  const server = createMcpServer({
    env: { ...CREDS, AGENT_LARK_FEED_DEDUP_PATH: envFeed },
    config: {
      appId: 'app_test',
      appSecret: 'secret_test',
      feedDedupPath: configFeed,
    },
    client: mockClient().client,
    cwd: dir,
    storePath: path.join(dir, 'store.json'),
    now: () => FIXED_NOW,
  });
  const mock = mockClient();
  const liveServer = createMcpServer({
    env: { ...CREDS, AGENT_LARK_FEED_DEDUP_PATH: envFeed },
    config: {
      appId: 'app_test',
      appSecret: 'secret_test',
      feedDedupPath: configFeed,
    },
    client: mock.client,
    cwd: dir,
    storePath: path.join(dir, 'store.json'),
    now: () => FIXED_NOW,
  });
  void server;
  const first = await callTool(liveServer, 1, 'send_decision_card', {
    request: rawSingleChoice({ request_id: 'req_feed_absent_1' }),
    chat_id: 'oc_feed_absent',
  });
  assert.equal(first.result.isError, false, JSON.stringify(first.payload));
  assert.equal(first.payload.ok, true);
  assert.deepEqual(Object.keys(first.payload).sort(), [
    'card_schema',
    'dry_run',
    'message_id',
    'ok',
    'request_id',
    'template',
  ]);
  assert.equal(first.payload.message_id, 'om_feed_1');
  const second = await callTool(liveServer, 2, 'send_decision_card', {
    request: rawSingleChoice({ request_id: 'req_feed_absent_2' }),
    chat_id: 'oc_feed_absent',
  });
  assert.equal(second.payload.ok, true, JSON.stringify(second.payload));
  assert.equal(second.payload.message_id, 'om_feed_2');
  assert.equal(mock.calls.length, 2);
  assert.equal(fs.existsSync(envFeed), false);
  assert.equal(fs.existsSync(`${envFeed}.d`), false);
  assert.equal(fs.existsSync(configFeed), false);
  assert.equal(fs.existsSync(`${configFeed}.d`), false);
});

// ── S2-T8 channel forwarding ──────────────────────────────────────────────

test('S2-T8 channels/feishu forwards optional feed fields unchanged', async (t) => {
  const dir = tmpDir(t);
  const captured = [];
  const fakeFeedDedup = {
    decide(args) {
      captured.push(args);
      return {
        action: 'suppress',
        reason: 'cooldown_active',
        suppressed_count: 2,
        next_allowed_at: '2026-12-20T00:00:30.000Z',
      };
    },
  };
  const channel = createFeishuChannel({
    client: {
      im: {
        message: {
          create: async () => {
            throw new Error('should not send on feed suppression');
          },
        },
      },
    },
    secrets: [],
  });
  const result = await channel.sendDecisionCard({
    request: { request_id: 'req_channel_feed', kind: 'approval' },
    chatId: 'oc_channel_argument',
    storePath: path.join(dir, 'store.json'),
    card: { schema: '2.0' },
    now: () => FIXED_NOW,
    feedDedup: fakeFeedDedup,
    feedChatId: 'oc_channel_feed',
    feedDedupKey: 'channel-custom-key',
    feedPriority: 'normal',
    feedUrgency: 'warning',
    feedSubjectId: 'subject_channel',
    feedEventType: 'approval',
  });
  assert.equal(result.ok, true);
  assert.equal(result.request_id, 'req_channel_feed');
  assert.deepEqual(result.warnings, [
    {
      code: 'FEED_SUPPRESSED',
      reason: 'cooldown_active',
      suppressed_count: 2,
      next_allowed_at: '2026-12-20T00:00:30.000Z',
    },
  ]);
  assert.deepEqual(captured, [
    {
      chatId: 'oc_channel_feed',
      dedupKey: 'channel-custom-key',
      priority: 'normal',
      urgency: 'warning',
      subjectId: 'subject_channel',
      eventType: 'approval',
      at: FIXED_NOW,
    },
  ]);
  assert.equal(fs.existsSync(path.join(dir, 'store.json')), false);
});

// ── S2-T8 subtraction-default parity ─────────────────────────────────────

test('S2-T8 all built-in templates default allow_input=false with recommended primary and no input control', async () => {
  const server = createMcpServer({ env: {} });
  const names = listTemplates();
  assert.equal(names.length, 8);
  let id = 1;
  for (const name of names) {
    const schemaResult = await callTool(server, id, 'get_decision_template_schema', {
      template: name,
    });
    id += 1;
    assert.equal(schemaResult.payload.ok, true, name);
    const minimal = schemaResult.payload.minimal_example;
    assert.equal('allow_input' in minimal, false, `${name} minimal example should omit allow_input`);
    const preview = await callTool(server, id, 'send_decision_card', {
      template: name,
      input: minimal,
      dry_run: true,
    });
    id += 1;
    assert.equal(preview.payload.ok, true, `${name}: ${JSON.stringify(preview.payload)}`);
    assert.equal(preview.payload.request.allow_input, false, name);
    const expectedFirst = getTemplate(name).compile(minimal).request.options[0];
    assert.equal(preview.payload.request.options[0].style, 'primary', name);
    assert.deepEqual(preview.payload.request.options[0], expectedFirst, name);
    assert.equal(collectByTag(preview.payload.card, 'input').length, 0, name);
    assert.equal(collectByTag(preview.payload.card, 'form').length, 0, name);
    const buttons = collectByTag(preview.payload.card, 'button');
    assert.ok(
      buttons.some(
        (button) => button.type === 'primary' && button.value?.choice_id === preview.payload.request.options[0].id,
      ),
      `${name} rendered card must contain the recommended primary button`,
    );
  }
});

test('S2-T8 tech-decision and execution-blocked defaults keep primary; explicit option styles survive MCP', async () => {
  const server = createMcpServer({ env: {} });
  const firstByTemplate = {
    'tech-decision': 'approve_decision',
    'execution-blocked': 'retry_execution',
  };
  const explicitByTemplate = {
    'tech-decision': [
      { id: 'approve_decision', label: 'Custom yes', style: 'default' },
      { id: 'revise_decision', label: 'Custom revise', style: 'danger' },
      { id: 'reject_decision', label: 'Custom no', style: 'primary' },
    ],
    'execution-blocked': [
      { id: 'retry_execution', label: 'Retry custom', style: 'danger' },
      { id: 'switch_approach', label: 'Switch custom', style: 'primary' },
    ],
  };
  let id = 1;
  for (const name of ['tech-decision', 'execution-blocked']) {
    const schemaResult = await callTool(server, id, 'get_decision_template_schema', {
      template: name,
    });
    id += 1;
    const minimal = schemaResult.payload.minimal_example;
    const defaults = await callTool(server, id, 'send_decision_card', {
      template: name,
      input: minimal,
      dry_run: true,
    });
    id += 1;
    assert.equal(defaults.payload.ok, true, name);
    assert.equal(defaults.payload.request.allow_input, false, name);
    assert.equal(defaults.payload.request.options[0].id, firstByTemplate[name], name);
    assert.equal(defaults.payload.request.options[0].style, 'primary', name);

    const explicit = await callTool(server, id, 'send_decision_card', {
      template: name,
      input: { ...minimal, options: explicitByTemplate[name] },
      dry_run: true,
    });
    id += 1;
    assert.equal(explicit.payload.ok, true, `${name}: ${JSON.stringify(explicit.payload)}`);
    assert.equal(explicit.payload.request.allow_input, false, name);
    assert.deepEqual(explicit.payload.request.options, explicitByTemplate[name], name);
    const buttons = collectByTag(explicit.payload.card, 'button');
    assert.deepEqual(
      buttons.map((button) => [button.value?.choice_id, button.type]),
      explicitByTemplate[name].map((option) => [option.id, option.style]),
      name,
    );
    assert.equal(collectByTag(explicit.payload.card, 'input').length, 0, name);
    assert.equal(collectByTag(explicit.payload.card, 'form').length, 0, name);
  }
});

test('S2-T8 external template defaults allow_input=false and renders without input controls', async (t) => {
  const dir = tmpDir(t);
  const definition = {
    template_schema_version: '1.0',
    template: 'alpha-release',
    version: '1.0.0',
    description: 'Release readiness approval for external MCP loading.',
    kind: 'approval',
    title_template: 'Release {{service}} {{version}}',
    summary_template: '**{{service}} {{version}}**\n\n{{release_summary}}',
    fields: [
      { name: 'service', type: 'string', required: true, single_line: true, max_length: 100, hint: 'Service name.' },
      { name: 'version', type: 'string', required: true, single_line: true, max_length: 64, hint: 'Version.' },
      { name: 'release_summary', type: 'string', required: true, max_length: 4000, hint: 'Summary.' },
    ],
    blocks: [{ type: 'summary', markdown: '**{{service}} {{version}}**\n\n{{release_summary}}' }],
    minimal_example: {
      request_id: 'req_mcp_ext_minimal',
      source_bot: 'release-bot',
      service: 'lark-bridge',
      version: 'v1.4.0',
      release_summary: 'Adds external template loading.',
    },
  };
  const templateFile = path.join(dir, 'alpha-release.json');
  fs.writeFileSync(templateFile, JSON.stringify(definition, null, 2));
  const server = createMcpServer({ env: {}, templateFile });
  const schemaResult = await callTool(server, 1, 'get_decision_template_schema', {
    template: 'alpha-release',
  });
  assert.equal(schemaResult.payload.ok, true);
  const preview = await callTool(server, 2, 'send_decision_card', {
    template: 'alpha-release',
    input: schemaResult.payload.minimal_example,
    dry_run: true,
  });
  assert.equal(preview.payload.ok, true, JSON.stringify(preview.payload));
  assert.equal(preview.payload.request.allow_input, false);
  assert.equal(preview.payload.request.options[0]?.style, 'primary');
  assert.equal(collectByTag(preview.payload.card, 'input').length, 0);
  assert.equal(collectByTag(preview.payload.card, 'form').length, 0);
  const buttons = collectByTag(preview.payload.card, 'button');
  assert.ok(
    buttons.some(
      (button) => button.type === 'primary' && button.value?.choice_id === preview.payload.request.options[0].id,
    ),
  );
});

test('S2-T8 raw approval dry-run and live preserve allow_input=false and explicit option styles', async (t) => {
  const dryServer = createMcpServer({ env: {} });
  const preview = await callTool(dryServer, 1, 'send_decision_card', {
    request: rawApproval({ request_id: 'req_raw_defaults' }),
    dry_run: true,
  });
  assert.equal(preview.payload.ok, true, JSON.stringify(preview.payload));
  assert.equal(preview.payload.request.allow_input, false);
  assert.deepEqual(preview.payload.request.options, [
    { id: 'approve', label: '✅ 批准', style: 'primary' },
    { id: 'reject', label: '❌ 拒绝', style: 'danger' },
  ]);
  assert.equal(collectByTag(preview.payload.card, 'input').length, 0);
  assert.equal(collectByTag(preview.payload.card, 'form').length, 0);
  const previewButtons = collectByTag(preview.payload.card, 'button');
  assert.deepEqual(
    previewButtons.map((button) => [button.value?.choice_id, button.type]),
    [
      ['approve', 'primary'],
      ['reject', 'danger'],
    ],
  );

  const { server, dir, mock } = makeServer(t);
  const explicitOptions = [
    { id: 'approve', label: 'Approve custom', style: 'danger' },
    { id: 'reject', label: 'Reject custom', style: 'primary' },
  ];
  const live = await callTool(server, 1, 'send_decision_card', {
    request: rawApproval({
      request_id: 'req_raw_live_styles',
      options: explicitOptions,
    }),
    chat_id: 'oc_raw_live_styles',
  });
  assert.equal(live.payload.ok, true, JSON.stringify(live.payload));
  assert.equal(live.payload.message_id, 'om_feed_1');
  assert.equal(mock.calls.length, 1);
  const sentCard = JSON.parse(mock.calls[0].data.content);
  assert.equal(collectByTag(sentCard, 'input').length, 0);
  assert.equal(collectByTag(sentCard, 'form').length, 0);
  const sentButtons = collectByTag(sentCard, 'button');
  assert.deepEqual(
    sentButtons.map((button) => [button.value?.choice_id, button.type]),
    [
      ['approve', 'danger'],
      ['reject', 'primary'],
    ],
  );
  const stored = new HitlRequestStore({ filePath: path.join(dir, 'store.json') }).get('req_raw_live_styles');
  assert.equal(stored.request.allow_input, false);
  assert.deepEqual(stored.request.options, explicitOptions);
});

// ── P2-1 filesystem error scrubbing ────────────────────────────────────────

test('P2-1 feed_dedup ENOTDIR filesystem failure scrubs absolute paths from SEND_FAILED', async (t) => {
  const dir = tmpDir(t);
  const { server, mock } = makeServer(t, { dir });
  const feedPath = path.join(dir, 'feed.json');
  fs.writeFileSync(`${feedPath}.d`, 'not-a-directory');
  const { payload } = await callTool(server, 1, 'send_decision_card', {
    request: rawSingleChoice({ request_id: 'req_feed_enotdir' }),
    chat_id: 'oc_feed_enotdir',
    feed_dedup: { file_path: feedPath },
  });
  assert.equal(payload.ok, false, JSON.stringify(payload));
  assert.equal(payload.code, 'SEND_FAILED', JSON.stringify(payload));
  const message = String(payload.message ?? '');
  assert.equal(message.includes(dir), false, message);
  assert.equal(message.includes(feedPath), false, message);
  assert.equal(message.includes(`${feedPath}.d`), false, message);
  assert.equal(/\/(?:var|private|tmp|Users)\//.test(message), false, message);
  assert.equal(message.includes('[REDACTED_PATH]'), true, message);
  assert.equal(mock.calls.length, 0);
});

test('P2-1 feed_dedup ENOTDIR in spaced and parenthesized directories scrubs all path tails', async (t) => {
  for (const [index, sub] of ['work dir', 'work (dir)'].entries()) {
    const dir = tmpDir(t, 'agent-lark-mcp-feed-path-');
    const { server, mock } = makeServer(t, { dir });
    const feedDir = path.join(dir, sub);
    fs.mkdirSync(feedDir, { recursive: true });
    const feedPath = path.join(feedDir, 'feed.json');
    fs.writeFileSync(`${feedPath}.d`, 'not-a-directory');
    const { payload } = await callTool(server, index + 1, 'send_decision_card', {
      request: rawSingleChoice({ request_id: `req_feed_enotdir_${index}` }),
      chat_id: `oc_feed_enotdir_${index}`,
      feed_dedup: { file_path: feedPath },
    });
    assert.equal(payload.ok, false, JSON.stringify(payload));
    assert.equal(payload.code, 'SEND_FAILED', JSON.stringify(payload));
    const message = String(payload.message ?? '');
    assert.equal(message.includes(dir), false, `${sub}: ${message}`);
    assert.equal(message.includes(sub), false, `${sub}: ${message}`);
    assert.equal(message.includes(feedDir), false, `${sub}: ${message}`);
    assert.equal(message.includes('feed.json'), false, `${sub}: ${message}`);
    assert.equal(message.includes('work'), false, `${sub}: ${message}`);
    assert.equal(message.includes('(dir)'), false, `${sub}: ${message}`);
    assert.equal(message.includes('([REDACTED_PATH])'), true, `${sub}: ${message}`);
    assert.equal(/\[REDACTED_PATH\][^\s).]/.test(message), false, `${sub}: ${message}`);
    assert.equal(mock.calls.length, 0);
  }
});

test('P2-1 feed_dedup EACCES in spaced and parenthesized directories scrubs all path tails', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root bypasses chmod permission checks');
    return;
  }
  for (const [index, sub] of ['work dir', 'work (dir)'].entries()) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-mcp-feed-eacces-'));
    const feedDir = path.join(dir, sub);
    const stateDir = path.join(feedDir, 'feed.json.d');
    try {
      const { server, mock } = makeServer(t, { dir });
      fs.mkdirSync(stateDir, { recursive: true });
      fs.chmodSync(stateDir, 0o000);
      const feedPath = path.join(feedDir, 'feed.json');
      const { payload } = await callTool(server, index + 1, 'send_decision_card', {
        request: rawSingleChoice({ request_id: `req_feed_eacces_${index}` }),
        chat_id: `oc_feed_eacces_${index}`,
        feed_dedup: { file_path: feedPath },
      });
      assert.equal(payload.ok, false, JSON.stringify(payload));
      assert.equal(payload.code, 'SEND_FAILED', JSON.stringify(payload));
      const message = String(payload.message ?? '');
      assert.equal(message.includes(dir), false, `${sub}: ${message}`);
      assert.equal(message.includes(sub), false, `${sub}: ${message}`);
      assert.equal(message.includes(feedDir), false, `${sub}: ${message}`);
      assert.equal(message.includes('feed.json'), false, `${sub}: ${message}`);
      assert.equal(message.includes('work'), false, `${sub}: ${message}`);
      assert.equal(message.includes('(dir)'), false, `${sub}: ${message}`);
      assert.equal(message.includes('([REDACTED_PATH])'), true, `${sub}: ${message}`);
      assert.equal(/\[REDACTED_PATH\][^\s).]/.test(message), false, `${sub}: ${message}`);
      assert.equal(mock.calls.length, 0);
    } finally {
      try {
        fs.chmodSync(stateDir, 0o700);
      } catch {
        // best-effort cleanup
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
