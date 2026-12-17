import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  HitlRequestStore,
  HitlStoreError,
  createCardActionHandler,
  normalizeDecisionRequest,
} from '../src/index.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-s3r4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function approval(overrides = {}) {
  return {
    request_id: 'req_r4',
    source_bot: 'router',
    kind: 'approval',
    title: 'Round 4 regression',
    summary: 'Review this decision.',
    ...overrides,
  };
}

function normalized(overrides = {}) {
  return normalizeDecisionRequest(approval(overrides));
}

function cardActionEvent({
  requestId = 'req_r4',
  choiceId = 'approve',
  eventId = 'evt_r4',
} = {}) {
  return {
    schema: '2.0',
    header: { event_id: eventId, event_type: 'card.action.trigger' },
    event: {
      operator: { open_id: 'ou_owner' },
      action: {
        tag: 'button',
        value: {
          protocol: 'agent_hitl_v1',
          request_id: requestId,
          source_bot: 'router',
          choice_id: choiceId,
        },
      },
      context: { open_message_id: 'om_r4', open_chat_id: 'oc_chat_r4' },
    },
  };
}

// ---------------------------------------------------------------------------
// P1: normal release and stale reclaim share the .reclaim mutex; pid liveness
// ---------------------------------------------------------------------------

test('P1 normal lock release acquires and releases the shared .reclaim mutex', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const lockPath = `${file}.lock`;
  const reclaimPath = `${lockPath}.reclaim`;
  const store = new HitlRequestStore({ filePath: file });
  let sawReclaimOpen = 0;
  let mainLockPresentWhileReclaimHeld = false;
  const originalOpen = fs.openSync;
  fs.openSync = (target, flags, mode) => {
    const resolved = path.resolve(String(target));
    if (resolved === reclaimPath && flags === 'wx') {
      sawReclaimOpen += 1;
      mainLockPresentWhileReclaimHeld = fs.existsSync(lockPath);
    }
    return originalOpen(target, flags, mode);
  };
  try {
    store.register(normalized(), {
      message_id: 'om_r4',
      chat_id: 'oc_chat_r4',
    });
  } finally {
    fs.openSync = originalOpen;
  }
  assert.ok(sawReclaimOpen >= 1);
  assert.equal(mainLockPresentWhileReclaimHeld, true);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(reclaimPath), false);
});

test('P1 stale reclaim with a dead pid reclaims and cleans up both lock files', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const lockPath = `${file}.lock`;
  const reclaimPath = `${lockPath}.reclaim`;
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      pid: 999999,
      token: 'dead-pid-stale-token',
      acquired_at: '2020-01-01T00:00:00.000Z',
    }),
    'utf8',
  );
  const store = new HitlRequestStore({ filePath: file });
  const result = store.register(normalized(), {
    message_id: 'om_r4',
    chat_id: 'oc_chat_r4',
  });
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(reclaimPath), false);
});

test('P1 stale reclaim does not steal a lock held by a live pid', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const lockPath = `${file}.lock`;
  const livePayload = JSON.stringify({
    pid: process.pid,
    token: 'live-holder-token',
    acquired_at: '2020-01-01T00:00:00.000Z',
  });
  fs.writeFileSync(lockPath, livePayload, 'utf8');
  const old = new Date('2020-01-01T00:00:00.000Z');
  fs.utimesSync(lockPath, old, old);
  const store = new HitlRequestStore({ filePath: file });
  assert.throws(
    () =>
      store.register(normalized(), {
        message_id: 'om_r4',
        chat_id: 'oc_chat_r4',
      }),
    (error) =>
      error instanceof HitlStoreError &&
      /Timed out waiting for HITL request store lock/.test(error.message),
  );
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'live-holder-token');
});

// ---------------------------------------------------------------------------
// P2: handleCardAction releases an event's dedupe key on busy degradation
// ---------------------------------------------------------------------------

function createDedupe() {
  const keys = new Set();
  const deleted = [];
  return {
    keys,
    deleted,
    checkAndAddMany(input) {
      let allNew = true;
      for (const key of input) {
        if (keys.has(key)) allNew = false;
        else keys.add(key);
      }
      return allNew;
    },
    deleteMany(input) {
      let count = 0;
      for (const key of input) {
        deleted.push(key);
        if (keys.delete(key)) count += 1;
      }
      return count;
    },
  };
}

test('P2 handleCardAction releases its dedupe key when lock timeout degrades', async (t) => {
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'requests.json'),
    now: () => new Date('2026-12-17T16:20:00.000Z'),
  });
  store.register(normalized(), { message_id: 'om_r4', chat_id: 'oc_chat_r4' });
  const originalBegin = store.beginProcessing.bind(store);
  let shouldFail = true;
  store.beginProcessing = (...args) => {
    if (shouldFail) {
      throw new HitlStoreError(
        'Timed out waiting for HITL request store lock (/tmp/requests.json.lock).',
      );
    }
    return originalBegin(...args);
  };
  const dedupe = createDedupe();
  const forwarded = [];
  const handler = createCardActionHandler({
    config: { allowedSenderOpenIds: ['ou_owner'], allowedOpenIds: ['ou_owner'] },
    dedupe,
    hitlStore: store,
    forwardToWebhook: async (payload) => {
      forwarded.push(payload);
      return { ok: true };
    },
    patchCard: async () => {},
    logger: { warn() {}, info() {}, error() {}, debug() {} },
    now: () => '2026-12-17T16:20:01.000Z',
  });

  const first = await handler(cardActionEvent({ eventId: 'evt_retry' }));
  assert.deepEqual(first, {
    toast: { type: 'warning', content: '系统繁忙，请稍后重试' },
  });
  assert.equal(dedupe.keys.has('card:evt_retry'), false);
  assert.deepEqual(
    dedupe.deleted.filter((key) => key === 'card:evt_retry'),
    ['card:evt_retry'],
  );
  assert.equal(forwarded.length, 0);

  // Feishu redelivery of the same event must be processed normally.
  shouldFail = false;
  const second = await handler(cardActionEvent({ eventId: 'evt_retry' }));
  assert.equal(second.toast.type, 'info');
  await handler.waitForIdle();
  assert.equal(forwarded.length, 1);
  assert.equal(store.get('req_r4').status, 'resolved');
});

test('P2 handleCardAction does not release a dedupe key added by another delivery', async (t) => {
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'requests.json'),
    now: () => new Date('2026-12-17T16:25:00.000Z'),
  });
  store.register(normalized(), { message_id: 'om_r4', chat_id: 'oc_chat_r4' });
  store.get = () => {
    throw new HitlStoreError('Timed out waiting for HITL request store lock');
  };
  const dedupe = createDedupe();
  // Another in-flight delivery already owns this event key.
  dedupe.checkAndAddMany(['card:evt_existing']);
  const handler = createCardActionHandler({
    config: { allowedSenderOpenIds: ['ou_owner'], allowedOpenIds: ['ou_owner'] },
    dedupe,
    hitlStore: store,
    forwardToWebhook: async () => ({ ok: true }),
    patchCard: async () => {},
    logger: { warn() {}, info() {}, error() {}, debug() {} },
    now: () => '2026-12-17T16:25:01.000Z',
  });
  const response = await handler(cardActionEvent({ eventId: 'evt_existing' }));
  assert.deepEqual(response, {
    toast: { type: 'warning', content: '系统繁忙，请稍后重试' },
  });
  assert.equal(dedupe.keys.has('card:evt_existing'), true);
  assert.equal(
    dedupe.deleted.filter((key) => key === 'card:evt_existing').length,
    0,
  );
});
