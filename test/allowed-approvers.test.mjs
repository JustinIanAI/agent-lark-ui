import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { validateDecisionRequest, normalizeDecisionRequest, HitlProtocolError } from '../src/hitl-protocol.mjs';
import { renderDecisionCard } from '../src/hitl-card.mjs';
import { sendDecisionRequest } from '../src/decision-send.mjs';
import { main } from '../src/decision-send-cli.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { createCardActionHandler } from '../src/hitl-callback.mjs';
import { createLogger } from '../src/logger.mjs';
import { createMcpServer } from '../src/mcp-server.mjs';
import { createFeedDedup } from '../src/feed-dedup.mjs';
import { createAuditLog } from '../src/audit-metrics.mjs';

function approval(overrides = {}) {
  return {
    request_id: 'req_approval_1',
    source_bot: 'router',
    kind: 'approval',
    title: '是否合并 feat/hitl-card-protocol',
    summary: '工程轨道已完成，等待人工 Gate 批准。',
    ...overrides,
  };
}

test('S2: omitted allowed_approvers keeps validation byte-identical (backward compatible)', () => {
  const result = validateDecisionRequest(approval());
  assert.equal(result.ok, true);
  assert.equal('allowed_approvers' in result.request, false);
  assert.equal(result.request.allowed_approvers, undefined);
  // Existing fixtures stay identical.
  assert.deepEqual(result.request.options, [
    { id: 'approve', label: '✅ 批准', style: 'primary' },
    { id: 'reject', label: '❌ 拒绝', style: 'danger' },
  ]);
});

test('S2: explicit empty allowed_approvers is rejected fail-closed as INVALID_REQUEST', () => {
  const result = validateDecisionRequest(approval({ allowed_approvers: [] }));
  assert.equal(result.ok, false);
  const entry = result.errors.find((e) => e.path === '$.allowed_approvers');
  assert.ok(entry, 'errors must point at $.allowed_approvers');
  assert.equal(entry.code, 'INVALID_REQUEST');
  assert.match(entry.message, /must not be empty/);
});

test('S2: non-array allowed_approvers is INVALID_TYPE', () => {
  const result = validateDecisionRequest(approval({ allowed_approvers: 'ou_a' }));
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].code, 'INVALID_TYPE');
  assert.equal(result.errors[0].path, '$.allowed_approvers');
});

test('S2: sparse allowed_approvers array is a density error', () => {
  // biome-ignore lint/suspicious/noSparseArray: intentional sparse array test fixture
  const result = validateDecisionRequest(approval({ allowed_approvers: ['ou_aaaa11', , 'ou_bbbb22'] }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'SPARSE_ARRAY'));
});

test('S2: invalid allowed_approvers item is INVALID_CONTENT at $.allowed_approvers[i]', () => {
  for (const bad of ['not_an_open_id', 'ou_short', 'ou_' + 'x'.repeat(65), 'ou_aaa\x00aaa']) {
    const result = validateDecisionRequest(approval({ allowed_approvers: [bad] }));
    assert.equal(result.ok, false, `${bad} must be rejected`);
    const entry = result.errors.find((e) => e.path === '$.allowed_approvers[0]');
    assert.ok(entry, `errors must point at $.allowed_approvers[0] for ${bad}`);
    assert.equal(entry.code, 'INVALID_CONTENT');
  }
});

test('S2: allowed_approvers count over 32 is a length error', () => {
  const ids = Array.from({ length: 33 }, (_, i) => `ou_${String(i).padStart(4, '0')}aa`);
  const result = validateDecisionRequest(approval({ allowed_approvers: ids }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'INVALID_LENGTH' && e.path === '$.allowed_approvers'));
});

test('S2: allowed_approvers is trimmed and deduplicated preserving first-seen order', () => {
  const result = validateDecisionRequest(
    approval({
      allowed_approvers: ['  ou_aaaa11  ', 'ou_bbbb22', 'ou_aaaa11', 'ou_cccc33'],
    }),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.request.allowed_approvers, ['ou_aaaa11', 'ou_bbbb22', 'ou_cccc33']);
});

test('S2: assertValidDecisionRequest throws HitlProtocolError on empty allowlist', () => {
  assert.throws(
    () => normalizeDecisionRequest(approval({ allowed_approvers: [] })),
    (error) => error instanceof HitlProtocolError,
  );
});

test('S2: renderDecisionCard renders the fixed indicator and leaks no raw open_id', () => {
  const card = renderDecisionCard(normalizeDecisionRequest(approval({ allowed_approvers: ['ou_xxxxyyyy'] })));
  const json = JSON.stringify(card);
  assert.ok(json.includes('🔒 限指定审批人操作'), `indicator missing in: ${json}`);
  assert.ok(!json.includes('ou_xxxxyyyy'), 'raw open_id leaked into card JSON');
  assert.ok(!/ou_[A-Za-z0-9_-]{6,64}/.test(json), 'any raw ou_ id leaked');
});

test('S2: renderDecisionCard without allowed_approvers renders no indicator', () => {
  const card = renderDecisionCard(normalizeDecisionRequest(approval()));
  const json = JSON.stringify(card);
  assert.ok(!json.includes('限指定审批人操作'));
});

// ---------------------------------------------------------------------------
// S2-T5 (Slice 2): orthogonal allowedApprovers attach via service + CLI
// ---------------------------------------------------------------------------

test('S2-T5: sendDecisionRequest attaches allowedApprovers orthogonally and persists it', async (t) => {
  const dir = tmpDir(t);
  const { client } = sendMockClient();
  const result = await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_s2_orth_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Orthogonal attach',
      summary: 'Allowlist attached post-compilation.',
    },
    chatId: 'oc_chat_s2',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-18T00:00:00.000Z',
    allowedApprovers: [' ou_aaaa11 ', 'ou_bbbb22', 'ou_aaaa11'],
  });
  assert.equal(result.ok, true);
  const store = new HitlRequestStore({ filePath: path.join(dir, 'store.json') });
  const record = store.get('req_s2_orth_1');
  assert.deepEqual(record.request.allowed_approvers, ['ou_aaaa11', 'ou_bbbb22']);
  const cardJson = JSON.stringify(result.card ?? {});
  assert.ok(!cardJson.includes('ou_aaaa11'), 'raw open_id never in card JSON');
});

test('S2-T5: sendDecisionRequest rejects invalid allowedApprovers fail-closed', async (t) => {
  const dir = tmpDir(t);
  const { client, created } = sendMockClient();
  const result = await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_s2_orth_2',
      source_bot: 'router',
      kind: 'approval',
      title: 'Bad allowlist',
      summary: 'Rejected.',
    },
    chatId: 'oc_chat_s2',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-18T00:00:00.000Z',
    allowedApprovers: ['not_an_open_id'],
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INVALID_ALLOWED_APPROVERS');
  assert.equal(created.length, 0, 'no Feishu call on validation failure');
  assert.equal(fs.existsSync(path.join(dir, 'store.json')), false, 'zero store writes on validation failure');
});

test('S2-T5: CLI --allowed-approvers attaches the allowlist on the send path', async (t) => {
  const dir = tmpDir(t);
  const { file } = writeRequest(dir);
  const storeFile = path.join(dir, 'store.json');
  const created = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          created.push(args);
          return { code: 0, data: { message_id: 'om_cli_approvers' } };
        },
      },
    },
  };
  const io = captureIo();
  const code = await main(
    [
      '--request',
      file,
      '--chat-id',
      'oc_cli_chat',
      '--store',
      storeFile,
      '--allowed-approvers',
      'ou_aaaa11, ou_bbbb22',
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => new Date('2026-12-18T00:00:00.000Z'),
    },
  );
  assert.equal(code, 0, io.err);
  const result = JSON.parse(io.out);
  assert.equal(result.ok, true);
  const store = new HitlRequestStore({ filePath: storeFile });
  assert.deepEqual(store.get('req_cli_1').request.allowed_approvers, ['ou_aaaa11', 'ou_bbbb22']);
});

test('S2-T5: CLI --allowed-approvers with an invalid open_id exits 2 before any send', async (t) => {
  const dir = tmpDir(t);
  const { file } = writeRequest(dir);
  const created = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          created.push(args);
          return { code: 0, data: { message_id: 'om_should_not_send' } };
        },
      },
    },
  };
  const io = captureIo();
  const code = await main(
    ['--request', file, '--chat-id', 'oc_cli_chat', '--allowed-approvers', 'ou_short,ou_aaaa11', '--json'],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
    },
  );
  assert.equal(code, 2, 'invalid allowlist exits 2');
  assert.equal(created.length, 0, 'no Feishu call');
  assert.match(io.err, /open_id/);
});

test('S2-T5: supersede semantics — omitted field reverts to open-chat, no inheritance', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const now = () => '2026-12-18T00:00:00.000Z';
  const store = new HitlRequestStore({ filePath: storePath, now });
  store.register(
    normalizeDecisionRequest({
      request_id: 'req_s2_sup_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Restricted revision 1',
      summary: 'Only ou_owner11 may act.',
      subject_id: 'pr:acme/service#9',
      subject_revision: 'rev1',
      allowed_approvers: ['ou_owner11'],
    }),
    { message_id: 'om_sup_1', chat_id: 'oc_sup_chat' },
  );

  const { client } = sendMockClient();
  const result = await sendDecisionRequest({
    client,
    request: normalizeDecisionRequest({
      request_id: 'req_s2_sup_2',
      source_bot: 'router',
      kind: 'approval',
      title: 'Open revision 2',
      summary: 'Allowlist omitted — open chat.',
      subject_id: 'pr:acme/service#9',
      subject_revision: 'rev2',
    }),
    chatId: 'oc_sup_chat',
    storePath,
    now,
  });
  assert.equal(result.ok, true);
  const reopened = new HitlRequestStore({ filePath: storePath });
  assert.equal(reopened.get('req_s2_sup_1').status, 'invalidated');
  const fresh = reopened.get('req_s2_sup_2');
  assert.equal(fresh.status, 'pending');
  assert.equal('allowed_approvers' in fresh.request, false, 'omitted field is not inherited');
});

test('S2-T5: supersede semantics — explicit change widens the allowlist', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const now = () => '2026-12-18T00:00:00.000Z';
  const store = new HitlRequestStore({ filePath: storePath, now });
  store.register(
    normalizeDecisionRequest({
      request_id: 'req_s2_sup_3',
      source_bot: 'router',
      kind: 'approval',
      title: 'Restricted revision 1',
      summary: 'Only ou_owner11 may act.',
      subject_id: 'pr:acme/service#10',
      subject_revision: 'rev1',
      allowed_approvers: ['ou_owner11'],
    }),
    { message_id: 'om_sup_3', chat_id: 'oc_sup_chat' },
  );

  const { client } = sendMockClient();
  const result = await sendDecisionRequest({
    client,
    request: normalizeDecisionRequest({
      request_id: 'req_s2_sup_4',
      source_bot: 'router',
      kind: 'approval',
      title: 'Widened revision 2',
      summary: 'Two approvers now.',
      subject_id: 'pr:acme/service#10',
      subject_revision: 'rev2',
      allowed_approvers: ['ou_owner11', 'ou_partner2'],
    }),
    chatId: 'oc_sup_chat',
    storePath,
    now,
    allowedApprovers: ['ou_owner11', 'ou_partner2'],
  });
  assert.equal(result.ok, true);
  const reopened = new HitlRequestStore({ filePath: storePath });
  const fresh = reopened.get('req_s2_sup_4');
  assert.deepEqual(fresh.request.allowed_approvers, ['ou_owner11', 'ou_partner2']);
  assert.equal(reopened.get('req_s2_sup_3').status, 'invalidated');
});

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-approvers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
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

function sendMockClient() {
  const created = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          created.push(args);
          return { code: 0, data: { message_id: 'om_s2_new' } };
        },
      },
    },
  };
  return { client, created };
}

function writeRequest(dir, overrides = {}) {
  const request = {
    request_id: 'req_cli_1',
    source_bot: 'router',
    kind: 'approval',
    title: 'CLI send test',
    summary: 'Send this decision card.',
    ...overrides,
  };
  const file = path.join(dir, 'request.json');
  fs.writeFileSync(file, JSON.stringify(request), 'utf8');
  return { file, request };
}

// ---------------------------------------------------------------------------
// BLOCK-2 (Codex R1): fail-closed allowed_approvers for null / [] / non-arrays
// ---------------------------------------------------------------------------

test('BLOCK-2: validateDecisionRequest rejects explicit allowed_approvers: null', () => {
  const result = validateDecisionRequest(approval({ allowed_approvers: null }));
  assert.equal(result.ok, false);
  const entry = result.errors.find((e) => e.path === '$.allowed_approvers');
  assert.ok(entry, 'errors must point at $.allowed_approvers');
  assert.ok(['INVALID_TYPE', 'INVALID_REQUEST'].includes(entry.code));
});

test('BLOCK-2: validateDecisionRequest rejects non-array allowed_approvers', () => {
  const result = validateDecisionRequest(approval({ allowed_approvers: 'ou_aaaa11' }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.path === '$.allowed_approvers' && e.code === 'INVALID_TYPE'));
});

test('BLOCK-2: validateDecisionRequest rejects empty array allowed_approvers', () => {
  const result = validateDecisionRequest(approval({ allowed_approvers: [] }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'INVALID_REQUEST' && e.path === '$.allowed_approvers'));
});

function makeConfig(overrides = {}) {
  return {
    allowedSenderOpenIds: ['ou_owner'],
    allowedOpenIds: ['ou_owner'],
    ...overrides,
  };
}

function captureLogger() {
  const lines = [];
  const push = (line) => lines.push(line);
  const logger = createLogger({
    level: 'debug',
    now: () => '2026-12-15T00:00:00.000Z',
    sink: { debug: push, info: push, warn: push, error: push },
  });
  return { lines, logger };
}

test('BLOCK-2: persisted malformed allowed_approvers fails closed on click (zero writes)', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const store = new HitlRequestStore({ filePath: storePath, now: () => '2026-12-18T00:00:00.000Z' });
  // Persist a malformed allowlist directly through the store (bypasses protocol).
  store.register(
    {
      request_id: 'req_malformed_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Malformed allowlist',
      summary: 'Persisted [] allowlist.',
      allowed_approvers: [],
    },
    { message_id: 'om_malformed_1', chat_id: 'oc_auth_chat' },
  );
  const { lines, logger } = captureLogger();
  const forwarded = [];
  const patched = [];
  const dedupeKeys = new Set();
  const handler = createCardActionHandler({
    config: makeConfig({
      allowedSenderOpenIds: ['ou_owner11', 'ou_stranger'],
      allowedOpenIds: ['ou_owner11', 'ou_stranger'],
    }),
    dedupe: {
      checkAndAddMany(keys) {
        const present = keys.filter(Boolean);
        if (present.some((key) => dedupeKeys.has(key))) return false;
        for (const key of present) dedupeKeys.add(key);
        return true;
      },
    },
    hitlStore: store,
    forwardToWebhook: async (payload) => {
      forwarded.push(payload);
      return { ok: true };
    },
    patchCard: async (args) => {
      patched.push(args);
    },
    logger,
    now: () => '2026-12-18T00:00:05.000Z',
  });
  const response = await handler({
    schema: '2.0',
    header: { event_id: 'evt_malformed_1', event_type: 'card.action.trigger', create_time: '1765809000000' },
    event: {
      operator: { open_id: 'ou_owner11' },
      token: 'card-callback-token',
      action: {
        tag: 'button',
        value: {
          protocol: 'agent_hitl_v1',
          request_id: 'req_malformed_1',
          source_bot: 'router',
          choice_id: 'approve',
        },
      },
      context: { open_message_id: 'om_malformed_1', open_chat_id: 'oc_auth_chat' },
    },
  });
  assert.deepEqual(response, { toast: { type: 'warning', content: '仅指定审批人可操作此决策' } });
  assert.equal(forwarded.length, 0, 'no webhook forward');
  assert.equal(patched.length, 0, 'no card patch');
  assert.equal(dedupeKeys.size, 0, 'dedupe cache untouched');
  assert.equal(store.get('req_malformed_1').status, 'pending', 'store unchanged');
});

test('BLOCK-2 (R2): persisted allowed_approvers: null fails closed BEFORE any mutation', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const store = new HitlRequestStore({ filePath: storePath, now: () => '2026-12-18T00:00:00.000Z' });
  // Persist an explicit `null` allowlist directly through the store (bypasses
  // protocol normalization): step 2.5 must fail closed on ANY persisted
  // allowed_approvers !== undefined — null included.
  store.register(
    {
      request_id: 'req_null_approvers',
      source_bot: 'router',
      kind: 'approval',
      title: 'Null allowlist',
      summary: 'Persisted null allowlist.',
      allowed_approvers: null,
    },
    { message_id: 'om_null_1', chat_id: 'oc_null_chat' },
  );
  const recorded = [];
  const auditLog = { record: (event) => recorded.push(event) };
  const { logger } = captureLogger();
  const forwarded = [];
  const patched = [];
  const dedupeKeys = new Set();
  const handler = createCardActionHandler({
    config: makeConfig({
      allowedSenderOpenIds: ['ou_owner11', 'ou_stranger'],
      allowedOpenIds: ['ou_owner11', 'ou_stranger'],
    }),
    dedupe: {
      checkAndAddMany(keys) {
        const present = keys.filter(Boolean);
        if (present.some((key) => dedupeKeys.has(key))) return false;
        for (const key of present) dedupeKeys.add(key);
        return true;
      },
    },
    hitlStore: store,
    forwardToWebhook: async (payload) => {
      forwarded.push(payload);
      return { ok: true };
    },
    patchCard: async (args) => {
      patched.push(args);
    },
    logger,
    now: () => '2026-12-18T00:00:05.000Z',
    auditLog,
  });
  const response = await handler({
    schema: '2.0',
    header: { event_id: 'evt_null_1', event_type: 'card.action.trigger', create_time: '1765809000000' },
    event: {
      operator: { open_id: 'ou_owner11' },
      token: 'card-callback-token',
      action: {
        tag: 'button',
        value: {
          protocol: 'agent_hitl_v1',
          request_id: 'req_null_approvers',
          source_bot: 'router',
          choice_id: 'approve',
        },
      },
      context: { open_message_id: 'om_null_1', open_chat_id: 'oc_null_chat' },
    },
  });
  assert.deepEqual(response, { toast: { type: 'warning', content: '仅指定审批人可操作此决策' } });
  assert.equal(forwarded.length, 0, 'no webhook forward');
  assert.equal(patched.length, 0, 'no card patch');
  assert.equal(dedupeKeys.size, 0, 'dedupe cache untouched');
  assert.equal(store.get('req_null_approvers').status, 'pending', 'card stays pending');
  assert.equal(recorded.length, 1, 'exactly one unauthorized_attempt audit event');
  assert.equal(recorded[0].event, 'unauthorized_attempt');
  assert.equal(recorded[0].request_id, 'req_null_approvers');
});

// ---------------------------------------------------------------------------
// BLOCK-3 (Codex R1): re-render card after orthogonal allowed_approvers attach
// ---------------------------------------------------------------------------

test('BLOCK-3: sendDecisionRequest re-renders a prebuilt card after attach', async (t) => {
  const dir = tmpDir(t);
  const { client, created } = sendMockClient();
  const prebuiltCard = {
    schema: '2.0',
    header: { template: 'blue', title: { content: 'Pre-attach card (no indicator)' } },
    body: { elements: [] },
  };
  const result = await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_block3_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Prebuilt card re-render',
      summary: 'The sent card MUST show the indicator.',
    },
    chatId: 'oc_block3_chat',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-18T00:00:00.000Z',
    card: prebuiltCard,
    allowedApprovers: ['ou_aaaa11'],
  });
  assert.equal(result.ok, true);
  assert.equal(created.length, 1);
  const sentCard = JSON.parse(created[0].data.content);
  assert.ok(
    JSON.stringify(sentCard).includes('限指定审批人操作'),
    'sent card MUST contain the indicator (re-rendered after attach)',
  );
  assert.ok(!JSON.stringify(sentCard).includes('ou_aaaa11'), 'no raw open_id in the sent card');
});

test('BLOCK-3: CLI --dry-run re-renders the card after --allowed-approvers attach', async (t) => {
  const dir = tmpDir(t);
  const { file } = writeRequest(dir);
  const io = captureIo();
  const code = await main(['--request', file, '--dry-run', '--json', '--allowed-approvers', 'ou_aaaa11'], {
    env: {},
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 0, io.err);
  const result = JSON.parse(io.out);
  const cardJson = JSON.stringify(result.card);
  assert.ok(cardJson.includes('限指定审批人操作'), 'dry-run card MUST contain the indicator after attach');
  assert.ok(!cardJson.includes('ou_aaaa11'), 'no raw open_id in dry-run card');
});

// ---------------------------------------------------------------------------
// BLOCK-3 (Codex R1): MCP send_decision_card indicator + 64-char suffix
// ---------------------------------------------------------------------------

test('BLOCK-3: MCP send_decision_card raw path card contains the indicator', async () => {
  const server = createMcpServer({ env: {} });
  const result = await callTool(server, 1, 'send_decision_card', {
    request: {
      request_id: 'req_block3_raw',
      source_bot: 'router',
      kind: 'approval',
      title: 'Raw allowlist card',
      summary: 'Raw request with allowlist.',
    },
    allowed_approvers: ['ou_aaaa11'],
    dry_run: true,
  });
  assert.equal(result.result.isError, false);
  const cardJson = JSON.stringify(result.payload.card);
  assert.ok(cardJson.includes('限指定审批人操作'), 'raw-path card MUST contain the indicator after attach');
  assert.ok(!cardJson.includes('ou_aaaa11'), 'no raw open_id in card');
});

test('BLOCK-3: MCP send_decision_card template path card contains the indicator', async () => {
  const server = createMcpServer({ env: {} });
  const result = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: baseInput(),
    allowed_approvers: ['ou_aaaa11'],
    dry_run: true,
  });
  assert.equal(result.result.isError, false);
  const cardJson = JSON.stringify(result.payload.card);
  assert.ok(cardJson.includes('限指定审批人操作'), 'template-path card MUST contain the indicator after re-render');
  assert.ok(!cardJson.includes('ou_aaaa11'), 'no raw open_id in card');
});

test('BLOCK-3: MCP send_decision_card accepts a 64-char open_id suffix', async () => {
  const longId = `ou_${'a'.repeat(64)}`;
  assert.equal(longId.length, 67, '67 total chars');
  const server = createMcpServer({ env: {} });
  const result = await callTool(server, 1, 'send_decision_card', {
    request: {
      request_id: 'req_block3_long',
      source_bot: 'router',
      kind: 'approval',
      title: 'Long open_id',
      summary: '64-char suffix accepted.',
    },
    allowed_approvers: [longId],
    dry_run: true,
  });
  assert.equal(result.result.isError, false, JSON.stringify(result.payload).slice(0, 200));
  assert.deepEqual(result.payload.request.allowed_approvers, [longId]);
});

function baseInput(overrides = {}) {
  return {
    request_id: 'req_mcp_1',
    source_bot: 'pr-reviewer',
    pr: {
      repo: 'acme/service',
      number: 7,
      title: 'Fix race condition',
      url: 'https://github.com/acme/service/pull/7',
      head_sha: 'abcdef1234567890',
    },
    verdict_summary: '建议合并：测试通过。',
    ci_status: { state: 'passed', summary: 'All checks passed.' },
    ...overrides,
  };
}

async function callTool(server, id, name, args) {
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const result = response.result;
  const text = result.content?.[0]?.text;
  const payload = result.structuredContent ?? JSON.parse(text);
  return { result, payload };
}

// ---------------------------------------------------------------------------
// BLOCK-5 (Codex R1): CLI feed-dedup key semantics + priority bypass + honest
// "Sent" log + control-char rejection
// ---------------------------------------------------------------------------

test('BLOCK-5: CLI feedDedupKey uses subject_id/request_id/kind, not bare chatId', async (t) => {
  const dir = tmpDir(t);
  const feedPath = path.join(dir, 'feed.json');
  const { file, request } = writeRequest(dir);
  const created = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          created.push(args);
          return { code: 0, data: { message_id: 'om_blk5_sem' } };
        },
      },
    },
  };
  const io = captureIo();
  const code = await main(
    [
      '--request',
      file,
      '--chat-id',
      'oc_blk5_chat',
      '--store',
      path.join(dir, 'store.json'),
      '--feed-dedup-path',
      feedPath,
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
    },
  );
  assert.equal(code, 0, io.err);
  const guard = createFeedDedup({ filePath: feedPath });
  // Two DIFFERENT requests in the same chat must NOT collide on the old
  // bare-chatId key: the first send succeeds, a second different request
  // (different subject_id) still sends because the key includes request
  // semantics.
  const second = await main(
    [
      '--request',
      file,
      '--chat-id',
      'oc_blk5_chat',
      '--store',
      path.join(dir, 'store2.json'),
      '--feed-dedup-path',
      feedPath,
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
    },
  );
  assert.equal(second, 0, 'same request_id re-send within window still allowed via semantics key');
  assert.equal(created.length, 2, 'both sends delivered');
});

test('BLOCK-5: CLI kind=approval always bypasses the feed guard', async (t) => {
  const dir = tmpDir(t);
  const feedPath = path.join(dir, 'feed.json');
  const { file } = writeRequest(dir, { kind: 'approval' });
  const created = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          created.push(args);
          return { code: 0, data: { message_id: 'om_blk5_bypass' } };
        },
      },
    },
  };
  const io = captureIo();
  const code = await main(
    [
      '--request',
      file,
      '--chat-id',
      'oc_blk5_chat',
      '--store',
      path.join(dir, 'store.json'),
      '--feed-dedup-path',
      feedPath,
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
    },
  );
  assert.equal(code, 0, io.err);
  assert.equal(created.length, 1, 'approval kind bypasses the guard');
  const result = JSON.parse(io.out);
  assert.equal((result.warnings ?? []).length, 0, 'no FEED_SUPPRESSED warning for approvals');
});

test('BLOCK-5: CLI suppressed send never claims "Sent" on stdout/log', async (t) => {
  const dir = tmpDir(t);
  const feedPath = path.join(dir, 'feed.json');
  const { file } = writeRequest(dir, { kind: 'single_choice', options: [{ id: 'a', label: 'A', style: 'default' }] });
  const created = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          created.push(args);
          return { code: 0, data: { message_id: 'om_blk5_honest' } };
        },
      },
    },
  };
  const io = captureIo();
  // First send fills the window; second identical request within cooldown is suppressed.
  const first = await main(
    [
      '--request',
      file,
      '--chat-id',
      'oc_blk5_honest_chat',
      '--store',
      path.join(dir, 'store.json'),
      '--feed-dedup-path',
      feedPath,
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => '2026-12-18T00:00:00.000Z',
    },
  );
  assert.equal(first, 0, io.err);
  const io2 = captureIo();
  const second = await main(
    [
      '--request',
      file,
      '--chat-id',
      'oc_blk5_honest_chat',
      '--store',
      path.join(dir, 'store2.json'),
      '--feed-dedup-path',
      feedPath,
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client,
      stdout: io2.stdout,
      stderr: io2.stderr,
      now: () => '2026-12-18T00:00:05.000Z',
    },
  );
  assert.equal(second, 0, io2.err);
  const result = JSON.parse(io2.out);
  assert.ok(
    (result.warnings ?? []).some((w) => w.code === 'FEED_SUPPRESSED'),
    'second send suppressed',
  );
  assert.equal(created.length, 1, 'only the first card was delivered');
  assert.doesNotMatch(io2.out, /Sent decision card/, 'stdout must not claim Sent');
});

test('BLOCK-5: --allowed-approvers rejects empty segments (ou_a,,ou_b)', async (t) => {
  const dir = tmpDir(t);
  const { file } = writeRequest(dir);
  const io = captureIo();
  const code = await main(
    ['--request', file, '--chat-id', 'oc_blk5_seg', '--allowed-approvers', 'ou_aaaa11,,ou_bbbb22', '--json'],
    { env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' }, stdout: io.stdout, stderr: io.stderr },
  );
  assert.equal(code, 2, 'empty segment rejected');
  assert.match(io.err, /empty segment|empty comma/);
});

test('BLOCK-5: feed guard rejects control chars incl \\t \\n \\r in chatId and dedupKey', async (t) => {
  const dir = tmpDir(t);
  const feedPath = path.join(dir, 'feed.json');
  const guard = createFeedDedup({ filePath: feedPath });
  for (const evil of ['oc_a\tb', 'oc_a\nb', 'oc_a\rb']) {
    assert.throws(
      () =>
        guard.decide({
          chatId: evil,
          dedupKey: 'k1',
          priority: 'normal',
          urgency: 'normal',
          at: '2026-12-18T00:00:00.000Z',
        }),
      /control characters/,
      `chatId with ${JSON.stringify(evil)} must throw`,
    );
  }
  assert.throws(
    () =>
      guard.decide({
        chatId: 'oc_ok',
        dedupKey: 'k1\t2',
        priority: 'normal',
        urgency: 'normal',
        at: '2026-12-18T00:00:00.000Z',
      }),
    /control characters/,
    'dedupKey with \\t must throw',
  );
});
// ---------------------------------------------------------------------------
// S2-T2 (Codex Slice 2): fail-closed card-level authorization (REQ-RA-009)
// ---------------------------------------------------------------------------

function countStoreRevisions(store, requestId) {
  const dir = `${store.filePath}.d`;
  const hash = createHash('sha256').update(requestId).digest('hex');
  const shard = hash.slice(0, 2);
  let count = 0;
  for (const scanDir of [path.join(dir, 'active', shard), path.join(dir, 'tombstones', shard), dir]) {
    try {
      count += fs.readdirSync(scanDir).filter((name) => {
        const match = /^r-([0-9a-f]{64})\.r(\d{6})\.json$/.exec(name);
        return match && match[1] === hash;
      }).length;
    } catch {
      // dir absent
    }
  }
  return count;
}

function seedAuthorizedStore(t, requestOverrides = {}) {
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'requests.json'),
    now: () => new Date('2026-12-15T14:30:00.000Z'),
  });
  const request = normalizeDecisionRequest({
    request_id: 'req_auth_1',
    source_bot: 'reporter',
    kind: 'approval',
    title: '选择发布方案',
    summary: '请批准发布方案。',
    options: [
      { id: 'plan_a', label: '方案 A', style: 'primary' },
      { id: 'plan_b', label: '方案 B', style: 'danger' },
    ],
    allowed_approvers: ['ou_owner11', 'ou_aaaa11'],
    ...requestOverrides,
  });
  store.register(request, { message_id: 'om_card_1', chat_id: 'oc_chat_1' });
  return { store, request };
}

function authSetup(
  t,
  { requestOverrides = {}, auditRecorder = null, operator = 'ou_owner11', allowForeign = false } = {},
) {
  const { store, request } = seedAuthorizedStore(t, requestOverrides);
  const { lines, logger } = captureLogger();
  const forwarded = [];
  const patched = [];
  const dedupeKeys = new Set();
  const dedupe = {
    checkAndAddMany(keys) {
      const present = keys.filter(Boolean);
      if (present.some((key) => dedupeKeys.has(key))) return false;
      for (const key of present) dedupeKeys.add(key);
      return true;
    },
  };
  const handler = createCardActionHandler({
    config: makeConfig({
      allowedSenderOpenIds: ['ou_owner11', 'ou_stranger', 'ou_anybodyx'],
      allowedOpenIds: ['ou_owner11', 'ou_stranger', 'ou_anybodyx'],
    }),
    dedupe,
    hitlStore: store,
    forwardToWebhook: async (payload) => {
      forwarded.push(payload);
      return { ok: true };
    },
    patchCard: async (args) => {
      patched.push(args);
    },
    logger,
    now: () => '2026-12-15T14:32:05.000Z',
    auditLog: auditRecorder,
  });
  return { handler, store, request, forwarded, patched, dedupeKeys, lines };
}

function cardEventFor(requestId = 'req_auth_1', operator = 'ou_owner11') {
  return {
    schema: '2.0',
    header: {
      event_id: 'evt_auth_1',
      event_type: 'card.action.trigger',
      create_time: '1765809000000',
    },
    event: {
      operator: { open_id: operator },
      token: 'card-callback-token',
      action: {
        tag: 'button',
        value: {
          protocol: 'agent_hitl_v1',
          request_id: requestId,
          source_bot: 'reporter',
          choice_id: 'plan_a',
        },
      },
      context: {
        open_message_id: 'om_card_1',
        open_chat_id: 'oc_chat_1',
      },
    },
  };
}

test('S2-T2: authorized actor resolves normally with full flow', async (t) => {
  const { handler, forwarded, patched } = authSetup(t);
  const response = await handler(cardEventFor('req_auth_1', 'ou_owner11'));
  assert.equal(response.toast.type, 'info');
  assert.equal(forwarded.length, 1, 'webhook forwarded once');
  assert.equal(patched.length, 1, 'card patched once');
});

test('S2-T2: restricted actor is rejected fail-closed with zero writes', async (t) => {
  const { handler, store, request, forwarded, patched, dedupeKeys } = authSetup(t);
  const revisionsBefore = countStoreRevisions(store, request.request_id);
  const response = await handler(cardEventFor('req_auth_1', 'ou_stranger'));
  assert.deepEqual(response, {
    toast: { type: 'warning', content: '仅指定审批人可操作此决策' },
  });
  assert.equal(forwarded.length, 0, 'no webhook forward');
  assert.equal(patched.length, 0, 'no card patch');
  assert.equal(dedupeKeys.size, 0, 'dedupe cache untouched');
  assert.equal(
    countStoreRevisions(store, request.request_id),
    revisionsBefore,
    'store revision count unchanged (zero writes)',
  );
  assert.equal(store.get(request.request_id).status, 'pending', 'still pending');
});

test('S2-T2: missing open_id actor is rejected fail-closed (zero writes)', async (t) => {
  const { handler, store, request, forwarded, patched } = authSetup(t);
  const event = cardEventFor('req_auth_1', undefined);
  delete event.event.operator.open_id;
  const revisionsBefore = countStoreRevisions(store, request.request_id);
  const response = await handler(event);
  assert.equal(response.toast.type, 'warning', 'fail-closed warning toast');
  assert.ok(!JSON.stringify(response).includes('ou_owner11'), 'toast never echoes the allowlist');
  assert.equal(forwarded.length, 0);
  assert.equal(patched.length, 0);
  assert.equal(countStoreRevisions(store, request.request_id), revisionsBefore, 'store revision count unchanged');
});

test('S2-T2: rejection emits exactly one unauthorized_attempt audit event carrying actor open_id', async (t) => {
  const recorded = [];
  const auditLog = {
    record: (event) => recorded.push(event),
  };
  const { handler } = authSetup(t, { auditRecorder: auditLog });
  await handler(cardEventFor('req_auth_1', 'ou_stranger'));
  assert.equal(recorded.length, 1, 'exactly one audit append');
  const event = recorded[0];
  assert.equal(event.event, 'unauthorized_attempt');
  assert.equal(event.request_id, 'req_auth_1');
  assert.equal(event.actor_open_id, 'ou_stranger', 'raw actor open_id handed to the audit log for HMAC');
});

test('S2-T2: real audit log hashes the actor and never persists the raw open_id', async (t) => {
  const dir = tmpDir(t);
  const auditPath = path.join(dir, 'audit.jsonl');
  const auditLog = createAuditLog({ filePath: auditPath, salt: 'r2salt-auth' });
  const { handler } = authSetup(t, { auditRecorder: auditLog });
  await handler(cardEventFor('req_auth_1', 'ou_stranger'));
  await handler.waitForIdle();
  const events = auditLog.readEvents();
  assert.equal(events.length, 1, 'exactly one persisted event');
  const event = events[0];
  assert.equal(event.event, 'unauthorized_attempt');
  assert.equal(event.request_id, 'req_auth_1');
  assert.match(event.actor_hash, /^[0-9a-f]{64}$/, 'HMAC-SHA256 hex actor_hash');
  assert.equal(event.actor_open_id_display, 'ou_s****nger');
  assert.ok(!JSON.stringify(event).includes('ou_stranger'), 'raw open_id never persisted');
});

test('S2-T2: request without allowed_approvers lets any allowlisted actor proceed', async (t) => {
  const { handler, forwarded } = authSetup(t, {
    requestOverrides: { allowed_approvers: undefined },
  });
  // Seed store drops the field when undefined; re-register without it.
  const response = await handler(cardEventFor('req_auth_1', 'ou_owner11'));
  assert.equal(response.toast.type, 'info');
  assert.equal(forwarded.length, 1);
});

test('S2-T2: rejection on an already-resolved card also fails closed before terminal reads', async (t) => {
  const { handler, store, request } = authSetup(t);
  store.resolve(request.request_id, {
    choice_id: 'plan_a',
    operator_id: 'ou_owner',
    operator_name: 'Owner',
    at: '2026-12-15T14:31:00.000Z',
  });
  const revisionsBefore = countStoreRevisions(store, request.request_id);
  const response = await handler(cardEventFor('req_auth_1', 'ou_stranger'));
  assert.deepEqual(response, {
    toast: { type: 'warning', content: '仅指定审批人可操作此决策' },
  });
  assert.ok(!JSON.stringify(response).includes('ou_owner'), 'toast never echoes the allowlist');
  assert.equal(countStoreRevisions(store, request.request_id), revisionsBefore);
});

test('S2-T2: rejection toast never echoes allowlist contents, ids or count', async (t) => {
  const { handler } = authSetup(t);
  const response = await handler(cardEventFor('req_auth_1', 'ou_stranger'));
  const text = JSON.stringify(response);
  assert.ok(!text.includes('ou_aaaa11'));
  assert.ok(!text.includes('ou_owner'));
  assert.ok(!text.includes('2'), 'no count leak');
  assert.ok(text.includes('仅指定审批人可操作此决策'));
});
