import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_FEISHU_API_TIMEOUT_MS, createFeishuClient, createTimeoutHttpInstance, loadSdk } from '../src/sdk.mjs';
import { startBridge } from '../src/bridge.mjs';
import { createLogger } from '../src/logger.mjs';

function makeFakeHttpInstance({ asFunction = true } = {}) {
  const calls = [];
  const base = asFunction
    ? function fakeAxios(opts) {
        calls.push({ method: 'call', opts });
        return Promise.resolve({ ok: true });
      }
    : {};
  base.defaults = { timeout: 0 };
  base.request = async (opts) => {
    calls.push({ method: 'request', opts });
    return { ok: true, opts };
  };
  for (const method of ['get', 'delete', 'head', 'options']) {
    base[method] = async (url, opts) => {
      calls.push({ method, url, opts });
      return { ok: true, opts };
    };
  }
  for (const method of ['post', 'put', 'patch']) {
    base[method] = async (url, data, opts) => {
      calls.push({ method, url, data, opts });
      return { ok: true, opts };
    };
  }
  return { base, calls };
}

test('createFeishuClient wraps sdk.defaultHttpInstance with per-request timeout without mutating defaults', async () => {
  const { base, calls } = makeFakeHttpInstance({ asFunction: true });
  const clientOptions = [];
  const sdk = {
    Domain: { Feishu: 0, Lark: 1 },
    LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4 },
    defaultHttpInstance: base,
    Client: class {
      constructor(options) {
        clientOptions.push(options);
        this.options = options;
      }
    },
  };

  createFeishuClient(sdk, {
    appId: 'cli_a',
    appSecret: 'sec_a',
    logLevel: 'silent',
  });
  createFeishuClient(sdk, {
    appId: 'cli_b',
    appSecret: 'sec_b',
    logLevel: 'silent',
    feishuApiTimeoutMs: 4321,
  });

  assert.equal(base.defaults.timeout, 0, 'shared defaultHttpInstance.defaults must not be mutated');
  assert.equal(clientOptions.length, 2);
  assert.equal(typeof clientOptions[0].httpInstance?.request, 'function');
  assert.equal(typeof clientOptions[1].httpInstance?.request, 'function');

  const reqOpts = { url: '/open-apis/im/v1/messages', method: 'POST' };
  await clientOptions[0].httpInstance.request(reqOpts);
  assert.equal('timeout' in reqOpts, false, 'caller request options must not be mutated');
  assert.equal(calls[0].opts.timeout, DEFAULT_FEISHU_API_TIMEOUT_MS);

  await clientOptions[1].httpInstance.post('/open-apis/auth/v3/tenant_access_token/internal', {
    app_id: 'cli_b',
  });
  assert.equal(calls[1].method, 'post');
  assert.equal(calls[1].opts.timeout, 4321);

  await clientOptions[1].httpInstance.get('/open-apis/im/v1/messages', { timeout: 0 });
  assert.equal(calls[2].method, 'get');
  assert.equal(calls[2].opts.timeout, 4321, 'zero timeout is replaced by configured timeout');

  await clientOptions[1].httpInstance.get('/open-apis/im/v1/messages', { timeout: 9000 });
  assert.equal(calls[3].opts.timeout, 9000, 'explicit positive per-request timeout is preserved');

  assert.equal(base.defaults.timeout, 0);
});

test('createFeishuClient omits httpInstance when sdk.defaultHttpInstance is absent', () => {
  const clientOptions = [];
  const sdk = {
    Domain: { Feishu: 0, Lark: 1 },
    LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4 },
    Client: class {
      constructor(options) {
        clientOptions.push(options);
      }
    },
  };

  createFeishuClient(sdk, {
    appId: 'cli_fake',
    appSecret: 'sec_fake',
    logLevel: 'silent',
    feishuApiTimeoutMs: 5000,
  });

  assert.equal(clientOptions.length, 1);
  assert.equal('httpInstance' in clientOptions[0], false);
});

test('createTimeoutHttpInstance does not retry failed requests', async () => {
  let attempts = 0;
  const base = {
    request: async () => {
      attempts += 1;
      throw new Error('simulated timeout');
    },
  };
  const wrapped = createTimeoutHttpInstance(base, 2500);
  await assert.rejects(() => wrapped.request({ url: '/test' }), /simulated timeout/);
  assert.equal(attempts, 1);
});

test('createFeishuClient works with real @larksuiteoapi/node-sdk without mutating defaultHttpInstance', async () => {
  const sdk = await loadSdk();
  const beforeTimeout = sdk.defaultHttpInstance.defaults.timeout;
  const client = createFeishuClient(sdk, {
    appId: 'cli_real_test',
    appSecret: 'sec_real_test',
    logLevel: 'silent',
    feishuApiTimeoutMs: 7777,
  });

  assert.equal(sdk.defaultHttpInstance.defaults.timeout, beforeTimeout);
  assert.notEqual(client.httpInstance, sdk.defaultHttpInstance);
  assert.equal(typeof client.httpInstance.request, 'function');
  assert.equal(typeof client.httpInstance.post, 'function');
});

test('startBridge constructs its Feishu client through createFeishuClient with httpInstance timeout', async () => {
  const { base, calls } = makeFakeHttpInstance({ asFunction: true });
  /** @type {any} */
  let capturedClientOptions = null;
  const sdk = {
    Domain: { Feishu: 0, Lark: 1 },
    LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4 },
    defaultHttpInstance: base,
    Client: class {
      constructor(options) {
        capturedClientOptions = options;
        this.options = options;
      }
    },
    EventDispatcher: class {
      register() {
        return this;
      }
    },
    WSClient: class {
      async start() {}
    },
  };

  const bridge = await startBridge({
    config: {
      appId: 'cli_bridge',
      appSecret: 'sec_bridge',
      feishuDomain: 'feishu',
      feishuApiTimeoutMs: 6543,
      webhookUrl: 'https://agent.example.com/hook',
      webhookDisplay: 'https://agent.example.com/...',
      webhookFormat: 'generic',
      webhookTimeoutMs: 15_000,
      allowedOpenIds: ['ou_1'],
      allowedSenderOpenIds: ['ou_1'],
      allowedChatIds: [],
      groupRequireMention: true,
      ackEmoji: '',
      doneEmoji: '',
      logLevel: 'silent',
      hitlStorePath: null,
      mediaEnabled: false,
    },
    logger: createLogger(/** @type {any} */ ({ level: 'silent', stream: { write() {} } })),
    sdk,
    fetchImpl: async () => {
      throw new Error('unexpected fetch');
    },
  });
  bridge.stopBackgroundTimers();

  assert.ok(capturedClientOptions?.httpInstance, 'startBridge must pass timeout httpInstance');
  await capturedClientOptions.httpInstance.request({ url: '/open-apis/im/v1/messages' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.timeout, 6543);
  assert.equal(base.defaults.timeout, 0);
});
