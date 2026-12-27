import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ConfigError, PACKAGE_ROOT, defaultHitlStorePath, loadConfig, resolveHitlStorePath } from '../src/config.mjs';
import { DEFAULT_STORE_PATH, sendDecisionRequest } from '../src/decision-send.mjs';
import { main as sendMain } from '../src/decision-send-cli.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { createMcpServer } from '../src/mcp-server.mjs';
import { startBridge } from '../src/bridge.mjs';

function tmpDir(t, prefix = 'agent-lark-w35-store-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(dir, name, content = '') {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function request(overrides = {}) {
  return {
    request_id: 'req_store_1',
    source_bot: 'router',
    kind: 'approval',
    title: 'Store readback test',
    summary: 'Persist and verify.',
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

function makeClient({ createImpl = undefined, patchImpl = undefined } = {}) {
  const calls = { create: [], patch: [] };
  const client = {
    im: {
      message: {
        create: async (args) => {
          calls.create.push(args);
          if (createImpl) return createImpl(args, calls.create.length);
          return { code: 0, data: { message_id: `om_store_${calls.create.length}` } };
        },
        patch: async (args) => {
          calls.patch.push(args);
          if (patchImpl) return patchImpl(args, calls.patch.length);
          return { code: 0 };
        },
      },
    },
  };
  return { client, calls };
}

async function callTool(server, id, name, args) {
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const payload = response.result?.structuredContent ?? JSON.parse(response.result.content[0].text);
  return { response, payload, isError: response.result.isError === true };
}

test('REQ-W35-015: canonical Store resolution precedence, env-file order and no side effects', (t) => {
  const dir = tmpDir(t);
  const cwd = path.join(dir, 'cwd');
  const pkgRoot = path.join(dir, 'pkg');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(pkgRoot, { recursive: true });
  const explicit = path.join(dir, 'explicit.json');

  assert.equal(defaultHitlStorePath(pkgRoot), path.resolve(pkgRoot, '.runtime', 'hitl-requests.json'));
  assert.equal(defaultHitlStorePath(), path.resolve(PACKAGE_ROOT, '.runtime', 'hitl-requests.json'));
  assert.equal(DEFAULT_STORE_PATH, defaultHitlStorePath());

  assert.equal(
    resolveHitlStorePath({
      explicitPath: explicit,
      env: { AGENT_HITL_STORE: 'agent.json', FEISHU_HITL_STORE: 'feishu.json' },
      packageRoot: pkgRoot,
      cwd,
    }),
    path.resolve(cwd, explicit),
  );
  assert.equal(
    resolveHitlStorePath({
      env: { AGENT_HITL_STORE: 'agent.json', FEISHU_HITL_STORE: 'feishu.json' },
      packageRoot: pkgRoot,
      cwd,
    }),
    path.resolve(cwd, 'agent.json'),
  );
  assert.equal(
    resolveHitlStorePath({
      env: { AGENT_HITL_STORE: '   ', FEISHU_HITL_STORE: 'feishu.json' },
      packageRoot: pkgRoot,
      cwd,
    }),
    path.resolve(cwd, 'feishu.json'),
  );
  assert.equal(
    resolveHitlStorePath({
      env: { AGENT_HITL_STORE: ' ', FEISHU_HITL_STORE: '\t' },
      packageRoot: pkgRoot,
      cwd,
    }),
    path.resolve(pkgRoot, '.runtime', 'hitl-requests.json'),
  );
  assert.equal(
    resolveHitlStorePath({
      env: {},
      packageRoot: pkgRoot,
      cwd,
    }),
    path.resolve(pkgRoot, '.runtime', 'hitl-requests.json'),
  );

  // Env file values feed resolution; process env wins; blank process env ignored.
  const envFile = writeFile(dir, 'env/.env', 'AGENT_HITL_STORE=from-file.json\n');
  assert.equal(
    resolveHitlStorePath({ env: {}, envFile, packageRoot: pkgRoot, cwd }),
    path.resolve(cwd, 'from-file.json'),
  );
  assert.equal(
    resolveHitlStorePath({
      env: { AGENT_HITL_STORE: 'from-process.json' },
      envFile,
      packageRoot: pkgRoot,
      cwd,
    }),
    path.resolve(cwd, 'from-process.json'),
  );
  assert.equal(
    resolveHitlStorePath({
      env: { AGENT_HITL_STORE: '   ' },
      envFile,
      packageRoot: pkgRoot,
      cwd,
    }),
    path.resolve(cwd, 'from-file.json'),
  );

  // Env file discovery precedence explicit > AGENT_ENV_FILE > FEISHU_ENV_FILE > ... > cwd > packageRoot.
  const envAgent = writeFile(dir, 'agent/.env', 'AGENT_HITL_STORE=agent-env.json\n');
  const envFeishu = writeFile(dir, 'feishu/.env', 'AGENT_HITL_STORE=feishu-env.json\n');
  assert.equal(
    resolveHitlStorePath({
      env: { AGENT_ENV_FILE: envAgent, FEISHU_ENV_FILE: envFeishu },
      packageRoot: pkgRoot,
      cwd,
    }),
    path.resolve(cwd, 'agent-env.json'),
  );
  assert.equal(
    resolveHitlStorePath({
      env: { FEISHU_ENV_FILE: envFeishu },
      packageRoot: pkgRoot,
      cwd,
    }),
    path.resolve(cwd, 'feishu-env.json'),
  );
  writeFile(cwd, '.env', 'AGENT_HITL_STORE=cwd-env.json\n');
  assert.equal(resolveHitlStorePath({ env: {}, packageRoot: pkgRoot, cwd }), path.resolve(cwd, 'cwd-env.json'));
  writeFile(pkgRoot, '.env', 'AGENT_HITL_STORE=pkg-env.json\n');
  assert.equal(
    resolveHitlStorePath({ env: {}, packageRoot: pkgRoot, cwd: path.join(dir, 'empty-cwd') }),
    path.resolve(path.join(dir, 'empty-cwd'), 'pkg-env.json'),
  );

  // Missing explicit env file fails closed even when explicit store path wins.
  assert.throws(
    () =>
      resolveHitlStorePath({
        explicitPath: explicit,
        envFile: path.join(dir, 'missing.env'),
        existsSync: fs.existsSync,
      }),
    ConfigError,
  );

  // Resolution never creates files or directories.
  const freshRoot = path.join(dir, 'fresh');
  const freshCwd = path.join(dir, 'fresh-cwd');
  const resolved = resolveHitlStorePath({ env: {}, packageRoot: freshRoot, cwd: freshCwd });
  assert.equal(fs.existsSync(freshRoot), false);
  assert.equal(fs.existsSync(freshCwd), false);
  assert.equal(fs.existsSync(resolved), false);
  assert.equal(fs.existsSync(path.dirname(resolved)), false);

  // Config uses the same resolver and keeps loaded hitlStorePath.
  const loaded = loadConfig({
    env: { AGENT_HITL_STORE: 'cfg.json' },
    cwd,
    packageRoot: pkgRoot,
    requireCredentials: false,
    requireWebhook: false,
  });
  assert.equal(loaded.hitlStorePath, path.resolve(cwd, 'cfg.json'));
});

test('REQ-W35-015/016: feed-dedup precedes preflight; happy live send persists then reads back', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const req = request();

  let effects = 0;
  const suppressed = await sendDecisionRequest({
    client: {
      im: {
        message: {
          create: async () => {
            effects += 1;
            return { code: 0, data: { message_id: 'x' } };
          },
        },
      },
    },
    request: req,
    chatId: 'oc_test_chat',
    storePath: '   ',
    feedDedup: {
      decide: () => ({
        action: 'suppress',
        reason: 'cooldown',
        suppressed_count: 1,
        next_allowed_at: '2026-01-01T00:00:00Z',
      }),
    },
  });
  assert.equal(suppressed.ok, true);
  assert.equal(suppressed.warnings[0].code, 'FEED_SUPPRESSED');
  assert.equal(effects, 0);
  assert.equal(fs.existsSync(storePath), false);

  const suppressedMissingEnv = await sendDecisionRequest({
    client: {
      im: {
        message: {
          create: async () => {
            effects += 1;
            return { code: 0, data: { message_id: 'x' } };
          },
        },
      },
    },
    request: req,
    chatId: 'oc_test_chat',
    envFile: path.join(dir, 'nope.env'),
    feedDedup: {
      decide: () => ({
        action: 'coalesce',
        reason: 'burst',
        suppressed_count: 2,
        next_allowed_at: '2026-01-01T00:00:00Z',
      }),
    },
  });
  assert.equal(suppressedMissingEnv.ok, true);
  assert.equal(suppressedMissingEnv.warnings[0].code, 'FEED_COALESCED');
  assert.equal(effects, 0);

  // Blank store path on unsuppressed send fails closed with no send effect.
  const blank = await sendDecisionRequest({
    client: {
      im: {
        message: {
          create: async () => {
            effects += 1;
            return { code: 0, data: { message_id: 'x' } };
          },
        },
      },
    },
    request: req,
    chatId: 'oc_test_chat',
    storePath: '   ',
  });
  assert.equal(blank.ok, false);
  assert.equal(blank.error.code, 'STORE_PATH_UNRESOLVED');
  assert.equal(effects, 0);

  const unresolvedEnvFile = await sendDecisionRequest({
    client: {
      im: {
        message: {
          create: async () => {
            effects += 1;
            return { code: 0, data: { message_id: 'x' } };
          },
        },
      },
    },
    request: request({ request_id: 'req_store_2' }),
    chatId: 'oc_test_chat',
    envFile: path.join(dir, 'missing.env'),
  });
  assert.equal(unresolvedEnvFile.ok, false);
  assert.equal(unresolvedEnvFile.error.code, 'STORE_PATH_UNRESOLVED');
  assert.equal(effects, 0);

  // Happy path: real Store, fresh readback, success envelope.
  const { client, calls } = makeClient();
  const auditEvents = [];
  const ok = await sendDecisionRequest({
    client,
    request: req,
    chatId: 'oc_test_chat',
    storePath,
    auditStore: { record: (event) => auditEvents.push(event) },
    now: () => '2026-12-15T14:00:00.000Z',
  });
  assert.deepEqual(ok, {
    ok: true,
    request_id: 'req_store_1',
    message_id: 'om_store_1',
    card_schema: '2.0',
  });
  assert.equal(calls.create.length, 1);
  assert.equal(calls.patch.length, 0);
  const stored = new HitlRequestStore({ filePath: storePath }).get('req_store_1');
  assert.equal(stored.status, 'pending');
  assert.equal(stored.message_id, 'om_store_1');
  assert.equal(stored.chat_id, 'oc_test_chat');
  assert.ok(auditEvents.some((e) => e.event === 'decision_sent'));

  // Default resolution (no explicit storePath) uses AGENT_HITL_STORE via cwd.
  const envStore = path.join(dir, 'env-store.json');
  const envResult = await sendDecisionRequest({
    client: makeClient().client,
    request: request({ request_id: 'req_store_env' }),
    chatId: 'oc_test_chat',
    env: { AGENT_HITL_STORE: envStore },
  });
  assert.equal(envResult.ok, true, JSON.stringify(envResult));
  assert.equal(new HitlRequestStore({ filePath: envStore }).get('req_store_env').status, 'pending');
});

test('REQ-W35-016/017: persist failure and every readback mismatch fail closed as orphan', async (t) => {
  const dir = tmpDir(t);
  const req = request();
  const base = {
    client: makeClient().client,
    request: req,
    chatId: 'oc_test_chat',
    now: () => '2026-12-15T14:00:00.000Z',
  };

  // Persist throws; orphan patch succeeds; still ok:false; no audit decision_sent.
  const persistAudit = [];
  const { client: persistClient, calls: persistCalls } = makeClient();
  const persistResult = await sendDecisionRequest({
    ...base,
    client: persistClient,
    storePath: path.join(dir, 'unused.json'),
    auditStore: { record: (event) => persistAudit.push(event) },
    storeFactory: () => ({
      registerAndSupersede() {
        throw new Error('disk full');
      },
    }),
  });
  assert.equal(persistResult.ok, false);
  assert.equal(persistResult.request_id, 'req_store_1');
  assert.equal(persistResult.message_id, 'om_store_1');
  assert.equal(persistResult.chat_id, 'oc_test_chat');
  assert.equal(persistResult.persisted, false);
  assert.equal(persistResult.delivery, 'orphan');
  assert.equal(persistResult.orphan_card_patched, true);
  assert.equal(persistResult.error.code, 'STORE_PERSIST_FAILED');
  assert.equal(persistResult.error.message, 'disk full');
  assert.equal(persistResult.orphan_patch_error, undefined);
  assert.equal(
    persistAudit.some((e) => e.event === 'decision_sent'),
    false,
  );
  assert.equal(persistCalls.create.length, 1);
  assert.equal(persistCalls.patch.length, 1);
  assert.match(persistCalls.patch[0].data.content, /决策状态写入校验失败/);

  // Persist throws and orphan patch fails -> sanitized error reported, ok:false.
  const secret = 'super-secret-orphan-token';
  const { client: patchFailClient } = makeClient({
    patchImpl: () => {
      throw new Error(`patch boom ${secret}\n    at stack`);
    },
  });
  const patchFailResult = await sendDecisionRequest({
    ...base,
    client: patchFailClient,
    request: request({ request_id: 'req_store_patch_fail' }),
    storePath: path.join(dir, 'unused2.json'),
    secrets: [secret],
    storeFactory: () => ({
      registerAndSupersede() {
        throw new Error(`persist ${secret}`);
      },
    }),
  });
  assert.equal(patchFailResult.ok, false);
  assert.equal(patchFailResult.orphan_card_patched, false);
  assert.equal(typeof patchFailResult.orphan_patch_error, 'string');
  assert.equal(patchFailResult.orphan_patch_error.includes(secret), false);
  assert.equal(patchFailResult.error.message.includes(secret), false);

  const goodRecord = {
    request_id: 'req_store_1',
    request: { request_id: 'req_store_1' },
    status: 'pending',
    message_id: 'om_store_1',
    chat_id: 'oc_test_chat',
  };
  const cases = [
    {
      reason: 'read_error',
      store: {
        registerAndSupersede: () => ({ superseded: [] }),
        getStatus: () => {
          throw new Error('read exploded');
        },
        get: () => goodRecord,
      },
    },
    {
      reason: 'missing_record',
      store: {
        registerAndSupersede: () => ({ superseded: [] }),
        getStatus: () => ({ found: false }),
        get: () => null,
      },
    },
    {
      reason: 'status_mismatch',
      store: {
        registerAndSupersede: () => ({ superseded: [] }),
        getStatus: () => ({ ...goodRecord, found: true, status: 'resolved' }),
        get: () => goodRecord,
      },
    },
    {
      reason: 'message_id_mismatch',
      store: {
        registerAndSupersede: () => ({ superseded: [] }),
        getStatus: () => ({ ...goodRecord, found: true, message_id: 'om_wrong' }),
        get: () => ({ ...goodRecord, message_id: 'om_wrong' }),
      },
    },
    {
      reason: 'chat_id_mismatch',
      store: {
        registerAndSupersede: () => ({ superseded: [] }),
        getStatus: () => ({ ...goodRecord, found: true, chat_id: 'oc_other_chat' }),
        get: () => ({ ...goodRecord, chat_id: 'oc_other_chat' }),
      },
    },
    {
      reason: 'request_id_mismatch',
      store: {
        registerAndSupersede: () => ({ superseded: [] }),
        getStatus: () => ({ ...goodRecord, found: true }),
        get: () => ({ ...goodRecord, request: { request_id: 'req_other' } }),
      },
    },
  ];
  for (const entry of cases) {
    const audit = [];
    const { client, calls } = makeClient();
    const result = await sendDecisionRequest({
      ...base,
      client,
      storePath: path.join(dir, 'unused-readback.json'),
      storeFactory: () => entry.store,
      readbackStore: entry.store,
      auditStore: { record: (event) => audit.push(event) },
    });
    assert.equal(result.ok, false, entry.reason);
    assert.equal(result.persisted, false, entry.reason);
    assert.equal(result.delivery, 'orphan', entry.reason);
    assert.equal(result.error.code, 'STORE_READBACK_FAILED', entry.reason);
    assert.equal(result.error.reason, entry.reason);
    assert.equal(result.orphan_card_patched, true, entry.reason);
    assert.equal(result.message_id, 'om_store_1');
    assert.equal(result.chat_id, 'oc_test_chat');
    assert.equal(
      audit.some((e) => e.event === 'decision_sent'),
      false,
    );
    assert.equal(calls.create.length, 1);
    assert.equal(calls.patch.length, 1, `${entry.reason}: only orphan patch, no superseded patch`);
  }
});

test('REQ-W35-017: CLI exits 1 with JSON/stderr orphan reporting and never prints Sent', async (t) => {
  const dir = tmpDir(t);
  const inputFile = path.join(dir, 'request.json');
  fs.writeFileSync(inputFile, JSON.stringify(request({ request_id: 'req_cli_orphan' })), 'utf8');

  for (const json of [true, false]) {
    const { client, calls } = makeClient();
    const io = captureIo();
    const code = await sendMain(
      [
        '--request',
        inputFile,
        '--chat-id',
        'oc_test_chat',
        '--store',
        '/dev/null/agent-lark-store.json',
        ...(json ? ['--json'] : []),
      ],
      {
        env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
        client,
        stdout: io.stdout,
        stderr: io.stderr,
        now: () => new Date('2026-12-15T14:00:00.000Z'),
      },
    );
    assert.equal(code, 1);
    assert.equal(calls.create.length, 1);
    assert.equal(calls.patch.length, 1);
    assert.equal(io.out.includes('Sent '), false);
    assert.equal(io.err.includes('Sent '), false);
    assert.match(io.err, /orphan/);
    if (json) {
      const payload = JSON.parse(io.out);
      assert.equal(payload.ok, false);
      assert.equal(payload.code ?? payload.error?.code, 'STORE_PERSIST_FAILED');
      assert.equal(payload.persisted, false);
      assert.equal(payload.delivery, 'orphan');
      assert.equal(payload.orphan_card_patched, true);
      assert.equal(payload.message_id, 'om_store_1');
      assert.equal(payload.chat_id, 'oc_test_chat');
    } else {
      assert.equal(io.out.includes('req_cli_orphan'), false);
    }
  }
});

test('REQ-W35-015/017: MCP descriptions, live readback success and orphan failure mapping', async (t) => {
  const dir = tmpDir(t);
  const server = createMcpServer({ env: {} });
  const listed = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  for (const tool of listed.result.tools) {
    const storeProp = tool.inputSchema.properties?.store_path;
    if (!storeProp) continue;
    assert.match(storeProp.description, /AGENT_HITL_STORE/);
    assert.match(storeProp.description, /FEISHU_HITL_STORE/);
    assert.match(storeProp.description, /\.runtime\/hitl-requests\.json/);
  }

  const req = request({ request_id: 'req_mcp_store_1' });
  const storePath = path.join(dir, '.runtime', 'mcp-store.json');
  const { client, calls } = makeClient();
  const liveServer = createMcpServer({
    env: { LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret_test' },
    client,
    cwd: dir,
  });
  const live = await callTool(liveServer, 2, 'send_decision_card', {
    request: req,
    chat_id: 'oc_test_chat',
    store_path: storePath,
  });
  assert.equal(live.isError, false, JSON.stringify(live.payload));
  assert.equal(live.payload.ok, true);
  assert.equal(calls.create.length, 1);
  assert.equal(new HitlRequestStore({ filePath: storePath }).get('req_mcp_store_1').status, 'pending');

  // Programmatic storePath is used when no explicit store_path arg.
  const secondStore = path.join(dir, 'mcp-second.json');
  const { client: client2 } = makeClient();
  const secondServer = createMcpServer({
    env: { LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret_test' },
    client: client2,
    storePath: secondStore,
  });
  const second = await callTool(secondServer, 3, 'send_decision_card', {
    request: request({ request_id: 'req_mcp_store_2' }),
    chat_id: 'oc_test_chat',
  });
  assert.equal(second.payload.ok, true, JSON.stringify(second.payload));
  assert.equal(new HitlRequestStore({ filePath: secondStore }).get('req_mcp_store_2').status, 'pending');

  // Orphan failure mapping maps persisted/delivery/message/chat/orphan fields and nested error.
  const { client: orphanClient, calls: orphanCalls } = makeClient();
  const orphanServer = createMcpServer({
    env: { LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret_test' },
    client: orphanClient,
    storePath: '/dev/null/agent-lark-mcp-store.json',
  });
  const orphan = await callTool(orphanServer, 4, 'send_decision_card', {
    request: request({ request_id: 'req_mcp_orphan' }),
    chat_id: 'oc_test_chat',
  });
  assert.equal(orphan.isError, true);
  assert.equal(orphan.payload.ok, false);
  assert.equal(orphan.payload.code, 'STORE_PERSIST_FAILED');
  assert.equal(typeof orphan.payload.message, 'string');
  assert.equal(orphan.payload.persisted, false);
  assert.equal(orphan.payload.delivery, 'orphan');
  assert.equal(orphan.payload.message_id, 'om_store_1');
  assert.equal(orphan.payload.chat_id, 'oc_test_chat');
  assert.equal(orphan.payload.orphan_card_patched, true);
  assert.equal(orphan.payload.error?.code, 'STORE_PERSIST_FAILED');
  assert.equal(orphan.payload.error?.message, orphan.payload.message);
  assert.equal(orphanCalls.create.length, 1);
  assert.equal(orphanCalls.patch.length, 1);

  // Orphan readback failure preserves delivery: 'orphan' and nested error.reason alongside top-level code/message.
  const readbackChannel = {
    id: 'feishu',
    capabilities: {
      channel: 'feishu',
      display_name: 'Feishu/Lark',
      interface_version: '1.1',
      card_schema: '2.0',
      protocols: ['agent_hitl_v1'],
      features: {
        send_card: true,
        patch_card: true,
        reply: true,
        reactions: true,
        decision_cards: true,
        images: true,
        tables: true,
        forms: true,
      },
    },
    validateChatId(value) {
      return typeof value === 'string' && /^oc_[A-Za-z0-9_-]{3,}$/.test(value);
    },
    validateApproverId(value) {
      return typeof value === 'string' && /^ou_[A-Za-z0-9_-]{6,64}$/.test(value);
    },
    async sendDecisionCard({ request: outbound, chatId }) {
      return {
        ok: false,
        request_id: outbound.request_id,
        message_id: 'om_orphan_rb_1',
        chat_id: chatId,
        persisted: false,
        delivery: 'orphan',
        orphan_card_patched: true,
        error: {
          code: 'STORE_READBACK_FAILED',
          message: 'Store readback verification failed (missing_record).',
          reason: 'missing_record',
        },
      };
    },
  };
  const readbackRegistry = {
    has: (id) => id === 'feishu',
    get: (id) => (id === 'feishu' ? readbackChannel : undefined),
    list: () => ['feishu'],
  };
  const readbackServer = createMcpServer({
    env: {},
    channelRegistry: readbackRegistry,
    cwd: dir,
  });
  const readbackOrphan = await callTool(readbackServer, 5, 'send_decision_card', {
    request: request({ request_id: 'req_mcp_orphan_rb' }),
    chat_id: 'oc_test_chat',
  });
  assert.equal(readbackOrphan.isError, true);
  assert.equal(readbackOrphan.payload.ok, false);
  assert.equal(readbackOrphan.payload.code, 'STORE_READBACK_FAILED');
  assert.equal(readbackOrphan.payload.message, 'Store readback verification failed (missing_record).');
  assert.equal(readbackOrphan.payload.persisted, false);
  assert.equal(readbackOrphan.payload.delivery, 'orphan');
  assert.equal(readbackOrphan.payload.message_id, 'om_orphan_rb_1');
  assert.equal(readbackOrphan.payload.chat_id, 'oc_test_chat');
  assert.equal(readbackOrphan.payload.orphan_card_patched, true);
  assert.deepEqual(readbackOrphan.payload.error, {
    code: 'STORE_READBACK_FAILED',
    message: 'Store readback verification failed (missing_record).',
    reason: 'missing_record',
  });
});

test('REQ-W35-015: bridge uses canonical resolver when config lacks hitlStorePath', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'bridge-env-store.json');
  class FakeClient {
    constructor(options) {
      this.options = options;
      this.im = { messageReaction: { create: async () => ({ code: 0 }) } };
    }
  }
  class FakeEventDispatcher {
    register(handlers) {
      this.handlers = handlers;
      return this;
    }
  }
  class FakeWSClient {
    async start() {
      this.started = true;
    }
    close() {
      this.closed = true;
    }
  }
  const sdk = {
    Client: FakeClient,
    EventDispatcher: FakeEventDispatcher,
    WSClient: FakeWSClient,
    Domain: { Feishu: 0 },
    LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 },
  };
  const noop = () => {};
  const logger = { debug: noop, info: noop, warn: noop, error: noop };
  const config = {
    appId: 'cli_test',
    appSecret: 'secret_test',
    webhookUrl: null,
    webhookDisplay: '(none)',
    webhookFormat: 'generic',
    webhookTimeoutMs: 15_000,
    allowedOpenIds: ['ou_user'],
    allowedChatIds: [],
    groupRequireMention: true,
    ackEmoji: '',
    logLevel: 'info',
    targetLabel: 'Agent',
    localHitl: true,
    inboundInboxDir: null,
    outboxPath: null,
    auditPath: null,
  };
  const bridge = await startBridge({
    config,
    logger,
    sdk,
    env: { AGENT_HITL_STORE: storePath },
    cwd: dir,
    packageRoot: dir,
  });
  assert.equal(bridge.hitlStore.filePath, storePath);
  assert.equal(fs.existsSync(path.dirname(storePath)), true);
  assert.equal(fs.existsSync(storePath), false);
});

test('REQ-W35-016 regression: real HitlRequestStore performs one fresh disk read for post-write readback', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'single-readback.json');
  const { client } = makeClient();
  let getCalls = 0;
  let getStatusCalls = 0;
  let factoryCalls = 0;

  const result = await sendDecisionRequest({
    client,
    request: request({ request_id: 'req_single_rb' }),
    chatId: 'oc_test_chat',
    storePath,
    now: () => '2026-12-15T14:00:00.000Z',
    storeFactory: ({ filePath, now }) => {
      factoryCalls += 1;
      const real = new HitlRequestStore({ filePath, now });
      const origGet = real.get.bind(real);
      const origGetStatus = real.getStatus.bind(real);
      real.get = (id) => {
        getCalls += 1;
        return origGet(id);
      };
      real.getStatus = (id) => {
        getStatusCalls += 1;
        return origGetStatus(id);
      };
      return real;
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.request_id, 'req_single_rb');
  assert.equal(factoryCalls, 1, 'must reuse store instance without constructing a second cold store');
  assert.equal(getCalls, 1, 'must perform exactly one fresh disk get() readback');
  assert.equal(getStatusCalls, 0, 'must not perform a redundant getStatus() disk read');
});

test('decision readback accepts concurrent pending -> processing -> resolved and still patches superseded card', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'concurrent-resolved.json');
  const now = () => '2026-12-15T14:00:00.000Z';

  // Seed an older pending decision for the same subject_id.
  const seedStore = new HitlRequestStore({ filePath: storePath, now });
  const v1 = request({
    request_id: 'req-deploy-v1',
    subject_id: 'subj-deploy',
    subject_revision: 'rev-1',
  });
  const regV1 = seedStore.registerAndSupersede(
    v1,
    { message_id: 'om_msg_v1', chat_id: 'oc_test_chat', created_at: now() },
    { now: now(), reason: '对象版本已更新' },
  );
  assert.equal(regV1.ok, true);

  const audit = [];
  const { client, calls } = makeClient({
    createImpl: () => ({ code: 0, data: { message_id: 'om_msg_v2' } }),
  });

  const v2 = request({
    request_id: 'req-deploy-v2',
    subject_id: 'subj-deploy',
    subject_revision: 'rev-2',
  });

  const result = await sendDecisionRequest({
    client,
    request: v2,
    chatId: 'oc_test_chat',
    storePath,
    now,
    auditStore: { record: (event) => audit.push(event) },
    storeFactory: ({ filePath, now: clock }) => {
      const real = new HitlRequestStore({ filePath, now: clock });
      const origRegister = real.registerAndSupersede.bind(real);
      real.registerAndSupersede = (reqArg, metaArg, optsArg) => {
        const res = origRegister(reqArg, metaArg, optsArg);
        // Simulate fast operator click committing processing -> resolved before readback runs.
        const workerStore = new HitlRequestStore({ filePath, now: clock });
        const proc = workerStore.beginProcessing(
          'req-deploy-v2',
          {
            operator_id: 'ou_operator_1',
            choice_id: 'approve',
          },
          '2026-12-15T14:00:01.000Z',
        );
        assert.equal(proc.ok, true);
        const resolved = workerStore.commitResolved(
          'req-deploy-v2',
          {
            operator_id: 'ou_operator_1',
            choice_id: 'approve',
            choice_label: 'Approve',
          },
          {
            lease_id: proc.record?.processing?.lease_id,
            now: '2026-12-15T14:00:02.000Z',
          },
        );
        assert.equal(resolved.ok, true);
        return res;
      };
      return real;
    },
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.request_id, 'req-deploy-v2');
  assert.equal(result.message_id, 'om_msg_v2');
  assert.deepEqual(result.superseded_request_ids, ['req-deploy-v1']);
  assert.deepEqual(result.superseded_patch_errors, []);
  assert.equal(
    audit.some((e) => e.event === 'decision_sent' && e.request_id === 'req-deploy-v2'),
    true,
  );
  // Only the superseded v1 card is patched; live resolved v2 card must stay intact.
  assert.equal(calls.patch.length, 1);
  assert.equal(calls.patch[0].path.message_id, 'om_msg_v1');
  assert.doesNotMatch(calls.patch[0].data.content, /决策状态写入校验失败/);
});

test('decision readback handles concurrent pending -> invalidated with superseded_by without readback error', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'concurrent-invalidated.json');
  const now = () => '2026-12-15T14:00:00.000Z';

  const seedStore = new HitlRequestStore({ filePath: storePath, now });
  const v1 = request({
    request_id: 'req-deploy-v1',
    subject_id: 'subj-deploy',
    subject_revision: 'rev-1',
  });
  assert.equal(
    seedStore.registerAndSupersede(
      v1,
      { message_id: 'om_msg_v1', chat_id: 'oc_test_chat', created_at: now() },
      { now: now(), reason: '对象版本已更新' },
    ).ok,
    true,
  );

  const { client, calls } = makeClient({
    createImpl: () => ({ code: 0, data: { message_id: 'om_msg_v2' } }),
  });

  const v2 = request({
    request_id: 'req-deploy-v2',
    subject_id: 'subj-deploy',
    subject_revision: 'rev-2',
  });

  const result = await sendDecisionRequest({
    client,
    request: v2,
    chatId: 'oc_test_chat',
    storePath,
    now,
    storeFactory: ({ filePath, now: clock }) => {
      const real = new HitlRequestStore({ filePath, now: clock });
      const origRegister = real.registerAndSupersede.bind(real);
      real.registerAndSupersede = (reqArg, metaArg, optsArg) => {
        const res = origRegister(reqArg, metaArg, optsArg);
        // Simulate a newer v3 registration superseding v2 before v2 readback finishes.
        const concurrentStore = new HitlRequestStore({ filePath, now: clock });
        const v3 = request({
          request_id: 'req-deploy-v3',
          subject_id: 'subj-deploy',
          subject_revision: 'rev-3',
        });
        const regV3 = concurrentStore.registerAndSupersede(
          v3,
          { message_id: 'om_msg_v3', chat_id: 'oc_test_chat', created_at: '2026-12-15T14:00:01.000Z' },
          { now: '2026-12-15T14:00:01.000Z', reason: '新版本已发布' },
        );
        assert.equal(regV3.ok, true);
        return res;
      };
      return real;
    },
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.request_id, 'req-deploy-v2');
  assert.equal(result.message_id, 'om_msg_v2');
  assert.deepEqual(result.superseded_request_ids, ['req-deploy-v1']);
  assert.deepEqual(result.superseded_patch_errors, []);

  // Both v1 (older superseded card) and v2 (concurrently superseded card) receive supersession patches,
  // never a readback error card.
  const patchByMessage = new Map(calls.patch.map((p) => [p.path.message_id, p.data.content]));
  assert.equal(patchByMessage.has('om_msg_v1'), true);
  assert.equal(patchByMessage.has('om_msg_v2'), true);
  assert.doesNotMatch(patchByMessage.get('om_msg_v2'), /决策状态写入校验失败/);
  assert.match(patchByMessage.get('om_msg_v2'), /新版本已发布/);
  assert.match(patchByMessage.get('om_msg_v2'), /req-deploy-v3/);
});

test('decision readback accepts all valid lifecycle statuses and fails closed on ok:false or unknown status', async (t) => {
  const dir = tmpDir(t);
  const req = request();
  const base = {
    request: req,
    chatId: 'oc_test_chat',
    now: () => '2026-12-15T14:00:00.000Z',
  };

  const validStatuses = [
    'pending',
    'processing',
    'resolved',
    'applied',
    'failed',
    'invalidated',
    'cancelled',
    'expired',
  ];
  for (const status of validStatuses) {
    const record = {
      request_id: 'req_store_1',
      request: { request_id: 'req_store_1' },
      status,
      message_id: 'om_store_1',
      chat_id: 'oc_test_chat',
    };
    const store = {
      registerAndSupersede: () => ({ ok: true, superseded: [] }),
      getStatus: () => ({ ...record, found: true }),
      get: () => record,
    };
    const { client, calls } = makeClient();
    const res = await sendDecisionRequest({
      ...base,
      client,
      storePath: path.join(dir, `valid-${status}.json`),
      storeFactory: () => store,
      readbackStore: store,
    });
    assert.equal(res.ok, true, `status=${status}: ${JSON.stringify(res)}`);
    assert.equal(calls.patch.length, 0, `status=${status} without superseded_by should not patch card`);
  }

  // registerAndSupersede returning { ok: false, reason: 'conflict' } without throwing fails closed.
  {
    const { client, calls } = makeClient();
    const res = await sendDecisionRequest({
      ...base,
      client,
      storePath: path.join(dir, 'persist-ok-false.json'),
      storeFactory: () => ({
        registerAndSupersede: () => ({ ok: false, reason: 'conflict', superseded: [] }),
      }),
    });
    assert.equal(res.ok, false);
    assert.equal(res.persisted, false);
    assert.equal(res.delivery, 'orphan');
    assert.equal(res.orphan_card_patched, true);
    assert.equal(res.error.code, 'STORE_PERSIST_FAILED');
    assert.equal(res.error.reason, 'conflict');
    assert.equal(calls.patch.length, 1);
    assert.match(calls.patch[0].data.content, /决策状态写入校验失败/);
  }

  // Unknown lifecycle status fails closed with STORE_READBACK_FAILED (status_mismatch).
  for (const badCase of [
    {
      label: 'unknown_in_both',
      getStatusStatus: 'corrupted',
      getStatus: 'corrupted',
    },
    {
      label: 'unknown_in_record',
      getStatusStatus: 'pending',
      getStatus: 'corrupted',
    },
  ]) {
    const baseRecord = {
      request_id: 'req_store_1',
      request: { request_id: 'req_store_1' },
      message_id: 'om_store_1',
      chat_id: 'oc_test_chat',
    };
    const store = {
      registerAndSupersede: () => ({ ok: true, superseded: [] }),
      getStatus: () => ({ ...baseRecord, found: true, status: badCase.getStatusStatus }),
      get: () => ({ ...baseRecord, status: badCase.getStatus }),
    };
    const { client, calls } = makeClient();
    const res = await sendDecisionRequest({
      ...base,
      client,
      storePath: path.join(dir, `bad-${badCase.label}.json`),
      storeFactory: () => store,
      readbackStore: store,
    });
    assert.equal(res.ok, false, badCase.label);
    assert.equal(res.persisted, false, badCase.label);
    assert.equal(res.delivery, 'orphan', badCase.label);
    assert.equal(res.error.code, 'STORE_READBACK_FAILED', badCase.label);
    assert.equal(res.error.reason, 'status_mismatch', badCase.label);
    assert.equal(res.orphan_card_patched, true, badCase.label);
    assert.equal(calls.patch.length, 1, badCase.label);
    assert.match(calls.patch[0].data.content, /决策状态写入校验失败/);
  }
});
