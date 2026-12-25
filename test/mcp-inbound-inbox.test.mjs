import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ACK_INBOUND_MESSAGES_SCHEMA,
  CLAIM_INBOUND_BATCH_SCHEMA,
  createMcpServer,
  MCP_TOOLS,
  PEEK_INBOUND_INBOX_SCHEMA,
} from '../src/mcp-server.mjs';
import { createInboundInbox } from '../src/inbound-inbox.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-mcp-inbox-'));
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
  return { result, payload, text, raw: JSON.stringify(response) };
}

async function callTool(server, id, name, args) {
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return parseToolResponse(response);
}

function record(messageId, chatId, extra = {}) {
  return {
    message_id: messageId,
    chat_id: chatId,
    chat_type: 'p2p',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: `text ${messageId}`,
    ...extra,
  };
}

function addReady(inbox, messageId, chatId, at = 1_700_000_000_000) {
  inbox.enqueue(record(messageId, chatId));
  inbox.claimEnrichment(messageId, { at });
  inbox.completeEnrichment(messageId, { text: `text ${messageId}`, at });
}

function snapshotDir(dir) {
  if (!fs.existsSync(dir)) return null;
  const out = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    const stat = fs.statSync(file);
    out[name] = stat.isDirectory()
      ? snapshotDir(file)
      : { mtimeMs: stat.mtimeMs, content: fs.readFileSync(file, 'utf8') };
  }
  return out;
}

test('MCP exposes 14 tools including exactly three closed-schema inbox tools', async () => {
  const names = MCP_TOOLS.map((tool) => tool.name);
  assert.equal(names.length, 14);
  assert.deepEqual(names.slice(-3), ['peek_inbound_inbox', 'claim_inbound_batch', 'ack_inbound_messages']);
  assert.equal(new Set(names).size, 14);
  const inboxNames = names.filter((name) => /inbox|inbound|ack|claim|peek/.test(name));
  assert.deepEqual(inboxNames, ['peek_inbound_inbox', 'claim_inbound_batch', 'ack_inbound_messages']);

  for (const schema of [PEEK_INBOUND_INBOX_SCHEMA, CLAIM_INBOUND_BATCH_SCHEMA, ACK_INBOUND_MESSAGES_SCHEMA]) {
    assert.equal(schema.type, 'object');
    assert.equal(schema.additionalProperties, false);
    assert.equal(Object.isFrozen(schema), true);
  }
  assert.equal(/** @type {any} */ (PEEK_INBOUND_INBOX_SCHEMA).required, undefined);
  assert.equal(/** @type {any} */ (CLAIM_INBOUND_BATCH_SCHEMA).required, undefined);
  assert.deepEqual(ACK_INBOUND_MESSAGES_SCHEMA.required, ['message_ids']);
  assert.equal(PEEK_INBOUND_INBOX_SCHEMA.properties.limit.minimum, 1);
  assert.equal(PEEK_INBOUND_INBOX_SCHEMA.properties.limit.maximum, 500);
  assert.equal(PEEK_INBOUND_INBOX_SCHEMA.properties.limit.default, 50);
  assert.equal(CLAIM_INBOUND_BATCH_SCHEMA.properties.limit.minimum, 1);
  assert.equal(CLAIM_INBOUND_BATCH_SCHEMA.properties.limit.maximum, 50);
  assert.equal(CLAIM_INBOUND_BATCH_SCHEMA.properties.limit.default, 1);
  assert.equal(ACK_INBOUND_MESSAGES_SCHEMA.properties.message_ids.minItems, 1);
  assert.equal(ACK_INBOUND_MESSAGES_SCHEMA.properties.message_ids.maxItems, 500);
  assert.deepEqual(Object.keys(ACK_INBOUND_MESSAGES_SCHEMA.properties), ['message_ids', 'lease_id']);
  assert.equal(ACK_INBOUND_MESSAGES_SCHEMA.properties.lease_id.minLength, 1);
  assert.equal(ACK_INBOUND_MESSAGES_SCHEMA.properties.lease_id.maxLength, 128);

  const server = createMcpServer({ env: {}, cwd: tmpDir });
  const listed = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(listed.result.tools.length, 14);
  const init = await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26' },
  });
  assert.equal(init.result.serverInfo.version, '1.1.0');
  assert.match(
    init.result.instructions,
    /Use peek_inbound_inbox \/ claim_inbound_batch \/ ack_inbound_messages for local durable inbox drain \(Doorbell \+ Pull\/Ack\); Webhook is a doorbell only and gateway idempotency keys do not rotate\./,
  );
});

test('MCP inbox tools validate closed schemas and defensive ack arguments', async (t) => {
  const dir = tmpDir(t);
  const missingDir = path.join(dir, 'missing');
  const server = createMcpServer({
    env: { AGENT_LARK_INBOUND_INBOX_DIR: missingDir },
    cwd: dir,
  });
  const invalidCases = [
    ['peek_inbound_inbox', { extra: true }],
    ['peek_inbound_inbox', { limit: 0 }],
    ['peek_inbound_inbox', { limit: 501 }],
    ['peek_inbound_inbox', { limit: 1.5 }],
    ['peek_inbound_inbox', { limit: '5' }],
    ['peek_inbound_inbox', { chat_id: '' }],
    ['peek_inbound_inbox', { chat_id: 'bad id' }],
    ['peek_inbound_inbox', { chat_id: 'x'.repeat(129) }],
    ['claim_inbound_batch', { extra: true }],
    ['claim_inbound_batch', { limit: 0 }],
    ['claim_inbound_batch', { limit: 51 }],
    ['claim_inbound_batch', { limit: '1' }],
    ['claim_inbound_batch', { chat_id: '-bad' }],
    ['ack_inbound_messages', {}],
    ['ack_inbound_messages', { message_ids: [] }],
    ['ack_inbound_messages', { message_ids: 'om_1' }],
    ['ack_inbound_messages', { message_ids: Array.from({ length: 501 }, (_, i) => `om_${i}`) }],
    ['ack_inbound_messages', { message_ids: [''] }],
    ['ack_inbound_messages', { message_ids: ['   '] }],
    ['ack_inbound_messages', { message_ids: ['om\u0001bad'] }],
    ['ack_inbound_messages', { message_ids: ['x'.repeat(257)] }],
    ['ack_inbound_messages', { message_ids: ['om_1'], lease_id: '' }],
    ['ack_inbound_messages', { message_ids: ['om_1'], lease_id: '   ' }],
    ['ack_inbound_messages', { message_ids: ['om_1'], lease_id: 'a\u0001b' }],
    ['ack_inbound_messages', { message_ids: ['om_1'], lease_id: 'x'.repeat(129) }],
    ['ack_inbound_messages', { message_ids: ['om_1'], extra: true }],
  ];
  for (const [name, args] of invalidCases) {
    const response = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    const parsed = parseToolResponse(response);
    assert.equal(parsed.result.isError, true, `${name} ${JSON.stringify(args)}`);
    assert.equal(parsed.payload.ok, false, `${name} ${JSON.stringify(args)}`);
    assert.equal(parsed.payload.code, 'INVALID_TOOL_ARGUMENTS');
    assert.equal(parsed.payload.tool, name);
    assert.ok(Array.isArray(parsed.payload.errors));
  }
  assert.equal(fs.existsSync(missingDir), false, 'invalid calls must not create inbox dir');
});

test('MCP inbox tools fail closed with INBOX_NOT_CONFIGURED and zero credentials or missing configured dir', async (t) => {
  const dir = tmpDir(t);
  const cases = [
    createMcpServer({ env: {}, cwd: dir }),
    createMcpServer({ env: {}, cwd: dir, config: { inboundInboxDir: null } }),
    createMcpServer({ env: {}, cwd: dir, config: { inboundInboxDir: '   ' } }),
  ];
  for (const server of cases) {
    const peek = await callTool(server, 1, 'peek_inbound_inbox', {});
    assert.equal(peek.payload.ok, false);
    assert.equal(peek.payload.code, 'INBOX_NOT_CONFIGURED');
    assert.equal(peek.payload.tool, 'peek_inbound_inbox');
    assert.equal(peek.payload.message, 'INBOX_NOT_CONFIGURED: AGENT_LARK_INBOUND_INBOX_DIR is not set.');
    assert.equal(peek.result.isError, true);

    const claim = await callTool(server, 2, 'claim_inbound_batch', {});
    assert.equal(claim.payload.ok, false);
    assert.equal(claim.payload.code, 'INBOX_NOT_CONFIGURED');
    assert.equal(claim.payload.tool, 'claim_inbound_batch');

    const ack = await callTool(server, 3, 'ack_inbound_messages', { message_ids: ['om_1'] });
    assert.equal(ack.payload.ok, false);
    assert.equal(ack.payload.code, 'INBOX_NOT_CONFIGURED');
    assert.equal(ack.payload.tool, 'ack_inbound_messages');
  }
  assert.equal(fs.existsSync(path.join(dir, '.runtime')), false);

  // Peek with an inbox path that does not exist yet: zero side effects.
  const absentDir = path.join(dir, 'absent');
  const configured = createMcpServer({
    env: { AGENT_LARK_INBOUND_INBOX_DIR: absentDir },
    cwd: dir,
  });
  const absent = await callTool(configured, 4, 'peek_inbound_inbox', {});
  assert.deepEqual(absent.payload, {
    ok: true,
    configured: true,
    mode: 'peek',
    batches: [],
    total_batches: 0,
    truncated: false,
  });
  assert.equal(fs.existsSync(absentDir), false);
});

test('MCP peek_inbound_inbox is pure read-only with ordering, enrichment/claimable preview groups and scrub', async (t) => {
  const dir = tmpDir(t);
  const inboxDir = path.join(dir, 'inbox');
  const t0 = 1_700_000_000_000;
  const inbox = createInboundInbox({
    dir: inboxDir,
    now: () => t0,
    ackTimeoutMs: 60_000,
    scrubber: (text) => String(text),
  });
  inbox.enqueue(record('om_b', 'oc_1', { text: 'hi mcp-secret-sentinel-12345' }));
  inbox.claimEnrichment('om_b', { at: t0 });
  inbox.completeEnrichment('om_b', { text: 'hi mcp-secret-sentinel-12345', at: t0 });
  addReady(inbox, 'om_a', 'oc_1', t0);
  addReady(inbox, 'om_c', 'oc_2', t0);
  inbox.enqueue(record('om_p', 'oc_1'));
  inbox.enqueue(record('om_dead', 'oc_3'));
  inbox.markDeadLetter(['om_dead'], { at: t0, error: 'dead' });
  const before = snapshotDir(inboxDir);

  const server = createMcpServer({
    env: {
      AGENT_LARK_INBOUND_INBOX_DIR: inboxDir,
      LARK_APP_SECRET: 'mcp-secret-sentinel-12345',
      LARK_APP_ID: 'cli_mcp_app',
    },
    cwd: dir,
    inboxNow: () => t0,
  });

  const peek = await callTool(server, 1, 'peek_inbound_inbox', {});
  assert.equal(peek.result.isError, false);
  assert.deepEqual(Object.keys(peek.payload), ['ok', 'configured', 'mode', 'batches', 'total_batches', 'truncated']);
  assert.equal(peek.payload.ok, true);
  assert.equal(peek.payload.configured, true);
  assert.equal(peek.payload.mode, 'peek');
  assert.equal(peek.payload.total_batches, 3);
  assert.equal(peek.payload.truncated, false);
  assert.equal(peek.payload.batches.length, 3);
  assert.deepEqual(peek.payload.batches[0].message_ids, ['om_a', 'om_b']);
  assert.equal(peek.payload.batches[0].claimable, true);
  assert.equal(peek.payload.batches[0].records[0].enrichment, 'done');
  assert.deepEqual(peek.payload.batches[1].message_ids, ['om_c']);
  const previewOnly = peek.payload.batches[2];
  assert.equal(previewOnly.batch_id, null);
  assert.equal(previewOnly.claimable, false);
  assert.equal(previewOnly.state, 'received');
  assert.equal(previewOnly.records[0].message_id, 'om_p');
  assert.equal(previewOnly.records[0].enrichment, 'pending');
  assert.deepEqual(snapshotDir(inboxDir), before, 'MCP peek must not write');
  for (const secret of ['mcp-secret-sentinel-12345', 'cli_mcp_app', inboxDir]) {
    assert.equal(peek.raw.includes(secret), false, `peek leaked ${secret}`);
  }
  assert.match(peek.raw, /\[REDACTED\]/);

  const filtered = await callTool(server, 2, 'peek_inbound_inbox', { chat_id: 'oc_2' });
  assert.equal(filtered.payload.batches.length, 1);
  assert.equal(filtered.payload.batches[0].chat_id, 'oc_2');
  assert.equal(filtered.payload.total_batches, 1);

  const limited = await callTool(server, 3, 'peek_inbound_inbox', { limit: 1 });
  assert.equal(limited.payload.batches.length, 1);
  assert.equal(limited.payload.total_batches, 3);
  assert.equal(limited.payload.truncated, true);
});

test('MCP claim_inbound_batch claims whole groups under one shared lease and honours injected clock', async (t) => {
  const dir = tmpDir(t);
  const inboxDir = path.join(dir, 'inbox');
  const t0 = 1_700_000_000_000;
  let clock = t0;
  const inbox = createInboundInbox({
    dir: inboxDir,
    now: () => t0,
    ackTimeoutMs: 60_000,
    scrubber: (text) => String(text),
  });
  addReady(inbox, 'om_b', 'oc_2', t0);
  addReady(inbox, 'om_a', 'oc_2', t0);
  addReady(inbox, 'om_c', 'oc_1', t0);
  inbox.enqueue(record('om_p', 'oc_1'));

  const server = createMcpServer({
    env: { AGENT_LARK_INBOUND_INBOX_DIR: inboxDir, AGENT_LARK_INBOUND_COALESCE_MS: '0' },
    cwd: dir,
    inboxNow: () => clock,
  });
  const unset = await callTool(server, 1, 'claim_inbound_batch', {});
  assert.equal(unset.result.isError, false);
  assert.deepEqual(Object.keys(unset.payload), ['ok', 'configured', 'mode', 'batches', 'claimed_count']);
  assert.equal(unset.payload.ok, true);
  assert.equal(unset.payload.configured, true);
  assert.equal(unset.payload.mode, 'claim');
  assert.equal(unset.payload.claimed_count, 1);
  assert.equal(unset.payload.batches[0].chat_id, 'oc_1');
  assert.deepEqual(
    unset.payload.batches[0].records.map((rec) => rec.message_id),
    ['om_c'],
  );
  assert.equal(unset.payload.batches[0].lease_expires_at, t0 + 60_000);
  const firstLease = unset.payload.batches[0].lease_id;
  assert.equal(inbox.recordFor('om_c').state, 'in_flight');
  assert.equal(inbox.recordFor('om_c').lease_id, firstLease);
  assert.equal(inbox.recordFor('om_p').state, 'received');

  const second = await callTool(server, 2, 'claim_inbound_batch', { limit: 2 });
  assert.equal(second.payload.claimed_count, 1);
  assert.equal(second.payload.batches[0].chat_id, 'oc_2');
  assert.deepEqual(
    second.payload.batches[0].records.map((rec) => rec.message_id),
    ['om_a', 'om_b'],
  );
  const secondRecords = second.payload.batches[0].records;
  assert.equal(secondRecords[0].lease_id, secondRecords[1].lease_id);
  assert.equal(secondRecords[0].batch_id, secondRecords[1].batch_id);
  assert.equal(secondRecords[0].attempts, 1);
  assert.equal(inbox.recordFor('om_p').state, 'received');

  const third = await callTool(server, 3, 'claim_inbound_batch', { limit: 5 });
  assert.equal(third.payload.claimed_count, 0);
  assert.deepEqual(third.payload.batches, []);

  // Expiry recovery under injected clock: advance past ack timeout, reclaim.
  clock = t0 + 60_001;
  const recovered = await callTool(server, 4, 'claim_inbound_batch', { chat_id: 'oc_1' });
  assert.equal(recovered.payload.claimed_count, 1);
  assert.equal(recovered.payload.batches[0].chat_id, 'oc_1');
  const claimedRecord = recovered.payload.batches[0].records[0];
  assert.equal(claimedRecord.message_id, 'om_c');
  assert.equal(claimedRecord.attempts, 2);
  assert.equal(claimedRecord.lease_expires_at, clock + 60_000);
  assert.equal(inbox.recordFor('om_c').state, 'in_flight');
});

test('MCP concurrent claim_inbound_batch calls converge all-or-nothing', async (t) => {
  const dir = tmpDir(t);
  const inboxDir = path.join(dir, 'inbox');
  const t0 = 1_700_000_000_000;
  const inbox = createInboundInbox({
    dir: inboxDir,
    now: () => t0,
    ackTimeoutMs: 60_000,
    scrubber: (text) => String(text),
  });
  addReady(inbox, 'om_1', 'oc_1', t0);
  addReady(inbox, 'om_2', 'oc_1', t0);
  const a = createMcpServer({
    env: { AGENT_LARK_INBOUND_INBOX_DIR: inboxDir, AGENT_LARK_INBOUND_COALESCE_MS: '0' },
    cwd: dir,
    inboxNow: () => t0,
  });
  const b = createMcpServer({
    env: { AGENT_LARK_INBOUND_INBOX_DIR: inboxDir, AGENT_LARK_INBOUND_COALESCE_MS: '0' },
    cwd: dir,
    inboxNow: () => t0,
  });
  const [r1, r2] = await Promise.all([
    callTool(a, 1, 'claim_inbound_batch', { limit: 1 }),
    callTool(b, 2, 'claim_inbound_batch', { limit: 1 }),
  ]);
  const counts = [r1.payload.claimed_count, r2.payload.claimed_count].sort();
  assert.deepEqual(counts, [0, 1]);
  const winner = r1.payload.claimed_count === 1 ? r1.payload : r2.payload;
  const loser = r1.payload.claimed_count === 0 ? r1.payload : r2.payload;
  assert.equal(winner.batches.length, 1);
  assert.deepEqual(
    winner.batches[0].records.map((rec) => rec.message_id),
    ['om_1', 'om_2'],
  );
  assert.equal(winner.batches[0].records[0].lease_id, winner.batches[0].records[1].lease_id);
  assert.deepEqual(loser.batches, []);

  // Concurrency across independent chats: no group is claimed twice.
  addReady(inbox, 'om_3', 'oc_2', t0);
  addReady(inbox, 'om_4', 'oc_3', t0);
  const [r3, r4] = await Promise.all([
    callTool(a, 3, 'claim_inbound_batch', { limit: 1 }),
    callTool(b, 4, 'claim_inbound_batch', { limit: 1 }),
  ]);
  const claimed = [...r3.payload.batches, ...r4.payload.batches].flatMap((batch) =>
    batch.records.map((rec) => rec.message_id),
  );
  assert.equal(new Set(claimed).size, claimed.length);
  assert.equal(
    claimed.length,
    [r3.payload.claimed_count, r4.payload.claimed_count].reduce((s, n) => s + n, 0),
  );
  assert.ok(claimed.length >= 1 && claimed.length <= 2);
  for (const id of ['om_3', 'om_4']) {
    assert.equal(inbox.recordFor(id).state, 'in_flight');
  }
  const [r5, r6] = await Promise.all([
    callTool(a, 5, 'claim_inbound_batch', { limit: 5 }),
    callTool(b, 6, 'claim_inbound_batch', { limit: 5 }),
  ]);
  assert.equal(r5.payload.claimed_count + r6.payload.claimed_count, 2 - claimed.length);
});

test('MCP ack_inbound_messages is lease-fenced, idempotent, deduped and reports every bucket', async (t) => {
  const dir = tmpDir(t);
  const inboxDir = path.join(dir, 'inbox');
  const t0 = 1_700_000_000_000;
  let clock = t0;
  const inbox = createInboundInbox({
    dir: inboxDir,
    now: () => t0,
    ackTimeoutMs: 60_000,
    scrubber: (text) => String(text),
  });
  addReady(inbox, 'om_inflight', 'oc_1', t0);
  addReady(inbox, 'om_dispatch', 'oc_2', t0);
  addReady(inbox, 'om_dispatch2', 'oc_2', t0);
  inbox.enqueue(record('om_received', 'oc_3'));
  inbox.enqueue(record('om_dead', 'oc_3'));
  inbox.markDeadLetter(['om_dead'], { at: t0, error: 'dead' });

  const server = createMcpServer({
    env: {
      AGENT_LARK_INBOUND_INBOX_DIR: inboxDir,
      AGENT_LARK_INBOUND_COALESCE_MS: '0',
      LARK_APP_SECRET: 'mcp-secret-sentinel-12345',
    },
    cwd: dir,
    inboxNow: () => clock,
  });

  const claim = await callTool(server, 1, 'claim_inbound_batch', { chat_id: 'oc_1' });
  const lease = claim.payload.batches[0].lease_id;
  // dispatch oc_2 group so those records can be acked directly
  const dispatchClaim = await callTool(server, 2, 'claim_inbound_batch', { chat_id: 'oc_2' });
  const dispatchBatchId = dispatchClaim.payload.batches[0].batch_id;
  inbox.markDispatched(['om_dispatch', 'om_dispatch2'], { batchId: dispatchBatchId, at: t0 });

  const noLease = await callTool(server, 3, 'ack_inbound_messages', {
    message_ids: ['om_inflight'],
  });
  assert.equal(noLease.result.isError, true);
  assert.equal(noLease.payload.ok, false);
  assert.equal(noLease.payload.configured, true);
  assert.equal(noLease.payload.mode, 'ack');
  assert.deepEqual(noLease.payload.acked, []);
  assert.deepEqual(noLease.payload.in_flight, ['om_inflight']);
  assert.deepEqual(noLease.payload.errors, [{ message_id: 'om_inflight', code: 'INBOX_LEASE_REQUIRED' }]);
  assert.equal(inbox.recordFor('om_inflight').state, 'in_flight');

  const wrongLease = await callTool(server, 4, 'ack_inbound_messages', {
    message_ids: ['om_inflight'],
    lease_id: 'wrong-lease',
  });
  assert.equal(wrongLease.payload.ok, false);
  assert.deepEqual(wrongLease.payload.errors, [{ message_id: 'om_inflight', code: 'INBOX_LEASE_MISMATCH' }]);

  clock = t0 + 60_000;
  const expired = await callTool(server, 5, 'ack_inbound_messages', {
    message_ids: ['om_inflight'],
    lease_id: lease,
  });
  assert.equal(expired.payload.ok, false);
  assert.deepEqual(expired.payload.errors, [{ message_id: 'om_inflight', code: 'INBOX_LEASE_EXPIRED' }]);

  clock = t0 + 5;
  const mixed = await callTool(server, 6, 'ack_inbound_messages', {
    message_ids: ['om_dispatch', 'om_inflight', 'om_dispatch', 'om_received', 'om_dead', 'om_missing'],
    lease_id: lease,
  });
  assert.equal(mixed.result.isError, true);
  assert.equal(mixed.payload.ok, false);
  assert.equal(mixed.payload.mode, 'ack');
  assert.equal(mixed.payload.configured, true);
  assert.deepEqual(mixed.payload.acked, ['om_dispatch', 'om_inflight']);
  assert.deepEqual(mixed.payload.already_acked, []);
  assert.deepEqual(mixed.payload.received, ['om_received']);
  assert.deepEqual(mixed.payload.in_flight, []);
  assert.deepEqual(mixed.payload.dead_letter, ['om_dead']);
  assert.deepEqual(mixed.payload.unknown, ['om_missing']);
  assert.deepEqual(mixed.payload.errors, [{ message_id: 'om_received', code: 'INBOX_INVALID_TRANSITION' }]);
  assert.equal(inbox.recordFor('om_dispatch').state, 'acked');
  assert.equal(inbox.recordFor('om_inflight').state, 'acked');
  assert.equal(inbox.recordFor('om_dispatch').acked_at, t0 + 5);

  const repeat = await callTool(server, 7, 'ack_inbound_messages', {
    message_ids: ['om_dispatch', 'om_dead', 'om_dispatch2'],
  });
  assert.equal(repeat.result.isError, false);
  assert.equal(repeat.payload.ok, true);
  assert.deepEqual(repeat.payload.acked, ['om_dispatch2']);
  assert.deepEqual(repeat.payload.already_acked, ['om_dispatch']);
  assert.deepEqual(repeat.payload.dead_letter, ['om_dead']);
  assert.deepEqual(repeat.payload.errors, []);
  assert.equal(mixed.raw.includes('mcp-secret-sentinel-12345'), false);
  assert.equal(repeat.raw.includes(inboxDir), false);
});

test('S1-N1: inbox read and publish I/O failures never leak absolute paths across peek, claim and ack', async (t) => {
  const dir = tmpDir(t);
  const inboxDir = path.join(dir, 'inbox');
  const t0 = 1_700_000_000_000;
  const inbox = createInboundInbox({
    dir: inboxDir,
    now: () => t0,
    ackTimeoutMs: 60_000,
    scrubber: (text) => String(text),
  });
  addReady(inbox, 'om_a', 'oc_1', t0);
  addReady(inbox, 'om_b', 'oc_1', t0);
  addReady(inbox, 'om_c', 'oc_2', t0);
  const server = createMcpServer({
    env: { AGENT_LARK_INBOUND_INBOX_DIR: inboxDir, AGENT_LARK_INBOUND_COALESCE_MS: '0' },
    cwd: dir,
    inboxNow: () => t0,
  });

  // Read failure (EACCES) -> INBOX_CORRUPT with no inbox path or raw fs text.
  const originalReaddirSync = fs.readdirSync;
  try {
    fs.readdirSync = () => {
      const error = new Error(`EACCES: permission denied, scandir '${inboxDir}'`);
      /** @type {any} */ (error).code = 'EACCES';
      throw error;
    };
    const peek = await callTool(server, 1, 'peek_inbound_inbox', {});
    assert.equal(peek.result.isError, true);
    assert.equal(peek.payload.ok, false);
    assert.equal(peek.payload.code, 'INBOX_CORRUPT');
    assert.equal(peek.payload.message, 'Unable to read inbox directory.');
    assert.equal(peek.raw.includes(inboxDir), false);
    assert.equal(peek.raw.includes(dir), false);
    assert.equal(peek.raw.includes('EACCES'), false);

    const claimRead = await callTool(server, 2, 'claim_inbound_batch', {});
    assert.equal(claimRead.result.isError, true);
    assert.equal(claimRead.payload.ok, false);
    assert.equal(claimRead.payload.code, 'INBOX_CORRUPT');
    assert.equal(claimRead.payload.message, 'Unable to read inbox directory.');
    assert.equal(claimRead.raw.includes(inboxDir), false);
    assert.equal(claimRead.raw.includes(dir), false);

    const ackRead = await callTool(server, 3, 'ack_inbound_messages', {
      message_ids: ['om_a'],
    });
    assert.equal(ackRead.result.isError, true);
    assert.equal(ackRead.payload.ok, false);
    assert.equal(ackRead.payload.errors[0].code, 'INBOX_CORRUPT');
    assert.equal(ackRead.raw.includes(inboxDir), false);
    assert.equal(ackRead.raw.includes(dir), false);
  } finally {
    fs.readdirSync = originalReaddirSync;
  }

  // Claim publish failure (ENOSPC) -> INBOX_IO_ERROR, rollback, path-free.
  assert.equal(inbox.recordFor('om_a').state_version, 3);
  assert.equal(inbox.recordFor('om_b').state_version, 3);
  const originalLinkSync = fs.linkSync;
  try {
    let linkCalls = 0;
    fs.linkSync = (existingPath, nextPath) => {
      linkCalls += 1;
      if (linkCalls === 2) {
        const error = new Error(`ENOSPC: no space left on device, link '${existingPath}' -> '${nextPath}'`);
        /** @type {any} */ (error).code = 'ENOSPC';
        throw error;
      }
      return originalLinkSync(existingPath, nextPath);
    };
    const claimFailure = await callTool(server, 4, 'claim_inbound_batch', {
      chat_id: 'oc_1',
    });
    assert.equal(claimFailure.result.isError, true);
    assert.equal(claimFailure.payload.ok, false);
    assert.equal(claimFailure.payload.code, 'INBOX_IO_ERROR');
    assert.equal(claimFailure.payload.tool, 'claim_inbound_batch');
    assert.equal(claimFailure.payload.message, 'Unable to publish inbox revision.');
    assert.equal(claimFailure.raw.includes(inboxDir), false);
    assert.equal(claimFailure.raw.includes(dir), false);
    assert.equal(claimFailure.raw.includes('ENOSPC'), false);
    assert.equal(linkCalls, 3, 'claim failure + successful rollback publish');
    const rolledBackA = inbox.recordFor('om_a');
    const untouchedB = inbox.recordFor('om_b');
    assert.equal(rolledBackA.state, 'received');
    assert.equal(rolledBackA.attempts, 0);
    assert.equal(rolledBackA.batch_id, null);
    assert.equal(rolledBackA.lease_id, null);
    assert.equal(rolledBackA.lease_expires_at, null);
    assert.equal(rolledBackA.state_version, 5, 'r3 ready, r4 claim, r5 rollback');
    assert.equal(untouchedB.state, 'received');
    assert.equal(untouchedB.attempts, 0);
    assert.equal(untouchedB.batch_id, null);
    assert.equal(untouchedB.state_version, 3, 'failed claim publish never landed');
  } finally {
    fs.linkSync = originalLinkSync;
  }

  // Claim works after I/O clears; then ACK publish failure (EACCES) stays in_flight.
  const claimed = await callTool(server, 5, 'claim_inbound_batch', { chat_id: 'oc_1' });
  assert.equal(claimed.payload.ok, true);
  const leaseId = claimed.payload.batches[0].lease_id;
  const beforeAck = inbox.recordFor('om_a');
  try {
    fs.linkSync = (existingPath, nextPath) => {
      const error = new Error(`EACCES: permission denied, link '${existingPath}' -> '${nextPath}'`);
      /** @type {any} */ (error).code = 'EACCES';
      throw error;
    };
    const ackFailure = await callTool(server, 6, 'ack_inbound_messages', {
      message_ids: ['om_a'],
      lease_id: leaseId,
    });
    assert.equal(ackFailure.result.isError, true);
    assert.equal(ackFailure.payload.ok, false);
    assert.equal(ackFailure.payload.mode, 'ack');
    assert.deepEqual(ackFailure.payload.acked, []);
    assert.deepEqual(ackFailure.payload.in_flight, ['om_a']);
    assert.deepEqual(ackFailure.payload.errors, [{ message_id: 'om_a', code: 'INBOX_IO_ERROR' }]);
    assert.equal(ackFailure.raw.includes(inboxDir), false);
    assert.equal(ackFailure.raw.includes(dir), false);
    assert.equal(ackFailure.raw.includes('EACCES'), false);
    assert.deepEqual(inbox.recordFor('om_a'), beforeAck);
    assert.equal(inbox.recordFor('om_a').state, 'in_flight');
  } finally {
    fs.linkSync = originalLinkSync;
  }
  const ackOk = await callTool(server, 7, 'ack_inbound_messages', {
    message_ids: ['om_a'],
    lease_id: leaseId,
  });
  assert.equal(ackOk.payload.ok, true);
  assert.deepEqual(ackOk.payload.acked, ['om_a']);
  assert.equal(inbox.recordFor('om_a').state, 'acked');
});

test('MCP peek_inbound_inbox and claim_inbound_batch stay O(active) on cold open and read-only without active/ or terminal/', async (t) => {
  const dir = tmpDir(t);
  const emptyDir = path.join(dir, 'empty-configured-inbox');
  fs.mkdirSync(emptyDir, { recursive: true, mode: 0o700 });
  const emptyServer = createMcpServer({
    env: { AGENT_LARK_INBOUND_INBOX_DIR: emptyDir },
    inboxNow: () => 1_700_000_000_000,
  });
  const emptyPeek = await callTool(emptyServer, 1, 'peek_inbound_inbox', {});
  assert.equal(emptyPeek.result.isError, false);
  assert.equal(emptyPeek.payload.total_batches, 0);
  assert.equal(fs.existsSync(path.join(emptyDir, 'active')), false, 'peek must not create active/');
  assert.equal(fs.existsSync(path.join(emptyDir, 'terminal')), false, 'peek must not create terminal/');

  // Seed 50 acked records in terminal/ and 1 active ready record in active/.
  const inboxDir = path.join(dir, 'partitioned-inbox');
  let clock = 1_700_000_000_000;
  const inbox = createInboundInbox({ dir: inboxDir, now: () => ++clock, coalesceMs: 0, scrubber: (text) => text });
  for (let i = 0; i < 50; i += 1) {
    const id = `om_mcp_ack_${i}`;
    addReady(inbox, id, `oc_${i % 5}`, clock);
    const claimed = inbox.claimBatch(`oc_${i % 5}`, { at: clock });
    inbox.ackClaimed(id, { leaseId: claimed[0].lease_id, at: clock });
  }
  addReady(inbox, 'om_mcp_live', 'oc_live', clock);

  const terminalDir = path.join(inboxDir, 'terminal');
  const origLstat = fs.lstatSync;
  let terminalLstats = 0;
  /** @type {any} */ (fs).lstatSync = (target, ...rest) => {
    if (String(target).startsWith(terminalDir)) terminalLstats += 1;
    return origLstat(target, ...rest);
  };
  try {
    const server = createMcpServer({
      env: { AGENT_LARK_INBOUND_INBOX_DIR: inboxDir, AGENT_LARK_INBOUND_COALESCE_MS: '0' },
      inboxNow: () => ++clock,
    });
    const peekRes = await callTool(server, 2, 'peek_inbound_inbox', {});
    assert.equal(peekRes.result.isError, false);
    assert.equal(peekRes.payload.total_batches, 1);
    assert.equal(peekRes.payload.batches[0].message_ids[0], 'om_mcp_live');
    assert.equal(terminalLstats, 0, 'cold-open peek_inbound_inbox must not lstat any file in terminal/');

    const claimRes = await callTool(server, 3, 'claim_inbound_batch', { limit: 5 });
    assert.equal(claimRes.result.isError, false);
    assert.equal(claimRes.payload.claimed_count, 1);
    assert.equal(claimRes.payload.batches[0].records[0].message_id, 'om_mcp_live');
    assert.equal(
      terminalLstats,
      0,
      'cold-open non-threaded claim_inbound_batch must not lstat retained terminal/ files',
    );
  } finally {
    /** @type {any} */ (fs).lstatSync = origLstat;
  }
});
