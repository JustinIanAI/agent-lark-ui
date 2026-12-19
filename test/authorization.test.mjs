import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCardActionHandler } from '../src/hitl-callback.mjs';
import { createLogger } from '../src/logger.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { createAuditLog } from '../src/audit-metrics.mjs';

// ---------------------------------------------------------------------------
// S2-T2 (Codex Slice 2): fail-closed card-level authorization (REQ-RA-009)
// ---------------------------------------------------------------------------

function countStoreRevisions(store, requestId) {
  const dir = `${store.filePath}.d`;
  const hash = createHash('sha256').update(requestId).digest('hex');
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => {
        const match = /^r-([0-9a-f]{64})\.r(\d{6})\.json$/.exec(name);
        return match && match[1] === hash;
      }).length;
  } catch {
    return 0;
  }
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

function authSetup(t, { requestOverrides = {}, auditRecorder = null, operator = 'ou_owner11', allowForeign = false } = {}) {
  const { store, request } = seedAuthorizedStore(t, requestOverrides);
  const { lines, logger } = captureLogger();
  const forwarded = [];
  const patched = [];
  const dedupeKeys = new Set();
  const dedupe = {
    checkAndAddMany(keys) {
      const present = keys.filter(Boolean);
      if (present.some((key) => dedupeKeys.has(key))) return false;
      present.forEach((key) => dedupeKeys.add(key));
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
  assert.ok(
    !JSON.stringify(response).includes('ou_owner11'),
    'toast never echoes the allowlist',
  );
  assert.equal(forwarded.length, 0);
  assert.equal(patched.length, 0);
  assert.equal(
    countStoreRevisions(store, request.request_id),
    revisionsBefore,
    'store revision count unchanged',
  );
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
  const events = auditLog.readEvents();
  assert.equal(events.length, 1, 'exactly one persisted event');
  const event = events[0];
  assert.equal(event.event, 'unauthorized_attempt');
  assert.equal(event.request_id, 'req_auth_1');
  assert.match(event.actor_hash, /^[0-9a-f]{64}$/, 'HMAC-SHA256 hex actor_hash');
  assert.equal(event.actor_open_id_display, 'ou_s****nger');
  assert.ok(
    !JSON.stringify(event).includes('ou_stranger'),
    'raw open_id never persisted',
  );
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
  assert.ok(
    !JSON.stringify(response).includes('ou_owner'),
    'toast never echoes the allowlist',
  );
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

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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

