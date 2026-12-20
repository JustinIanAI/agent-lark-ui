import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ConfigError,
  loadConfig,
  resolveEnvFilePath,
} from '../src/config.mjs';
import { runBridgeCli } from '../src/bridge-cli.mjs';
import { handleMcpCli } from '../src/mcp-cli.mjs';
import { MCP_TOOLS, createMcpServer } from '../src/mcp-server.mjs';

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

  assert.equal(
    resolveEnvFilePath({ explicitPath: explicit, env: all, cwd, packageRoot: pkgRoot }),
    explicit,
  );
  assert.equal(
    resolveEnvFilePath({ env: all, cwd, packageRoot: pkgRoot }),
    agent,
  );
  assert.equal(
    resolveEnvFilePath({
      env: { FEISHU_ENV_FILE: feishu, FEISHU_BRIDGE_ENV_FILE: legacy },
      cwd,
      packageRoot: pkgRoot,
    }),
    feishu,
  );
  assert.equal(
    resolveEnvFilePath({ env: { FEISHU_BRIDGE_ENV_FILE: legacy }, cwd, packageRoot: pkgRoot }),
    legacy,
  );
  assert.equal(
    resolveEnvFilePath({ env: {}, cwd, packageRoot: pkgRoot }),
    cwdEnv,
  );

  fs.rmSync(cwdEnv);
  assert.equal(
    resolveEnvFilePath({ env: {}, cwd, packageRoot: pkgRoot }),
    pkgEnv,
  );

  fs.rmSync(pkgEnv);
  assert.equal(resolveEnvFilePath({ env: {}, cwd, packageRoot: pkgRoot }), null);

  // Legacy variable alone still resolves.
  assert.equal(
    resolveEnvFilePath({ env: { FEISHU_BRIDGE_ENV_FILE: legacy }, cwd, packageRoot: pkgRoot }),
    legacy,
  );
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
    (error) => error instanceof ConfigError && /not found/.test(error.message),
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
    (error) => error instanceof ConfigError && /LARK_APP_ID/.test(error.message),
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
  for (const argv of [
    ['--env-file', '/tmp/custom-bridge.env'],
    ['--env-file=/tmp/custom-bridge.env'],
  ]) {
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
  assert.equal(version.stdout.text, '0.9.1\n');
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

test('handleMcpCli forwards --env-file to runMcpStdio and keeps no-arg path', async () => {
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

  assert.equal(await handleMcpCli(['--env-file', '/tmp/mcp.env'], io), 0);
  assert.equal(await handleMcpCli(['--env-file=/tmp/mcp-two.env'], io), 0);
  assert.equal(await handleMcpCli([], io), 0);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].envFile, '/tmp/mcp.env');
  assert.deepEqual(calls[0].env, { TEST_ENV: '1' });
  assert.equal(calls[1].envFile, '/tmp/mcp-two.env');
  assert.equal(calls[2].envFile, undefined);
  assert.equal(stderr.text, '');

  for (const argv of [['--bogus'], ['--env-file'], ['--env-file='], ['--env-file', '/tmp/a.env', 'extra'], ['positional']]) {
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

test('createMcpServer loads credentials from the envFile given through the MCP CLI', async (t) => {
  const dir = tmpDir(t);
  const envFile = writeFile(
    dir,
    'mcp.env',
    `LARK_APP_ID=cli_env_file_app\nLARK_APP_SECRET=env-file-secret-sentinel\n`,
  );
  const storePath = path.join(dir, 'mcp-store.json');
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
  const server = createMcpServer({ env: {}, envFile, client, now: () => '2026-12-20T00:00:00.000Z' });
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

  // The MCP tools list is untouched in B1.
  assert.equal(MCP_TOOLS.length, 10);
});
