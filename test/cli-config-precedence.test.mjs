import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ConfigError,
  describeConfig,
  isValidChatId,
  loadConfig,
  resolveConfigValues,
  resolveDefaultChatId,
  resolveEnvFilePath,
  resolveHitlStorePath,
} from '../src/config.mjs';
import { main as sendMain, parseDecisionSendArgs } from '../src/decision-send-cli.mjs';
import { main as replyMain, parseReplyArgs } from '../src/reply-cli.mjs';
import { main as tableMain, parseTableSendArgs } from '../src/table-send-cli.mjs';
import { main as imageMain, parseImageSendArgs } from '../src/image-send-cli.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';
import { createOutboxStore } from '../src/outbox-store.mjs';
import { runBridgeCli } from '../src/bridge-cli.mjs';
import { handleMcpCli } from '../src/mcp-cli.mjs';
import { MCP_TOOLS, createMcpServer } from '../src/mcp-server.mjs';

// Keep parallel timing-sensitive existing suites ahead of this file's CPU work.
try {
  os.setPriority(0, 19);
} catch {
  // Best-effort on platforms without process priority support.
}

function tmpDir(t, prefix = 'agent-lark-cli-precedence-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(dir, name, contents) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, 'utf8');
  return file;
}

function makeStream() {
  let out = '';
  return {
    write(chunk) {
      out += String(chunk);
    },
    get text() {
      return out;
    },
  };
}

function baseCreds(id = 'cli_test_app', secret = 'secret-sentinel-value') {
  return `LARK_APP_ID=${id}\nLARK_APP_SECRET=${secret}\n`;
}

// ── S1-T2: unified env-file discovery ──────────────────────────────────────

test('resolveEnvFilePath follows the unified precedence order', (t) => {
  const dir = tmpDir(t);
  const cwd = path.join(dir, 'cwd');
  const pkgRoot = path.join(dir, 'pkg');
  const explicit = writeFile(dir, 'explicit/.env', 'X=explicit\n');
  const agent = writeFile(dir, 'agent/.env', 'X=agent\n');
  const feishu = writeFile(dir, 'feishu/.env', 'X=feishu\n');
  const legacy = writeFile(dir, 'legacy/.env', 'X=legacy\n');
  const cwdEnv = writeFile(cwd, '.env', 'X=cwd\n');
  const pkgEnv = writeFile(pkgRoot, '.env', 'X=pkg\n');

  const all = {
    AGENT_ENV_FILE: agent,
    FEISHU_ENV_FILE: feishu,
    FEISHU_BRIDGE_ENV_FILE: legacy,
  };

  assert.equal(resolveEnvFilePath({ explicitPath: explicit, env: all, cwd, packageRoot: pkgRoot }), explicit);
  assert.equal(resolveEnvFilePath({ env: all, cwd, packageRoot: pkgRoot }), agent);
  assert.equal(
    resolveEnvFilePath({
      env: { FEISHU_ENV_FILE: feishu, FEISHU_BRIDGE_ENV_FILE: legacy },
      cwd,
      packageRoot: pkgRoot,
    }),
    feishu,
  );
  assert.equal(resolveEnvFilePath({ env: { FEISHU_BRIDGE_ENV_FILE: legacy }, cwd, packageRoot: pkgRoot }), legacy);
  assert.equal(resolveEnvFilePath({ env: {}, cwd, packageRoot: pkgRoot }), cwdEnv);

  fs.rmSync(cwdEnv);
  assert.equal(resolveEnvFilePath({ env: {}, cwd, packageRoot: pkgRoot }), pkgEnv);

  fs.rmSync(pkgEnv);
  assert.equal(resolveEnvFilePath({ env: {}, cwd, packageRoot: pkgRoot }), null);

  // Legacy variable alone still resolves.
  assert.equal(resolveEnvFilePath({ env: { FEISHU_BRIDGE_ENV_FILE: legacy }, cwd, packageRoot: pkgRoot }), legacy);
});

test('resolveEnvFilePath skips missing or blank env-var candidates', (t) => {
  const dir = tmpDir(t);
  const cwd = path.join(dir, 'cwd');
  const pkgRoot = path.join(dir, 'pkg');
  const cwdEnv = writeFile(cwd, '.env', 'X=cwd\n');

  assert.equal(
    resolveEnvFilePath({
      env: {
        AGENT_ENV_FILE: path.join(dir, 'missing-agent.env'),
        FEISHU_ENV_FILE: '   ',
        FEISHU_BRIDGE_ENV_FILE: path.join(dir, 'missing-legacy.env'),
      },
      cwd,
      packageRoot: pkgRoot,
    }),
    cwdEnv,
  );

  assert.throws(
    () =>
      resolveEnvFilePath({
        explicitPath: path.join(dir, 'missing-explicit.env'),
        env: { AGENT_ENV_FILE: cwdEnv },
        cwd,
        packageRoot: pkgRoot,
      }),
    /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError && /not found/.test(error.message)),
  );
});

test('loadConfig reads cwd .env, lets process env win, and ignores unrelated files', (t) => {
  const dir = tmpDir(t);
  const cwd = path.join(dir, 'cwd');
  const pkgRoot = path.join(dir, 'pkg');
  fs.mkdirSync(pkgRoot, { recursive: true });
  const cwdEnv = writeFile(
    cwd,
    '.env',
    `${baseCreds('cli_from_cwd')}AGENT_WEBHOOK_URL=https://agent.example.com/hook/token\n`,
  );
  writeFile(dir, 'other.env', `${baseCreds('cli_unrelated')}AGENT_WEBHOOK_URL=https://agent.example.com/hook/other\n`);

  const config = loadConfig({ env: {}, cwd, packageRoot: pkgRoot });
  assert.equal(config.envFile, cwdEnv);
  assert.equal(config.appId, 'cli_from_cwd');

  const overridden = loadConfig({
    env: { LARK_APP_ID: 'cli_override', LARK_APP_SECRET: '   ' },
    cwd,
    packageRoot: pkgRoot,
  });
  assert.equal(overridden.appId, 'cli_override');
  assert.equal(overridden.appSecret, 'secret-sentinel-value');

  const emptyDir = path.join(dir, 'empty');
  fs.mkdirSync(emptyDir, { recursive: true });
  assert.throws(
    () => loadConfig({ env: {}, cwd: emptyDir, packageRoot: pkgRoot }),
    /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError && /LARK_APP_ID/.test(error.message)),
  );
});

// ── S1-T2: bridge `--env-file` ─────────────────────────────────────────────

function bridgeHarness(overrides = {}) {
  const stdout = makeStream();
  const stderr = makeStream();
  const events = [];
  const signalTarget = {
    handlers: {},
    on(name, fn) {
      this.handlers[name] = fn;
    },
  };
  const calls = { loadConfig: [], createLogger: [], startBridge: [], loadSdk: 0, exit: [], timers: [] };
  const logger = {
    info: (message, meta) => events.push({ level: 'info', message, meta }),
    warn: (message, meta) => events.push({ level: 'warn', message, meta }),
    error: (message, meta) => events.push({ level: 'error', message, meta }),
  };
  const closed = { count: 0 };
  const io = {
    stdout,
    stderr,
    env: { TEST_ENV: '1' },
    cwd: '/tmp/fake-bridge-cwd',
    signalTarget,
    exit: (code) => calls.exit.push(code),
    setTimeout: (fn, ms) => {
      calls.timers.push(ms);
      if (ms === 100) fn();
      return { unref() {} };
    },
    loadConfig: (options) => {
      calls.loadConfig.push(options);
      return { logLevel: 'info', appSecret: 'secret-sentinel', webhookUrl: 'https://agent.example.com/hook/token' };
    },
    createLogger: (options) => {
      calls.createLogger.push(options);
      return logger;
    },
    loadSdk: async () => {
      calls.loadSdk += 1;
      return { fake: true };
    },
    startBridge: async (options) => {
      calls.startBridge.push(options);
      return {
        wsClient: {
          close: () => {
            closed.count += 1;
          },
          getConnectionStatus: () => ({ state: 'connected' }),
        },
      };
    },
    ...overrides,
  };
  return { io, stdout, stderr, events, calls, signalTarget, closed, logger };
}

test('runBridgeCli forwards --env-file to loadConfig and starts the bridge', async () => {
  for (const argv of [['--env-file', '/tmp/custom-bridge.env'], ['--env-file=/tmp/custom-bridge.env']]) {
    const h = bridgeHarness();
    const code = await runBridgeCli(argv, h.io);
    assert.equal(code, 0);
    assert.equal(h.stderr.text, '');
    assert.equal(h.calls.loadConfig.length, 1);
    assert.equal(h.calls.loadConfig[0].envFile, '/tmp/custom-bridge.env');
    assert.deepEqual(h.calls.loadConfig[0].env, { TEST_ENV: '1' });
    assert.equal(h.calls.loadConfig[0].requireWebhook, true);
    assert.equal(h.calls.loadConfig[0].cwd, '/tmp/fake-bridge-cwd');
    assert.equal(h.calls.startBridge.length, 1);
    assert.equal(h.calls.startBridge[0].config.logLevel, 'info');
    assert.equal(h.calls.startBridge[0].sdk.fake, true);
    assert.ok(h.events.some((event) => event.message.includes('Feishu bridge is running')));
  }
});

test('runBridgeCli with no args preserves existing behavior and signal handling', async () => {
  const h = bridgeHarness();
  const code = await runBridgeCli([], h.io);
  assert.equal(code, 0);
  assert.equal(h.calls.loadConfig.length, 1);
  assert.equal(h.calls.loadConfig[0].envFile, undefined);
  assert.equal(h.calls.loadConfig[0].requireWebhook, true);
  assert.equal(typeof h.signalTarget.handlers.SIGINT, 'function');
  assert.equal(typeof h.signalTarget.handlers.SIGTERM, 'function');
  assert.equal(typeof h.signalTarget.handlers.unhandledRejection, 'function');
  assert.equal(typeof h.signalTarget.handlers.uncaughtException, 'function');

  h.signalTarget.handlers.SIGINT();
  assert.equal(h.closed.count, 1);
  assert.ok(h.events.some((event) => event.message.includes('Received SIGINT')));
  assert.deepEqual(h.calls.exit, [0]);
});

test('runBridgeCli surfaces config and startup failures with existing exit codes', async () => {
  const configFail = bridgeHarness({
    loadConfig: () => {
      throw new ConfigError('Env file not found: /tmp/missing.env');
    },
  });
  assert.equal(await runBridgeCli(['--env-file', '/tmp/missing.env'], configFail.io), 2);
  assert.match(configFail.stderr.text, /^agent-lark-bridge: Env file not found: \/tmp\/missing\.env\n$/);
  assert.equal(configFail.calls.startBridge.length, 0);

  const startFail = bridgeHarness({
    startBridge: async () => {
      throw new Error('boom');
    },
  });
  assert.equal(await runBridgeCli([], startFail.io), 1);
  assert.ok(startFail.events.some((event) => event.level === 'error' && event.message.includes('failed to start')));
});

test('runBridgeCli handles --version, --help and usage errors', async () => {
  const version = bridgeHarness();
  assert.equal(await runBridgeCli(['--version'], version.io), 0);
  assert.equal(version.stdout.text, '1.1.0\n');
  assert.equal(version.calls.loadConfig.length, 0);

  const help = bridgeHarness();
  assert.equal(await runBridgeCli(['--help'], help.io), 0);
  assert.match(help.stdout.text, /Usage: agent-lark-bridge/);
  assert.match(help.stdout.text, /--env-file/);
  assert.equal(help.calls.loadConfig.length, 0);

  for (const argv of [['--bogus'], ['--env-file'], ['--env-file='], ['--version', '--help'], ['positional']]) {
    const h = bridgeHarness();
    const code = await runBridgeCli(argv, h.io);
    assert.equal(code, 2, JSON.stringify(argv));
    assert.notEqual(h.stderr.text.trim(), '', JSON.stringify(argv));
    assert.equal(h.calls.loadConfig.length, 0, JSON.stringify(argv));
  }
});

// ── S1-T2: mcp `--env-file` ────────────────────────────────────────────────

test('handleMcpCli forwards --env-file to runMcpStdio and keeps no-arg path', async (t) => {
  const dir = tmpDir(t);
  const firstEnv = writeFile(dir, 'mcp.env', 'LARK_APP_ID=cli_test_app\n');
  const secondEnv = writeFile(dir, 'mcp-two.env', 'LARK_APP_ID=cli_test_app\n');
  const calls = [];
  const stdout = makeStream();
  const stderr = makeStream();
  const io = {
    stdout,
    stderr,
    env: { TEST_ENV: '1' },
    runMcpStdio: async (options) => {
      calls.push(options);
      return 0;
    },
  };

  assert.equal(await handleMcpCli(['--env-file', firstEnv], io), 0);
  assert.equal(await handleMcpCli([`--env-file=${secondEnv}`], io), 0);
  assert.equal(await handleMcpCli([], io), 0);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].envFile, firstEnv);
  assert.deepEqual(calls[0].env, { TEST_ENV: '1' });
  assert.equal(calls[1].envFile, secondEnv);
  assert.equal(calls[2].envFile, undefined);
  assert.equal(stderr.text, '');

  for (const argv of [
    ['--bogus'],
    ['--env-file'],
    ['--env-file='],
    ['--env-file', firstEnv, 'extra'],
    ['positional'],
  ]) {
    const err = makeStream();
    const failed = await handleMcpCli(argv, {
      ...io,
      stdout: makeStream(),
      stderr: err,
      runMcpStdio: async () => {
        calls.push({ unexpected: true });
        return 0;
      },
    });
    assert.equal(failed, 2, JSON.stringify(argv));
    assert.notEqual(err.text.trim(), '', JSON.stringify(argv));
  }
  assert.equal(calls.length, 3);
});

test('P1-1: handleMcpCli validates an explicit --env-file before running stdio and fails closed', async (t) => {
  const dir = tmpDir(t);
  const missing = path.join(dir, 'missing.env');
  const calls = [];
  const stdout = makeStream();
  const stderr = makeStream();
  const io = {
    stdout,
    stderr,
    cwd: dir,
    env: {},
    runMcpStdio: async (options) => {
      calls.push(options);
      return 0;
    },
  };

  let code = await handleMcpCli(['--env-file', missing], io);
  assert.equal(code, 2);
  assert.equal(stdout.text, '');
  assert.equal(stderr.text.trim().split('\n').length, 1);
  assert.match(stderr.text, /Env file not found/);
  assert.equal(calls.length, 0);

  const stderr2 = makeStream();
  code = await handleMcpCli([`--env-file=${missing}`], {
    ...io,
    stdout: makeStream(),
    stderr: stderr2,
  });
  assert.equal(code, 2);
  assert.equal(stderr2.text.trim().split('\n').length, 1);
  assert.match(stderr2.text, /Env file not found/);
  assert.equal(calls.length, 0);
  assert.deepEqual(fs.readdirSync(dir), []);

  // No-argument stdio path stays untouched.
  const noArgOut = makeStream();
  const noArgErr = makeStream();
  code = await handleMcpCli([], {
    ...io,
    stdout: noArgOut,
    stderr: noArgErr,
  });
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].envFile, undefined);
  assert.equal(noArgOut.text, '');
  assert.equal(noArgErr.text, '');
});

test('createMcpServer loads credentials from the envFile given through the MCP CLI', async (t) => {
  const dir = tmpDir(t);
  const envFile = writeFile(dir, 'mcp.env', `LARK_APP_ID=cli_env_file_app\nLARK_APP_SECRET=env-file-secret-sentinel\n`);
  const storePath = path.join(dir, '.runtime', 'mcp-store.json');
  const created = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          created.push(args);
          return { code: 0, data: { message_id: 'om_env_file_send' } };
        },
      },
    },
  };
  const server = createMcpServer({
    env: {},
    envFile,
    cwd: dir,
    client,
    now: () => '2026-12-20T00:00:00.000Z',
  });
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'send_decision_card',
      arguments: {
        template: 'pr-review',
        input: {
          request_id: 'req_env_file_1',
          source_bot: 'pr-reviewer',
          pr: {
            repo: 'acme/service',
            number: 7,
            title: 'Env file test',
            url: 'https://github.com/acme/service/pull/7',
            head_sha: 'abcdef1234567890',
          },
          verdict_summary: 'Looks good.',
          ci_status: { state: 'passed', summary: 'All checks passed.' },
        },
        dry_run: false,
        chat_id: 'oc_env_file_chat',
        store_path: storePath,
      },
    },
  });
  const payload = response.result.structuredContent;
  assert.equal(payload.ok, true, JSON.stringify(payload));
  assert.equal(created.length, 1);
  assert.equal(JSON.stringify(response).includes('env-file-secret-sentinel'), false);
  assert.equal(fs.existsSync(`${storePath}.d`), true);

  // The MCP tools list stays 10 through B1; B2 adds wait_for_decision; Wave 3 adds 3 inbox tools (14).
  assert.equal(MCP_TOOLS.length, 14);
});

// ── S1-T3: unified AGENT_HITL_STORE resolution ─────────────────────────────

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

function seedHitlStore(dir, name, id, { resolved = false } = {}) {
  const filePath = path.join(dir, name);
  const store = new HitlRequestStore({
    filePath,
    now: () => new Date('2026-12-20T00:00:00.000Z'),
  });
  store.register(
    normalizeDecisionRequest({
      request_id: id,
      source_bot: 'router',
      kind: 'approval',
      title: 'Store resolution test',
      summary: 'Verify unified store path resolution.',
    }),
    { message_id: `om_${id}`, chat_id: 'oc_store_chat' },
  );
  if (resolved) {
    store.resolve(id, {
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_id: 'ou_operator_1',
      resolved_at: '2026-12-19T23:00:00.000Z',
      event_id: 'evt_store_seed',
    });
  }
  return filePath;
}

async function callMcpTool(server, id, name, args) {
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const result = response.result;
  const text = result.content?.[0]?.text;
  const payload = result.structuredContent ?? JSON.parse(text);
  return { response, result, payload };
}

test('resolveConfigValues merges file values then process env without credentials', (t) => {
  const dir = tmpDir(t);
  const envFile = writeFile(dir, 'values.env', 'A=file-a\nB=file-b\nC=file-c\n');
  const result = resolveConfigValues({
    env: { B: 'env-b', C: '   ', D: 'env-d' },
    envFile,
    cwd: dir,
  });
  assert.equal(result.env_file, envFile);
  assert.equal(result.values.A, 'file-a');
  assert.equal(result.values.B, 'env-b');
  assert.equal(result.values.C, 'file-c');
  assert.equal(result.values.D, 'env-d');

  assert.throws(
    () => resolveConfigValues({ env: {}, envFile: path.join(dir, 'missing.env'), cwd: dir }),
    /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError && /not found/.test(error.message)),
  );
});

test('resolveHitlStorePath precedence, relative resolution, and zero writes', (t) => {
  const dir = tmpDir(t);
  const pkgRoot = path.join(dir, 'pkg');
  fs.mkdirSync(pkgRoot, { recursive: true });
  const envFile = writeFile(
    dir,
    'store.env',
    `AGENT_HITL_STORE=${path.join(dir, 'store-a.json')}\nFEISHU_HITL_STORE=${path.join(dir, 'store-b.json')}\n`,
  );
  const before = fs.readdirSync(dir, { recursive: true }).sort();

  assert.equal(
    resolveHitlStorePath({
      explicitPath: 'explicit-store.json',
      env: { AGENT_HITL_STORE: path.join(dir, 'store-a.json') },
      cwd: dir,
      packageRoot: pkgRoot,
    }),
    path.join(dir, 'explicit-store.json'),
  );

  assert.equal(
    resolveHitlStorePath({ env: {}, envFile, cwd: dir, packageRoot: pkgRoot }),
    path.join(dir, 'store-a.json'),
  );

  const feishuOnly = writeFile(dir, 'feishu.env', 'FEISHU_HITL_STORE=feishu-store.json\n');
  assert.equal(
    resolveHitlStorePath({ env: {}, envFile: feishuOnly, cwd: dir, packageRoot: pkgRoot }),
    path.join(dir, 'feishu-store.json'),
  );

  assert.equal(
    resolveHitlStorePath({
      env: { AGENT_HITL_STORE: 'process-store.json' },
      envFile: feishuOnly,
      cwd: dir,
      packageRoot: pkgRoot,
    }),
    path.join(dir, 'process-store.json'),
  );

  assert.equal(
    resolveHitlStorePath({ env: {}, cwd: dir, packageRoot: pkgRoot }),
    path.join(pkgRoot, '.runtime', 'hitl-requests.json'),
  );

  assert.throws(
    () =>
      resolveHitlStorePath({
        explicitPath: path.join(dir, 'store-a.json'),
        envFile: path.join(dir, 'missing.env'),
        cwd: dir,
        packageRoot: pkgRoot,
      }),
    /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError && /not found/.test(error.message)),
  );

  const after = fs.readdirSync(dir, { recursive: true }).sort();
  assert.deepEqual(
    after.filter((entry) => !String(entry).endsWith('.env')),
    before.filter((entry) => !String(entry).endsWith('.env')),
  );
  assert.equal(fs.existsSync(path.join(pkgRoot, '.runtime')), false);
});

test('agent-lark-send --status resolves the store from env file and process env without credentials', async (t) => {
  const dir = tmpDir(t);
  const envStore = seedHitlStore(dir, 'status-env-store.json', 'req_status_env');
  const envFile = writeFile(dir, 'status.env', `AGENT_HITL_STORE=${envStore}\n`);
  const legacyFile = writeFile(dir, 'status-legacy.env', `FEISHU_HITL_STORE=${envStore}\n`);

  let io = captureIo();
  let code = await sendMain(['--status', 'req_status_env', '--env-file', envFile, '--json'], {
    env: {},
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 0, io.err);
  const fromEnvFile = JSON.parse(io.out);
  assert.equal(fromEnvFile.ok, true);
  assert.equal(fromEnvFile.request_id, 'req_status_env');

  io = captureIo();
  code = await sendMain(['--status', 'req_status_env', '--json'], {
    env: { AGENT_HITL_STORE: envStore },
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 0, io.err);
  assert.equal(JSON.parse(io.out).ok, true);

  io = captureIo();
  code = await sendMain(['--status', 'req_status_env', '--env-file', legacyFile, '--json'], {
    env: {},
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 0, io.err);
  assert.equal(JSON.parse(io.out).ok, true);
});

test('agent-lark-send explicit --store wins; env store drives metrics and outbox reads', async (t) => {
  const dir = tmpDir(t);
  const envStore = seedHitlStore(dir, 'env-store-explicit.json', 'req_in_env_store', {
    resolved: true,
  });
  const explicitStore = seedHitlStore(dir, 'explicit-store.json', 'req_in_explicit_store');

  let io = captureIo();
  let code = await sendMain(['--status', 'req_in_explicit_store', '--store', explicitStore, '--json'], {
    env: { AGENT_HITL_STORE: envStore },
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 0, io.err);
  assert.equal(JSON.parse(io.out).request_id, 'req_in_explicit_store');

  io = captureIo();
  code = await sendMain(['--status', 'req_in_env_store', '--store', explicitStore, '--json'], {
    env: { AGENT_HITL_STORE: envStore },
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 1);
  assert.equal(JSON.parse(io.out).ok, false);

  // Metrics reconcile reads the store resolved from AGENT_HITL_STORE.
  const auditPath = path.join(dir, 'audit-metrics.jsonl');
  io = captureIo();
  code = await sendMain(['--metrics', '--reconcile', '--audit-path', auditPath, '--json'], {
    env: { AGENT_HITL_STORE: envStore },
    stdout: io.stdout,
    stderr: io.stderr,
    now: () => '2026-12-20T00:00:00.000Z',
  });
  assert.equal(code, 0, io.err);
  assert.equal(fs.existsSync(auditPath), true);
  assert.ok(fs.readFileSync(auditPath, 'utf8').includes('req_in_env_store'));

  // Outbox status derives its adjacent outbox path from the same resolved store.
  const outboxPath = envStore.replace(/\.json$/, '.outbox.json');
  createOutboxStore({ filePath: outboxPath }).enqueueUnique('card_patch', {
    request_id: 'req_in_env_store',
    message_id: 'om_outbox_seed',
    target_state: 'invalidated',
    card_revision: '1',
  });
  io = captureIo();
  code = await sendMain(['--outbox-status', '--json'], {
    env: { AGENT_HITL_STORE: envStore },
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 0, io.err);
  assert.ok(JSON.parse(io.out).pending >= 1);
});

test('agent-lark-send live send persists into the env store and explicit --store still wins', async (t) => {
  const dir = tmpDir(t);
  const envStore = path.join(dir, 'live-env-store.json');
  const explicitStore = path.join(dir, 'live-explicit-store.json');
  const envFile = writeFile(
    dir,
    'live.env',
    `LARK_APP_ID=cli_test\nLARK_APP_SECRET=secret_test\nAGENT_HITL_STORE=${envStore}\n`,
  );
  const requestFile = writeFile(
    dir,
    'live-request.json',
    JSON.stringify({
      request_id: 'req_live_env_store',
      source_bot: 'router',
      kind: 'approval',
      title: 'Live env store test',
      summary: 'Persist into the env-resolved store.',
    }),
  );
  const client = {
    im: {
      message: {
        create: async () => ({ code: 0, data: { message_id: 'om_live_env_store' } }),
      },
    },
  };

  let io = captureIo();
  let code = await sendMain(['--request', requestFile, '--chat-id', 'oc_test_chat', '--env-file', envFile, '--json'], {
    env: {},
    client,
    stdout: io.stdout,
    stderr: io.stderr,
    now: () => '2026-12-20T00:00:00.000Z',
  });
  assert.equal(code, 0, io.err);
  assert.equal(JSON.parse(io.out).message_id, 'om_live_env_store');
  assert.ok(new HitlRequestStore({ filePath: envStore }).get('req_live_env_store'));

  const requestFile2 = writeFile(
    dir,
    'live-request-2.json',
    JSON.stringify({
      request_id: 'req_live_explicit_store',
      source_bot: 'router',
      kind: 'approval',
      title: 'Live explicit store test',
      summary: 'Persist into the explicit store.',
    }),
  );
  io = captureIo();
  code = await sendMain(['--request', requestFile2, '--chat-id', 'oc_test_chat', '--store', explicitStore, '--json'], {
    env: { LARK_APP_ID: 'cli_test', LARK_APP_SECRET: 'secret_test', AGENT_HITL_STORE: envStore },
    client,
    stdout: io.stdout,
    stderr: io.stderr,
    now: () => '2026-12-20T00:00:00.000Z',
  });
  assert.equal(code, 0, io.err);
  assert.ok(new HitlRequestStore({ filePath: explicitStore }).get('req_live_explicit_store'));
  assert.equal(new HitlRequestStore({ filePath: envStore }).get('req_live_explicit_store'), null);
});

test('agent-lark-send rejects a missing explicit --env-file as a config error', async (t) => {
  const dir = tmpDir(t);
  const io = captureIo();
  const code = await sendMain(['--status', 'req_any', '--env-file', path.join(dir, 'missing.env'), '--json'], {
    env: {},
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 2);
  assert.match(io.err, /Env file not found/);
  assert.equal(io.err.trim().split('\n').length, 1);
  assert.equal(io.out, '');
});

test('MCP store-backed tools resolve AGENT_HITL_STORE from env and envFile with precedence', async (t) => {
  const dir = tmpDir(t);
  const storeA = seedHitlStore(dir, 'mcp-env-store.json', 'req_mcp_env_status', {
    resolved: true,
  });
  const serverEnv = createMcpServer({ env: { AGENT_HITL_STORE: storeA } });
  let found = await callMcpTool(serverEnv, 1, 'get_decision_status', {
    request_id: 'req_mcp_env_status',
  });
  assert.equal(found.result.isError, false);
  assert.equal(found.payload.ok, true);
  assert.equal(found.payload.found, true);
  assert.equal(found.payload.status, 'resolved');

  const envFile = writeFile(dir, 'mcp-store.env', `FEISHU_HITL_STORE=${storeA}\n`);
  const serverFile = createMcpServer({ env: {}, envFile });
  found = await callMcpTool(serverFile, 2, 'get_decision_status', {
    request_id: 'req_mcp_env_status',
  });
  assert.equal(found.payload.ok, true);
  assert.equal(found.payload.found, true);

  const storeB = seedHitlStore(dir, 'mcp-option-store.json', 'req_mcp_option_status');
  const serverOption = createMcpServer({
    env: { AGENT_HITL_STORE: storeA },
    storePath: storeB,
  });
  found = await callMcpTool(serverOption, 3, 'get_decision_status', {
    request_id: 'req_mcp_option_status',
  });
  assert.equal(found.payload.ok, true);
  found = await callMcpTool(serverOption, 4, 'get_decision_status', {
    request_id: 'req_mcp_env_status',
  });
  assert.equal(found.payload.ok, false);
  assert.equal(found.payload.code, 'NOT_FOUND');

  const storeC = seedHitlStore(dir, 'mcp-tool-store.json', 'req_mcp_tool_status');
  found = await callMcpTool(serverOption, 5, 'get_decision_status', {
    request_id: 'req_mcp_tool_status',
    store_path: storeC,
  });
  assert.equal(found.payload.ok, true);
  found = await callMcpTool(serverOption, 6, 'get_decision_status', {
    request_id: 'req_mcp_option_status',
    store_path: storeC,
  });
  assert.equal(found.payload.ok, false);
});

test('MCP send_decision_card persists into the AGENT_HITL_STORE resolved store', async (t) => {
  const dir = tmpDir(t);
  const envStore = path.join(dir, 'mcp-send-env-store.json');
  const client = {
    im: {
      message: {
        create: async () => ({ code: 0, data: { message_id: 'om_mcp_env_store_send' } }),
      },
    },
  };
  const server = createMcpServer({
    env: {
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret_test',
      AGENT_HITL_STORE: envStore,
    },
    client,
    now: () => '2026-12-20T00:00:00.000Z',
  });
  const sent = await callMcpTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: {
      request_id: 'req_mcp_env_store_send',
      source_bot: 'pr-reviewer',
      pr: {
        repo: 'acme/service',
        number: 7,
        title: 'Env store send',
        url: 'https://github.com/acme/service/pull/7',
        head_sha: 'abcdef1234567890',
      },
      verdict_summary: 'Looks good.',
      ci_status: { state: 'passed', summary: 'All checks passed.' },
    },
    dry_run: false,
    chat_id: 'oc_mcp_env_chat',
  });
  assert.equal(sent.payload.ok, true, JSON.stringify(sent.payload));
  const stored = new HitlRequestStore({ filePath: envStore }).get('req_mcp_env_store_send');
  assert.ok(stored);
  assert.equal(stored.chat_id, 'oc_mcp_env_chat');
});

test('MCP store fallback uses <packageRoot>/.runtime/hitl-requests.json when env is empty', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = path.join(dir, 'pkg-root');
  fs.mkdirSync(pkgRoot, { recursive: true });
  const client = {
    im: {
      message: {
        create: async () => ({ code: 0, data: { message_id: 'om_mcp_default_store' } }),
      },
    },
  };
  const server = createMcpServer({
    env: { LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret_test' },
    packageRoot: pkgRoot,
    client,
    now: () => '2026-12-20T00:00:00.000Z',
  });
  const sent = await callMcpTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: {
      request_id: 'req_mcp_default_store',
      source_bot: 'pr-reviewer',
      pr: {
        repo: 'acme/service',
        number: 7,
        title: 'Default store send',
        url: 'https://github.com/acme/service/pull/7',
        head_sha: 'abcdef1234567890',
      },
      verdict_summary: 'Looks good.',
      ci_status: { state: 'passed', summary: 'All checks passed.' },
    },
    dry_run: false,
    chat_id: 'oc_mcp_default_chat',
  });
  assert.equal(sent.payload.ok, true, JSON.stringify(sent.payload));
  const defaultStore = path.join(pkgRoot, '.runtime', 'hitl-requests.json');
  assert.ok(new HitlRequestStore({ filePath: defaultStore }).get('req_mcp_default_store'));
});

// ── S1-T4: FEISHU_CHAT_ID / LARK_CHAT_ID default chat-id fallback ──────────

const CHAT_PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('synthetic-png-body'),
]);

function writeChatPng(dir, name = 'shot.png') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, CHAT_PNG);
  return file;
}

function makeSendClient(calls = []) {
  return {
    im: {
      image: {
        create: async (payload) => {
          for await (const _chunk of payload.data.image) {
            // drain upload stream
          }
          calls.push({ kind: 'upload', image_type: payload.data.image_type });
          return { image_key: 'img_v2_uploaded' };
        },
      },
      message: {
        create: async (payload) => {
          calls.push({ kind: 'create', payload });
          return { code: 0, msg: 'ok', data: { message_id: 'om_create_default' } };
        },
        reply: async (payload) => {
          calls.push({ kind: 'reply', payload });
          return { code: 0, msg: 'ok', data: { message_id: 'om_reply_default' } };
        },
      },
    },
  };
}

function mcpReviewInput(requestId) {
  return {
    request_id: requestId,
    source_bot: 'pr-reviewer',
    pr: {
      repo: 'acme/service',
      number: 7,
      title: 'Default chat fallback',
      url: 'https://github.com/acme/service/pull/7',
      head_sha: 'abcdef1234567890',
    },
    verdict_summary: 'Looks good.',
    ci_status: { state: 'passed', summary: 'All checks passed.' },
  };
}

test('resolveDefaultChatId prefers FEISHU_CHAT_ID, falls back to LARK_CHAT_ID, and applies env precedence', (t) => {
  const dir = tmpDir(t);
  assert.deepEqual(
    resolveDefaultChatId({
      env: { FEISHU_CHAT_ID: 'oc_feishu_123', LARK_CHAT_ID: 'oc_lark_456' },
      cwd: dir,
    }),
    { chat_id: 'oc_feishu_123', source: 'FEISHU_CHAT_ID' },
  );
  assert.deepEqual(resolveDefaultChatId({ env: { LARK_CHAT_ID: ' oc_lark_456 ' }, cwd: dir }), {
    chat_id: 'oc_lark_456',
    source: 'LARK_CHAT_ID',
  });
  assert.deepEqual(
    resolveDefaultChatId({
      env: { FEISHU_CHAT_ID: '   ', LARK_CHAT_ID: 'oc_lark_456' },
      cwd: dir,
    }),
    { chat_id: 'oc_lark_456', source: 'LARK_CHAT_ID' },
  );
  assert.deepEqual(resolveDefaultChatId({ env: {}, cwd: dir }), {
    chat_id: '',
    source: null,
  });

  const envFile = writeFile(dir, 'chat.env', 'FEISHU_CHAT_ID=oc_file_chat_1\n');
  assert.deepEqual(resolveDefaultChatId({ env: {}, envFile, cwd: dir }), {
    chat_id: 'oc_file_chat_1',
    source: 'FEISHU_CHAT_ID',
  });
  assert.deepEqual(
    resolveDefaultChatId({
      env: { FEISHU_CHAT_ID: 'oc_env_chat_1' },
      envFile,
      cwd: dir,
    }),
    { chat_id: 'oc_env_chat_1', source: 'FEISHU_CHAT_ID' },
  );
  assert.deepEqual(resolveDefaultChatId({ env: { FEISHU_CHAT_ID: '  ' }, envFile, cwd: dir }), {
    chat_id: 'oc_file_chat_1',
    source: 'FEISHU_CHAT_ID',
  });
  assert.throws(
    () =>
      resolveDefaultChatId({
        env: {},
        envFile: path.join(dir, 'missing-chat.env'),
        cwd: dir,
      }),
    /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError && /not found/.test(error.message)),
  );

  assert.equal(isValidChatId('oc_abc'), true);
  assert.equal(isValidChatId('oc_a1_-B'), true);
  assert.equal(isValidChatId('oc_ab'), false);
  assert.equal(isValidChatId('om_abc'), false);
  assert.equal(isValidChatId(''), false);
  assert.equal(isValidChatId(null), false);
});

test('loadConfig exposes lenient defaultChatId and describeConfig reports presence only', (t) => {
  const dir = tmpDir(t);
  const creds = {
    LARK_APP_ID: 'cli_test',
    LARK_APP_SECRET: 'secret_test',
    AGENT_WEBHOOK_URL: 'https://agent.example.com/hook/token',
  };
  const withDefault = loadConfig({
    env: { ...creds, FEISHU_CHAT_ID: '  oc_default_chat  ' },
    cwd: dir,
  });
  assert.equal(withDefault.defaultChatId, 'oc_default_chat');
  assert.equal(describeConfig(withDefault).default_chat_id, '(configured)');

  const larkOnly = loadConfig({
    env: { ...creds, LARK_CHAT_ID: 'oc_lark_default' },
    cwd: dir,
  });
  assert.equal(larkOnly.defaultChatId, 'oc_lark_default');

  const invalidShape = loadConfig({
    env: { ...creds, FEISHU_CHAT_ID: 'not-a-chat-id' },
    cwd: dir,
  });
  assert.equal(invalidShape.defaultChatId, 'not-a-chat-id');

  const without = loadConfig({ env: creds, cwd: dir });
  assert.equal(without.defaultChatId, '');
  assert.equal(describeConfig(without).default_chat_id, '(none)');
});

test('parsers accept optional defaultChatId with explicit targets and dry-run rules intact', () => {
  // decision-send
  const sendDefault = parseDecisionSendArgs(['--request', 'req.json'], {
    defaultChatId: 'oc_default_send',
  });
  assert.equal(sendDefault.chatId, 'oc_default_send');
  assert.equal(
    parseDecisionSendArgs(['--request', 'req.json', '--chat-id', 'oc_explicit_send'], {
      defaultChatId: 'oc_default_send',
    }).chatId,
    'oc_explicit_send',
  );
  assert.notEqual(
    parseDecisionSendArgs(['--request', 'req.json', '--dry-run'], {
      defaultChatId: 'oc_default_send',
    }).chatId,
    'oc_default_send',
  );
  assert.throws(() => parseDecisionSendArgs(['--request', 'req.json']), /--chat-id <oc_\.\.\.> is required to send/);
  assert.throws(
    () => parseDecisionSendArgs(['--request', 'req.json'], { defaultChatId: 'bad_default_send' }),
    /** @type {(error: any) => any} */ (
      (error) =>
        /FEISHU_CHAT_ID\/LARK_CHAT_ID must be a Feishu chat id/.test(error.message) &&
        !error.message.includes('bad_default_send')
    ),
  );
  assert.doesNotThrow(() =>
    parseDecisionSendArgs(['--request', 'req.json', '--dry-run'], {
      defaultChatId: 'bad_default_send',
    }),
  );

  // reply
  const replyDefault = parseReplyArgs(['--text', 'hi'], {
    defaultChatId: 'oc_default_reply',
  });
  assert.equal(replyDefault.chatId, 'oc_default_reply');
  assert.equal(
    parseReplyArgs(['--text', 'hi', '--chat-id', 'oc_explicit_reply'], {
      defaultChatId: 'oc_default_reply',
    }).chatId,
    'oc_explicit_reply',
  );
  const replyMessage = parseReplyArgs(['--message-id', 'om_reply_target', '--text', 'hi'], {
    defaultChatId: 'oc_default_reply',
  });
  assert.equal(replyMessage.messageId, 'om_reply_target');
  assert.equal(replyMessage.chatId, '');
  const replyDry = parseReplyArgs(['--text', 'hi', '--dry-run'], {
    defaultChatId: 'oc_default_reply',
  });
  assert.equal(replyDry.chatId, '');
  assert.throws(() => parseReplyArgs(['--text', 'hi']), /One of --message-id or --chat-id is required/);
  assert.throws(
    () => parseReplyArgs(['--text', 'hi'], { defaultChatId: 'bad_default_reply' }),
    /** @type {(error: any) => any} */ (
      (error) =>
        /FEISHU_CHAT_ID\/LARK_CHAT_ID must be a Feishu chat id/.test(error.message) &&
        !error.message.includes('bad_default_reply')
    ),
  );
  assert.doesNotThrow(() => parseReplyArgs(['--text', 'hi', '--dry-run'], { defaultChatId: 'bad_default_reply' }));

  // table
  const tableDefault = parseTableSendArgs(['--table', 't.json'], {
    defaultChatId: 'oc_default_table',
  });
  assert.equal(tableDefault.chatId, 'oc_default_table');
  assert.equal(
    parseTableSendArgs(['--table', 't.json', '--chat-id', 'oc_explicit_table'], {
      defaultChatId: 'oc_default_table',
    }).chatId,
    'oc_explicit_table',
  );
  const tableMessage = parseTableSendArgs(['--table', 't.json', '--message-id', 'om_table_target'], {
    defaultChatId: 'oc_default_table',
  });
  assert.equal(tableMessage.messageId, 'om_table_target');
  assert.equal(tableMessage.chatId, '');
  const tableDry = parseTableSendArgs(['--table', 't.json', '--dry-run'], {
    defaultChatId: 'oc_default_table',
  });
  assert.equal(tableDry.chatId, '');
  assert.throws(() => parseTableSendArgs(['--table', 't.json']), /One of --message-id or --chat-id is required/);
  assert.throws(
    () => parseTableSendArgs(['--table', 't.json'], { defaultChatId: 'bad_default_table' }),
    /** @type {(error: any) => any} */ (
      (error) =>
        /FEISHU_CHAT_ID\/LARK_CHAT_ID must be a Feishu chat id/.test(error.message) &&
        !error.message.includes('bad_default_table')
    ),
  );
  assert.doesNotThrow(() =>
    parseTableSendArgs(['--table', 't.json', '--dry-run'], { defaultChatId: 'bad_default_table' }),
  );

  // image
  const imageDefault = parseImageSendArgs(['--image', 'a.png'], {
    defaultChatId: 'oc_default_image',
  });
  assert.equal(imageDefault.chatId, 'oc_default_image');
  assert.equal(
    parseImageSendArgs(['--image', 'a.png', '--chat-id', 'oc_explicit_image'], {
      defaultChatId: 'oc_default_image',
    }).chatId,
    'oc_explicit_image',
  );
  const imageMessage = parseImageSendArgs(['--image', 'a.png', '--message-id', 'om_image_target'], {
    defaultChatId: 'oc_default_image',
  });
  assert.equal(imageMessage.messageId, 'om_image_target');
  assert.equal(imageMessage.chatId, '');
  assert.throws(
    () => parseImageSendArgs(['--image', 'a.png', '--dry-run'], { defaultChatId: 'oc_default_image' }),
    /One of --message-id or --chat-id is required/,
  );
  assert.throws(() => parseImageSendArgs(['--image', 'a.png']), /One of --message-id or --chat-id is required/);
  assert.throws(
    () => parseImageSendArgs(['--image', 'a.png'], { defaultChatId: 'bad_default_image' }),
    /** @type {(error: any) => any} */ (
      (error) =>
        /FEISHU_CHAT_ID\/LARK_CHAT_ID must be a Feishu chat id/.test(error.message) &&
        !error.message.includes('bad_default_image')
    ),
  );
});

test('agent-lark-send main applies the env default live and never injects it into dry-run output', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'send-default-store.json');
  const requestFile = writeFile(
    dir,
    'send-request.json',
    JSON.stringify({
      request_id: 'req_send_default_chat',
      source_bot: 'router',
      kind: 'approval',
      title: 'Default chat send',
      summary: 'Use FEISHU_CHAT_ID when --chat-id is omitted.',
    }),
  );

  const calls = [];
  const io = captureIo();
  let code = await sendMain(['--request', requestFile, '--json'], {
    env: {
      LARK_APP_ID: 'cli_test',
      LARK_APP_SECRET: 'secret_test',
      FEISHU_CHAT_ID: 'oc_send_default_1',
      AGENT_HITL_STORE: storePath,
    },
    client: makeSendClient(calls),
    stdout: io.stdout,
    stderr: io.stderr,
    now: () => '2026-12-20T00:00:00.000Z',
  });
  assert.equal(code, 0, io.err);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.data.receive_id, 'oc_send_default_1');

  const storePath2 = path.join(dir, 'send-default-store-2.json');
  const envFile = writeFile(
    dir,
    'send-default.env',
    `LARK_APP_ID=cli_test\nLARK_APP_SECRET=secret_test\nLARK_CHAT_ID=oc_send_lark_default_1\nAGENT_HITL_STORE=${storePath2}\n`,
  );
  const calls2 = [];
  const io2 = captureIo();
  code = await sendMain(['--request', requestFile, '--env-file', envFile, '--json'], {
    env: {},
    client: makeSendClient(calls2),
    stdout: io2.stdout,
    stderr: io2.stderr,
    now: () => '2026-12-20T00:00:00.000Z',
  });
  assert.equal(code, 0, io2.err);
  assert.equal(calls2[0].payload.data.receive_id, 'oc_send_lark_default_1');

  const dryIo = captureIo();
  code = await sendMain(['--request', requestFile, '--dry-run', '--json'], {
    env: { FEISHU_CHAT_ID: 'oc_send_never_dryrun' },
    stdout: dryIo.stdout,
    stderr: dryIo.stderr,
  });
  assert.equal(code, 0, dryIo.err);
  assert.equal(dryIo.out.includes('oc_send_never_dryrun'), false);

  const invalidIo = captureIo();
  code = await sendMain(['--request', requestFile, '--json'], {
    env: {
      LARK_APP_ID: 'cli_test',
      LARK_APP_SECRET: 'secret_test',
      FEISHU_CHAT_ID: 'bad-default-SENTINEL',
      AGENT_HITL_STORE: storePath,
    },
    client: makeSendClient([]),
    stdout: invalidIo.stdout,
    stderr: invalidIo.stderr,
  });
  assert.equal(code, 2);
  assert.match(invalidIo.err, /FEISHU_CHAT_ID\/LARK_CHAT_ID/);
  assert.equal(`${invalidIo.out}${invalidIo.err}`.includes('bad-default-SENTINEL'), false);

  const missingIo = captureIo();
  code = await sendMain(['--request', requestFile, '--json'], {
    env: {
      LARK_APP_ID: 'cli_test',
      LARK_APP_SECRET: 'secret_test',
      AGENT_HITL_STORE: storePath,
    },
    client: makeSendClient([]),
    stdout: missingIo.stdout,
    stderr: missingIo.stderr,
  });
  assert.equal(code, 2);
  assert.match(missingIo.err, /--chat-id <oc_\.\.\.> is required to send/);
});

test('agent-lark-reply main applies default chat-id live, honors explicit/message targets and dry-run rules', async (t) => {
  const dir = tmpDir(t);
  const creds = { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' };

  const calls = [];
  const io = captureIo();
  let code = await replyMain(['--text', 'hello', '--json'], {
    env: { ...creds, FEISHU_CHAT_ID: 'oc_reply_default_1' },
    client: makeSendClient(calls),
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 0, io.err);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'create');
  assert.equal(calls[0].payload.data.receive_id, 'oc_reply_default_1');

  const envFile = writeFile(
    dir,
    'reply-default.env',
    'FEISHU_APP_ID=cli_test\nFEISHU_APP_SECRET=secret_test\nLARK_CHAT_ID=oc_reply_lark_default_1\n',
  );
  const calls2 = [];
  const io2 = captureIo();
  code = await replyMain(['--text', 'hello', '--env-file', envFile, '--json'], {
    env: {},
    client: makeSendClient(calls2),
    stdout: io2.stdout,
    stderr: io2.stderr,
  });
  assert.equal(code, 0, io2.err);
  assert.equal(calls2[0].payload.data.receive_id, 'oc_reply_lark_default_1');

  const explicitCalls = [];
  const explicitIo = captureIo();
  code = await replyMain(['--chat-id', 'oc_reply_explicit_1', '--text', 'hello', '--json'], {
    env: { ...creds, FEISHU_CHAT_ID: 'oc_reply_default_ignored' },
    client: makeSendClient(explicitCalls),
    stdout: explicitIo.stdout,
    stderr: explicitIo.stderr,
  });
  assert.equal(code, 0, explicitIo.err);
  assert.equal(explicitCalls[0].payload.data.receive_id, 'oc_reply_explicit_1');

  const messageCalls = [];
  const messageIo = captureIo();
  code = await replyMain(['--message-id', 'om_reply_target_1', '--text', 'hello', '--no-reaction', '--json'], {
    env: { ...creds, FEISHU_CHAT_ID: 'oc_reply_default_ignored' },
    client: makeSendClient(messageCalls),
    stdout: messageIo.stdout,
    stderr: messageIo.stderr,
  });
  assert.equal(code, 0, messageIo.err);
  assert.equal(messageCalls.length, 1);
  assert.equal(messageCalls[0].kind, 'reply');
  assert.equal(messageCalls[0].payload.path.message_id, 'om_reply_target_1');

  const dryIo = captureIo();
  code = await replyMain(['--text', 'hello', '--dry-run', '--json'], {
    env: { FEISHU_CHAT_ID: 'oc_reply_never_dryrun' },
    stdout: dryIo.stdout,
    stderr: dryIo.stderr,
  });
  assert.equal(code, 0, dryIo.err);
  const dry = JSON.parse(dryIo.out);
  assert.equal(dry.target, null);
  assert.equal(dryIo.out.includes('oc_reply_never_dryrun'), false);

  const dryExplicitIo = captureIo();
  code = await replyMain(['--chat-id', 'oc_reply_explicit_dry', '--text', 'hello', '--dry-run', '--json'], {
    env: { FEISHU_CHAT_ID: 'oc_reply_never_dryrun' },
    stdout: dryExplicitIo.stdout,
    stderr: dryExplicitIo.stderr,
  });
  assert.equal(code, 0, dryExplicitIo.err);
  assert.deepEqual(JSON.parse(dryExplicitIo.out).target, { type: 'chat', id: 'oc_reply_explicit_dry' });

  const invalidIo = captureIo();
  code = await replyMain(['--text', 'hello', '--json'], {
    env: { ...creds, FEISHU_CHAT_ID: 'bad-reply-SENTINEL' },
    client: makeSendClient([]),
    stdout: invalidIo.stdout,
    stderr: invalidIo.stderr,
  });
  assert.equal(code, 2);
  assert.match(invalidIo.err, /FEISHU_CHAT_ID\/LARK_CHAT_ID/);
  assert.equal(`${invalidIo.out}${invalidIo.err}`.includes('bad-reply-SENTINEL'), false);

  const missingIo = captureIo();
  code = await replyMain(['--text', 'hello', '--json'], {
    env: creds,
    client: makeSendClient([]),
    stdout: missingIo.stdout,
    stderr: missingIo.stderr,
  });
  assert.equal(code, 2);
  assert.match(missingIo.err, /One of --message-id or --chat-id is required/);
});

test('agent-lark-table main applies default chat-id live, honors explicit/message targets and dry-run rules', async (t) => {
  const dir = tmpDir(t);
  const creds = { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' };
  const tableFile = writeFile(
    dir,
    'table.json',
    JSON.stringify({
      title: 'Default chat table',
      columns: [
        { name: 'service', display_name: 'Service' },
        { name: 'p95', display_name: 'P95' },
      ],
      rows: [{ service: 'api', p95: '128ms' }],
    }),
  );

  const calls = [];
  const io = captureIo();
  let code = await tableMain(['--table', tableFile, '--json'], {
    env: { ...creds, FEISHU_CHAT_ID: 'oc_table_default_1' },
    client: makeSendClient(calls),
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 0, io.err);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'create');
  assert.equal(calls[0].payload.data.receive_id, 'oc_table_default_1');

  const envFile = writeFile(
    dir,
    'table-default.env',
    'FEISHU_APP_ID=cli_test\nFEISHU_APP_SECRET=secret_test\nLARK_CHAT_ID=oc_table_lark_default_1\n',
  );
  const calls2 = [];
  const io2 = captureIo();
  code = await tableMain(['--table', tableFile, '--env-file', envFile, '--json'], {
    env: {},
    client: makeSendClient(calls2),
    stdout: io2.stdout,
    stderr: io2.stderr,
  });
  assert.equal(code, 0, io2.err);
  assert.equal(calls2[0].payload.data.receive_id, 'oc_table_lark_default_1');

  const explicitCalls = [];
  const explicitIo = captureIo();
  code = await tableMain(['--table', tableFile, '--chat-id', 'oc_table_explicit_1', '--json'], {
    env: { ...creds, FEISHU_CHAT_ID: 'oc_table_default_ignored' },
    client: makeSendClient(explicitCalls),
    stdout: explicitIo.stdout,
    stderr: explicitIo.stderr,
  });
  assert.equal(code, 0, explicitIo.err);
  assert.equal(explicitCalls[0].payload.data.receive_id, 'oc_table_explicit_1');

  const messageCalls = [];
  const messageIo = captureIo();
  code = await tableMain(['--table', tableFile, '--message-id', 'om_table_target_1', '--json'], {
    env: { ...creds, FEISHU_CHAT_ID: 'oc_table_default_ignored' },
    client: makeSendClient(messageCalls),
    stdout: messageIo.stdout,
    stderr: messageIo.stderr,
  });
  assert.equal(code, 0, messageIo.err);
  assert.equal(messageCalls.length, 1);
  assert.equal(messageCalls[0].kind, 'reply');
  assert.equal(messageCalls[0].payload.path.message_id, 'om_table_target_1');

  const dryIo = captureIo();
  code = await tableMain(['--table', tableFile, '--dry-run', '--json'], {
    env: { FEISHU_CHAT_ID: 'oc_table_never_dryrun' },
    stdout: dryIo.stdout,
    stderr: dryIo.stderr,
  });
  assert.equal(code, 0, dryIo.err);
  assert.equal(JSON.parse(dryIo.out).target, null);
  assert.equal(dryIo.out.includes('oc_table_never_dryrun'), false);

  const invalidIo = captureIo();
  code = await tableMain(['--table', tableFile, '--json'], {
    env: { ...creds, FEISHU_CHAT_ID: 'bad-table-SENTINEL' },
    client: makeSendClient([]),
    stdout: invalidIo.stdout,
    stderr: invalidIo.stderr,
  });
  assert.equal(code, 2);
  assert.match(invalidIo.err, /FEISHU_CHAT_ID\/LARK_CHAT_ID/);
  assert.equal(`${invalidIo.out}${invalidIo.err}`.includes('bad-table-SENTINEL'), false);

  const missingIo = captureIo();
  code = await tableMain(['--table', tableFile, '--json'], {
    env: creds,
    client: makeSendClient([]),
    stdout: missingIo.stdout,
    stderr: missingIo.stderr,
  });
  assert.equal(code, 2);
  assert.match(missingIo.err, /One of --message-id or --chat-id is required/);
});

test('agent-lark-image main applies default chat-id live, honors explicit/message targets and dry-run rules', async (t) => {
  const dir = tmpDir(t);
  const creds = { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' };
  const imageFile = writeChatPng(dir);

  const calls = [];
  const io = captureIo();
  let code = await imageMain(['--image', imageFile, '--json'], {
    env: { ...creds, FEISHU_CHAT_ID: 'oc_image_default_1' },
    client: makeSendClient(calls),
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 0, io.err);
  const create = calls.find((call) => call.kind === 'create');
  assert.ok(create);
  assert.equal(create.payload.data.receive_id, 'oc_image_default_1');

  const envFile = writeFile(
    dir,
    'image-default.env',
    'FEISHU_APP_ID=cli_test\nFEISHU_APP_SECRET=secret_test\nLARK_CHAT_ID=oc_image_lark_default_1\n',
  );
  const calls2 = [];
  const io2 = captureIo();
  code = await imageMain(['--image', imageFile, '--env-file', envFile, '--json'], {
    env: {},
    client: makeSendClient(calls2),
    stdout: io2.stdout,
    stderr: io2.stderr,
  });
  assert.equal(code, 0, io2.err);
  assert.equal(calls2.find((call) => call.kind === 'create').payload.data.receive_id, 'oc_image_lark_default_1');

  const explicitCalls = [];
  const explicitIo = captureIo();
  code = await imageMain(['--image', imageFile, '--chat-id', 'oc_image_explicit_1', '--json'], {
    env: { ...creds, FEISHU_CHAT_ID: 'oc_image_default_ignored' },
    client: makeSendClient(explicitCalls),
    stdout: explicitIo.stdout,
    stderr: explicitIo.stderr,
  });
  assert.equal(code, 0, explicitIo.err);
  assert.equal(explicitCalls.find((call) => call.kind === 'create').payload.data.receive_id, 'oc_image_explicit_1');

  const messageCalls = [];
  const messageIo = captureIo();
  code = await imageMain(['--image', imageFile, '--message-id', 'om_image_target_1', '--no-reaction', '--json'], {
    env: { ...creds, FEISHU_CHAT_ID: 'oc_image_default_ignored' },
    client: makeSendClient(messageCalls),
    stdout: messageIo.stdout,
    stderr: messageIo.stderr,
  });
  assert.equal(code, 0, messageIo.err);
  assert.equal(
    messageCalls.some((call) => call.kind === 'reply'),
    true,
  );
  assert.equal(
    messageCalls.some((call) => call.kind === 'create'),
    false,
  );
  assert.equal(messageCalls.find((call) => call.kind === 'reply').payload.path.message_id, 'om_image_target_1');

  const dryErrorIo = captureIo();
  code = await imageMain(['--image', imageFile, '--dry-run', '--json'], {
    env: { FEISHU_CHAT_ID: 'oc_image_never_dryrun' },
    stdout: dryErrorIo.stdout,
    stderr: dryErrorIo.stderr,
  });
  assert.equal(code, 2);
  assert.match(dryErrorIo.err, /One of --message-id or --chat-id is required/);
  assert.equal(dryErrorIo.out.includes('oc_image_never_dryrun'), false);

  const dryExplicitIo = captureIo();
  code = await imageMain(['--image', imageFile, '--chat-id', 'oc_image_explicit_dry', '--dry-run', '--json'], {
    env: { FEISHU_CHAT_ID: 'oc_image_never_dryrun' },
    stdout: dryExplicitIo.stdout,
    stderr: dryExplicitIo.stderr,
  });
  assert.equal(code, 0, dryExplicitIo.err);
  const dryExplicit = JSON.parse(dryExplicitIo.out);
  assert.deepEqual(dryExplicit.target, { type: 'chat', id: 'oc_image_explicit_dry' });
  assert.equal(dryExplicitIo.out.includes('oc_image_never_dryrun'), false);

  const invalidIo = captureIo();
  code = await imageMain(['--image', imageFile, '--json'], {
    env: { ...creds, FEISHU_CHAT_ID: 'bad-image-SENTINEL' },
    client: makeSendClient([]),
    stdout: invalidIo.stdout,
    stderr: invalidIo.stderr,
  });
  assert.equal(code, 2);
  assert.match(invalidIo.err, /FEISHU_CHAT_ID\/LARK_CHAT_ID/);
  assert.equal(`${invalidIo.out}${invalidIo.err}`.includes('bad-image-SENTINEL'), false);

  const missingIo = captureIo();
  code = await imageMain(['--image', imageFile, '--json'], {
    env: creds,
    client: makeSendClient([]),
    stdout: missingIo.stdout,
    stderr: missingIo.stderr,
  });
  assert.equal(code, 2);
  assert.match(missingIo.err, /One of --message-id or --chat-id is required/);
});

test('MCP send_decision_card live uses env/envFile default chat-id, explicit wins, and errors stay structured', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'mcp-chat-default-store.json');
  const calls = [];
  const server = createMcpServer({
    env: {
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret_test',
      FEISHU_CHAT_ID: 'oc_mcp_default_1',
      AGENT_HITL_STORE: storePath,
    },
    client: makeSendClient(calls),
    now: () => '2026-12-20T00:00:00.000Z',
  });
  const sent = await callMcpTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: mcpReviewInput('req_mcp_default_1'),
    dry_run: false,
  });
  assert.equal(sent.payload.ok, true, JSON.stringify(sent.payload));
  assert.equal(calls.find((call) => call.kind === 'create').payload.data.receive_id, 'oc_mcp_default_1');
  assert.equal(new HitlRequestStore({ filePath: storePath }).get('req_mcp_default_1').chat_id, 'oc_mcp_default_1');

  const envFile = writeFile(
    dir,
    'mcp-default.env',
    `LARK_APP_ID=app_test\nLARK_APP_SECRET=secret_test\nLARK_CHAT_ID=oc_mcp_lark_default_1\nAGENT_HITL_STORE=${storePath}\n`,
  );
  const calls2 = [];
  const serverFile = createMcpServer({
    env: {},
    envFile,
    client: makeSendClient(calls2),
    now: () => '2026-12-20T00:00:00.000Z',
  });
  const sentFile = await callMcpTool(serverFile, 2, 'send_decision_card', {
    template: 'pr-review',
    input: mcpReviewInput('req_mcp_default_2'),
    dry_run: false,
  });
  assert.equal(sentFile.payload.ok, true, JSON.stringify(sentFile.payload));
  assert.equal(calls2.find((call) => call.kind === 'create').payload.data.receive_id, 'oc_mcp_lark_default_1');

  const explicitCalls = [];
  const serverExplicit = createMcpServer({
    env: {
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret_test',
      FEISHU_CHAT_ID: 'oc_mcp_default_ignored',
      AGENT_HITL_STORE: storePath,
    },
    client: makeSendClient(explicitCalls),
    now: () => '2026-12-20T00:00:00.000Z',
  });
  const sentExplicit = await callMcpTool(serverExplicit, 3, 'send_decision_card', {
    template: 'pr-review',
    input: mcpReviewInput('req_mcp_explicit_1'),
    dry_run: false,
    chat_id: 'oc_mcp_explicit_1',
  });
  assert.equal(sentExplicit.payload.ok, true, JSON.stringify(sentExplicit.payload));
  assert.equal(explicitCalls.find((call) => call.kind === 'create').payload.data.receive_id, 'oc_mcp_explicit_1');

  const invalidServer = createMcpServer({
    env: {
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret_test',
      FEISHU_CHAT_ID: 'bad-mcp-SENTINEL',
      AGENT_HITL_STORE: storePath,
    },
    client: makeSendClient([]),
    now: () => '2026-12-20T00:00:00.000Z',
  });
  const invalid = await callMcpTool(invalidServer, 4, 'send_decision_card', {
    template: 'pr-review',
    input: mcpReviewInput('req_mcp_invalid_default'),
    dry_run: false,
  });
  assert.equal(invalid.result.isError, true);
  assert.equal(invalid.payload.ok, false);
  assert.equal(invalid.payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(invalid.payload.errors.some((entry) => entry.path === 'arguments.chat_id'));
  assert.ok(invalid.payload.errors.some((entry) => /FEISHU_CHAT_ID|lark_chat_id/i.test(entry.why)));
  assert.equal(JSON.stringify(invalid.response).includes('bad-mcp-SENTINEL'), false);

  const missingServer = createMcpServer({
    env: { LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret_test', AGENT_HITL_STORE: storePath },
    client: makeSendClient([]),
    now: () => '2026-12-20T00:00:00.000Z',
  });
  const missing = await callMcpTool(missingServer, 5, 'send_decision_card', {
    template: 'pr-review',
    input: mcpReviewInput('req_mcp_missing_default'),
    dry_run: false,
  });
  assert.equal(missing.result.isError, true);
  assert.equal(missing.payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(missing.payload.errors.some((entry) => entry.path === 'arguments.chat_id'));

  const dryIo = await callMcpTool(invalidServer, 6, 'send_decision_card', {
    template: 'pr-review',
    input: mcpReviewInput('req_mcp_dry_default'),
    dry_run: true,
  });
  assert.equal(dryIo.result.isError, false);
  assert.equal(dryIo.payload.ok, true);
  assert.equal(dryIo.payload.dry_run, true);
  assert.equal(JSON.stringify(dryIo.response).includes('bad-mcp-SENTINEL'), false);

  const sendTool = MCP_TOOLS.find((tool) => tool.name === 'send_decision_card');
  assert.deepEqual(Object.keys(sendTool.inputSchema.properties).sort(), [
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
});

// ── Codex Round 1 P1-2: dry-run explicit --env-file validation ─────────────

test('P1-2: reply/table/image dry-runs reject a missing explicit --env-file without writing or injecting defaults', async (t) => {
  const dir = tmpDir(t);
  const missing = path.join(dir, 'missing.env');
  const tableFile = writeFile(
    dir,
    'table.json',
    JSON.stringify({
      title: 'Dry-run table',
      columns: [{ name: 'service', display_name: 'Service' }],
      rows: [{ service: 'api' }],
    }),
  );
  const imageFile = writeChatPng(dir, 'dry-shot.png');
  const before = fs.readdirSync(dir).sort();
  const validEnv = writeFile(
    dir,
    'valid.env',
    `FEISHU_APP_ID=cli_test\nFEISHU_APP_SECRET=secret_test\nFEISHU_CHAT_ID=oc_never_injected_dry\nLARK_CHAT_ID=oc_lark_never_injected_dry\n`,
  );
  const afterWrite = fs.readdirSync(dir).sort();

  const cases = /** @type {any[]} */ ([
    [
      'agent-lark-reply',
      (io) => replyMain(['--text', 'hi', '--dry-run', '--env-file', missing, '--json'], io),
      (io) => replyMain(['--text', 'hi', '--dry-run', '--env-file', validEnv, '--json'], io),
      null,
    ],
    [
      'agent-lark-table',
      (io) => tableMain(['--table', tableFile, '--dry-run', '--env-file', missing, '--json'], io),
      (io) => tableMain(['--table', tableFile, '--dry-run', '--env-file', validEnv, '--json'], io),
      null,
    ],
    [
      'agent-lark-image',
      (io) =>
        imageMain(
          ['--image', imageFile, '--chat-id', 'oc_explicit_dry', '--dry-run', '--env-file', missing, '--json'],
          io,
        ),
      (io) =>
        imageMain(
          ['--image', imageFile, '--chat-id', 'oc_explicit_dry', '--dry-run', '--env-file', validEnv, '--json'],
          io,
        ),
      { type: 'chat', id: 'oc_explicit_dry' },
    ],
  ]);

  for (const [name, runMissing, runValid, expectedTarget] of cases) {
    const writes = [];
    const missingIo = captureIo();
    const missingCode = await runMissing({
      cwd: dir,
      env: { FEISHU_CHAT_ID: 'oc_env_never_dryrun' },
      client: makeSendClient(writes),
      stdout: missingIo.stdout,
      stderr: missingIo.stderr,
    });
    assert.equal(missingCode, 2, name);
    assert.equal(missingIo.out, '', name);
    assert.equal(missingIo.err.trim().split('\n').length, 1, name);
    assert.match(missingIo.err, /Env file not found/, name);
    assert.equal(writes.length, 0, name);
    assert.deepEqual(fs.readdirSync(dir).sort(), afterWrite, name);

    const validIo = captureIo();
    const validCode = await runValid({
      cwd: dir,
      env: { FEISHU_CHAT_ID: 'oc_env_never_dryrun' },
      client: makeSendClient(writes),
      stdout: validIo.stdout,
      stderr: validIo.stderr,
    });
    assert.equal(validCode, 0, `${name}: ${validIo.err}`);
    assert.equal(writes.length, 0, name);
    const preview = JSON.parse(validIo.out);
    assert.deepEqual(preview.target, expectedTarget, name);
    assert.equal(validIo.out.includes('oc_env_never_dryrun'), false, name);
    assert.equal(validIo.out.includes('oc_never_injected_dry'), false, name);
    assert.equal(validIo.out.includes('oc_lark_never_injected_dry'), false, name);
    assert.deepEqual(fs.readdirSync(dir).sort(), afterWrite, name);
  }

  // Targetless reply/table previews stay targetless even when the valid env file sets a chat id.
  for (const [name, argv, run] of /** @type {any[]} */ ([
    ['reply', ['--text', 'hi', '--dry-run', '--env-file', validEnv, '--json'], (args, io) => replyMain(args, io)],
    ['table', ['--table', tableFile, '--dry-run', '--env-file', validEnv, '--json'], (args, io) => tableMain(args, io)],
  ])) {
    const io = captureIo();
    const code = await run(argv, {
      cwd: dir,
      env: { FEISHU_CHAT_ID: 'oc_env_never_dryrun' },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, `${name}: ${io.err}`);
    assert.equal(JSON.parse(io.out).target, null, name);
    assert.equal(io.out.includes('oc_env_never_dryrun'), false, name);
    assert.equal(io.out.includes('oc_never_injected_dry'), false, name);
    assert.equal(io.out.includes('oc_lark_never_injected_dry'), false, name);
  }

  // Image dry-run still requires an explicit target even with a valid env file default.
  const imageTargetIo = captureIo();
  const imageTargetCode = await imageMain(['--image', imageFile, '--dry-run', '--env-file', validEnv, '--json'], {
    cwd: dir,
    env: {},
    stdout: imageTargetIo.stdout,
    stderr: imageTargetIo.stderr,
  });
  assert.equal(imageTargetCode, 2);
  assert.match(imageTargetIo.err, /One of --message-id or --chat-id is required/);
  assert.equal(imageTargetIo.out, '');
  assert.equal(imageTargetIo.err.includes('oc_never_injected_dry'), false);

  assert.deepEqual(fs.readdirSync(dir).sort(), afterWrite);
  assert.equal(fs.existsSync(missing), false);
  assert.ok(before.length >= 2);
});
