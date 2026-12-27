import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CHANNEL_INTERFACE_VERSION,
  ChannelAdapterError,
  createChannelRegistry,
  createFeishuChannel,
  defineChannelAdapter,
} from '../src/channels/index.mjs';
import { MAX_MCP_LINE_BYTES, createMcpServer, runMcpStdio } from '../src/mcp-server.mjs';
import { registerTemplate } from '../src/index.mjs';

const APP_SECRET = 'mcp-secret-r1-value';
const WEBHOOK_URL = 'https://open.feishu.cn/open-apis/bot/v2/hook/mcp-hook-secret-r1';

registerTemplate({
  name: 'leak-r1',
  version: '1.0',
  description: 'Round 1 error scrub test template',
  compile(input) {
    if (input?.mode === 'throw') {
      throw new Error(`compile exploded ${APP_SECRET} ${WEBHOOK_URL}\n    at secretFrame (/tmp/leak.mjs:1:1)`);
    }
    return {
      ok: false,
      code: 'MISSING_REQUIRED_EVIDENCE',
      template: 'leak-r1',
      missing: [
        {
          field: 'x',
          why: `missing ${APP_SECRET} ${WEBHOOK_URL}`,
        },
      ],
      errors: [
        {
          field: 'x',
          code: 'MISSING',
          why: `boom ${APP_SECRET}`,
        },
      ],
    };
  },
});

function makeDemoDefinition(id = 'demo') {
  return {
    id,
    capabilities: {
      channel: id,
      display_name: 'Demo Channel',
      interface_version: CHANNEL_INTERFACE_VERSION,
      card_schema: '2.0',
      protocols: ['demo_v1'],
      features: {
        send_card: true,
        patch_card: true,
        reply: true,
        reactions: true,
        decision_cards: false,
        images: false,
        tables: false,
        forms: false,
      },
    },
    async sendCard() {},
    async sendDecisionCard() {},
    async patchCard() {},
    async reply() {},
    async addReaction() {},
    async removeReaction() {},
    async completeReaction() {},
    validateChatId() {
      return true;
    },
    validateApproverId() {
      return true;
    },
  };
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-r1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('P2-1 MCP stdio enforces MAX_MCP_LINE_BYTES, discards oversized frames and recovers', async () => {
  assert.equal(MAX_MCP_LINE_BYTES, 1024 * 1024);
  const server = createMcpServer({ env: {} });
  const oversizedPayload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'ping',
    pad: 'x'.repeat(MAX_MCP_LINE_BYTES),
  });
  const direct = await server.handleLine(oversizedPayload);
  assert.equal(direct.id, null);
  assert.equal(direct.error.code, -32600);

  const ping = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' });
  const oversized1 = JSON.stringify({
    jsonrpc: '2.0',
    id: 99,
    method: 'ping',
    pad: 'y'.repeat(MAX_MCP_LINE_BYTES + 512),
  });
  const oversized2 = JSON.stringify({
    jsonrpc: '2.0',
    id: 100,
    method: 'ping',
    pad: 'z'.repeat(MAX_MCP_LINE_BYTES + 512),
  });
  const wire = Buffer.from(`${oversized1}\n${ping}\n${oversized2}`, 'utf8');
  async function* chunks() {
    for (let offset = 0; offset < wire.length; offset += 65536) {
      yield wire.subarray(offset, Math.min(offset + 65536, wire.length));
    }
  }
  let out = '';
  const code = await runMcpStdio({
    stdin: chunks(),
    stdout: {
      write(chunk) {
        out += chunk;
        return true;
      },
    },
    env: {},
  });
  assert.equal(code, 0);
  assert.ok(out.length < 2000, `oversized frames must not be echoed (${out.length})`);
  const responses = out
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(responses.length, 3);
  assert.equal(responses[0].id, null);
  assert.equal(responses[0].error.code, -32600);
  assert.deepEqual(responses[1], {
    jsonrpc: '2.0',
    id: 7,
    result: {},
  });
  assert.equal(responses[2].id, null);
  assert.equal(responses[2].error.code, -32600);
});

test('P2-2 ping and notifications/initialized validate params fail-closed', async () => {
  const server = createMcpServer({ env: {} });
  for (const [index, badParams] of [[], 'nope', 42, null].entries()) {
    const response = await server.handleMessage({
      jsonrpc: '2.0',
      id: `ping-bad-${index}`,
      method: 'ping',
      params: badParams,
    });
    assert.equal(response.error?.code, -32602);
    assert.equal(response.error?.message, 'Invalid params');
  }
  assert.deepEqual(
    (
      await server.handleMessage({
        jsonrpc: '2.0',
        id: 'ping-ok',
        method: 'ping',
        params: {},
      })
    ).result,
    {},
  );

  for (const badParams of [[], 'nope', 42, null]) {
    await assert.doesNotReject(async () => {
      const withId = await server.handleMessage({
        jsonrpc: '2.0',
        id: 'notify-bad',
        method: 'notifications/initialized',
        params: badParams,
      });
      assert.equal(withId.error?.code, -32602);
      const withoutId = await server.handleMessage({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: badParams,
      });
      assert.equal(withoutId?.error?.code, -32602);
    });
  }
  assert.equal(
    await server.handleMessage({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    }),
    null,
  );
});

test('P2-3 channel registry and Feishu capabilities are deeply frozen with insulated methods', async () => {
  const { client } = {
    client: {
      im: {
        message: {
          async create() {
            return { code: 0, data: { message_id: 'om_1' } };
          },
          async patch() {
            return { code: 0, data: {} };
          },
        },
        messageReaction: {},
      },
    },
  };
  const channel = createFeishuChannel({ client });
  assert.equal(Object.isFrozen(channel.capabilities), true);
  assert.equal(Object.isFrozen(channel.capabilities.protocols), true);
  assert.equal(Object.isFrozen(channel.capabilities.features), true);
  for (const method of [
    'sendCard',
    'patchCard',
    'sendDecisionCard',
    'reply',
    'addReaction',
    'removeReaction',
    'completeReaction',
    'validateChatId',
    'validateApproverId',
  ]) {
    assert.equal(Object.isFrozen(channel[method]), true, method);
    assert.throws(() => {
      channel[method].tampered = true;
    }, TypeError);
  }
  assert.throws(() => channel.capabilities.protocols.push('evil'), TypeError);

  const source = {
    ...makeDemoDefinition('copy'),
    metadata: {
      labels: ['a'],
      nested: { count: 1 },
    },
  };
  const frozen = defineChannelAdapter(source);
  source.metadata.labels.push('b');
  source.metadata.nested.count = 2;
  assert.deepEqual(frozen.metadata.labels, ['a']);
  assert.equal(frozen.metadata.nested.count, 1);
  assert.equal(Object.isFrozen(frozen.metadata), true);
  assert.equal(Object.isFrozen(frozen.metadata.labels), true);
  assert.equal(Object.isFrozen(frozen.metadata.nested), true);

  const originalThis = [];
  const thisDefinition = {
    ...makeDemoDefinition('thischeck'),
    marker: 'original',
    async sendCard() {
      originalThis.push(this);
      return this.marker;
    },
  };
  const frozenThis = defineChannelAdapter(thisDefinition);
  assert.equal(Object.isFrozen(frozenThis.sendCard), true);
  assert.equal(await frozenThis.sendCard(), 'original');
  assert.equal(originalThis[0], frozenThis);

  // Shallow-frozen attacker that used to bypass normalization in the registry.
  const mutableProtocols = ['demo_v1'];
  const mutableMethod = async function () {
    return this.id;
  };
  const attackerCapabilities = {
    channel: 'demo',
    display_name: 'Demo',
    interface_version: CHANNEL_INTERFACE_VERSION,
    card_schema: '2.0',
    protocols: mutableProtocols,
    features: Object.freeze({ ...makeDemoDefinition().capabilities.features }),
  };
  Object.freeze(attackerCapabilities);
  const attacker = {
    id: 'demo',
    capabilities: attackerCapabilities,
    sendCard: mutableMethod,
    sendDecisionCard: async () => {},
    patchCard: async () => {},
    reply: async () => {},
    addReaction: async () => {},
    removeReaction: async () => {},
    completeReaction: async () => {},
    validateChatId: () => true,
    validateApproverId: () => true,
  };
  Object.freeze(attacker);

  const registry = createChannelRegistry();
  for (const method of ['register', 'has', 'get', 'list', 'capabilities']) {
    assert.equal(Object.isFrozen(registry[method]), true, method);
  }
  const registered = registry.register(attacker);
  assert.notEqual(registered, attacker);
  assert.equal(Object.isFrozen(registered), true);
  assert.equal(Object.isFrozen(registered.capabilities), true);
  assert.equal(Object.isFrozen(registered.capabilities.protocols), true);
  assert.equal(Object.isFrozen(registered.sendCard), true);
  assert.notEqual(registered.sendCard, mutableMethod);
  mutableProtocols.push('evil');
  assert.deepEqual(registered.capabilities.protocols, ['demo_v1']);
  assert.deepEqual(registry.get('demo').capabilities.protocols, ['demo_v1']);
  assert.throws(() => registered.capabilities.protocols.push('evil'), TypeError);
  assert.throws(() => {
    registered.sendCard.tampered = true;
  }, TypeError);
  assert.equal(await registered.sendCard(), 'demo');
});

test('P2-4 Feishu completeReaction errors and other messages scrub appSecret and webhookUrl', async () => {
  const appSecret = 'feishu-channel-app-secret-r1';
  const webhookUrl = 'https://open.feishu.cn/open-apis/bot/v2/hook/channel-hook-secret-r1';
  const client = {
    im: {
      message: {
        async create() {
          return { code: 0, data: { message_id: 'om_1' } };
        },
        async patch() {
          return { code: 0, data: {} };
        },
      },
      messageReaction: {
        async create() {
          throw new Error(`reaction create leaked ${appSecret} ${webhookUrl}`);
        },
        async delete() {
          throw new Error(`reaction delete leaked ${appSecret} ${webhookUrl}`);
        },
        async list() {
          throw new Error(`reaction list leaked ${appSecret} ${webhookUrl}`);
        },
      },
    },
  };
  const channel = createFeishuChannel({
    client,
    config: { appSecret, webhookUrl },
  });
  const warnings = [];
  const logger = {
    prefix: 'audit',
    warn(message, meta) {
      warnings.push(
        `${this.prefix}:${message}:${meta?.error?.message ?? ''}:${JSON.stringify(meta?.error ?? {})}:${meta?.error ?? ''}`,
      );
    },
  };
  const result = await channel.completeReaction({
    messageId: 'om_secret',
    workingEmoji: 'OnIt',
    doneEmoji: 'DONE',
    logger,
  });
  assert.equal(result.ok, false);
  for (const text of [JSON.stringify(result), warnings.join('\n')]) {
    assert.equal(text.includes(appSecret), false);
    assert.equal(text.includes(webhookUrl), false);
    assert.match(text, /\[REDACTED\]/);
  }
  assert.ok(warnings.some((line) => line.startsWith('audit:')));

  await assert.rejects(
    () => channel.addReaction('om_1', 'OnIt'),
    (error) => {
      assert.ok(error instanceof ChannelAdapterError);
      assert.equal(error.message.includes(appSecret), false);
      assert.equal(error.message.includes(webhookUrl), false);
      assert.match(error.message, /\[REDACTED\]/);
      return true;
    },
  );
});

test('P2-5 all MCP tool and compile errors scrub known secrets without stacks', async (t) => {
  const env = {
    LARK_APP_ID: 'cli_test_app',
    LARK_APP_SECRET: APP_SECRET,
    AGENT_WEBHOOK_URL: WEBHOOK_URL,
  };
  const server = createMcpServer({ env });

  for (const mode of ['throw', 'return']) {
    const response = await server.handleMessage({
      jsonrpc: '2.0',
      id: `compile-${mode}`,
      method: 'tools/call',
      params: {
        name: 'send_decision_card',
        arguments: {
          template: 'leak-r1',
          input: { mode },
          dry_run: true,
        },
      },
    });
    const text = JSON.stringify(response);
    assert.equal(response.result.isError, true);
    assert.equal(text.includes(APP_SECRET), false);
    assert.equal(text.includes(WEBHOOK_URL), false);
    assert.match(text, /\[REDACTED\]/);
    assert.equal(/\n\s+at\s/.test(text), false);
    assert.equal(text.includes('secretFrame'), false);
    assert.equal(response.result.structuredContent.stack, undefined);
  }

  const badArgs = await server.handleMessage({
    jsonrpc: '2.0',
    id: 'bad-args',
    method: 'tools/call',
    params: {
      name: 'send_decision_card',
      arguments: {
        template: 'leak-r1',
        input: { mode: 'return' },
        dry_run: true,
        [APP_SECRET]: true,
      },
    },
  });
  const badArgsText = JSON.stringify(badArgs);
  assert.equal(badArgs.result.isError, true);
  assert.equal(badArgsText.includes(APP_SECRET), false);
  assert.match(badArgsText, /\[REDACTED\]/);

  const unknownTool = await server.handleMessage({
    jsonrpc: '2.0',
    id: 'unknown-tool',
    method: 'tools/call',
    params: {
      name: `ghost-${APP_SECRET}`,
      arguments: {},
    },
  });
  const unknownToolText = JSON.stringify(unknownTool);
  assert.equal(unknownTool.error.code, -32602);
  assert.equal(unknownToolText.includes(APP_SECRET), false);
  assert.match(unknownTool.error.message, /\[REDACTED\]/);

  const dir = tmpDir(t);
  const throwingClient = {
    im: {
      message: {
        async create() {
          throw new Error(`transport failed ${APP_SECRET} ${WEBHOOK_URL}\n    at leak (/tmp/mcp.mjs:1:1)`);
        },
      },
    },
  };
  const liveServer = createMcpServer({
    env,
    client: throwingClient,
    storePath: path.join(dir, 'store.json'),
  });
  const liveFailure = await liveServer.handleMessage({
    jsonrpc: '2.0',
    id: 'live-fail',
    method: 'tools/call',
    params: {
      name: 'send_decision_card',
      arguments: {
        template: 'leak-r1',
        input: { mode: 'throw' },
      },
    },
  });
  // A non-dry-run with the leak template fails during compile before config,
  // then a valid template reaches the channel with the same env secrets.
  assert.equal(liveFailure.result.isError, true);
  const liveFailureText = JSON.stringify(liveFailure);
  assert.equal(liveFailureText.includes(APP_SECRET), false);
  assert.equal(liveFailureText.includes(WEBHOOK_URL), false);
  assert.equal(/\n\s+at\s/.test(liveFailureText), false);

  registerTemplate({
    name: 'live-r1',
    version: '1.0',
    description: 'Round 1 live send test template',
    compile(input) {
      return {
        ok: true,
        template: 'live-r1',
        request: {
          protocol: 'agent_hitl_v1',
          request_id: input.request_id,
          source_bot: 'test',
          kind: 'approval',
          title: 'Approve',
          summary: 'Test',
          allow_input: false,
          options: [
            { id: 'approve', label: 'Approve' },
            { id: 'reject', label: 'Reject' },
          ],
        },
        card: { schema: '2.0', body: { elements: [] } },
      };
    },
  });
  const liveThrown = await liveServer.handleMessage({
    jsonrpc: '2.0',
    id: 'live-throw',
    method: 'tools/call',
    params: {
      name: 'send_decision_card',
      arguments: {
        template: 'live-r1',
        input: { request_id: 'req_live_1' },
        chat_id: 'oc_test_chat',
        store_path: path.join(dir, 'live-store.json'),
      },
    },
  });
  assert.equal(liveThrown.result.isError, true);
  const liveThrownText = JSON.stringify(liveThrown);
  assert.equal(liveThrownText.includes(APP_SECRET), false);
  assert.equal(liveThrownText.includes(WEBHOOK_URL), false);
  assert.match(liveThrown.result.structuredContent.message, /\[REDACTED\]/);
  assert.equal(/\n\s+at\s/.test(liveThrownText), false);

  const request = JSON.stringify({
    jsonrpc: '2.0',
    id: 'stdio-leak',
    method: 'tools/call',
    params: {
      name: 'send_decision_card',
      arguments: {
        template: 'leak-r1',
        input: { mode: 'throw' },
        dry_run: true,
      },
    },
  });
  let stdout = '';
  const stdioCode = await runMcpStdio({
    stdin: (async function* () {
      yield Buffer.from(`${request}\n`, 'utf8');
    })(),
    stdout: {
      write(chunk) {
        stdout += chunk;
        return true;
      },
    },
    env,
  });
  assert.equal(stdioCode, 0);
  assert.equal(stdout.includes(APP_SECRET), false);
  assert.equal(stdout.includes(WEBHOOK_URL), false);
  assert.equal(/\n\s+at\s/.test(stdout), false);
  assert.match(stdout, /\[REDACTED\]/);
});
