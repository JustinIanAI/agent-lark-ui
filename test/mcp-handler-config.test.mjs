import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveHandlerConfig } from '../src/mcp/handlers/config.mjs';
import { createLifecycleHandlers } from '../src/mcp/handlers/lifecycle.mjs';

function makeCtx(overrides = {}) {
  const remembered = [];
  const baseSecrets = overrides.baseSecrets ?? ['secret_sentinel'];
  const ctx = {
    env: {},
    configuredConfig: null,
    serverOptions: {},
    hasChannel: () => false,
    sanitizer: {
      rememberConfig(cfg) {
        remembered.push(cfg);
      },
      activeSecrets() {
        return baseSecrets;
      },
    },
    ...overrides,
  };
  return { ctx, remembered };
}

test('resolveHandlerConfig returns configuredConfig and calls rememberConfig', () => {
  const configuredConfig = { appId: 'cli_1', appSecret: 'sec_1' };
  const { ctx, remembered } = makeCtx({ configuredConfig });

  const res = resolveHandlerConfig(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.config, configuredConfig);
  assert.deepEqual(remembered, [configuredConfig]);
});

test('resolveHandlerConfig loads config from env and calls rememberConfig', () => {
  const { ctx, remembered } = makeCtx({
    env: {
      LARK_APP_ID: 'cli_from_env',
      LARK_APP_SECRET: 'sec_from_env',
    },
  });

  const res = resolveHandlerConfig(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.config.appId, 'cli_from_env');
  assert.equal(res.config.appSecret, 'sec_from_env');
  assert.equal(remembered.length, 1);
  assert.equal(remembered[0], res.config);
});

test('resolveHandlerConfig returns ok: false with error and baseSecrets when loadConfig fails without fallback', () => {
  const { ctx } = makeCtx({
    env: {},
    serverOptions: { client: { im: {} } },
    baseSecrets: ['s1', 's2'],
  });

  // Default allowInjectedClient=false does not bypass CONFIG_ERROR for serverOptions.client
  const res = resolveHandlerConfig(ctx);
  assert.equal(res.ok, false);
  assert.ok(res.error instanceof Error);
  assert.deepEqual(res.baseSecrets, ['s1', 's2']);
});

test('resolveHandlerConfig allows fallback when hasChannel() is true', () => {
  const { ctx } = makeCtx({
    env: {},
    hasChannel: () => true,
  });

  const res = resolveHandlerConfig(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.config, null);
});

test('resolveHandlerConfig allows fallback when allowInjectedClient is true and serverOptions.client is set', () => {
  const { ctx } = makeCtx({
    env: {},
    serverOptions: { client: { im: {} } },
  });

  const allowed = resolveHandlerConfig(ctx, { allowInjectedClient: true });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.config, null);

  const withoutClient = resolveHandlerConfig(makeCtx({ env: {}, serverOptions: {} }).ctx, {
    allowInjectedClient: true,
  });
  assert.equal(withoutClient.ok, false);
  assert.ok(withoutClient.error instanceof Error);
});

test('runLifecycleTool splits CRLF config errors cleanly on the first line', async () => {
  const handlers = createLifecycleHandlers({
    env: {},
    configuredConfig: {
      get appId() {
        return 'cli_x';
      },
    },
    serverOptions: {},
    clock: () => Date.now(),
    resolveStorePath: () => '/tmp/unused-store.json',
    hasChannel: () => false,
    resolveChannel: async () => {
      throw new Error('should not reach resolveChannel');
    },
    sanitizer: {
      rememberConfig() {
        throw new Error('first line secret_tok\r\nsecond line');
      },
      activeSecrets() {
        return ['secret_tok'];
      },
    },
  });

  const res = /** @type {any} */ (
    await handlers.invalidate_decision_card({
      request_id: 'req_crlf_1',
      dry_run: false,
    })
  );
  assert.equal(res.ok, false);
  assert.equal(res.code, 'CONFIG_ERROR');
  assert.equal(res.message, 'first line [REDACTED]');
  assert.equal(res.message.includes('\r'), false);
  assert.equal(res.message.includes('\n'), false);
});
