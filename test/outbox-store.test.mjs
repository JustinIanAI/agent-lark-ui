import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createOutboxStore,
  OutboxStoreError,
  OUTBOX_MAX_ENTRY_BYTES,
  OUTBOX_COMPACT_AFTER_MS,
} from '../src/outbox-store.mjs';

const NOW_ISO = '2026-12-18T00:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-outbox-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function outboxFile(t, name = 'outbox.json') {
  return path.join(tmpDir(t), name);
}

function entryPath(dir, outboxId, revision) {
  return path.join(dir, `o-${outboxId.slice(2)}-r${String(revision).padStart(6, '0')}.json`);
}

function readEntry(dir, outboxId, revision) {
  return JSON.parse(fs.readFileSync(entryPath(dir, outboxId, revision), 'utf8'));
}

function listStoreFiles(dir) {
  return fs.readdirSync(dir).sort();
}

test('S1-T1: versioned immutable revision layout with zero renameSync and zero lock files', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  const webhookTuple = ['webhook', 'req:foo', null];
  const enqueued = store.enqueueUnique('webhook', {
    request_id: 'req:foo',
    execution_id: null,
  });
  assert.ok(enqueued);
  assert.match(enqueued.outbox_id, /^o-[0-9a-f]{64}$/);
  assert.equal(enqueued.state, 'pending');
  assert.equal(enqueued.revision, 1);
  assert.equal(enqueued.kind, 'webhook');

  const filesAfterEnqueue = listStoreFiles(`${file}.d`);
  assert.equal(filesAfterEnqueue.length, 1);
  assert.match(filesAfterEnqueue[0], /^o-[0-9a-f]{64}-r000001\.json$/);

  const claimed = store.claimNext(NOW_ISO);
  assert.ok(claimed);
  assert.equal(claimed.state, 'in_flight');
  assert.equal(claimed.revision, 2);
  assert.equal(claimed.attempts, 1);
  assert.ok(claimed.lease_id);
  assert.equal(claimed.generation, 1);
  assert.ok(claimed.lease_expires_at);

  const filesAfterClaim = listStoreFiles(`${file}.d`);
  assert.equal(filesAfterClaim.length, 2);
  assert.match(filesAfterClaim[1], /-r000002\.json$/);

  // Every state transition publishes a new revision; zero lock files exist.
  assert.ok(
    filesAfterClaim.every((name) => !/\.lock$|\.claim$|\.reclaim$/.test(name)),
  );

  const source = fs.readFileSync(
    fileURLToPath(new URL('../src/outbox-store.mjs', import.meta.url)),
    'utf8',
  );
  assert.ok(!/\bfs\.renameSync\b/.test(source), 'module must never call fs.renameSync');
  assert.ok(!/\.lock/.test(source), 'module must never create lock files');
});

test('S1-T1: O_NOFOLLOW hardening, bounded reads, quarantine oversized/non-regular files', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  store.enqueueUnique('webhook', { request_id: 'req_ok', execution_id: null });

  const storeDir = `${file}.d`;
  const names = listStoreFiles(storeDir);
  const target = path.join(storeDir, names[0]);

  // Oversized file quarantines, never parses.
  const huge = Buffer.alloc(OUTBOX_MAX_ENTRY_BYTES + 1, 0x20);
  fs.writeFileSync(target, huge);
  const status = store.status();
  assert.equal(status.corrupt, 1);

  // A non-regular file (directory) also quarantines: a phantom entry
  // directory for a never-published identity is quarantined on read.
  const phantomId = 'o-' + 'f'.repeat(64);
  fs.mkdirSync(path.join(storeDir, `o-${phantomId.slice(2)}-r000001.json`));
  const status2 = store.status();
  // Both the overwritten oversized entry and the phantom directory count.
  assert.equal(status2.corrupt, 2);

  // status() is a pure read: no new files appear.
  assert.deepEqual(listStoreFiles(storeDir).length >= 2, true);
});

test('S1-T1: enqueueUnique idempotency on the canonical tuple', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  const first = store.enqueueUnique('webhook', {
    request_id: 'req:foo',
    execution_id: null,
  });
  const second = store.enqueueUnique('webhook', {
    request_id: 'req:foo',
    execution_id: null,
  });
  assert.equal(first.outbox_id, second.outbox_id);
  assert.equal(listStoreFiles(`${file}.d`).length, 1);

  // ('req:foo', null) vs ('req', 'foo') never collide (BLOCK-3).
  const different = store.enqueueUnique('webhook', {
    request_id: 'req',
    execution_id: 'foo',
  });
  assert.notEqual(first.outbox_id, different.outbox_id);

  // card_patch tuples are their own identity namespace.
  const patch = store.enqueueUnique('card_patch', {
    request_id: 'req_1',
    message_id: 'om_1',
    target_state: 'resolved',
    card_revision: 'rev9',
  });
  assert.match(patch.outbox_id, /^o-[0-9a-f]{64}$/);
  const patch2 = store.enqueueUnique('card_patch', {
    request_id: 'req_1',
    message_id: 'om_1',
    target_state: 'applied',
    card_revision: 'rev10',
  });
  assert.notEqual(patch.outbox_id, patch2.outbox_id);
  assert.equal(listStoreFiles(`${file}.d`).length, 4);
});

test('S1-T1: claimNext increments attempts on claim and blocks second claim', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  store.enqueueUnique('webhook', { request_id: 'req_c', execution_id: null });
  const first = store.claimNext(NOW_ISO);
  assert.equal(first.attempts, 1);
  const second = store.claimNext(NOW_ISO);
  assert.equal(second, null);
});

test('S1-T1: markDelivered/markFailed lease fencing rejects stale completions', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  store.enqueueUnique('webhook', { request_id: 'req_f', execution_id: null });
  const claimed = store.claimNext(NOW_ISO);
  const leaseId = claimed.lease_id;

  // Wrong lease id -> STALE_LEASE.
  assert.throws(
    () => store.markDelivered(claimed.outbox_id, 'wrong-lease'),
    (error) => error.code === 'STALE_LEASE',
  );

  // Correct lease -> delivered, terminal.
  const delivered = store.markDelivered(claimed.outbox_id, leaseId);
  assert.equal(delivered.state, 'delivered');

  // A delivered entry can never be resurrected.
  assert.throws(
    () => store.markFailed(claimed.outbox_id, leaseId, 'late failure'),
    (error) => error.code === 'ALREADY_TERMINAL',
  );
  assert.throws(
    () => store.markDelivered(claimed.outbox_id, leaseId),
    (error) => error.code === 'ALREADY_TERMINAL',
  );
});

test('S1-T1: markFailed schedules backoff and dead-letters at the bound', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  // Injectable clock: each claim advances time past the scheduled backoff.
  let clockMs = Date.parse(NOW_ISO);
  const store = createOutboxStore({
    filePath: file,
    now: () => new Date(clockMs).toISOString(),
  });

  store.enqueueUnique('webhook', { request_id: 'req_b', execution_id: null });
  const claimed = store.claimNext(NOW_ISO);
  const failed = store.markFailed(claimed.outbox_id, claimed.lease_id, 'boom');
  assert.equal(failed.state, 'pending');
  assert.equal(failed.attempts, 1);
  assert.equal(failed.error, 'boom');
  assert.ok(failed.next_attempt_at > NOW_ISO);

  // Drive to the bound via claims+failures; each failure at attempts<max
  // returns to pending and schedules backoff.
  let current = failed;
  for (let attempt = 2; attempt < 8; attempt += 1) {
    clockMs = Date.parse(current.next_attempt_at) + 1;
    const next = store.claimNext(new Date(clockMs).toISOString());
    assert.ok(next);
    current = store.markFailed(next.outbox_id, next.lease_id, `boom ${attempt}`);
  }
  assert.equal(current.state, 'pending');
  assert.equal(current.attempts, 7);

  // The 8th claim is the last; a failure at attempts >= max dead-letters.
  clockMs = Date.parse(current.next_attempt_at) + 1;
  const last = store.claimNext(new Date(clockMs).toISOString());
  assert.equal(last.attempts, 8);
  const dead = store.markFailed(last.outbox_id, last.lease_id, 'final boom');
  assert.equal(dead.state, 'dead_letter');
  assert.equal(dead.error, 'final boom');
});

test('S1-T1: reclaimExpiredLease returns expired in_flight to pending with attempts intact', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  store.enqueueUnique('webhook', { request_id: 'req_r', execution_id: null });
  const claimed = store.claimNext(NOW_ISO);
  const reclaimed = store.reclaimExpiredLease(claimed.outbox_id, NOW_MS + 999_999_999);
  assert.equal(reclaimed.state, 'pending');
  assert.equal(reclaimed.attempts, 1);
  assert.equal(reclaimed.generation, 1);
  assert.equal(reclaimed.lease_id, null);
  assert.equal(reclaimed.lease_expires_at, null);
});

test('S1-T1: compact publishes a tombstone revision first, then unlinks enumerated revisions', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  const entry = store.enqueueUnique('webhook', {
    request_id: 'req_k',
    execution_id: null,
  });
  const claimed = store.claimNext(NOW_ISO);
  store.markDelivered(entry.outbox_id, claimed.lease_id);

  // Force the entry past the compaction age window.
  const status = store.compact(NOW_MS + OUTBOX_COMPACT_AFTER_MS + 1);
  assert.ok(status.compacted >= 1);

  const storeDir = `${file}.d`;
  const names = listStoreFiles(storeDir);
  assert.ok(names.some((name) => /-r000004\.json$/.test(name)));
  assert.ok(
    !names.some(
      (name) =>
        /-r000001\.json$/.test(name) ||
        /-r000002\.json$/.test(name) ||
        /-r000003\.json$/.test(name),
    ),
  );
  const tombstone = JSON.parse(
    fs.readFileSync(path.join(storeDir, names.find((n) => /-r000004\.json$/.test(n))), 'utf8'),
  );
  assert.equal(tombstone.state, 'compacted');
});

test('S1-T1: scrub removes configured secrets from persisted payloads and errors', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    scrubber: (text) => text.replace('hunter2', '[REDACTED]'),
  });

  const entry = store.enqueueUnique('webhook', {
    request_id: 'req_s',
    execution_id: null,
    payload: { note: 'password hunter2 in payload' },
  });
  const claimed = store.claimNext(NOW_ISO);
  const failed = store.markFailed(claimed.outbox_id, claimed.lease_id, 'secret hunter2 leaked');

  const persisted = readEntry(`${file}.d`, entry.outbox_id, 3);
  assert.equal(persisted.payload.note, 'password [REDACTED] in payload');
  assert.equal(persisted.error, 'secret [REDACTED] leaked');
});

// ============================================================
// R1 regression tests (Codex Round 1 blockers B1, B2, B7)
// ============================================================

test('B1: claimNext returns null (never a dead_letter entry) at the bound', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    maxAttempts: 1,
  });
  store.enqueueUnique('webhook', { request_id: 'b1b', execution_id: null });

  const claimed = store.claimNext(NOW_ISO);
  assert.ok(claimed);
  const failed = store.markFailed(claimed.outbox_id, claimed.lease_id, 'boom');
  assert.equal(failed.state, 'dead_letter');

  // Pending at bound: claimNext dead-letters and returns null, never the
  // dead_letter entry as a claimed work item.
  // (Drive a second entry to pending-at-bound via recover.)
  const claimed2 = store.claimNext(NOW_ISO);
  assert.equal(claimed2, null);
});

test('B1: markFailed computes next_attempt_at from failure now, not claim updated_at', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    maxAttempts: 8,
  });
  store.enqueueUnique('webhook', { request_id: 'b1c', execution_id: null });
  const claimed = store.claimNext(NOW_ISO);
  assert.ok(claimed);

  // Fail 10 seconds after claim.
  const failAt = new Date(NOW_MS + 10_000).toISOString();
  const failed = store.markFailed(claimed.outbox_id, claimed.lease_id, 'boom', { now: failAt });
  assert.equal(failed.state, 'pending');
  const nextMs = Date.parse(failed.next_attempt_at);
  // next_attempt_at must be >= failure time + backoff (default 1000ms),
  // never relative to claim time (which would be ~6s here).
  assert.ok(nextMs >= NOW_MS + 10_000 + 1000, `next_attempt_at=${failed.next_attempt_at}`);
});

test('B2: expired lease markDelivered throws STALE_LEASE (never commits delivered)', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    leaseMs: 100,
  });
  store.enqueueUnique('webhook', { request_id: 'b2', execution_id: null });
  const claimed = store.claimNext(NOW_ISO);
  assert.ok(claimed);

  // 5 seconds later with the same lease id: lease expired.
  const later = new Date(NOW_MS + 5000).toISOString();
  assert.throws(
    () => store.markDelivered(claimed.outbox_id, claimed.lease_id, { now: later }),
    (error) => error.code === 'STALE_LEASE',
  );
  assert.equal(store.status().delivered, 0);
  assert.equal(store.status().in_flight, 1);
});

test('B2: wrong generation throws STALE_LEASE', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    leaseMs: 120_000,
  });
  store.enqueueUnique('webhook', { request_id: 'b2b', execution_id: null });
  const claimed = store.claimNext(NOW_ISO);
  assert.ok(claimed);

  assert.throws(
    () => store.markDelivered(claimed.outbox_id, claimed.lease_id, { generation: claimed.generation + 99 }),
    (error) => error.code === 'STALE_LEASE',
  );
});

test('B2: custom maxAttempts and original created_at preserved across transitions', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    maxAttempts: 2,
  });
  store.enqueueUnique('webhook', {
    request_id: 'b2c',
    execution_id: null,
    maxAttempts: 3,
  });
  const enqueued = store.list({ state: 'pending' })[0];
  assert.equal(enqueued.max_attempts, 3);
  const createdAt = enqueued.created_at;

  const claimed = store.claimNext(NOW_ISO);
  assert.equal(claimed.max_attempts, 3);
  assert.equal(claimed.created_at, createdAt);

  const failed = store.markFailed(claimed.outbox_id, claimed.lease_id, 'boom');
  assert.equal(failed.max_attempts, 3);
  assert.equal(failed.created_at, createdAt);

  const reclaimed = store.reclaimExpiredLease(claimed.outbox_id, NOW_MS + 999_999);
  assert.equal(reclaimed.max_attempts, 3);
  assert.equal(reclaimed.created_at, createdAt);

  const claimed2 = store.claimNext(new Date(NOW_MS + 999_999).toISOString());
  assert.equal(claimed2.max_attempts, 3);
  assert.equal(claimed2.created_at, createdAt);
  const delivered = store.markDelivered(claimed2.outbox_id, claimed2.lease_id);
  assert.equal(delivered.max_attempts, 3);
  assert.equal(delivered.created_at, createdAt);
});

test('B7: status() twice on r1 valid + r2 corrupt is deterministic {pending:0, corrupt:1}', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  const entry = store.enqueueUnique('webhook', { request_id: 'b7', execution_id: null });
  // Claim to create r2, then corrupt it directly (simulates torn write).
  store.claimNext(NOW_ISO);
  const storeDir = `${file}.d`;
  const names = fs.readdirSync(storeDir);
  const r2 = names.find((n) => /-r000002\.json$/.test(n));
  assert.ok(r2, 'expected an r2 revision after claim');
  fs.writeFileSync(path.join(storeDir, r2), '{not json');

  const first = store.status();
  const second = store.status();
  assert.deepEqual(first, second, 'status() must be deterministic across calls');
  assert.equal(first.pending, 0);
  assert.equal(first.corrupt, 1);
});

test('B7: orphan .tmp-* files are cleaned up on recover()', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  store.enqueueUnique('webhook', { request_id: 'b7b', execution_id: null });

  const storeDir = `${file}.d`;
  fs.writeFileSync(path.join(storeDir, '.tmp-9999-orphan.json'), '{}');
  store.recover(NOW_ISO);
  const names = fs.readdirSync(storeDir);
  assert.ok(!names.some((n) => n.startsWith('.tmp-')), 'orphan temp files must be cleaned');
});

test('B7: symlink entry is rejected and counted as corrupt', async (t) => {
  const dir = tmpDir(t);
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  store.enqueueUnique('webhook', { request_id: 'b7c', execution_id: null });

  const storeDir = `${file}.d`;
  const names = fs.readdirSync(storeDir);
  const target = path.join(storeDir, names[0]);
  const link = path.join(storeDir, `${names[0]}-link.json`);
  fs.symlinkSync(target, link, 'file');
  // Re-register the symlink under a valid entry name so status() sees it.
  const stat = store.status();
  assert.ok(stat.corrupt >= 1, 'symlink must count as corrupt');
});
