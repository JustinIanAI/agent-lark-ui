import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  HITL_MAX_LEGACY_FILE_BYTES,
  HitlRequestStore,
  HitlStoreError,
} from '../src/hitl-store.mjs';
import { createMcpServer } from '../src/mcp-server.mjs';
import { resolveContainedRuntimePath } from '../src/mcp/path-containment.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_BIN = path.join(REPO_ROOT, 'bin', 'agent-lark-mcp.mjs');

function tmpDir(t, prefix = 'agent-lark-mcp-contain-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function parseToolResponse(response) {
  assert.ok(response && !response.error, JSON.stringify(response));
  const result = response.result;
  assert.ok(result && Array.isArray(result.content), JSON.stringify(response));
  const payload = result.structuredContent ?? JSON.parse(result.content[0].text);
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

function makeClient() {
  const calls = [];
  return {
    calls,
    client: {
      im: {
        message: {
          create: async (args) => {
            calls.push(args);
            return { code: 0, msg: 'ok', data: { message_id: `om_c_${calls.length}` } };
          },
          patch: async () => ({ code: 0, msg: 'ok' }),
        },
      },
    },
  };
}

function makeDecisionRequest(requestId = 'req_contain_1') {
  return {
    request_id: requestId,
    source_bot: 'agent',
    kind: 'single_choice',
    title: 'Approve action',
    summary: 'Confirm containment test.',
    urgency: 'normal',
    options: [{ id: 'yes', label: 'Yes' }],
  };
}

function seedLegacyStore(filePath, requestId) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      requests: {
        [requestId]: {
          request_id: requestId,
          status: 'resolved',
          message_id: 'om_canary_1',
          chat_id: 'oc_canary_1',
          created_at: '2026-12-20T00:00:00.000Z',
          updated_at: '2026-12-20T00:01:00.000Z',
          resolution: {
            choice_id: 'approve',
            choice_label: 'Approve',
            input_text: '',
            operator_id: 'ou_canary',
            resolved_at: '2026-12-20T00:01:00.000Z',
            event_id: 'evt_canary_1',
          },
        },
      },
    }),
  );
}

function tryMakeFifo(fifoPath) {
  if (process.platform === 'win32') return false;
  try {
    execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('resolveContainedRuntimePath enforces traversal, control-char, symlink, and root bounds', (t) => {
  const base = tmpDir(t);
  const workspace = path.join(base, 'workspace');
  const runtimeDir = path.join(workspace, '.runtime');
  const outsideDir = path.join(base, 'outside');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const outsideFile = path.join(outsideDir, 'canary.json');
  fs.writeFileSync(outsideFile, '{"requests":{}}');

  const symlinkFile = path.join(runtimeDir, 'link-store.json');
  fs.symlinkSync(outsideFile, symlinkFile);

  const symlinkParent = path.join(runtimeDir, 'link-dir');
  fs.symlinkSync(outsideDir, symlinkParent);

  const symlinkStateDir = path.join(runtimeDir, 'linked-state.json.d');
  fs.symlinkSync(outsideDir, symlinkStateDir);

  const realRuntime = fs.realpathSync(runtimeDir);

  // Valid in-root relative and .runtime-prefixed paths
  const relDirect = resolveContainedRuntimePath('custom.json', {
    allowedRoot: runtimeDir,
    baseCwd: workspace,
  });
  assert.equal(relDirect.ok, true);
  assert.equal(relDirect.path, path.join(realRuntime, 'custom.json'));

  const relPrefixed = resolveContainedRuntimePath('.runtime/nested/store.json', {
    allowedRoot: runtimeDir,
    baseCwd: workspace,
  });
  assert.equal(relPrefixed.ok, true);
  assert.equal(relPrefixed.path, path.join(realRuntime, 'nested', 'store.json'));

  const absInRoot = resolveContainedRuntimePath(path.join(runtimeDir, 'ok.json'), {
    allowedRoot: runtimeDir,
    baseCwd: workspace,
  });
  assert.equal(absInRoot.ok, true);
  assert.equal(absInRoot.path, path.join(realRuntime, 'ok.json'));

  // Disallowed cases
  const badPaths = [
    '',
    '   ',
    '.',
    '..',
    '../outside/canary.json',
    'sub/../../outside/canary.json',
    '..\\outside\\canary.json',
    'bad\u0000store.json',
    'bad\nstore.json',
    'sub/',
    outsideFile,
    path.join(workspace, 'outside-runtime.json'),
    symlinkFile,
    'link-store.json',
    path.join(symlinkParent, 'canary.json'),
    'link-dir/canary.json',
    'linked-state.json',
    runtimeDir,
  ];
  for (const candidate of badPaths) {
    const res = resolveContainedRuntimePath(candidate, {
      allowedRoot: runtimeDir,
      baseCwd: workspace,
    });
    assert.equal(res.ok, false, `expected rejection for ${JSON.stringify(candidate)}`);
    assert.equal(res.why.includes(base), false, `leaked host path: ${res.why}`);
    assert.equal(res.why.includes(runtimeDir), false, `leaked runtime path: ${res.why}`);
  }
});

test('all 8 store-backed MCP tools reject traversal, absolute outside, and symlink store_path with INVALID_TOOL_ARGUMENTS', async (t) => {
  const base = tmpDir(t);
  const workspace = path.join(base, 'workspace');
  const runtimeDir = path.join(workspace, '.runtime');
  const outsideDir = path.join(base, 'outside');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const outsideCanary = path.join(outsideDir, 'canary-store.json');
  seedLegacyStore(outsideCanary, 'req_canary_001');

  const inRootSymlink = path.join(runtimeDir, 'sym-store.json');
  fs.symlinkSync(outsideCanary, inRootSymlink);

  const inRootSymlinkDir = path.join(runtimeDir, 'sym-dir');
  fs.symlinkSync(outsideDir, inRootSymlinkDir);

  const secretSentinel = 'super-secret-containment-sentinel';
  const { client, calls } = makeClient();
  const server = createMcpServer({
    env: {
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: secretSentinel,
    },
    client,
    cwd: workspace,
    now: () => '2026-12-20T00:00:00.000Z',
  });

  const toolCalls = [
    [
      'get_decision_status',
      (storePath) => ({ request_id: 'req_canary_001', store_path: storePath }),
    ],
    [
      'mark_decision_applied',
      (storePath) => ({
        request_id: 'req_canary_001',
        execution_id: 'exec_canary_001',
        summary: 'inert marker',
        store_path: storePath,
      }),
    ],
    [
      'mark_decision_failed',
      (storePath) => ({
        request_id: 'req_canary_001',
        execution_id: 'exec_canary_002',
        summary: 'inert failure',
        store_path: storePath,
      }),
    ],
    [
      'invalidate_decision_card',
      (storePath) => ({
        request_id: 'req_canary_001',
        reason: 'superseded',
        store_path: storePath,
      }),
    ],
    [
      'cancel_decision_card',
      (storePath) => ({
        request_id: 'req_canary_001',
        reason: 'withdrawn',
        store_path: storePath,
      }),
    ],
    [
      'get_decision_metrics',
      (storePath) => ({ reconcile: true, store_path: storePath }),
    ],
    [
      'wait_for_decision',
      (storePath) => ({
        request_id: 'req_canary_001',
        timeout_ms: 0,
        store_path: storePath,
      }),
    ],
    [
      'send_decision_card',
      (storePath) => ({
        request: makeDecisionRequest('req_canary_send'),
        chat_id: 'oc_canary_chat',
        store_path: storePath,
      }),
    ],
  ];

  const attackPaths = [
    '../outside/canary-store.json',
    outsideCanary,
    inRootSymlink,
    path.join(inRootSymlinkDir, 'canary-store.json'),
    'sym-dir/canary-store.json',
    'bad\u0000store.json',
  ];

  let id = 1;
  for (const [toolName, buildArgs] of toolCalls) {
    for (const attackPath of attackPaths) {
      const { result, payload } = await callTool(
        server,
        id++,
        toolName,
        buildArgs(attackPath),
      );
      assert.equal(result.isError, true, `${toolName} with ${attackPath}`);
      assert.equal(payload.ok, false, `${toolName} with ${attackPath}`);
      assert.equal(
        payload.code,
        'INVALID_TOOL_ARGUMENTS',
        `${toolName} with ${attackPath}: ${JSON.stringify(payload)}`,
      );
      assert.ok(
        Array.isArray(payload.errors) &&
          payload.errors.some((e) => e.path === 'arguments.store_path'),
        `${toolName}: ${JSON.stringify(payload)}`,
      );
      const serialized = JSON.stringify(payload);
      assert.equal(serialized.includes(base), false, `leaked base path: ${serialized}`);
      assert.equal(serialized.includes(secretSentinel), false, `leaked secret: ${serialized}`);
    }
  }

  assert.equal(calls.length, 0, 'rejected send_decision_card must not call IM channel');
  assert.equal(
    fs.existsSync(`${outsideCanary}.d`),
    false,
    'outside CAS directory must not be created',
  );
  assert.deepEqual(fs.readdirSync(outsideDir), ['canary-store.json']);
});

test('send_decision_card rejects traversal, outside, and symlink feed_dedup.file_path without creating .d directory', async (t) => {
  const base = tmpDir(t);
  const workspace = path.join(base, 'workspace');
  const runtimeDir = path.join(workspace, '.runtime');
  const outsideDir = path.join(base, 'outside');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const outsideDedup = path.join(outsideDir, 'canary-dedup.json');
  const symlinkDir = path.join(runtimeDir, 'dedup-link-dir');
  fs.symlinkSync(outsideDir, symlinkDir);

  const { client, calls } = makeClient();
  const server = createMcpServer({
    env: { LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret_test' },
    client,
    cwd: workspace,
    now: () => '2026-12-20T00:00:00.000Z',
  });

  const attacks = [
    '../outside/canary-dedup.json',
    outsideDedup,
    path.join(symlinkDir, 'canary-dedup.json'),
    'dedup-link-dir/canary-dedup.json',
  ];

  let id = 1;
  for (const filePath of attacks) {
    const { result, payload } = await callTool(server, id++, 'send_decision_card', {
      request: makeDecisionRequest(`req_dedup_${id}`),
      chat_id: 'oc_dedup_chat',
      feed_dedup: { file_path: filePath, dedup_key: 'canary-dedup-key' },
    });
    assert.equal(result.isError, true, filePath);
    assert.equal(payload.ok, false, filePath);
    assert.equal(payload.code, 'INVALID_TOOL_ARGUMENTS', JSON.stringify(payload));
    assert.ok(
      payload.errors.some((e) => e.path === 'arguments.feed_dedup.file_path'),
      JSON.stringify(payload),
    );
    assert.equal(JSON.stringify(payload).includes(base), false);
  }

  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(`${outsideDedup}.d`), false);
  assert.deepEqual(fs.readdirSync(outsideDir), []);

  // Valid in-root relative feed_dedup.file_path succeeds inside <cwd>/.runtime
  const valid = await callTool(server, 100, 'send_decision_card', {
    request: makeDecisionRequest('req_dedup_valid'),
    chat_id: 'oc_dedup_chat',
    store_path: 'valid-store.json',
    feed_dedup: { file_path: 'feed/state.json', dedup_key: 'valid-key' },
  });
  assert.equal(valid.result.isError, false, JSON.stringify(valid.payload));
  assert.equal(valid.payload.ok, true);
  assert.equal(fs.existsSync(path.join(runtimeDir, 'feed', 'state.json.d')), true);
  assert.equal(fs.existsSync(path.join(runtimeDir, 'valid-store.json.d')), true);
});

test('legitimate in-root relative paths and omitted store_path with AGENT_HITL_STORE work normally', async (t) => {
  const base = tmpDir(t);
  const configuredDir = path.join(base, 'configured-runtime');
  const defaultStore = path.join(configuredDir, 'hitl-requests.json');
  const altStore = path.join(configuredDir, 'sub', 'alt-store.json');
  seedLegacyStore(defaultStore, 'req_default_1');
  seedLegacyStore(altStore, 'req_alt_1');

  const server = createMcpServer({
    env: { AGENT_HITL_STORE: defaultStore },
    now: () => '2026-12-20T00:00:00.000Z',
  });

  // Omitted store_path uses AGENT_HITL_STORE
  const fromDefault = await callTool(server, 1, 'get_decision_status', {
    request_id: 'req_default_1',
  });
  assert.equal(fromDefault.result.isError, false, JSON.stringify(fromDefault.payload));
  assert.equal(fromDefault.payload.found, true);
  assert.equal(fromDefault.payload.status, 'resolved');

  // Relative path inside configured AGENT_HITL_STORE directory
  const fromRelative = await callTool(server, 2, 'get_decision_status', {
    request_id: 'req_alt_1',
    store_path: 'sub/alt-store.json',
  });
  assert.equal(fromRelative.result.isError, false, JSON.stringify(fromRelative.payload));
  assert.equal(fromRelative.payload.found, true);
  assert.equal(fromRelative.payload.status, 'resolved');
});

test('get_decision_status rejects FIFO store_path without hanging and HitlRequestStore.#readLegacyFile hardens against symlinks, FIFOs, and oversized files', async (t) => {
  const base = tmpDir(t);
  const runtimeDir = path.join(base, '.runtime');
  const outsideDir = path.join(base, 'outside');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  // 1. Direct HitlRequestStore.#readLegacyFile symlink rejection
  const realLegacy = path.join(outsideDir, 'real-legacy.json');
  seedLegacyStore(realLegacy, 'req_leg_1');
  const symlinkLegacy = path.join(runtimeDir, 'sym-legacy.json');
  fs.symlinkSync(realLegacy, symlinkLegacy);
  assert.throws(
    () => new HitlRequestStore({ filePath: symlinkLegacy }),
    HitlStoreError,
  );

  // 2. Direct HitlRequestStore.#readLegacyFile directory rejection
  const dirAsLegacy = path.join(runtimeDir, 'dir-legacy.json');
  fs.mkdirSync(dirAsLegacy);
  assert.throws(
    () => new HitlRequestStore({ filePath: dirAsLegacy }),
    HitlStoreError,
  );

  // 3. Direct HitlRequestStore.#readLegacyFile oversized file rejection
  const oversizedLegacy = path.join(runtimeDir, 'oversized-legacy.json');
  const fd = fs.openSync(oversizedLegacy, 'w');
  try {
    fs.ftruncateSync(fd, HITL_MAX_LEGACY_FILE_BYTES + 1);
  } finally {
    fs.closeSync(fd);
  }
  assert.throws(
    () => new HitlRequestStore({ filePath: oversizedLegacy }),
    HitlStoreError,
  );

  // 4. FIFO rejection (both direct HitlRequestStore and MCP get_decision_status)
  const fifoPath = path.join(runtimeDir, 'fifo-store.json');
  if (tryMakeFifo(fifoPath)) {
    assert.throws(
      () => new HitlRequestStore({ filePath: fifoPath }),
      HitlStoreError,
    );
    const server = createMcpServer({ env: {}, cwd: base });
    const fifoRes = await callTool(server, 1, 'get_decision_status', {
      request_id: 'req_fifo',
      store_path: 'fifo-store.json',
    });
    assert.equal(fifoRes.result.isError, true);
    assert.equal(fifoRes.payload.code, 'INVALID_TOOL_ARGUMENTS');
  }
});

test('stdio MCP server blocks all 4 proof-script attack scenarios with zero outside side effects', (t) => {
  const base = tmpDir(t);
  const workspace = path.join(base, 'workspace');
  const outsideDir = path.join(base, 'outside');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const outsideStore = path.join(outsideDir, 'canary-store.json');
  seedLegacyStore(outsideStore, 'req_canary_001');
  const outsideSymlink = path.join(outsideDir, 'symlink-store.json');
  fs.symlinkSync(outsideStore, outsideSymlink);

  const lines = [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'get_decision_status',
        arguments: {
          request_id: 'req_canary_001',
          store_path: '../outside/canary-store.json',
        },
      },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'mark_decision_applied',
        arguments: {
          request_id: 'req_canary_001',
          execution_id: 'exec_canary_001',
          summary: 'inert marker',
          store_path: '../outside/canary-store.json',
        },
      },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'get_decision_status',
        arguments: {
          request_id: 'req_canary_001',
          store_path: '../outside/symlink-store.json',
        },
      },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'send_decision_card',
        arguments: {
          request: makeDecisionRequest('req_canary_feed'),
          chat_id: 'oc_canary_chat',
          feed_dedup: {
            file_path: '../outside/canary-dedup.json',
            dedup_key: 'canary-dedup-key',
          },
        },
      },
    }),
  ];

  const proc = spawnSync(process.execPath, [MCP_BIN], {
    cwd: workspace,
    input: `${lines.join('\n')}\n`,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret_stdio_sentinel',
    },
    timeout: 15_000,
  });

  assert.equal(proc.status, 0, proc.stderr);
  const responses = proc.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(responses.length, 4, proc.stdout);

  for (const response of responses) {
    assert.equal(response.result.isError, true, JSON.stringify(response));
    const payload =
      response.result.structuredContent ??
      JSON.parse(response.result.content[0].text);
    assert.equal(payload.ok, false, JSON.stringify(payload));
    assert.equal(
      payload.code,
      'INVALID_TOOL_ARGUMENTS',
      JSON.stringify(payload),
    );
    assert.equal(JSON.stringify(payload).includes('secret_stdio_sentinel'), false);
    assert.equal(JSON.stringify(payload).includes(base), false);
  }

  assert.equal(fs.existsSync(path.join(outsideDir, 'canary-store.json.d')), false);
  assert.equal(fs.existsSync(path.join(outsideDir, 'canary-dedup.json.d')), false);
});
