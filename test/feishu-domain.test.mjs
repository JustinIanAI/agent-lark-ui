import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  ConfigError,
  describeConfig,
  loadConfig,
} from '../src/config.mjs';
import { createFeishuClient, resolveSdkDomain } from '../src/sdk.mjs';
import { startBridge } from '../src/bridge.mjs';
import { createOutboxStore } from '../src/outbox-store.mjs';

const BASE_ENV = `LARK_APP_ID=cli_test_app
LARK_APP_SECRET=super-secret-value
AGENT_WEBHOOK_URL=https://agent.example.com/api/hooks/lark/very-secret-token
`;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-domain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeEnv(dir, contents) {
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, contents, 'utf8');
  return file;
}

function envObject(contents) {
  const env = {};
  for (const line of contents.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return env;
}

function captureLogger() {
  const lines = [];
  const push = (level) => (message, meta) => {
    lines.push(
      JSON.stringify({
        level,
        message,
        ...(meta && typeof meta === 'object' ? { meta } : {}),
      }),
    );
  };
  const logger = {
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
  };
  return { lines, logger };
}

function makeConfig(overrides = {}) {
  return {
    appId: 'cli_test',
    appSecret: 'app-secret-value',
    webhookUrl: 'https://agent.example.com/api/hooks/lark/top-secret-token',
    webhookDisplay: 'https://agent.example.com/...',
    webhookFormat: 'generic',
    webhookTimeoutMs: 15_000,
    webhookMaxRetries: 2,
    allowedOpenIds: ['ou_user'],
    allowedChatIds: [],
    groupRequireMention: true,
    ackEmoji: '',
    logLevel: 'debug',
    targetLabel: 'Agent',
    envFile: null,
    hitlStorePath: null,
    outboxPath: null,
    auditPath: null,
    inboundInboxDir: null,
    ...overrides,
  };
}

function makeFakeSdk() {
  const instances = {};
  class FakeClient {
    constructor(options) {
      this.options = options;
      instances.client = this;
      this.im = {
        messageReaction: { create: async () => ({ code: 0 }) },
        message: { patch: async () => ({ code: 0 }) },
      };
    }
  }
  class FakeEventDispatcher {
    constructor(options) {
      this.options = options;
    }
    register(handlers) {
      this.handlers = handlers;
      return this;
    }
  }
  class FakeWSClient {
    constructor(options) {
      this.options = options;
      instances.ws = this;
    }
    async start({ eventDispatcher }) {
      this.dispatcher = eventDispatcher;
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
    Domain: { Feishu: 0, Lark: 1 },
    LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 },
  };
  return { sdk, instances };
}

test('FEISHU_DOMAIN defaults to feishu when unset or empty', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);
  const config = loadConfig({ env: {}, envFile });
  assert.equal(config.feishuDomain, 'feishu');
  assert.equal(describeConfig(config).feishu_domain, 'feishu');
  assert.equal(Object.isFrozen(config), true);

  const emptyFile = writeEnv(dir, `${BASE_ENV}FEISHU_DOMAIN=\n`);
  assert.equal(loadConfig({ env: {}, envFile: emptyFile }).feishuDomain, 'feishu');
});

test('FEISHU_DOMAIN accepts lark trimmed and case-insensitively', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, `${BASE_ENV}FEISHU_DOMAIN= LARK \n`);
  const config = loadConfig({ env: {}, envFile });
  assert.equal(config.feishuDomain, 'lark');
  assert.equal(describeConfig(config).feishu_domain, 'lark');

  const upperFeishu = writeEnv(dir, `${BASE_ENV}FEISHU_DOMAIN=Feishu\n`);
  assert.equal(loadConfig({ env: {}, envFile: upperFeishu }).feishuDomain, 'feishu');
});

test('FEISHU_DOMAIN process env overrides env file and invalid values fail closed', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, `${BASE_ENV}FEISHU_DOMAIN=feishu\n`);
  const fromFile = loadConfig({ env: {}, envFile });
  assert.equal(fromFile.feishuDomain, 'feishu');
  const larkOverride = loadConfig({
    env: { ...envObject(BASE_ENV), FEISHU_DOMAIN: 'lark' },
    envFile,
  });
  assert.equal(larkOverride.feishuDomain, 'lark');

  const invalid = writeEnv(tempDir(t), `${BASE_ENV}FEISHU_DOMAIN=international\n`);
  assert.throws(
    () => loadConfig({ env: {}, envFile: invalid }),
    (error) =>
      error instanceof ConfigError &&
      /FEISHU_DOMAIN must be one of: feishu, lark\./.test(error.message),
  );
  assert.throws(
    () =>
      loadConfig({
        env: { ...envObject(BASE_ENV), FEISHU_DOMAIN: 'bogus' },
        envFile,
      }),
    (error) =>
      error instanceof ConfigError &&
      /FEISHU_DOMAIN must be one of: feishu, lark\./.test(error.message),
  );
  const serialized = JSON.stringify(describeConfig(loadConfig({ env: {}, envFile })));
  assert.equal(serialized.includes('super-secret-value'), false);
  assert.equal(serialized.includes('very-secret-token'), false);
});

test('resolveSdkDomain maps feishu/lark and only requires Domain.Lark for lark', () => {
  const feishuOnly = { Domain: { Feishu: 0 } };
  assert.equal(resolveSdkDomain(feishuOnly, {}), 0);
  assert.equal(resolveSdkDomain(feishuOnly, { feishuDomain: 'feishu' }), 0);
  assert.equal(resolveSdkDomain(feishuOnly, { feishuDomain: 'unknown' }), 0);
  assert.throws(
    () => resolveSdkDomain(feishuOnly, { feishuDomain: 'lark' }),
    /SDK Domain\.Lark is unavailable/,
  );

  const both = { Domain: { Feishu: 0, Lark: 1 } };
  assert.equal(resolveSdkDomain(both, { feishuDomain: 'lark' }), 1);
  assert.equal(resolveSdkDomain(both, { feishuDomain: 'feishu' }), 0);
  assert.equal(resolveSdkDomain(undefined, {}), undefined);
});

test('createFeishuClient passes the mapped SDK domain enum', () => {
  const calls = [];
  const sdk = {
    Domain: { Feishu: 0, Lark: 1 },
    Client: class {
      constructor(options) {
        calls.push(options);
      }
    },
    LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4 },
  };
  createFeishuClient(sdk, {
    appId: 'cli_x',
    appSecret: 'secret-x',
    logLevel: 'none',
    feishuDomain: 'lark',
  });
  createFeishuClient(sdk, {
    appId: 'cli_x',
    appSecret: 'secret-x',
    logLevel: 'silent',
  });
  assert.equal(calls[0].domain, 1);
  assert.equal(calls[0].appId, 'cli_x');
  assert.equal(calls[1].domain, 0);
});

test('startBridge maps default domain to Feishu and logs open.feishu.cn', async () => {
  const { sdk, instances } = makeFakeSdk();
  const { lines, logger } = captureLogger();
  const bridge = await startBridge({
    config: makeConfig(),
    logger,
    sdk,
    fetchImpl: async () => {
      throw new Error('fetch must not be called during startup');
    },
  });
  assert.equal(bridge.client.options.domain, 0);
  assert.equal(instances.ws.options.domain, 0);
  assert.equal(typeof instances.ws.dispatcher.handlers['im.message.receive_v1'], 'function');
  assert.equal(typeof instances.ws.dispatcher.handlers['card.action.trigger'], 'function');
  instances.ws.options.onReady();
  const output = lines.join('\n');
  assert.match(output, /Feishu\/Lark WebSocket connected \(open\.feishu\.cn\)/);
  assert.match(output, /"feishu_domain":"feishu"/);
  assert.equal(output.includes('top-secret-token'), false);
  assert.equal(output.includes('app-secret-value'), false);
});

test('startBridge maps lark config to Domain.Lark and logs open.larksuite.com', async () => {
  const { sdk, instances } = makeFakeSdk();
  const { lines, logger } = captureLogger();
  const bridge = await startBridge({
    config: makeConfig({ feishuDomain: 'lark' }),
    logger,
    sdk,
    fetchImpl: async () => {
      throw new Error('fetch must not be called during startup');
    },
  });
  assert.equal(bridge.client.options.domain, 1);
  assert.equal(instances.ws.options.domain, 1);
  instances.ws.options.onReady();
  const output = lines.join('\n');
  assert.match(output, /Feishu\/Lark WebSocket connected \(open\.larksuite\.com\)/);
  assert.match(output, /"feishu_domain":"lark"/);
  assert.equal(output.includes('top-secret-token'), false);
});

test('startBridge fails closed for lark when the fake SDK lacks Domain.Lark', async () => {
  const sdk = {
    Domain: { Feishu: 0 },
    Client: class {
      constructor() {
        throw new Error('client should not be constructed');
      }
    },
    EventDispatcher: class {},
    WSClient: class {},
  };
  await assert.rejects(
    () =>
      startBridge({
        config: makeConfig({ feishuDomain: 'lark' }),
        logger: captureLogger().logger,
        sdk,
      }),
    /SDK Domain\.Lark is unavailable/,
  );
});

function makeCountingSdk() {
  const instances = { clients: [], patchCalls: [] };
  class CountingClient {
    constructor(options) {
      this.options = options;
      instances.clients.push(this);
      this.im = {
        message: {
          patch: async (arg) => {
            instances.patchCalls.push(arg);
            return { code: 0 };
          },
        },
      };
    }
  }
  return {
    sdk: {
      Domain: { Feishu: 0, Lark: 1 },
      LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 },
      Client: CountingClient,
    },
    instances,
  };
}

function seedCardPatchOutbox(outboxPath, requestId) {
  const store = createOutboxStore({ filePath: outboxPath });
  store.enqueueUnique('card_patch', {
    request_id: requestId,
    message_id: 'om_outbox_domain',
    target_state: 'resolved',
    card_revision: 'rev1',
    payload: {
      messageId: 'om_outbox_domain',
      card: { request_id: requestId },
      targetState: 'resolved',
      cardRevision: 'rev1',
    },
  });
  return store;
}

test('--outbox-drain fails closed on invalid FEISHU_DOMAIN before claiming card_patch', async (t) => {
  const dir = tempDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const outboxPath = path.join(dir, 'outbox.json');
  seedCardPatchOutbox(outboxPath, 'req_invalid_domain_env');
  const { sdk, instances } = makeCountingSdk();
  const stdout = [];
  const stderr = [];

  const { main } = await import('../src/decision-send-cli.mjs');
  const code = await main(
    ['--outbox-drain', '--store', storePath, '--json'],
    {
      stdout: { write: (value) => stdout.push(value) },
      stderr: { write: (value) => stderr.push(value) },
      env: {
        LARK_APP_ID: 'cli_test',
        LARK_APP_SECRET: 'super-secret-value',
        FEISHU_DOMAIN: 'not-a-domain',
        AGENT_OUTBOX_PATH: outboxPath,
        AGENT_WEBHOOK_URL: '',
      },
      sdk,
    },
  );

  assert.equal(code, 2);
  assert.match(stderr.join(''), /FEISHU_DOMAIN must be one of: feishu, lark\./);
  assert.equal(stdout.join(''), '');
  assert.equal(instances.clients.length, 0, 'SDK Client must not be constructed');
  assert.equal(instances.patchCalls.length, 0, 'im.message.patch must not be called');
  const status = createOutboxStore({ filePath: outboxPath, readOnly: true }).status();
  assert.equal(status.delivered, 0);
  assert.equal(status.in_flight, 0);
  assert.equal(status.pending, 1, 'entry must remain unclaimed');
});

test('--outbox-drain fails closed on invalid FEISHU_DOMAIN from --env-file before claiming', async (t) => {
  const dir = tempDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const outboxPath = path.join(dir, 'outbox.json');
  seedCardPatchOutbox(outboxPath, 'req_invalid_domain_file');
  const envFile = writeEnv(
    dir,
    `LARK_APP_ID=cli_test
LARK_APP_SECRET=super-secret-value
FEISHU_DOMAIN=not-a-domain
`,
  );
  const { sdk, instances } = makeCountingSdk();
  const stdout = [];
  const stderr = [];

  const { main } = await import('../src/decision-send-cli.mjs');
  const code = await main(
    ['--outbox-drain', '--store', storePath, '--env-file', envFile, '--json'],
    {
      stdout: { write: (value) => stdout.push(value) },
      stderr: { write: (value) => stderr.push(value) },
      env: { AGENT_OUTBOX_PATH: outboxPath, AGENT_WEBHOOK_URL: '' },
      sdk,
    },
  );

  assert.equal(code, 2);
  assert.match(stderr.join(''), /FEISHU_DOMAIN must be one of: feishu, lark\./);
  assert.equal(stdout.join(''), '');
  assert.equal(instances.clients.length, 0, 'SDK Client must not be constructed');
  assert.equal(instances.patchCalls.length, 0, 'im.message.patch must not be called');
  const status = createOutboxStore({ filePath: outboxPath, readOnly: true }).status();
  assert.equal(status.delivered, 0);
  assert.equal(status.in_flight, 0);
  assert.equal(status.pending, 1, 'entry must remain unclaimed');
});

test('--outbox-drain passes resolved lark domain to the card_patch client', async (t) => {
  const dir = tempDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const outboxPath = path.join(dir, 'outbox.json');
  seedCardPatchOutbox(outboxPath, 'req_lark_domain_drain');
  const { sdk, instances } = makeCountingSdk();
  const stdout = [];
  const stderr = [];

  const { main } = await import('../src/decision-send-cli.mjs');
  const code = await main(
    ['--outbox-drain', '--store', storePath, '--json'],
    {
      stdout: { write: (value) => stdout.push(value) },
      stderr: { write: (value) => stderr.push(value) },
      env: {
        LARK_APP_ID: 'cli_test',
        LARK_APP_SECRET: 'super-secret-value',
        FEISHU_DOMAIN: 'lark',
        AGENT_OUTBOX_PATH: outboxPath,
        AGENT_WEBHOOK_URL: '',
      },
      sdk,
    },
  );

  assert.equal(code, 0, stderr.join(''));
  assert.equal(instances.clients.length, 1);
  assert.equal(instances.clients[0].options.domain, 1);
  assert.equal(instances.patchCalls.length, 1);
  assert.equal(instances.patchCalls[0].path.message_id, 'om_outbox_domain');
  const status = createOutboxStore({ filePath: outboxPath, readOnly: true }).status();
  assert.equal(status.delivered, 1);
});

test('--outbox-drain keeps credential-less webhook-only drain working without FEISHU_DOMAIN', async (t) => {
  const dir = tempDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const outboxPath = path.join(dir, 'outbox.json');
  const store = createOutboxStore({ filePath: outboxPath });
  store.enqueueUnique('webhook', {
    request_id: 'req_webhook_no_creds',
    execution_id: null,
  });

  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const { sdk, instances } = makeCountingSdk();
  const stdout = [];
  const stderr = [];

  try {
    const { main } = await import('../src/decision-send-cli.mjs');
    const code = await main(
      ['--outbox-drain', '--store', storePath, '--json'],
      {
        stdout: { write: (value) => stdout.push(value) },
        stderr: { write: (value) => stderr.push(value) },
        env: {
          AGENT_OUTBOX_PATH: outboxPath,
          AGENT_WEBHOOK_URL: `http://127.0.0.1:${port}/hook`,
        },
        sdk,
      },
    );
    assert.equal(code, 0, stderr.join(''));
    assert.ok(hits >= 1, 'expected webhook delivery');
    assert.equal(instances.clients.length, 0);
    const status = createOutboxStore({ filePath: outboxPath, readOnly: true }).status();
    assert.equal(status.delivered, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
