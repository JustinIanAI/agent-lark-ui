import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HitlRequestStore } from '../src/hitl-store.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';
import { getDecisionStatus, updateDecisionLifecycle } from '../src/decision-send.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function request(overrides = {}) {
  return normalizeDecisionRequest({
    request_id: 'req_store_1',
    source_bot: 'router',
    kind: 'approval',
    title: 'Store test',
    summary: 'A durable decision request.',
    ...overrides,
  });
}

test('register persists a request across store instances', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({
    filePath: file,
    now: () => new Date('2026-12-15T01:00:00.000Z'),
  });
  const req = request();
  const registered = store.register(req, {
    message_id: 'om_1',
    chat_id: 'oc_1',
  });

  assert.equal(registered.ok, true);
  assert.equal(registered.record.status, 'pending');
  assert.equal(registered.record.message_id, 'om_1');
  assert.equal(registered.record.chat_id, 'oc_1');
  assert.equal(registered.record.created_at, '2026-12-15T01:00:00.000Z');
  assert.equal(registered.record.resolution, null);

  const reopened = new HitlRequestStore({ filePath: file });
  const loaded = reopened.get('req_store_1');
  assert.equal(loaded.status, 'pending');
  assert.deepEqual(
    loaded.request.options.map((option) => option.id),
    ['approve', 'reject'],
  );

  const dirPath = path.join(path.dirname(file), `${path.basename(file)}.d`);
  const activeDir = path.join(dirPath, 'active');
  const shards = fs.readdirSync(activeDir);
  assert.equal(shards.length, 1);
  const shardDir = path.join(activeDir, shards[0]);
  const files = fs.readdirSync(shardDir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^r-[0-9a-f]{64}\.r000001\.json$/);
  const envelope = JSON.parse(fs.readFileSync(path.join(shardDir, files[0]), 'utf8'));
  assert.equal(envelope.store_version, 2);
  assert.equal(envelope.revision, 1);
  assert.equal(envelope.record.status, 'pending');
  assert.equal(fs.existsSync(file), false);
});

test('register is idempotent for the same request_id', (t) => {
  const store = new HitlRequestStore({ filePath: path.join(tmpDir(t), 'r.json') });
  const req = request();
  const first = store.register(req, { message_id: 'om_1', chat_id: 'oc_1' });
  const second = store.register(req, { message_id: 'om_2', chat_id: 'oc_1' });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.created, false);
  assert.equal(store.get('req_store_1').message_id, 'om_1');
});

test('resolve transitions once and reports already_resolved afterwards', (t) => {
  const store = new HitlRequestStore({ filePath: path.join(tmpDir(t), 'r.json') });
  store.register(request(), { message_id: 'om_1', chat_id: 'oc_1' });

  const resolution = {
    choice_id: 'approve',
    choice_label: '✅ 批准',
    input_text: 'LGTM',
    operator_id: 'ou_owner',
    resolved_at: '2026-12-15T02:00:00.000Z',
    event_id: 'evt_card_1',
  };
  const first = store.resolve('req_store_1', resolution);
  assert.equal(first.ok, true);
  assert.equal(first.record.status, 'resolved');
  assert.deepEqual(first.record.resolution, resolution);

  const second = store.resolve('req_store_1', {
    ...resolution,
    choice_id: 'reject',
  });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'already_resolved');
  assert.equal(second.record.resolution.choice_id, 'approve');
});

test('resolve refuses an expired request and persists status=expired', (t) => {
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'r.json'),
    now: () => new Date('2026-12-15T03:00:00.000Z'),
  });
  store.register(request({ expires_at: '2026-12-15T02:59:59.000Z' }), {
    message_id: 'om_1',
    chat_id: 'oc_1',
  });

  const record = store.get('req_store_1');
  assert.equal(store.isExpired(record), true);

  const result = store.resolve('req_store_1', {
    choice_id: 'approve',
    choice_label: '✅ 批准',
    operator_id: 'ou_owner',
    resolved_at: '2026-12-15T03:00:00.000Z',
    event_id: 'evt_card_1',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'expired');
  assert.equal(result.record.status, 'expired');
  assert.equal(store.get('req_store_1').status, 'expired');
});

test('resolve reports not_found for an unknown request_id', (t) => {
  const store = new HitlRequestStore({ filePath: path.join(tmpDir(t), 'r.json') });
  const result = store.resolve('req_missing', { choice_id: 'approve' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not_found');
  assert.equal(result.record, null);
});

test('isExpired understands both status and expires_at', (t) => {
  const store = new HitlRequestStore({ filePath: path.join(tmpDir(t), 'r.json') });
  const fresh = store.register(request({ expires_at: '2030-01-01T00:00:00.000Z' }), {
    message_id: 'om_1',
    chat_id: 'oc_1',
  }).record;
  assert.equal(store.isExpired(fresh, '2029-12-31T23:59:59.000Z'), false);
  assert.equal(store.isExpired(fresh, '2030-01-01T00:00:00.000Z'), true);

  const stale = { ...fresh, status: 'expired', expires_at: null };
  assert.equal(store.isExpired(stale, '2020-01-01T00:00:00.000Z'), true);
});

test('markExpired locks a pending request', (t) => {
  const store = new HitlRequestStore({ filePath: path.join(tmpDir(t), 'r.json') });
  store.register(request(), { message_id: 'om_1', chat_id: 'oc_1' });
  const result = store.markExpired('req_store_1', 'operator timeout');
  assert.equal(result.ok, true);
  assert.equal(result.record.status, 'expired');
  assert.equal(result.record.expired_reason, 'operator timeout');
  assert.equal(store.list().length, 1);
});

test('a corrupt store file fails closed instead of silently losing state', (t) => {
  const file = path.join(tmpDir(t), 'r.json');
  fs.writeFileSync(file, '{not json', 'utf8');
  assert.throws(() => new HitlRequestStore({ filePath: file }), /corrupt/i);
});

test('beginProcessing reserves exactly one in-flight click and persists it', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({
    filePath: file,
    now: () => new Date('2026-12-15T14:30:00.000Z'),
  });
  store.register(request(), { message_id: 'om_1', chat_id: 'oc_1' });

  const first = store.beginProcessing('req_store_1', {
    operator_id: 'ou_owner',
    event_id: 'evt_1',
    choice_id: 'approve',
    choice_label: '✅ 批准',
    started_at: '2026-12-15T14:32:05.000Z',
  });
  assert.equal(first.ok, true);
  assert.equal(first.record.status, 'processing');
  assert.equal(first.record.processing.choice_id, 'approve');

  const second = store.beginProcessing('req_store_1', {
    operator_id: 'ou_owner',
    event_id: 'evt_2',
    choice_id: 'reject',
    choice_label: '❌ 拒绝',
  });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'already_processing');
  assert.equal(second.record.processing.choice_id, 'approve');

  const reopened = new HitlRequestStore({ filePath: file });
  assert.equal(reopened.get('req_store_1').status, 'processing');
});

test('commitResolved only advances a processing request, once', (t) => {
  const store = new HitlRequestStore({ filePath: path.join(tmpDir(t), 'r.json') });
  store.register(request(), { message_id: 'om_1', chat_id: 'oc_1' });

  const early = store.commitResolved('req_store_1', { choice_id: 'approve' });
  assert.equal(early.ok, false);
  assert.equal(early.reason, 'not_processing');

  const begun = store.beginProcessing('req_store_1', {
    operator_id: 'ou_owner',
    event_id: 'evt_1',
    choice_id: 'approve',
    choice_label: '✅ 批准',
  });
  const leaseId = begun.record.processing.lease_id;
  const resolution = {
    choice_id: 'approve',
    choice_label: '✅ 批准',
    operator_id: 'ou_owner',
    resolved_at: '2026-12-15T14:32:05.000Z',
    event_id: 'evt_1',
  };
  const first = store.commitResolved('req_store_1', resolution, {
    lease_id: leaseId,
  });
  assert.equal(first.ok, true);
  assert.equal(first.record.status, 'resolved');
  assert.deepEqual(first.record.resolution, resolution);

  const second = store.commitResolved('req_store_1', resolution);
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'already_resolved');
  assert.equal(second.record.status, 'resolved');
});

test('rollbackPending turns a failed processing click back into a retryable pending request', (t) => {
  const store = new HitlRequestStore({ filePath: path.join(tmpDir(t), 'r.json') });
  store.register(request(), { message_id: 'om_1', chat_id: 'oc_1' });
  const begun = store.beginProcessing('req_store_1', {
    operator_id: 'ou_owner',
    event_id: 'evt_1',
    choice_id: 'approve',
    choice_label: '✅ 批准',
  });
  const leaseId = begun.record.processing.lease_id;

  const rolled = store.rollbackPending('req_store_1', {
    reason: 'webhook down',
    lease_id: leaseId,
  });
  assert.equal(rolled.ok, true);
  assert.equal(rolled.record.status, 'pending');
  assert.equal(rolled.record.processing, null);
  assert.equal(rolled.record.last_error, 'webhook down');

  const again = store.rollbackPending('req_store_1');
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'not_processing');
  assert.equal(store.get('req_store_1').status, 'pending');
});

test('beginProcessing refuses an expired request', (t) => {
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'r.json'),
    now: () => new Date('2026-12-15T15:00:00.000Z'),
  });
  store.register(request({ expires_at: '2026-12-15T14:59:59.000Z' }), {
    message_id: 'om_1',
    chat_id: 'oc_1',
  });
  const result = store.beginProcessing('req_store_1', {
    operator_id: 'ou_owner',
    event_id: 'evt_1',
    choice_id: 'approve',
    choice_label: '✅ 批准',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'expired');
  assert.equal(store.get('req_store_1').status, 'expired');
});

test('concurrent beginProcessing calls produce exactly one in-flight winner', async (t) => {
  const store = new HitlRequestStore({ filePath: path.join(tmpDir(t), 'r.json') });
  store.register(request(), { message_id: 'om_1', chat_id: 'oc_1' });

  const attempts = await Promise.all(
    Array.from({ length: 25 }, async (_, index) => {
      await Promise.resolve();
      return store.beginProcessing('req_store_1', {
        operator_id: index % 2 === 0 ? 'ou_owner' : 'ou_other',
        event_id: `evt_${index}`,
        choice_id: 'approve',
        choice_label: '✅ 批准',
      });
    }),
  );
  assert.equal(attempts.filter((entry) => entry.ok).length, 1);
  assert.equal(attempts.filter((entry) => entry.reason === 'already_processing').length, 24);
  assert.equal(store.get('req_store_1').status, 'processing');
  const winnerLease = attempts.find((entry) => entry.ok).record.processing.lease_id;

  const commits = await Promise.all(
    Array.from({ length: 10 }, async () => {
      await Promise.resolve();
      return store.commitResolved(
        'req_store_1',
        {
          choice_id: 'approve',
          choice_label: '✅ 批准',
          operator_id: 'ou_owner',
          resolved_at: '2026-12-15T14:32:05.000Z',
          event_id: 'evt_winner',
        },
        { lease_id: winnerLease },
      );
    }),
  );
  assert.equal(commits.filter((entry) => entry.ok).length, 1);
  assert.equal(store.get('req_store_1').status, 'resolved');
});

test('a daemon store sees requests registered later by another process', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const now = () => new Date('2026-12-15T14:30:00.000Z');

  // The daemon started first, before any store file existed.
  const storeDaemon = new HitlRequestStore({ filePath: file, now });
  assert.equal(storeDaemon.get('req_cross_proc_1'), null);

  // A separate sender process registers a new request on the same file.
  const storeSender = new HitlRequestStore({ filePath: file, now });
  storeSender.register(request({ request_id: 'req_cross_proc_1' }), {
    message_id: 'om_cross_1',
    chat_id: 'oc_cross_1',
  });

  const seen = storeDaemon.get('req_cross_proc_1');
  assert.ok(seen, 'daemon must hot-sync newly written requests from disk');
  assert.equal(seen.message_id, 'om_cross_1');
  assert.equal(seen.status, 'pending');
  assert.equal(storeDaemon.list().length, 1);

  // The daemon's next mutation must not clobber the sender's record.
  storeDaemon.register(request({ request_id: 'req_daemon_2' }), {
    message_id: 'om_daemon_2',
    chat_id: 'oc_cross_1',
  });
  const onDisk = new HitlRequestStore({ filePath: file, now });
  assert.deepEqual(
    onDisk
      .list()
      .map((record) => record.request_id)
      .sort(),
    ['req_cross_proc_1', 'req_daemon_2'],
  );
  assert.ok(storeSender.get('req_daemon_2'));
});

test('disk hot-sync never erases an active local processing reservation', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const now = () => new Date('2026-12-15T14:30:00.000Z');
  const storeDaemon = new HitlRequestStore({ filePath: file, now });
  storeDaemon.register(request(), { message_id: 'om_1', chat_id: 'oc_1' });
  const daemonBegun = storeDaemon.beginProcessing('req_store_1', {
    operator_id: 'ou_owner',
    event_id: 'evt_1',
    choice_id: 'approve',
    choice_label: '✅ 批准',
  });
  const daemonLease = daemonBegun.record.processing.lease_id;

  // Another process writes a new request while our reservation is live.
  const storeSender = new HitlRequestStore({ filePath: file, now });
  storeSender.register(request({ request_id: 'req_other_proc' }), {
    message_id: 'om_other',
    chat_id: 'oc_1',
  });

  // Daemon re-syncs (records stat changed) but keeps its processing state.
  assert.equal(storeDaemon.get('req_other_proc').status, 'pending');
  assert.equal(storeDaemon.get('req_store_1').status, 'processing');

  const committed = storeDaemon.commitResolved(
    'req_store_1',
    {
      choice_id: 'approve',
      choice_label: '✅ 批准',
      operator_id: 'ou_owner',
      resolved_at: '2026-12-15T14:32:05.000Z',
      event_id: 'evt_1',
    },
    { lease_id: daemonLease },
  );
  assert.equal(committed.ok, true);
  const final = new HitlRequestStore({ filePath: file, now });
  assert.equal(final.get('req_store_1').status, 'resolved');
  assert.equal(final.get('req_other_proc').status, 'pending');
});

test('hot-sync picks up terminal resolutions written by the owning process', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const storeOwner = new HitlRequestStore({ filePath: file });
  storeOwner.register(request(), { message_id: 'om_1', chat_id: 'oc_1' });
  const observer = new HitlRequestStore({ filePath: file });
  assert.equal(observer.get('req_store_1').status, 'pending');

  const ownerBegun = storeOwner.beginProcessing('req_store_1', {
    operator_id: 'ou_owner',
    event_id: 'evt_1',
    choice_id: 'approve',
    choice_label: '✅ 批准',
  });
  storeOwner.commitResolved(
    'req_store_1',
    {
      choice_id: 'approve',
      choice_label: '✅ 批准',
      operator_id: 'ou_owner',
      resolved_at: '2026-12-15T14:32:05.000Z',
      event_id: 'evt_1',
    },
    { lease_id: ownerBegun.record.processing.lease_id },
  );

  assert.equal(observer.get('req_store_1').status, 'resolved');
  assert.equal(observer.get('req_store_1').resolution.choice_id, 'approve');
});

test('legacy store rejects prototype-chain keys and preserves valid legacy records', async (t) => {
  const dir = tmpDir(t);
  const emptyLegacyPath = path.join(dir, 'legacy-empty.json');
  fs.writeFileSync(emptyLegacyPath, JSON.stringify({ requests: {} }), 'utf8');

  const store = new HitlRequestStore({ filePath: emptyLegacyPath });
  for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.equal(store.get(key), null, `store.get(${key}) must return null`);
    assert.equal(store.getStatus(key).found, false, `store.getStatus(${key}).found must be false`);
  }

  const protoStatus = getDecisionStatus({
    storePath: emptyLegacyPath,
    requestId: '__proto__',
  });
  assert.equal(protoStatus.ok, false);
  assert.equal(protoStatus.code, 'NOT_FOUND');
  assert.equal(protoStatus.found, false);

  const ctorStatus = getDecisionStatus({
    storePath: emptyLegacyPath,
    requestId: 'constructor',
  });
  assert.equal(ctorStatus.ok, false);
  assert.equal(ctorStatus.code, 'NOT_FOUND');
  assert.equal(ctorStatus.found, false);

  const lifecycle = await updateDecisionLifecycle({
    storePath: emptyLegacyPath,
    requestId: '__proto__',
    action: 'cancel',
  });
  assert.equal(lifecycle.ok, false);
  assert.equal(lifecycle.code, 'NOT_FOUND');

  // Valid legacy records continue to be readable via get(), list(), and migrate().
  const validLegacyPath = path.join(dir, 'legacy-valid.json');
  const legacyReq = request({ request_id: 'req_legacy_1' });
  fs.writeFileSync(
    validLegacyPath,
    JSON.stringify({
      requests: {
        req_legacy_1: {
          request_id: 'req_legacy_1',
          status: 'pending',
          request: legacyReq,
          message_id: 'om_legacy_1',
          chat_id: 'oc_legacy_1',
          created_at: '2026-12-15T14:00:00.000Z',
          updated_at: '2026-12-15T14:00:00.000Z',
        },
      },
    }),
    'utf8',
  );
  const validStore = new HitlRequestStore({ filePath: validLegacyPath });
  assert.equal(validStore.get('__proto__'), null);
  assert.equal(validStore.get('req_legacy_1')?.request_id, 'req_legacy_1');
  assert.deepEqual(
    validStore.list().map((entry) => entry.request_id),
    ['req_legacy_1'],
  );
  const migrated = validStore.migrate();
  assert.equal(migrated.ok, true);
  assert.equal(migrated.imported, 1);
  assert.equal(validStore.get('req_legacy_1')?.request_id, 'req_legacy_1');
});

test('active processing lease takes precedence over expires_at in markExpired, beginProcessing, and resolve', (t) => {
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'active-lease-precedence.json'),
    now: () => new Date('2026-12-15T14:30:00.000Z'),
    processingLeaseMs: 120_000,
  });
  store.register(request({ expires_at: '2026-12-15T14:35:00.000Z' }), {
    message_id: 'om_1',
    chat_id: 'oc_1',
  });

  const startedAt = '2026-12-15T14:34:30.000Z';
  const begun = store.beginProcessing(
    'req_store_1',
    {
      operator_id: 'ou_owner',
      event_id: 'evt_1',
      choice_id: 'approve',
      choice_label: '✅ 批准',
      started_at: startedAt,
    },
    startedAt,
  );
  assert.equal(begun.ok, true);
  const leaseId = begun.record.processing.lease_id;

  // Past expires_at (14:35:00Z), but still inside active lease window (lease_expires_at = 14:36:30Z).
  const afterExpiryWithinLease = '2026-12-15T14:35:30.000Z';
  assert.equal(store.isExpired(store.get('req_store_1'), afterExpiryWithinLease), true);

  const expiredAttempt = store.markExpired('req_store_1', 'timeout', afterExpiryWithinLease);
  assert.equal(expiredAttempt.ok, false);
  assert.equal(expiredAttempt.reason, 'processing');
  assert.equal(expiredAttempt.record.status, 'processing');
  assert.equal(expiredAttempt.record.processing.lease_id, leaseId);

  const beginAttempt = store.beginProcessing(
    'req_store_1',
    { operator_id: 'ou_owner', event_id: 'evt_2', choice_id: 'reject', choice_label: '❌ 拒绝' },
    afterExpiryWithinLease,
  );
  assert.equal(beginAttempt.ok, false);
  assert.equal(beginAttempt.reason, 'already_processing');
  assert.equal(beginAttempt.record.status, 'processing');
  assert.equal(beginAttempt.record.processing.lease_id, leaseId);

  const resolveAttempt = store.resolve(
    'req_store_1',
    { choice_id: 'reject', choice_label: '❌ 拒绝', operator_id: 'ou_owner', resolved_at: afterExpiryWithinLease },
    afterExpiryWithinLease,
  );
  assert.equal(resolveAttempt.ok, false);
  assert.equal(resolveAttempt.reason, 'processing');
  assert.equal(resolveAttempt.record.status, 'processing');
  assert.equal(resolveAttempt.record.processing.lease_id, leaseId);

  // Stored record was never mutated by any of the refused calls.
  const current = store.get('req_store_1');
  assert.equal(current.status, 'processing');
  assert.equal(current.processing.lease_id, leaseId);
  assert.equal(current.resolution, null);

  // Active lease holder can still commit cleanly after expires_at.
  const committed = store.commitResolved(
    'req_store_1',
    { choice_id: 'approve', choice_label: '✅ 批准', operator_id: 'ou_owner', resolved_at: afterExpiryWithinLease },
    { lease_id: leaseId, now: afterExpiryWithinLease },
  );
  assert.equal(committed.ok, true);
  assert.equal(committed.record.status, 'resolved');
  assert.equal(committed.record.processing, null);
});

test('stale processing lease clears processing when transitioning to expired or resolved', (t) => {
  const afterBoth = '2026-12-15T14:37:00.000Z';
  for (const method of ['markExpired', 'beginProcessing', 'resolve']) {
    const store = new HitlRequestStore({
      filePath: path.join(tmpDir(t), `stale-${method}.json`),
      now: () => new Date('2026-12-15T14:30:00.000Z'),
      processingLeaseMs: 120_000,
    });
    store.register(request({ expires_at: '2026-12-15T14:35:00.000Z' }), {
      message_id: 'om_1',
      chat_id: 'oc_1',
    });
    const begun = store.beginProcessing(
      'req_store_1',
      { operator_id: 'ou_owner', event_id: 'evt_1', choice_id: 'approve', started_at: '2026-12-15T14:34:30.000Z' },
      '2026-12-15T14:34:30.000Z',
    );
    assert.equal(begun.ok, true);

    let result;
    if (method === 'markExpired') {
      result = store.markExpired('req_store_1', 'stale timeout', afterBoth);
      assert.equal(result.ok, true, method);
    } else if (method === 'beginProcessing') {
      result = store.beginProcessing('req_store_1', { operator_id: 'ou_owner', choice_id: 'reject' }, afterBoth);
      assert.equal(result.ok, false, method);
      assert.equal(result.reason, 'expired', method);
    } else {
      result = store.resolve('req_store_1', { choice_id: 'reject' }, afterBoth);
      assert.equal(result.ok, false, method);
      assert.equal(result.reason, 'expired', method);
    }
    assert.equal(result.record.status, 'expired', method);
    assert.equal(result.record.processing, null, method);
    assert.equal(store.get('req_store_1').status, 'expired', method);
    assert.equal(store.get('req_store_1').processing, null, method);
  }

  // Stale processing lease resolved before expires_at also clears processing.
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'stale-resolve-before-expiry.json'),
    now: () => new Date('2026-12-15T14:30:00.000Z'),
    processingLeaseMs: 60_000,
  });
  store.register(request({ expires_at: '2026-12-15T14:40:00.000Z' }), {
    message_id: 'om_1',
    chat_id: 'oc_1',
  });
  store.beginProcessing(
    'req_store_1',
    { operator_id: 'ou_owner', event_id: 'evt_1', choice_id: 'approve', started_at: '2026-12-15T14:31:00.000Z' },
    '2026-12-15T14:31:00.000Z',
  );
  const resolved = store.resolve('req_store_1', { choice_id: 'reject' }, '2026-12-15T14:33:00.000Z');
  assert.equal(resolved.ok, true);
  assert.equal(resolved.record.status, 'resolved');
  assert.equal(resolved.record.processing, null);
});

test('reconcileDelivered transitions pending and stale processing records past expires_at directly to resolved', (t) => {
  const dir = tmpDir(t);
  let clock = '2026-12-15T10:00:00.000Z';
  const store = new HitlRequestStore({
    filePath: path.join(dir, 'reconcile-delivered.json'),
    now: () => new Date(clock),
    processingLeaseMs: 10_000,
  });

  // 1. Pending record past expires_at transitions directly to resolved.
  store.register(request({ request_id: 'req_reconcile_pending', expires_at: '2026-12-15T10:01:00.000Z' }), {
    message_id: 'om_rec_1',
    chat_id: 'oc_1',
  });
  clock = '2026-12-15T10:01:02.000Z';
  assert.equal(store.isExpired(store.get('req_reconcile_pending'), clock), true);

  const resolution = {
    choice_id: 'approve',
    choice_label: 'Approve',
    input_text: '',
    operator_id: 'ou_owner',
    resolved_at: '2026-12-15T10:00:55.000Z',
    event_id: 'evt_rec_1',
  };
  const pendingRes = store.reconcileDelivered('req_reconcile_pending', resolution);
  assert.equal(pendingRes.ok, true);
  assert.equal(pendingRes.record.status, 'resolved');
  assert.deepEqual(pendingRes.record.resolution, resolution);
  assert.equal(pendingRes.record.processing, null);
  assert.equal(pendingRes.record.updated_at, clock);
  assert.equal(store.get('req_reconcile_pending').status, 'resolved');

  // 2. Stale processing record past expires_at transitions directly to resolved and clears processing.
  clock = '2026-12-15T10:00:00.000Z';
  store.register(request({ request_id: 'req_reconcile_stale', expires_at: '2026-12-15T10:01:00.000Z' }), {
    message_id: 'om_rec_2',
    chat_id: 'oc_1',
  });
  const begun = store.beginProcessing(
    'req_reconcile_stale',
    { operator_id: 'ou_owner', event_id: 'evt_rec_2', choice_id: 'approve', started_at: '2026-12-15T10:00:55.000Z' },
    '2026-12-15T10:00:55.000Z',
  );
  assert.equal(begun.ok, true);

  // Advance past both expires_at (10:01:00Z) and lease_expires_at (10:01:05Z).
  clock = '2026-12-15T10:01:10.000Z';
  const staleRes = store.reconcileDelivered('req_reconcile_stale', resolution, { now: clock });
  assert.equal(staleRes.ok, true);
  assert.equal(staleRes.record.status, 'resolved');
  assert.deepEqual(staleRes.record.resolution, resolution);
  assert.equal(staleRes.record.processing, null);
  assert.equal(staleRes.record.updated_at, clock);
  assert.equal(store.get('req_reconcile_stale').status, 'resolved');
});

test('reconcileDelivered defers on active processing lease and returns terminal reasons on terminal records', (t) => {
  const dir = tmpDir(t);
  let clock = '2026-12-15T10:00:00.000Z';
  const store = new HitlRequestStore({
    filePath: path.join(dir, 'reconcile-guards.json'),
    now: () => new Date(clock),
    processingLeaseMs: 60_000,
  });

  // Unknown request -> not_found
  const missing = store.reconcileDelivered('req_unknown', { choice_id: 'approve' });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'not_found');
  assert.equal(missing.record, null);

  // Active non-stale processing lease (even past expires_at) -> already_processing without mutating
  store.register(request({ request_id: 'req_active_proc', expires_at: '2026-12-15T10:01:00.000Z' }), {
    message_id: 'om_active',
    chat_id: 'oc_1',
  });
  const begun = store.beginProcessing(
    'req_active_proc',
    { operator_id: 'ou_owner', event_id: 'evt_act', choice_id: 'approve', started_at: '2026-12-15T10:00:50.000Z' },
    '2026-12-15T10:00:50.000Z',
  );
  assert.equal(begun.ok, true);
  clock = '2026-12-15T10:01:05.000Z'; // past expires_at, inside 60s lease
  const activeRes = store.reconcileDelivered('req_active_proc', { choice_id: 'approve' });
  assert.equal(activeRes.ok, false);
  assert.equal(activeRes.reason, 'already_processing');
  assert.equal(activeRes.record.status, 'processing');
  assert.equal(activeRes.record.processing.lease_id, begun.record.processing.lease_id);
  assert.equal(store.get('req_active_proc').status, 'processing');

  // Terminal states return standard terminalGuard reasons without mutating.
  const terminalCases = [
    {
      id: 'req_term_resolved',
      setup: () => store.resolve('req_term_resolved', { choice_id: 'approve' }, '2026-12-15T10:00:10.000Z'),
      expectedReason: 'already_resolved',
      expectedStatus: 'resolved',
    },
    {
      id: 'req_term_applied',
      setup: () => {
        store.resolve('req_term_applied', { choice_id: 'approve' }, '2026-12-15T10:00:10.000Z');
        store.markApplied('req_term_applied', { summary: 'done' }, { now: '2026-12-15T10:00:11.000Z' });
      },
      expectedReason: 'already_applied',
      expectedStatus: 'applied',
    },
    {
      id: 'req_term_failed',
      setup: () => {
        store.resolve('req_term_failed', { choice_id: 'approve' }, '2026-12-15T10:00:10.000Z');
        store.markFailed('req_term_failed', { summary: 'boom' }, { now: '2026-12-15T10:00:11.000Z' });
      },
      expectedReason: 'already_failed',
      expectedStatus: 'failed',
    },
    {
      id: 'req_term_expired',
      setup: () => store.markExpired('req_term_expired', 'timeout', '2026-12-15T10:00:10.000Z'),
      expectedReason: 'expired',
      expectedStatus: 'expired',
    },
    {
      id: 'req_term_invalidated',
      setup: () => store.invalidate('req_term_invalidated', { reason: 'superseded', now: '2026-12-15T10:00:10.000Z' }),
      expectedReason: 'invalidated',
      expectedStatus: 'invalidated',
    },
    {
      id: 'req_term_cancelled',
      setup: () => store.cancel('req_term_cancelled', { reason: 'user cancelled', now: '2026-12-15T10:00:10.000Z' }),
      expectedReason: 'cancelled',
      expectedStatus: 'cancelled',
    },
  ];

  for (const tc of terminalCases) {
    clock = '2026-12-15T10:00:00.000Z';
    store.register(request({ request_id: tc.id }), { message_id: `om_${tc.id}`, chat_id: 'oc_1' });
    tc.setup();
    const res = store.reconcileDelivered(tc.id, { choice_id: 'reject' }, { now: '2026-12-15T10:02:00.000Z' });
    assert.equal(res.ok, false, tc.id);
    assert.equal(res.reason, tc.expectedReason, tc.id);
    assert.equal(res.record.status, tc.expectedStatus, tc.id);
    assert.equal(store.get(tc.id).status, tc.expectedStatus, tc.id);
  }
});
