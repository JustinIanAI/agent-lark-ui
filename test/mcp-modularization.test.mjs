import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MCP_TOOLS,
  SEND_DECISION_CARD_SCHEMA,
  WAIT_FOR_DECISION_SCHEMA,
} from '../src/mcp/schemas.mjs';
import { validateSchema } from '../src/mcp/validator.mjs';
import { createMcpServer } from '../src/mcp-server.mjs';

async function callTool(server, id, name, args) {
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return {
    response,
    result: response.result,
    payload: response.result?.structuredContent,
  };
}

test('validateSchema enforces enum, minimum, and maximum keywords', () => {
  const enumErrors = validateSchema(
    { type: 'string', enum: ['compact', 'executive', 'detailed'] },
    'wide',
    'arguments.layout_hint',
  );
  assert.equal(enumErrors.length, 1);
  assert.equal(enumErrors[0].path, 'arguments.layout_hint');
  assert.match(enumErrors[0].why, /compact, executive, detailed/);

  const minErrors = validateSchema(
    { type: 'integer', minimum: 10, maximum: 5000 },
    5,
    'arguments.poll_interval_ms',
  );
  assert.equal(minErrors.length, 1);
  assert.equal(minErrors[0].path, 'arguments.poll_interval_ms');
  assert.match(minErrors[0].why, />= 10/);

  const maxErrors = validateSchema(
    { type: 'integer', minimum: 0, maximum: 600000 },
    600001,
    'arguments.timeout_ms',
  );
  assert.equal(maxErrors.length, 1);
  assert.equal(maxErrors[0].path, 'arguments.timeout_ms');
  assert.match(maxErrors[0].why, /<= 600000/);

  assert.deepEqual(
    validateSchema(
      { type: 'string', enum: ['compact', 'executive', 'detailed'] },
      'compact',
      'arguments.layout_hint',
    ),
    [],
  );
  assert.deepEqual(
    validateSchema(
      { type: 'integer', minimum: 10, maximum: 5000 },
      10,
      'arguments.poll_interval_ms',
    ),
    [],
  );
  assert.deepEqual(
    validateSchema(
      { type: 'integer', minimum: 10, maximum: 5000 },
      5000,
      'arguments.poll_interval_ms',
    ),
    [],
  );
});

test('MCP schema boundary rejects invalid enum and out-of-range integer bounds', async () => {
  const server = createMcpServer({ env: {} });

  const badLayout = await callTool(server, 1, 'send_decision_card', {
    request: {
      request_id: 'req_enum_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Test',
      summary: 'Test',
    },
    layout_hint: 'invalid_density',
    dry_run: true,
  });
  assert.equal(badLayout.result.isError, true);
  assert.equal(badLayout.payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(
    badLayout.payload.errors.some((e) => e.path === 'arguments.layout_hint'),
  );

  const badTimeout = await callTool(server, 2, 'wait_for_decision', {
    request_id: 'req_bounds_1',
    timeout_ms: -1,
  });
  assert.equal(badTimeout.result.isError, true);
  assert.equal(badTimeout.payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(
    badTimeout.payload.errors.some((e) => e.path === 'arguments.timeout_ms'),
  );

  const highPoll = await callTool(server, 3, 'wait_for_decision', {
    request_id: 'req_bounds_2',
    poll_interval_ms: 999999,
  });
  assert.equal(highPoll.result.isError, true);
  assert.equal(highPoll.payload.code, 'INVALID_TOOL_ARGUMENTS');
  assert.ok(
    highPoll.payload.errors.some((e) => e.path === 'arguments.poll_interval_ms'),
  );
});

test('SEND_DECISION_CARD_SCHEMA chat_id description documents env fallback', () => {
  assert.match(
    SEND_DECISION_CARD_SCHEMA.properties.chat_id.description,
    /FEISHU_CHAT_ID/,
  );
  assert.match(
    SEND_DECISION_CARD_SCHEMA.properties.chat_id.description,
    /LARK_CHAT_ID/,
  );
  assert.equal(MCP_TOOLS.length, 14);
  assert.equal(WAIT_FOR_DECISION_SCHEMA.properties.timeout_ms.minimum, 0);
});
