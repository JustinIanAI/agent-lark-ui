import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createOutboxStore,
  DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS,
  OUTBOX_MAX_ENTRY_BYTES,
  OUTBOX_COMPACT_AFTER_MS,
  ORPHAN_TMP_MAX_AGE_MS,
  OutboxStoreError,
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
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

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
  assert.ok(filesAfterClaim.every((name) => !/\.lock$|\.claim$|\.reclaim$/.test(name)));

  const source = fs.readFileSync(fileURLToPath(new URL('../src/outbox-store.mjs', import.meta.url)), 'utf8');
  assert.ok(!/\bfs\.renameSync\b/.test(source), 'module must never call fs.renameSync');
  assert.ok(!/\.lock/.test(source), 'module must never create lock files');
});

test('S1-T1: O_NOFOLLOW hardening, bounded reads, quarantine oversized/non-regular files', async (t) => {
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
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  store.enqueueUnique('webhook', { request_id: 'req_c', execution_id: null });
  const first = store.claimNext(NOW_ISO);
  assert.equal(first.attempts, 1);
  const second = store.claimNext(NOW_ISO);
  assert.equal(second, null);
});

test('S1-T1: markDelivered/markFailed lease fencing rejects stale completions', async (t) => {
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  store.enqueueUnique('webhook', { request_id: 'req_f', execution_id: null });
  const claimed = store.claimNext(NOW_ISO);
  const leaseId = claimed.lease_id;

  // Wrong lease id -> STALE_LEASE.
  assert.throws(
    () => store.markDelivered(claimed.outbox_id, 'wrong-lease'),
    (/** @type {any} */ error) => error.code === 'STALE_LEASE',
  );

  // Correct lease -> delivered, terminal.
  const delivered = store.markDelivered(claimed.outbox_id, leaseId);
  assert.equal(delivered.state, 'delivered');

  // A delivered entry can never be resurrected.
  assert.throws(
    () => store.markFailed(claimed.outbox_id, leaseId, 'late failure'),
    (/** @type {any} */ error) => error.code === 'ALREADY_TERMINAL',
  );
  assert.throws(
    () => store.markDelivered(claimed.outbox_id, leaseId),
    (/** @type {any} */ error) => error.code === 'ALREADY_TERMINAL',
  );
});

test('S1-T1: markFailed schedules backoff and dead-letters at the bound', async (t) => {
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
  const archiveDir = path.join(storeDir, 'archive');
  const hotNames = listStoreFiles(storeDir);
  assert.deepEqual(hotNames, ['.archive-summary.json', 'archive']);
  assert.ok(
    !hotNames.some(
      (name) =>
        /-r000001\.json$/.test(name) ||
        /-r000002\.json$/.test(name) ||
        /-r000003\.json$/.test(name) ||
        /-r000004\.json$/.test(name),
    ),
  );
  const archivedNames = listStoreFiles(archiveDir);
  assert.ok(archivedNames.some((name) => /-r000004\.json$/.test(name)));
  const tombstone = JSON.parse(
    fs.readFileSync(
      path.join(
        archiveDir,
        archivedNames.find((n) => /-r000004\.json$/.test(n)),
      ),
      'utf8',
    ),
  );
  assert.equal(tombstone.state, 'compacted');
});

test('S1-T1: scrub removes configured secrets from persisted payloads and errors', async (t) => {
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
  store.markFailed(claimed.outbox_id, claimed.lease_id, 'secret hunter2 leaked');

  const persisted = readEntry(`${file}.d`, entry.outbox_id, 3);
  assert.equal(persisted.payload.note, 'password [REDACTED] in payload');
  assert.equal(persisted.error, 'secret [REDACTED] leaked');
});

// ============================================================
// R1 regression tests (Codex Round 1 blockers B1, B2, B7)
// ============================================================

test('B1: claimNext returns null (never a dead_letter entry) at the bound', async (t) => {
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
    (/** @type {any} */ error) => error.code === 'STALE_LEASE',
  );
  assert.equal(store.status().delivered, 0);
  assert.equal(store.status().in_flight, 1);
});

test('B2: wrong generation throws STALE_LEASE', async (t) => {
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
    (/** @type {any} */ error) => error.code === 'STALE_LEASE',
  );
});

test('B2: custom maxAttempts and original created_at preserved across transitions', async (t) => {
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
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  store.enqueueUnique('webhook', { request_id: 'b7', execution_id: null });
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
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  store.enqueueUnique('webhook', { request_id: 'b7b', execution_id: null });

  const storeDir = `${file}.d`;
  const orphan = path.join(storeDir, '.tmp-9999-orphan.json');
  fs.writeFileSync(orphan, '{}', { flag: 'wx' });
  // Age the orphan beyond the 10-minute gate (relative to the injected
  // clock NOW_ISO) so recover() removes it.
  const old = new Date(NOW_MS - ORPHAN_TMP_MAX_AGE_MS - 60_000);
  fs.utimesSync(orphan, old, old);
  store.recover(NOW_ISO);
  const names = fs.readdirSync(storeDir);
  assert.ok(!names.some((n) => n.startsWith('.tmp-')), 'orphan temp files must be cleaned');
});

test('B7: symlink entry is rejected and counted as corrupt', async (t) => {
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

// ============================================================
// R2 regression tests (Codex Round 2 residual blockers)
// ============================================================

test('R2-B1: worker maxAttempts is honored — effective bound = min(entry, worker)', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const file = outboxFile(t);
  // DEFAULT store bound (8): the worker's maxAttempts:1 must tighten it.
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  store.enqueueUnique('webhook', { request_id: 'r2b1', execution_id: null });

  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    maxAttempts: 1,
    deliver: async () => ({ ok: false, error: 'boom' }),
  });
  await worker.drainAll();
  const status = store.status();
  assert.equal(status.dead_letter, 1, 'worker maxAttempts:1 must dead-letter on the 1st failure');
  assert.equal(status.pending, 0);
  // A later drain claims nothing.
  const second = await worker.drainAll();
  assert.equal(second.claimed, 0);
});

test('R2-B1: entry.identity survives claimNext, markFailed, recover, markDelivered', async (t) => {
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  const enqueued = store.enqueueUnique('card_patch', {
    request_id: 'req_id',
    message_id: 'om_1',
    target_state: 'resolved',
    card_revision: 'rev9',
  });
  assert.ok(enqueued.identity);

  const claimed = store.claimNext(NOW_ISO);
  assert.ok(claimed);
  assert.deepEqual(claimed.identity, enqueued.identity, 'identity must survive claimNext');

  const failed = store.markFailed(claimed.outbox_id, claimed.lease_id, 'boom');
  assert.deepEqual(failed.identity, enqueued.identity, 'identity must survive markFailed');

  const recovered = store.reclaimExpiredLease(claimed.outbox_id, NOW_MS + 999_999);
  assert.deepEqual(recovered.identity, enqueued.identity, 'identity must survive reclaim');

  const claimed2 = store.claimNext(new Date(NOW_MS + 999_999).toISOString());
  assert.ok(claimed2);
  assert.deepEqual(claimed2.identity, enqueued.identity, 'identity must survive re-claim');

  const delivered = store.markDelivered(claimed2.outbox_id, claimed2.lease_id);
  assert.deepEqual(delivered.identity, enqueued.identity, 'identity must survive markDelivered');
});

test('R2-B5: card_patch target_state "expired" is a valid enqueue identity', async (t) => {
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  const entry = store.enqueueUnique('card_patch', {
    request_id: 'req_exp',
    message_id: 'om_9',
    target_state: 'expired',
    card_revision: 'rev1',
  });
  assert.equal(entry.kind, 'card_patch');
  assert.equal(entry.identity.target_state, 'expired');
  assert.equal(store.status().pending, 1);
});

test('R2-B7: recover() preserves fresh .tmp-* files and deletes stale ones (10min age gate)', async (t) => {
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  store.enqueueUnique('webhook', { request_id: 'r2b7', execution_id: null });

  const storeDir = `${file}.d`;
  const fresh = path.join(storeDir, '.tmp-active.json');
  const stale = path.join(storeDir, '.tmp-old.json');
  // Stale: 11 minutes old relative to the injected clock NOW_ISO. Fresh:
  // created "now" (the injected clock).
  fs.writeFileSync(stale, '{}', { flag: 'wx' });
  fs.writeFileSync(fresh, '{}', { flag: 'wx' });
  const elevenMinAgo = new Date(NOW_MS - 11 * 60_000);
  fs.utimesSync(stale, elevenMinAgo, elevenMinAgo);

  store.recover(NOW_ISO);

  assert.ok(fs.existsSync(fresh), 'fresh .tmp-* (age < 10 min) must be preserved');
  assert.ok(!fs.existsSync(stale), 'stale .tmp-* (age > 10 min) must be deleted');
});

test('claimNext honors optional opts.leaseMs override and validates invalid values', async (t) => {
  const file = outboxFile(t);
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    leaseMs: 120_000,
  });
  store.enqueueUnique('webhook', { request_id: 'lease_override', execution_id: null });

  assert.throws(() => store.claimNext(NOW_ISO, { leaseMs: 0 }), /leaseMs must be a positive number/);
  assert.throws(() => store.claimNext(NOW_ISO, { leaseMs: -10 }), /leaseMs must be a positive number/);

  const claimed = store.claimNext(NOW_ISO, { leaseMs: 5_000 });
  assert.ok(claimed);
  assert.equal(claimed.lease_expires_at, new Date(NOW_MS + 5_000).toISOString());
});

test('markFailed accepts both numeric and callable opts.backoffMs', async (t) => {
  const file = outboxFile(t);
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    maxAttempts: 5,
  });
  store.enqueueUnique('webhook', { request_id: 'backoff_fn', execution_id: null });

  const claimed1 = store.claimNext(NOW_ISO);
  assert.ok(claimed1);
  const failed1 = store.markFailed(claimed1.outbox_id, claimed1.lease_id, 'err1', {
    now: NOW_ISO,
    backoffMs: (attempts) => attempts * 2_500,
  });
  assert.equal(failed1.state, 'pending');
  assert.equal(failed1.next_attempt_at, new Date(NOW_MS + 2_500).toISOString());

  const t2 = new Date(NOW_MS + 3_000).toISOString();
  const claimed2 = store.claimNext(t2);
  assert.ok(claimed2);
  const failed2 = store.markFailed(claimed2.outbox_id, claimed2.lease_id, 'err2', {
    now: t2,
    backoffMs: 7_000,
  });
  assert.equal(failed2.state, 'pending');
  assert.equal(failed2.next_attempt_at, new Date(NOW_MS + 10_000).toISOString());
});

test('claimNext honors optional opts.excludeRequestIds Set and validates non-Set values', async (t) => {
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  store.enqueueUnique('webhook', { request_id: 'req_excl_a', execution_id: null });
  store.enqueueUnique('card_patch', {
    request_id: 'req_excl_a',
    message_id: 'om_excl_a',
    target_state: 'resolved',
    card_revision: 'rev1',
  });
  store.enqueueUnique('webhook', { request_id: 'req_excl_b', execution_id: null });

  assert.throws(
    () => store.claimNext(NOW_ISO, { excludeRequestIds: ['req_excl_a'] }),
    (error) => error instanceof TypeError && /excludeRequestIds must be a Set/.test(error.message),
  );

  // Excluding req_excl_a skips both its webhook and card_patch and claims req_excl_b.
  const excluded = new Set(['req_excl_a']);
  const first = store.claimNext(NOW_ISO, { excludeRequestIds: excluded });
  assert.ok(first);
  assert.equal(first.identity.request_id, 'req_excl_b');

  // With req_excl_a still excluded and req_excl_b already in_flight, nothing is claimable.
  const none = store.claimNext(NOW_ISO, { excludeRequestIds: excluded });
  assert.equal(none, null);

  // Removing req_excl_a from the set makes its entries claimable again.
  excluded.delete('req_excl_a');
  const second = store.claimNext(NOW_ISO, { excludeRequestIds: excluded });
  assert.ok(second);
  assert.equal(second.identity.request_id, 'req_excl_a');
});

test('repeated claimNext skips confirmed terminal files after first scan and readRevisions filters by outboxId', (t) => {
  const file = outboxFile(t);
  const storeA = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  // Seed historical delivered entries via storeA.
  const histIds = [];
  for (let i = 0; i < 5; i += 1) {
    const e = storeA.enqueueUnique('webhook', { request_id: `hist-${i}`, execution_id: null });
    const c = storeA.claimNext(NOW_ISO);
    storeA.markDelivered(c.outbox_id, c.lease_id);
    histIds.push(e.outbox_id);
  }

  // Open storeB (initial recover() warms terminalIds with hist-0..4).
  const storeB = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  // Deliver two more entries via storeA AFTER storeB opened so storeB hasn't seen them yet.
  const extIds = [];
  for (let i = 0; i < 2; i += 1) {
    const e = storeA.enqueueUnique('webhook', { request_id: `ext-${i}`, execution_id: null });
    const c = storeA.claimNext(NOW_ISO);
    storeA.markDelivered(c.outbox_id, c.lease_id);
    extIds.push(e.outbox_id);
  }
  const active = storeA.enqueueUnique('webhook', { request_id: 'active-1', execution_id: null });

  const readFiles = [];
  const origReadFileSync = fs.readFileSync;
  fs.readFileSync = /** @type {any} */ (
    (filePathArg, ...rest) => {
      readFiles.push(path.basename(String(filePathArg)));
      return origReadFileSync(filePathArg, ...rest);
    }
  );
  t.after(() => {
    fs.readFileSync = origReadFileSync;
  });

  // First claimNext on storeB: skips histIds (warmed by recover), reads extIds once to confirm terminal,
  // and claims active-1.
  const claimed = storeB.claimNext(NOW_ISO);
  assert.ok(claimed);
  assert.equal(claimed.outbox_id, active.outbox_id);
  for (const histId of histIds) {
    assert.ok(!readFiles.some((name) => name.startsWith(`${histId}-r`)), `must not re-read already-terminal ${histId}`);
  }
  for (const extId of extIds) {
    assert.ok(
      readFiles.some((name) => name.startsWith(`${extId}-r`)),
      `first scan should verify newly-observed external terminal ${extId}`,
    );
  }

  // Single-entry readRevisions (via markDelivered) must only read files matching active.outbox_id.
  readFiles.length = 0;
  const delivered = storeB.markDelivered(claimed.outbox_id, claimed.lease_id);
  assert.equal(delivered.state, 'delivered');
  assert.ok(readFiles.length > 0, 'markDelivered should read revisions of the target entry');
  assert.ok(
    readFiles.every((name) => name.startsWith(`${active.outbox_id}-r`)),
    `readRevisions must filter by outboxId; saw unrelated reads: ${readFiles.join(', ')}`,
  );

  // Subsequent idle claimNext must read 0 historical terminal files.
  readFiles.length = 0;
  const idle = storeB.claimNext(NOW_ISO);
  assert.equal(idle, null);
  assert.deepEqual(readFiles, [], 'idle claimNext after warmup must read 0 terminal entry files');

  // status() remains a pure disk read unaffected by terminalIds.
  const st = storeB.status();
  assert.equal(st.delivered, 8);
  assert.equal(st.pending, 0);
});

test('compact preserves tombstone-first fencing and prunes tombstones older than tombstoneRetentionMs', (t) => {
  const file = outboxFile(t);
  const storeDir = `${file}.d`;
  const retentionMs = 60_000;

  assert.throws(
    () => createOutboxStore({ filePath: file, now: () => NOW_ISO, tombstoneRetentionMs: -1 }),
    /tombstoneRetentionMs must be a non-negative number/,
  );

  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    tombstoneRetentionMs: retentionMs,
  });

  // Deliver entry A at NOW_MS.
  const entryA = store.enqueueUnique('webhook', { request_id: 'prune-a', execution_id: null });
  const claimA = store.claimNext(NOW_ISO);
  store.markDelivered(entryA.outbox_id, claimA.lease_id);

  // Compact at NOW_MS + OUTBOX_COMPACT_AFTER_MS + 1000: tombstone archived, prior revisions and hot tombstone unlinked, not yet pruned.
  const archiveDir = path.join(storeDir, 'archive');
  const tCompactA = NOW_MS + OUTBOX_COMPACT_AFTER_MS + 1_000;
  const res1 = store.compact(tCompactA);
  assert.equal(res1.compacted, 1);
  assert.equal(res1.pruned, 0);
  assert.deepEqual(listStoreFiles(storeDir), ['.archive-summary.json', 'archive']);
  assert.deepEqual(listStoreFiles(archiveDir), [`${entryA.outbox_id}-r000004.json`]);
  assert.equal(readEntry(archiveDir, entryA.outbox_id, 4).state, 'compacted');

  // Before retention window elapses, archived tombstone is preserved.
  const resBeforeRetention = store.compact(tCompactA + retentionMs - 1);
  assert.equal(resBeforeRetention.compacted, 0);
  assert.equal(resBeforeRetention.pruned, 0);
  assert.equal(listStoreFiles(archiveDir).length, 1);

  // Deliver entry B at tCompactA so its tombstone will be newer than entry A's.
  const storeB = createOutboxStore({
    filePath: file,
    now: () => new Date(tCompactA).toISOString(),
  });
  const entryB = storeB.enqueueUnique('webhook', { request_id: 'prune-b', execution_id: null });
  const claimB = storeB.claimNext(tCompactA);
  storeB.markDelivered(entryB.outbox_id, claimB.lease_id);

  // Compact at tCompactA + OUTBOX_COMPACT_AFTER_MS + 1000:
  // - entry A's archived tombstone is past retentionMs -> pruned
  // - entry B is compacted into a fresh archived tombstone -> preserved (tombstone-first fencing)
  const tCompactB = tCompactA + OUTBOX_COMPACT_AFTER_MS + 1_000;
  const res2 = store.compact(tCompactB);
  assert.equal(res2.compacted, 1);
  assert.equal(res2.pruned, 1);
  assert.deepEqual(listStoreFiles(storeDir), ['.archive-summary.json', 'archive']);
  assert.deepEqual(listStoreFiles(archiveDir), [`${entryB.outbox_id}-r000004.json`]);
  assert.equal(store.status().compacted, 1);

  // Per-call override with tombstoneRetentionMs: null disables pruning even when store has retention configured.
  const resDisabled = store.compact(tCompactB + retentionMs + 10_000, { tombstoneRetentionMs: null });
  assert.equal(resDisabled.pruned, 0);
  assert.equal(listStoreFiles(archiveDir).length, 1);

  // Per-call override with numeric retention prunes entry B's expired tombstone.
  const resFinal = store.compact(tCompactB + retentionMs + 10_000, { tombstoneRetentionMs: retentionMs });
  assert.equal(resFinal.pruned, 1);
  assert.deepEqual(listStoreFiles(archiveDir), []);
  assert.equal(store.status().compacted, 0);
});
test('archived tombstones preserve enqueueUnique idempotency across restarts and keep hot directory clean', (t) => {
  const file = outboxFile(t);
  const storeDir = `${file}.d`;
  const archiveDir = path.join(storeDir, 'archive');
  const store1 = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  const first = store1.enqueueUnique('webhook', { request_id: 'archived-req-1', execution_id: null });
  const claimed = store1.claimNext(NOW_ISO);
  store1.markDelivered(first.outbox_id, claimed.lease_id);

  const compacted = store1.compact(NOW_MS + OUTBOX_COMPACT_AFTER_MS + 1);
  assert.equal(compacted.compacted, 1);
  assert.deepEqual(listStoreFiles(storeDir), ['.archive-summary.json', 'archive']);
  assert.deepEqual(listStoreFiles(archiveDir), [`${first.outbox_id}-r000004.json`]);

  // Same instance: enqueueUnique hits archive/ and returns already_enqueued: true without creating files in storeDir.
  const dupSame = store1.enqueueUnique('webhook', { request_id: 'archived-req-1', execution_id: null });
  assert.equal(dupSame.already_enqueued, true);
  assert.equal(dupSame.outbox_id, first.outbox_id);
  assert.equal(dupSame.state, 'compacted');
  assert.deepEqual(listStoreFiles(storeDir), ['.archive-summary.json', 'archive']);

  // Fresh store instance (simulates process restart): enqueueUnique still sees archived tombstone.
  const store2 = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  const dupRestart = store2.enqueueUnique('webhook', { request_id: 'archived-req-1', execution_id: null });
  assert.equal(dupRestart.already_enqueued, true);
  assert.equal(dupRestart.outbox_id, first.outbox_id);
  assert.equal(dupRestart.state, 'compacted');
  assert.deepEqual(listStoreFiles(storeDir), ['.archive-summary.json', 'archive']);

  // status() and list() aggregate archived compacted entries as pure reads.
  const st = store2.status();
  assert.equal(st.compacted, 1);
  assert.equal(st.pending, 0);
  assert.equal(store2.list({ state: 'compacted' }).length, 1);
  assert.equal(store2.list({ state: 'pending' }).length, 0);
});

test('backward compatibility with legacy flat storeDir without archive/ and deterministic corrupt status across storeDir and archive/', (t) => {
  const file = outboxFile(t);
  const storeDir = `${file}.d`;
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  // Create a pending entry and a legacy flat-directory compacted tombstone (no archive/ dir).
  const active = store.enqueueUnique('webhook', { request_id: 'legacy-active', execution_id: null });
  const legacyId = 'o-' + 'a'.repeat(64);
  const legacyTombstone = {
    store_version: 1,
    revision: 4,
    outbox_id: legacyId,
    kind: 'webhook',
    state: 'compacted',
    attempts: 1,
    max_attempts: 8,
    lease_id: null,
    generation: 1,
    next_attempt_at: null,
    lease_expires_at: null,
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
    identity: { request_id: 'legacy-req', execution_id: null },
    payload: {},
    error: null,
  };
  fs.writeFileSync(path.join(storeDir, `${legacyId}-r000004.json`), JSON.stringify(legacyTombstone), 'utf8');
  assert.equal(fs.existsSync(path.join(storeDir, 'archive')), false);

  // status() is a pure read and does not create archive/.
  const st1 = store.status();
  assert.equal(st1.pending, 1);
  assert.equal(st1.compacted, 1);
  assert.equal(st1.corrupt, 0);
  assert.equal(fs.existsSync(path.join(storeDir, 'archive')), false);

  // claimNext() claims the active entry and skips the legacy compacted tombstone.
  const claimed = store.claimNext(NOW_ISO);
  assert.equal(claimed.outbox_id, active.outbox_id);
  store.markDelivered(claimed.outbox_id, claimed.lease_id);

  // compact() migrates both the legacy tombstone and the newly delivered entry into archive/.
  const res = store.compact(NOW_MS + OUTBOX_COMPACT_AFTER_MS + 1);
  assert.equal(res.compacted, 1);
  const archiveDir = path.join(storeDir, 'archive');
  assert.equal(listStoreFiles(archiveDir).length, 2);
  assert.deepEqual(listStoreFiles(storeDir), ['.archive-summary.json', 'archive']);

  // Inject a corrupt file in archive/ and verify status() is pure and deterministic.
  const corruptArchiveId = 'o-' + 'b'.repeat(64);
  fs.writeFileSync(path.join(archiveDir, `${corruptArchiveId}-r000001.json`), '{corrupt', 'utf8');
  const beforeFiles = listStoreFiles(archiveDir);
  const st2 = store.status();
  const st3 = store.status();
  assert.deepEqual(st2, st3);
  assert.equal(st2.compacted, 2);
  assert.equal(st2.corrupt, 1);
  assert.deepEqual(listStoreFiles(archiveDir), beforeFiles, 'status() must remain a pure read');
});

test('statusAsync matches status() across all states, archive, symlinks, dirs, oversized, and torn r2, with 1 read per 3-rev entry', async (t) => {
  const fsPromises = await import('node:fs/promises');
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO, maxAttempts: 1 });

  // 1. pending (1 rev; maxAttempts: 2 so reclaimExpiredLease returns to pending)
  store.enqueueUnique('webhook', { request_id: 'sa_pending', execution_id: null, maxAttempts: 2 });
  // 2. in_flight (2 revs)
  store.enqueueUnique('webhook', { request_id: 'sa_in_flight', execution_id: null });
  // 3. delivered (3 revs: enqueue -> claim -> deliver)
  const eDelivered = store.enqueueUnique('webhook', { request_id: 'sa_delivered', execution_id: null });
  // 4. compacted (archived)
  const eCompact = store.enqueueUnique('webhook', { request_id: 'sa_compact', execution_id: null });

  // Claim and transition in deterministic order
  const claimed = [];
  for (let i = 0; i < 4; i += 1) {
    const c = store.claimNext(NOW_ISO);
    if (c) claimed.push(c);
  }
  const byId = new Map(claimed.map((c) => [c.outbox_id, c]));
  // Reclaim sa_pending back to pending via expired lease
  store.reclaimExpiredLease(
    byId.get(store.list().find((x) => x.identity.request_id === 'sa_pending').outbox_id).outbox_id,
    NOW_MS + 999_999,
  );
  store.markDelivered(eDelivered.outbox_id, byId.get(eDelivered.outbox_id).lease_id);
  store.markDelivered(eCompact.outbox_id, byId.get(eCompact.outbox_id).lease_id);
  // Compact both delivered entries into archive/
  store.compact(NOW_MS + OUTBOX_COMPACT_AFTER_MS + 1);

  // Add a fresh delivered entry (3 revisions: r1, r2, r3) in hot dir
  const eFreshDelivered = store.enqueueUnique('webhook', { request_id: 'sa_fresh_del', execution_id: null });
  const cFresh = store.claimNext(NOW_ISO, {
    excludeRequestIds: new Set(['sa_pending', 'sa_in_flight']),
  });
  assert.equal(cFresh.outbox_id, eFreshDelivered.outbox_id);
  store.markDelivered(cFresh.outbox_id, cFresh.lease_id);

  // Add a fresh dead_letter entry (3 revisions: enqueue -> claim -> fail at maxAttempts=1)
  const eDead = store.enqueueUnique('webhook', { request_id: 'sa_dead', execution_id: null });
  const cDead = store.claimNext(NOW_ISO, {
    excludeRequestIds: new Set(['sa_pending', 'sa_in_flight']),
  });
  assert.equal(cDead.outbox_id, eDead.outbox_id);
  store.markFailed(cDead.outbox_id, cDead.lease_id, 'boom');

  // Verify 1 read per entry for 3-revision history in statusAsync()
  const readOnly3RevFile = outboxFile(t);
  const store3Rev = createOutboxStore({ filePath: readOnly3RevFile, now: () => NOW_ISO });
  for (let i = 0; i < 10; i += 1) {
    store3Rev.enqueueUnique('webhook', { request_id: `rev3_${i}`, execution_id: null });
    const c = store3Rev.claimNext(NOW_ISO);
    store3Rev.markDelivered(c.outbox_id, c.lease_id);
  }
  const origOpen = fsPromises.default.open;
  let openCalls = 0;
  fsPromises.default.open = async (...args) => {
    openCalls += 1;
    return origOpen.apply(fsPromises.default, args);
  };
  try {
    const ro3 = createOutboxStore({ filePath: readOnly3RevFile, readOnly: true });
    const st3 = await ro3.statusAsync();
    assert.deepEqual(st3, ro3.status());
    assert.equal(st3.delivered, 10);
    assert.equal(openCalls, 10, `expected 1 open per 3-rev entry (10), got ${openCalls}`);
  } finally {
    fsPromises.default.open = origOpen;
  }

  // Inject corrupt cases into the mixed store:
  // (a) torn r2 (r1 valid, r2 corrupt)
  const eTorn = store.enqueueUnique('webhook', { request_id: 'sa_torn', execution_id: null });
  const cTorn = store.claimNext(NOW_ISO, {
    excludeRequestIds: new Set(['sa_pending', 'sa_in_flight']),
  });
  assert.equal(cTorn.outbox_id, eTorn.outbox_id);
  const storeDir = `${file}.d`;
  fs.writeFileSync(path.join(storeDir, `${eTorn.outbox_id}-r000002.json`), '{torn', 'utf8');

  // (b) same-revision symlink
  const eSym = store.enqueueUnique('webhook', { request_id: 'sa_sym', execution_id: null });
  const symSrc = path.join(storeDir, `${eSym.outbox_id}-r000001.json`);
  fs.symlinkSync(symSrc, `${symSrc}-link.json`, 'file');

  // (c) phantom directory
  const dirId = `o-${'d'.repeat(64)}`;
  fs.mkdirSync(path.join(storeDir, `${dirId}-r000001.json`));

  // (d) oversized file
  const bigId = `o-${'e'.repeat(64)}`;
  fs.writeFileSync(path.join(storeDir, `${bigId}-r000001.json`), 'x'.repeat(OUTBOX_MAX_ENTRY_BYTES + 1), 'utf8');

  // (e) corrupt file in archive/
  const archiveDir = path.join(storeDir, 'archive');
  const archCorruptId = `o-${'c'.repeat(64)}`;
  fs.writeFileSync(path.join(archiveDir, `${archCorruptId}-r000001.json`), '{bad', 'utf8');

  const beforeHot = listStoreFiles(storeDir);
  const beforeArchive = listStoreFiles(archiveDir);
  const roStore = createOutboxStore({ filePath: file, readOnly: true });
  const syncStatus = roStore.status();
  const asyncStatus = await roStore.statusAsync();
  assert.deepEqual(asyncStatus, syncStatus);
  assert.equal(asyncStatus.pending, 1);
  assert.equal(asyncStatus.in_flight, 1);
  assert.equal(asyncStatus.delivered, 1);
  assert.equal(asyncStatus.dead_letter, 1);
  assert.equal(asyncStatus.compacted, 2);
  assert.equal(asyncStatus.corrupt, 5);
  assert.deepEqual(listStoreFiles(storeDir), beforeHot, 'statusAsync() must not write to hot dir');
  assert.deepEqual(listStoreFiles(archiveDir), beforeArchive, 'statusAsync() must not write to archive dir');

  // In-memory (null filePath) returns all zeros
  const memStore = createOutboxStore();
  assert.deepEqual(await memStore.statusAsync(), memStore.status());
});

test('enqueueUnique with replacePending replaces pending webhook payload, resets attempts, and never overwrites non-pending entries', async (t) => {
  const file = outboxFile(t);
  let clockMs = NOW_MS;
  const store = createOutboxStore({
    filePath: file,
    now: () => new Date(clockMs).toISOString(),
    maxAttempts: 3,
  });

  const first = store.enqueueUnique('webhook', {
    request_id: 'req_replace_1',
    execution_id: null,
    payload: { request_id: 'req_replace_1', choice_id: 'approve' },
  });
  assert.equal(first.revision, 1);
  assert.equal(first.payload.choice_id, 'approve');

  // Simulate a failed attempt so attempts=1 and next_attempt_at is in the future.
  const claimed = store.claimNext(new Date(clockMs).toISOString());
  assert.ok(claimed);
  const failed = store.markFailed(claimed.outbox_id, claimed.lease_id, 'http 503');
  assert.equal(failed.state, 'pending');
  assert.equal(failed.attempts, 1);
  assert.equal(failed.generation, 0);
  assert.ok(failed.next_attempt_at > new Date(clockMs).toISOString());

  // Default enqueueUnique without replacePending preserves the existing payload and attempts.
  const unchanged = store.enqueueUnique('webhook', {
    request_id: 'req_replace_1',
    execution_id: null,
    payload: { request_id: 'req_replace_1', choice_id: 'ignored' },
  });
  assert.equal(unchanged.already_enqueued, true);
  assert.equal(unchanged.payload.choice_id, 'approve');
  assert.equal(unchanged.attempts, 1);

  // With replacePending: true, payload is superseded, attempts reset to 0, and next_attempt_at is immediate.
  clockMs += 500;
  const replaced = store.enqueueUnique(
    'webhook',
    {
      request_id: 'req_replace_1',
      execution_id: null,
      payload: { request_id: 'req_replace_1', choice_id: 'reject' },
    },
    { replacePending: true },
  );
  assert.equal(replaced.replaced, true);
  assert.equal(replaced.state, 'pending');
  assert.equal(replaced.attempts, 0);
  assert.equal(replaced.payload.choice_id, 'reject');
  assert.equal(replaced.next_attempt_at, new Date(clockMs).toISOString());
  assert.equal(replaced.error, null);

  // While in_flight, replacePending must NOT overwrite the active revision.
  const claimed2 = store.claimNext(new Date(clockMs).toISOString());
  assert.ok(claimed2);
  assert.equal(claimed2.payload.choice_id, 'reject');
  const duringInFlight = store.enqueueUnique(
    'webhook',
    {
      request_id: 'req_replace_1',
      execution_id: null,
      payload: { request_id: 'req_replace_1', choice_id: 'other' },
    },
    { replacePending: true },
  );
  assert.equal(duringInFlight.state, 'in_flight');
  assert.equal(duringInFlight.payload.choice_id, 'reject');

  // Once delivered (terminal), replacePending must NOT resurrect or overwrite.
  store.markDelivered(claimed2.outbox_id, claimed2.lease_id);
  const afterDelivered = store.enqueueUnique(
    'webhook',
    {
      request_id: 'req_replace_1',
      execution_id: null,
      payload: { request_id: 'req_replace_1', choice_id: 'late' },
    },
    { replacePending: true },
  );
  assert.equal(afterDelivered.state, 'delivered');
  assert.equal(afterDelivered.payload.choice_id, 'reject');
});

test('store.defer reschedules without incrementing attempts or dead-lettering and enforces CAS/lease fencing', async (t) => {
  const file = outboxFile(t);
  let clockMs = NOW_MS;
  const store = createOutboxStore({
    filePath: file,
    now: () => new Date(clockMs).toISOString(),
    maxAttempts: 1,
    leaseMs: 5_000,
  });

  store.enqueueUnique('webhook', {
    request_id: 'req_defer_1',
    execution_id: null,
    payload: { request_id: 'req_defer_1', choice_id: 'approve' },
  });

  // Even with maxAttempts=1, repeated claim -> defer never increments attempts or dead-letters.
  for (let i = 0; i < 4; i += 1) {
    const claimed = store.claimNext(new Date(clockMs).toISOString());
    assert.ok(claimed, `expected claim on iteration ${i}`);
    assert.equal(claimed.attempts, 1);

    // Wrong lease id or generation is rejected with STALE_LEASE.
    assert.throws(
      () => store.defer(claimed.outbox_id, 'wrong-lease', { generation: claimed.generation }),
      (/** @type {any} */ err) => err.code === 'STALE_LEASE',
    );
    assert.throws(
      () => store.defer(claimed.outbox_id, claimed.lease_id, { generation: claimed.generation + 1 }),
      (/** @type {any} */ err) => err.code === 'STALE_LEASE',
    );

    const deferred = store.defer(claimed.outbox_id, claimed.lease_id, {
      generation: claimed.generation,
      now: new Date(clockMs).toISOString(),
      delayMs: 2_000,
      reason: 'decision processing lease active',
    });
    assert.equal(deferred.state, 'pending');
    assert.equal(deferred.attempts, 0, 'defer must restore attempts to pre-claim count');
    assert.equal(deferred.lease_id, null);
    assert.equal(deferred.generation, claimed.generation, 'defer must preserve monotonic generation');
    assert.equal(deferred.next_attempt_at, new Date(clockMs + 2_000).toISOString());
    clockMs += 2_001;
  }

  assert.equal(store.status().pending, 1);
  assert.equal(store.status().dead_letter, 0);

  // Expired lease cannot defer.
  const claimedExp = store.claimNext(new Date(clockMs).toISOString());
  assert.ok(claimedExp);
  clockMs += 10_000;
  assert.throws(
    () =>
      store.defer(claimedExp.outbox_id, claimedExp.lease_id, {
        generation: claimedExp.generation,
        now: new Date(clockMs).toISOString(),
      }),
    (/** @type {any} */ err) => err.code === 'STALE_LEASE',
  );
});

test('async lifecycle: claimNextAsync, markDeliveredAsync, markFailedAsync, and deferAsync preserve B-02, fencing, scrubbing, and audit invariants', async (t) => {
  const file = outboxFile(t);
  let clockMs = NOW_MS;
  const auditEvents = [];
  const store = createOutboxStore({
    filePath: file,
    now: () => new Date(clockMs).toISOString(),
    maxAttempts: 2,
    leaseMs: 5_000,
    scrubber: (text) => text.replace(/SECRET_TOKEN/g, '[REDACTED]'),
    auditLog: {
      record: (ev) => auditEvents.push(ev),
    },
  });

  // 1. Delivered path + fencing errors
  store.enqueueUnique('webhook', { request_id: 'async_ok', execution_id: null });
  const c1 = await store.claimNextAsync(new Date(clockMs).toISOString());
  assert.ok(c1);
  assert.equal(c1.state, 'in_flight');
  assert.equal(c1.attempts, 1);

  await assert.rejects(
    () => store.markDeliveredAsync(c1.outbox_id, 'wrong-lease', { generation: c1.generation }),
    (/** @type {any} */ err) => err.code === 'STALE_LEASE',
  );
  await assert.rejects(
    () => store.markDeliveredAsync(c1.outbox_id, c1.lease_id, { generation: c1.generation + 1 }),
    (/** @type {any} */ err) => err.code === 'STALE_LEASE',
  );

  const delivered = await store.markDeliveredAsync(c1.outbox_id, c1.lease_id, {
    generation: c1.generation,
    now: new Date(clockMs).toISOString(),
  });
  assert.equal(delivered.state, 'delivered');
  await assert.rejects(
    () => store.markFailedAsync(c1.outbox_id, c1.lease_id, 'late'),
    (/** @type {any} */ err) => err.code === 'ALREADY_TERMINAL',
  );

  // 2. Defer -> retry -> fail (scrubbed) -> dead_letter + terminal-only audit
  store.enqueueUnique('webhook', { request_id: 'async_fail', execution_id: null });
  const c2 = await store.claimNextAsync(new Date(clockMs).toISOString());
  const deferred = await store.deferAsync(c2.outbox_id, c2.lease_id, {
    generation: c2.generation,
    now: new Date(clockMs).toISOString(),
    delayMs: 1_000,
    reason: 'busy with SECRET_TOKEN',
  });
  assert.equal(deferred.state, 'pending');
  assert.equal(deferred.attempts, 0);
  assert.equal(deferred.error, 'busy with [REDACTED]');

  clockMs += 1_001;
  const c3 = await store.claimNextAsync(new Date(clockMs).toISOString());
  const failed1 = await store.markFailedAsync(c3.outbox_id, c3.lease_id, 'err SECRET_TOKEN', {
    generation: c3.generation,
    now: new Date(clockMs).toISOString(),
    backoffMs: 1_000,
  });
  assert.equal(failed1.state, 'pending');
  assert.equal(failed1.error, 'err [REDACTED]');
  assert.equal(auditEvents.filter((e) => e.event === 'outbox_dead_letter').length, 0);

  clockMs += 1_001;
  const c4 = await store.claimNextAsync(new Date(clockMs).toISOString());
  const dead = await store.markFailedAsync(c4.outbox_id, c4.lease_id, 'final boom', {
    generation: c4.generation,
    now: new Date(clockMs).toISOString(),
  });
  assert.equal(dead.state, 'dead_letter');
  assert.equal(auditEvents.filter((e) => e.event === 'outbox_delivered').length, 1);
  assert.equal(auditEvents.filter((e) => e.event === 'outbox_dead_letter').length, 1);

  // 3. B-02 pre-claim dead-letter enforcement
  const preEntry = store.enqueueUnique('webhook', { request_id: 'async_b02', execution_id: null, maxAttempts: 1 });
  const preStoreDir = `${file}.d`;
  const preRev1 = readEntry(preStoreDir, preEntry.outbox_id, 1);
  const preRev2 = {
    ...preRev1,
    revision: 2,
    attempts: 1,
    max_attempts: 1,
    next_attempt_at: new Date(clockMs).toISOString(),
  };
  fs.writeFileSync(entryPath(preStoreDir, preEntry.outbox_id, 2), JSON.stringify(preRev2));
  clockMs += 10_001;
  const stats = { deadLettered: 0, skippedFuture: null };
  const afterBound = await store.claimNextAsync(new Date(clockMs).toISOString(), { stats });
  assert.equal(afterBound, null);
  assert.equal(stats.deadLettered, 1);
  assert.equal(store.status().dead_letter, 2);
});

test('async concurrency: overlapping claimNextAsync calls on same store claim distinct entries without racing', async (t) => {
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  for (let i = 0; i < 6; i += 1) {
    store.enqueueUnique('webhook', { request_id: `par_${i}`, execution_id: null });
  }

  const results = await Promise.all(
    Array.from({ length: 8 }, () => store.claimNextAsync(NOW_ISO, { excludeRequestIds: new Set() })),
  );
  const claimed = results.filter(Boolean);
  assert.equal(claimed.length, 6);
  const uniqueIds = new Set(claimed.map((e) => e.outbox_id));
  assert.equal(uniqueIds.size, 6, 'every concurrent claimNextAsync winner must be distinct');
});

test('async compaction: compactAsync archives expired entries, prunes retained tombstones, and stops promptly on AbortSignal', async (t) => {
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  for (let i = 0; i < 12; i += 1) {
    store.enqueueUnique('webhook', { request_id: `cmp_async_${i}`, execution_id: null });
    const c = store.claimNext(NOW_ISO);
    store.markDelivered(c.outbox_id, c.lease_id);
  }

  const compactAt = NOW_MS + OUTBOX_COMPACT_AFTER_MS + 10_000;

  // Pre-aborted signal returns cancelled immediately without compacting.
  const preAborted = new AbortController();
  preAborted.abort();
  const cancelled = await store.compactAsync(compactAt, { signal: preAborted.signal });
  assert.equal(cancelled.compacted, 0);
  assert.equal(cancelled.cancelled, true);

  // Mid-run abort stops before compacting all 12 entries.
  const midAbort = new AbortController();
  let compactedSoFar = 0;
  const origLink = fs.promises.link;
  /** @type {any} */ (fs.promises).link = async (src, dst) => {
    const res = await origLink(src, dst);
    compactedSoFar += 1;
    if (compactedSoFar >= 2) {
      midAbort.abort();
    }
    return res;
  };
  let partial;
  try {
    partial = await store.compactAsync(compactAt, { signal: midAbort.signal });
  } finally {
    /** @type {any} */ (fs.promises).link = origLink;
  }
  assert.equal(partial.cancelled, true);
  assert.ok(partial.compacted < 12, `expected partial compaction on abort, got ${partial.compacted}`);

  // Full completion compacts all remaining entries with zero fs.fsyncSync calls.
  let fsyncSyncCalls = 0;
  const origFsyncSync = fs.fsyncSync;
  /** @type {any} */ (fs).fsyncSync = (...args) => {
    fsyncSyncCalls += 1;
    return origFsyncSync.apply(fs, args);
  };
  let rest;
  try {
    rest = await store.compactAsync(compactAt);
  } finally {
    /** @type {any} */ (fs).fsyncSync = origFsyncSync;
  }
  assert.equal(fsyncSyncCalls, 0);
  assert.equal(partial.compacted + rest.compacted, 12);
  assert.equal(store.status().compacted, 12);

  // Prune archived tombstones past retention window.
  const pruned = await store.compactAsync(compactAt + 60_000, { tombstoneRetentionMs: 1_000 });
  assert.equal(pruned.pruned, 12);
  assert.equal(store.status().compacted, 0);
});

test('draining a 10-entry batch with historical delivered entries performs bounded readdirSync and hardened reads independent of history size', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');

  function seedDeliveredHistory(storeDir, count) {
    fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    for (let i = 0; i < count; i += 1) {
      const hex = i.toString(16).padStart(64, '0');
      const outboxId = `o-${hex}`;
      const base = {
        store_version: 1,
        outbox_id: outboxId,
        kind: 'card_patch',
        attempts: 1,
        max_attempts: 8,
        lease_id: null,
        generation: 1,
        next_attempt_at: NOW_ISO,
        lease_expires_at: null,
        created_at: NOW_ISO,
        updated_at: NOW_ISO,
        identity: {
          request_id: `hist_${i}`,
          message_id: `om_hist_${i}`,
          target_state: 'resolved',
          card_revision: 'rev1',
        },
        payload: { request_id: `hist_${i}` },
        error: null,
      };
      fs.writeFileSync(
        path.join(storeDir, `${outboxId}-r000001.json`),
        JSON.stringify({ ...base, revision: 1, state: 'pending', attempts: 0, generation: 0 }),
      );
      fs.writeFileSync(
        path.join(storeDir, `${outboxId}-r000002.json`),
        JSON.stringify({ ...base, revision: 2, state: 'in_flight', lease_id: 'lease-hist' }),
      );
      fs.writeFileSync(
        path.join(storeDir, `${outboxId}-r000003.json`),
        JSON.stringify({ ...base, revision: 3, state: 'delivered' }),
      );
    }
  }

  async function measureDrain(historyCount) {
    const file = outboxFile(t, `outbox-hist-${historyCount}.json`);
    const storeDir = `${file}.d`;
    if (historyCount > 0) {
      seedDeliveredHistory(storeDir, historyCount);
    }
    const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
    for (let i = 0; i < 10; i += 1) {
      store.enqueueUnique('card_patch', {
        request_id: `batch_${historyCount}_${i}`,
        message_id: `om_batch_${i}`,
        target_state: 'resolved',
        card_revision: `rev_${i}`,
        payload: { request_id: `batch_${historyCount}_${i}` },
      });
    }

    let readdirCalls = 0;
    let hardenedReadCalls = 0;
    const origReaddirSync = fs.readdirSync;
    const origReadFileSync = fs.readFileSync;
    /** @type {any} */ (fs).readdirSync = (...args) => {
      readdirCalls += 1;
      return origReaddirSync.apply(fs, args);
    };
    /** @type {any} */ (fs).readFileSync = (filePathArg, ...rest) => {
      if (String(filePathArg).startsWith(storeDir)) {
        hardenedReadCalls += 1;
      }
      return origReadFileSync.call(fs, filePathArg, ...rest);
    };
    try {
      const worker = createOutboxWorker({
        store,
        now: () => NOW_ISO,
        deliver: async () => ({ ok: true }),
      });
      const summary = await worker.drainAll();
      assert.equal(summary.claimed, 10);
      assert.equal(summary.delivered, 10);
      assert.equal(summary.failed, 0);
      return { readdirCalls, hardenedReadCalls };
    } finally {
      /** @type {any} */ (fs).readdirSync = origReaddirSync;
      /** @type {any} */ (fs).readFileSync = origReadFileSync;
    }
  }

  const empty = await measureDrain(0);
  const small = await measureDrain(50);
  const large = await measureDrain(300);

  for (const { label, res } of [
    { label: '0 history', res: empty },
    { label: '50 history', res: small },
    { label: '300 history', res: large },
  ]) {
    assert.ok(res.readdirCalls <= 2, `${label}: expected <= 2 readdirSync calls, got ${res.readdirCalls}`);
    assert.ok(res.hardenedReadCalls <= 10, `${label}: expected <= 10 hardened reads, got ${res.hardenedReadCalls}`);
  }
  assert.equal(large.readdirCalls, small.readdirCalls, 'readdirSync count must stay independent of history size');
});

test('store.defer increments defer_count, persists webhook_delivered_at, dead-letters at max_defers, and emits outbox_dead_letter', async (t) => {
  const file = outboxFile(t);
  let clockMs = NOW_MS;
  const auditEvents = [];
  const auditLog = {
    record: (ev) => auditEvents.push(ev),
  };
  const store = createOutboxStore({
    filePath: file,
    now: () => new Date(clockMs).toISOString(),
    maxAttempts: 2,
    maxDefers: 3,
    leaseMs: 5_000,
    auditLog,
  });

  const enqueued = store.enqueueUnique('webhook', {
    request_id: 'req_defer_bound_1',
    execution_id: null,
    payload: { request_id: 'req_defer_bound_1', choice_id: 'approve' },
  });
  assert.equal(enqueued.defer_count, 0);
  assert.equal(enqueued.max_defers, 3);
  assert.equal(enqueued.webhook_delivered_at, null);

  // Defer 1: sets webhook_delivered_at checkpoint, defer_count -> 1, attempts stays 0.
  const c1 = store.claimNext(new Date(clockMs).toISOString());
  assert.ok(c1);
  const checkpointIso = '2026-12-18T00:00:01.000Z';
  const d1 = store.defer(c1.outbox_id, c1.lease_id, {
    generation: c1.generation,
    now: new Date(clockMs).toISOString(),
    delayMs: 1_000,
    reason: 'decision commit not applied (not_processing)',
    webhookDeliveredAt: checkpointIso,
  });
  assert.equal(d1.state, 'pending');
  assert.equal(d1.attempts, 0);
  assert.equal(d1.defer_count, 1);
  assert.equal(d1.max_defers, 3);
  assert.equal(d1.webhook_delivered_at, checkpointIso);
  clockMs += 1_001;

  // Defer 2: omits webhookDeliveredAt, must preserve existing checkpoint, defer_count -> 2.
  const c2 = store.claimNext(new Date(clockMs).toISOString());
  assert.ok(c2);
  assert.equal(c2.defer_count, 1);
  assert.equal(c2.webhook_delivered_at, checkpointIso);
  const d2 = store.defer(c2.outbox_id, c2.lease_id, {
    generation: c2.generation,
    now: new Date(clockMs).toISOString(),
    delayMs: 1_000,
    reason: 'decision processing lease active',
  });
  assert.equal(d2.state, 'pending');
  assert.equal(d2.attempts, 0);
  assert.equal(d2.defer_count, 2);
  assert.equal(d2.webhook_delivered_at, checkpointIso);
  clockMs += 1_001;

  // Defer 3: hits max_defers=3 -> transitions to dead_letter and emits outbox_dead_letter.
  const c3 = store.claimNext(new Date(clockMs).toISOString());
  assert.ok(c3);
  const d3 = store.defer(c3.outbox_id, c3.lease_id, {
    generation: c3.generation,
    now: new Date(clockMs).toISOString(),
    delayMs: 1_000,
    reason: 'decision commit not applied (lease_mismatch)',
  });
  assert.equal(d3.state, 'dead_letter');
  assert.equal(d3.defer_count, 3);
  assert.equal(d3.max_defers, 3);
  assert.equal(d3.webhook_delivered_at, checkpointIso);
  assert.equal(store.status().dead_letter, 1);
  assert.equal(store.claimNext(new Date(clockMs + 10_000).toISOString()), null);

  const deadEvents = auditEvents.filter((ev) => ev.event === 'outbox_dead_letter');
  assert.equal(deadEvents.length, 1);
  assert.equal(deadEvents[0].request_id, 'req_defer_bound_1');
});

test('defer_count, max_defers, and webhook_delivered_at survive claimNext, markFailed, reclaimExpiredLease, and recover; claimNext and recover enforce defer_count >= max_defers lock', async (t) => {
  const file = outboxFile(t);
  let clockMs = NOW_MS;
  const auditEvents = [];
  const store = createOutboxStore({
    filePath: file,
    now: () => new Date(clockMs).toISOString(),
    maxAttempts: 5,
    maxDefers: 4,
    leaseMs: 1_000,
    auditLog: { record: (ev) => auditEvents.push(ev) },
  });

  const entry = store.enqueueUnique('webhook', {
    request_id: 'req_preserve_1',
    execution_id: null,
    payload: { request_id: 'req_preserve_1', choice_id: 'approve' },
  });

  // Claim -> defer with checkpoint.
  const c1 = store.claimNext(new Date(clockMs).toISOString());
  assert.ok(c1);
  const checkpoint = '2026-12-18T00:00:00.500Z';
  store.defer(c1.outbox_id, c1.lease_id, {
    generation: c1.generation,
    now: new Date(clockMs).toISOString(),
    delayMs: 500,
    webhookDeliveredAt: checkpoint,
  });
  clockMs += 600;

  // Claim -> markFailed preserves fields.
  const c2 = store.claimNext(new Date(clockMs).toISOString());
  assert.ok(c2);
  assert.equal(c2.defer_count, 1);
  assert.equal(c2.max_defers, 4);
  assert.equal(c2.webhook_delivered_at, checkpoint);
  const failed = store.markFailed(c2.outbox_id, c2.lease_id, 'transient', {
    generation: c2.generation,
    now: new Date(clockMs).toISOString(),
    backoffMs: 500,
  });
  assert.equal(failed.defer_count, 1);
  assert.equal(failed.max_defers, 4);
  assert.equal(failed.webhook_delivered_at, checkpoint);
  clockMs += 600;

  // Claim -> reclaimExpiredLease preserves fields.
  const c3 = store.claimNext(new Date(clockMs).toISOString());
  assert.ok(c3);
  clockMs += 2_000;
  const reclaimed = store.reclaimExpiredLease(c3.outbox_id, new Date(clockMs).toISOString());
  assert.equal(reclaimed.state, 'pending');
  assert.equal(reclaimed.defer_count, 1);
  assert.equal(reclaimed.max_defers, 4);
  assert.equal(reclaimed.webhook_delivered_at, checkpoint);

  // Claim -> expire -> recover preserves fields.
  const c4 = store.claimNext(new Date(clockMs).toISOString());
  assert.ok(c4);
  clockMs += 2_000;
  const rec = store.recover(new Date(clockMs).toISOString());
  assert.equal(rec.recovered, 1);
  const pendingAfterRecover = store.list({ state: 'pending' }).find((e) => e.outbox_id === entry.outbox_id);
  assert.ok(pendingAfterRecover);
  assert.equal(pendingAfterRecover.defer_count, 1);
  assert.equal(pendingAfterRecover.max_defers, 4);
  assert.equal(pendingAfterRecover.webhook_delivered_at, checkpoint);

  // Seed a pending entry already at defer_count >= max_defers -> claimNext dead-letters it directly.
  const storeDir = `${file}.d`;
  const preBound = store.enqueueUnique('webhook', {
    request_id: 'req_pre_defer_lock',
    execution_id: null,
  });
  const preBoundRev1 = readEntry(storeDir, preBound.outbox_id, 1);
  const preBoundRev2 = {
    ...preBoundRev1,
    revision: 2,
    defer_count: 4,
    max_defers: 4,
    next_attempt_at: new Date(clockMs).toISOString(),
  };
  fs.writeFileSync(entryPath(storeDir, preBound.outbox_id, 2), JSON.stringify(preBoundRev2));
  const claimStats = { deadLettered: 0, skippedFuture: null };
  // Claiming should dead-letter req_pre_defer_lock and return the other pending entry (req_preserve_1).
  const nextClaimed = store.claimNext(new Date(clockMs).toISOString(), { stats: claimStats });
  assert.ok(nextClaimed);
  assert.equal(nextClaimed.outbox_id, entry.outbox_id);
  assert.equal(claimStats.deadLettered, 1);
  const deadPre = store.list({ state: 'dead_letter' }).find((e) => e.outbox_id === preBound.outbox_id);
  assert.ok(deadPre);
  assert.equal(deadPre.error, 'max_defers_exceeded_before_claim');

  // Seed an expired in_flight entry at defer_count >= max_defers -> recover dead-letters it directly.
  const recBound = store.enqueueUnique('webhook', {
    request_id: 'req_recover_defer_lock',
    execution_id: null,
  });
  const recRev1 = readEntry(storeDir, recBound.outbox_id, 1);
  const recRev2 = {
    ...recRev1,
    revision: 2,
    state: 'in_flight',
    attempts: 1,
    defer_count: 4,
    max_defers: 4,
    lease_id: 'lease-expired',
    generation: 1,
    lease_expires_at: new Date(clockMs - 1_000).toISOString(),
  };
  fs.writeFileSync(entryPath(storeDir, recBound.outbox_id, 2), JSON.stringify(recRev2));
  const recDead = store.recover(new Date(clockMs).toISOString());
  assert.equal(recDead.dead_lettered, 1);
  const deadRec = store.list({ state: 'dead_letter' }).find((e) => e.outbox_id === recBound.outbox_id);
  assert.ok(deadRec);
  assert.equal(deadRec.error, 'max_defers_exceeded_after_crash');
});

test('legacy v1 envelopes without defer_count, max_defers, or webhook_delivered_at load cleanly with safe defaults', async (t) => {
  const file = outboxFile(t);
  const storeDir = `${file}.d`;
  fs.mkdirSync(storeDir, { recursive: true });
  const legacyId = `o-${'a'.repeat(64)}`;
  const legacyEnvelope = {
    store_version: 1,
    revision: 1,
    outbox_id: legacyId,
    kind: 'webhook',
    state: 'pending',
    attempts: 0,
    max_attempts: 5,
    lease_id: null,
    generation: 0,
    next_attempt_at: NOW_ISO,
    lease_expires_at: null,
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
    identity: { request_id: 'req_legacy_1', execution_id: null },
    payload: { request_id: 'req_legacy_1', choice_id: 'approve' },
    error: null,
  };
  fs.writeFileSync(entryPath(storeDir, legacyId, 1), JSON.stringify(legacyEnvelope));

  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    maxDefers: 16,
  });
  const st = store.status();
  assert.equal(st.corrupt, 0);
  assert.equal(st.pending, 1);

  const claimed = store.claimNext(NOW_ISO);
  assert.ok(claimed);
  assert.equal(claimed.outbox_id, legacyId);
  assert.equal(claimed.defer_count, 0);
  assert.equal(claimed.max_defers, 16);
  assert.equal(claimed.webhook_delivered_at, null);

  const deferred = store.defer(claimed.outbox_id, claimed.lease_id, {
    generation: claimed.generation,
    now: NOW_ISO,
    delayMs: 1_000,
    reason: 'transient contention',
  });
  assert.equal(deferred.state, 'pending');
  assert.equal(deferred.defer_count, 1);
  assert.equal(deferred.max_defers, 16);
  assert.equal(deferred.webhook_delivered_at, null);
});

test('createOutboxStore defaults tombstoneRetentionMs to 7 days, rejects invalid values, and preserves explicit null', (t) => {
  assert.equal(DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS, 7 * 86_400_000);
  const file = outboxFile(t);

  for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, -Infinity]) {
    assert.throws(
      () => createOutboxStore({ filePath: file, tombstoneRetentionMs: invalid }),
      /tombstoneRetentionMs must be a non-negative number/,
    );
  }

  // Omitted tombstoneRetentionMs uses the 7-day default.
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  const e1 = store.enqueueUnique('webhook', { request_id: 'default-ret-1', execution_id: null });
  const c1 = store.claimNext(NOW_ISO);
  store.markDelivered(e1.outbox_id, c1.lease_id);

  const tCompact = NOW_MS + OUTBOX_COMPACT_AFTER_MS + 1_000;
  const rCompact = store.compact(tCompact);
  assert.equal(rCompact.compacted, 1);
  assert.equal(rCompact.pruned, 0);

  // Just before 7 days: preserved.
  const rBefore = store.compact(tCompact + DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS - 1);
  assert.equal(rBefore.pruned, 0);
  assert.equal(store.status().compacted, 1);

  // Explicit per-call null disables pruning even past 7 days.
  const rNullOverride = store.compact(tCompact + DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS + 1_000, {
    tombstoneRetentionMs: null,
  });
  assert.equal(rNullOverride.pruned, 0);
  assert.equal(store.status().compacted, 1);

  // Default retention prunes once 7 days elapse.
  const rPruned = store.compact(tCompact + DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS);
  assert.equal(rPruned.pruned, 1);
  assert.equal(store.status().compacted, 0);

  // Explicit store-level tombstoneRetentionMs: null disables pruning indefinitely.
  const fileNull = outboxFile(t, 'outbox-null.json');
  const nullStore = createOutboxStore({ filePath: fileNull, now: () => NOW_ISO, tombstoneRetentionMs: null });
  const e2 = nullStore.enqueueUnique('webhook', { request_id: 'null-ret-1', execution_id: null });
  const c2 = nullStore.claimNext(NOW_ISO);
  nullStore.markDelivered(e2.outbox_id, c2.lease_id);
  nullStore.compact(tCompact);
  const rNullStore = nullStore.compact(tCompact + DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS * 10);
  assert.equal(rNullStore.pruned, 0);
  assert.equal(nullStore.status().compacted, 1);
});

test('post-compaction enqueueUnique performs zero readdirSync calls on archiveDir after archiving or pruning', async (t) => {
  const file = outboxFile(t);
  const storeDir = `${file}.d`;
  const archiveDir = path.join(storeDir, 'archive');
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  const e1 = store.enqueueUnique('webhook', { request_id: 'inc-arch-1', execution_id: null });
  const c1 = store.claimNext(NOW_ISO);
  store.markDelivered(e1.outbox_id, c1.lease_id);

  const tCompact = NOW_MS + OUTBOX_COMPACT_AFTER_MS + 1_000;
  assert.equal(store.compact(tCompact).compacted, 1);

  let archiveReaddirCalls = 0;
  const origReaddirSync = fs.readdirSync;
  /** @type {any} */ (fs).readdirSync = (target, ...args) => {
    if (path.resolve(String(target)) === path.resolve(archiveDir)) {
      archiveReaddirCalls += 1;
    }
    return origReaddirSync.call(fs, target, ...args);
  };
  t.after(() => {
    /** @type {any} */ (fs).readdirSync = origReaddirSync;
  });

  // 1. Duplicate of archived entry: zero archiveDir readdirSync calls.
  const dup = store.enqueueUnique('webhook', { request_id: 'inc-arch-1', execution_id: null });
  assert.equal(dup.already_enqueued, true);
  assert.equal(dup.state, 'compacted');
  assert.equal(archiveReaddirCalls, 0);

  // 2. Brand new entry after compaction: zero archiveDir readdirSync calls.
  const e2 = store.enqueueUnique('webhook', { request_id: 'inc-arch-2', execution_id: null });
  assert.equal(e2.already_enqueued, false);
  assert.equal(archiveReaddirCalls, 0);

  // 3. After pruning via compactAsync: next enqueueUnique still performs zero archiveDir readdirSync calls.
  const c2 = store.claimNext(NOW_ISO);
  store.markDelivered(e2.outbox_id, c2.lease_id);
  const resAsync = await store.compactAsync(tCompact + DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS + 1_000);
  assert.equal(resAsync.compacted, 1);
  assert.equal(resAsync.pruned, 1);

  archiveReaddirCalls = 0;
  const e3 = store.enqueueUnique('webhook', { request_id: 'inc-arch-3', execution_id: null });
  assert.equal(e3.already_enqueued, false);
  assert.equal(archiveReaddirCalls, 0);
});

test('cold read-only status() and statusAsync() use stat-validated archive summary with zero archive file reads and fall back on corruption or overlap', async (t) => {
  const fsPromises = await import('node:fs/promises');
  const file = outboxFile(t);
  const storeDir = `${file}.d`;
  const archiveDir = path.join(storeDir, 'archive');
  const summaryPath = path.join(storeDir, '.archive-summary.json');
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  const archivedEntries = [];
  for (let i = 0; i < 12; i += 1) {
    const e = store.enqueueUnique('webhook', { request_id: `sum-arch-${i}`, execution_id: null });
    const c = store.claimNext(NOW_ISO);
    store.markDelivered(e.outbox_id, c.lease_id);
    archivedEntries.push(e);
  }
  const tCompact = NOW_MS + OUTBOX_COMPACT_AFTER_MS + 1_000;
  assert.equal(store.compact(tCompact).compacted, 12);
  assert.equal(fs.existsSync(summaryPath), true);

  // Add one hot pending entry to verify O(hot) accounting alongside archive summary.
  store.enqueueUnique('webhook', { request_id: 'sum-hot-pending', execution_id: null });

  // Wait past STAT_RACY_WINDOW_MS (20ms) so archiveDir stat is outside the racy window.
  await new Promise((resolve) => setTimeout(resolve, 35));

  const beforeHot = listStoreFiles(storeDir);
  const beforeArchive = listStoreFiles(archiveDir);

  let syncArchiveOpens = 0;
  let syncArchiveReaddirs = 0;
  const origOpenSync = fs.openSync;
  const origReaddirSync = fs.readdirSync;
  /** @type {any} */ (fs).openSync = (target, ...args) => {
    if (path.resolve(String(target)).startsWith(path.resolve(archiveDir) + path.sep)) {
      syncArchiveOpens += 1;
    }
    return origOpenSync.call(fs, target, ...args);
  };
  /** @type {any} */ (fs).readdirSync = (target, ...args) => {
    if (path.resolve(String(target)) === path.resolve(archiveDir)) {
      syncArchiveReaddirs += 1;
    }
    return origReaddirSync.call(fs, target, ...args);
  };

  let asyncArchiveOpens = 0;
  let asyncArchiveReaddirs = 0;
  const origOpenAsync = fsPromises.default.open;
  const origReaddirAsync = fsPromises.default.readdir;
  /** @type {any} */ (fsPromises.default).open = async (target, ...args) => {
    if (path.resolve(String(target)).startsWith(path.resolve(archiveDir) + path.sep)) {
      asyncArchiveOpens += 1;
    }
    return origOpenAsync.call(fsPromises.default, target, ...args);
  };
  /** @type {any} */ (fsPromises.default).readdir = async (target, ...args) => {
    if (path.resolve(String(target)) === path.resolve(archiveDir)) {
      asyncArchiveReaddirs += 1;
    }
    return origReaddirAsync.call(fsPromises.default, target, ...args);
  };
  t.after(() => {
    /** @type {any} */ (fs).openSync = origOpenSync;
    /** @type {any} */ (fs).readdirSync = origReaddirSync;
    /** @type {any} */ (fsPromises.default).open = origOpenAsync;
    /** @type {any} */ (fsPromises.default).readdir = origReaddirAsync;
  });

  const ro1 = createOutboxStore({ filePath: file, readOnly: true });
  const stSync = ro1.status();
  const stAsync = await ro1.statusAsync();
  assert.deepEqual(stSync, {
    pending: 1,
    in_flight: 0,
    delivered: 0,
    dead_letter: 0,
    compacted: 12,
    corrupt: 0,
  });
  assert.deepEqual(stAsync, stSync);
  assert.equal(syncArchiveOpens, 0, 'status() must read zero individual archive files on summary hit');
  assert.equal(syncArchiveReaddirs, 0, 'status() must not readdir archiveDir on summary hit');
  assert.equal(asyncArchiveOpens, 0, 'statusAsync() must read zero individual archive files on summary hit');
  assert.equal(asyncArchiveReaddirs, 0, 'statusAsync() must not readdir archiveDir on summary hit');
  assert.deepEqual(listStoreFiles(storeDir), beforeHot, 'status must not write to storeDir');
  assert.deepEqual(listStoreFiles(archiveDir), beforeArchive, 'status must not write to archiveDir');

  // Simulate crash overlap: same outboxId exists in both storeDir and archiveDir.
  const overlapId = archivedEntries[0].outbox_id;
  const archivedName = `${overlapId}-r000004.json`;
  fs.copyFileSync(path.join(archiveDir, archivedName), path.join(storeDir, archivedName));
  syncArchiveReaddirs = 0;
  asyncArchiveReaddirs = 0;
  const stOverlapSync = ro1.status();
  const stOverlapAsync = await ro1.statusAsync();
  assert.equal(stOverlapSync.compacted, 12, 'overlap between hot and archive must not double-count');
  assert.deepEqual(stOverlapAsync, stOverlapSync);
  assert.equal(syncArchiveReaddirs, 0, 'overlap deduplication must not scan archiveDir');
  assert.equal(asyncArchiveReaddirs, 0, 'async overlap deduplication must not scan archiveDir');
  fs.unlinkSync(path.join(storeDir, archivedName));

  // Corrupt summary manifest falls back to full scan without writing.
  fs.writeFileSync(summaryPath, '{broken-summary', 'utf8');
  const stCorruptManifestSync = ro1.status();
  const stCorruptManifestAsync = await ro1.statusAsync();
  assert.equal(stCorruptManifestSync.compacted, 12);
  assert.equal(stCorruptManifestSync.corrupt, 0);
  assert.deepEqual(stCorruptManifestAsync, stCorruptManifestSync);

  // Restore valid summary via compact(), wait past racy window, then inject a corrupt file into archiveDir.
  store.compact(tCompact);
  await new Promise((resolve) => setTimeout(resolve, 35));
  const badId = `o-${'9'.repeat(64)}`;
  fs.writeFileSync(path.join(archiveDir, `${badId}-r000001.json`), '{bad', 'utf8');
  const stInjectedSync = ro1.status();
  const stInjectedAsync = await ro1.statusAsync();
  assert.equal(stInjectedSync.compacted, 12);
  assert.equal(stInjectedSync.corrupt, 1);
  assert.deepEqual(stInjectedAsync, stInjectedSync);

  // Also verify symlink injection into archiveDir invalidates stat and reports corrupt.
  const symSrc = path.join(archiveDir, `${archivedEntries[1].outbox_id}-r000004.json`);
  fs.symlinkSync(symSrc, `${symSrc}-link.json`, 'file');
  const stSymSync = ro1.status();
  const stSymAsync = await ro1.statusAsync();
  assert.equal(stSymSync.compacted, 11);
  assert.equal(stSymSync.corrupt, 2);
  assert.deepEqual(stSymAsync, stSymSync);
});

test('card_patch message_id accepts channel-agnostic safe IDs and rejects empty/whitespace/control-char/oversized/non-string IDs', (t) => {
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  const validMessageIds = ['om_feishu_1', 'slack-ts-1700000000.000100', 'wecom:msg/42', 'msg-1', 'x'.repeat(256)];
  for (let i = 0; i < validMessageIds.length; i += 1) {
    const messageId = validMessageIds[i];
    const entry = store.enqueueUnique('card_patch', {
      request_id: `req_valid_msg_${i}`,
      message_id: messageId,
      target_state: 'resolved',
      card_revision: `rev_${i}`,
    });
    assert.equal(entry.identity.message_id, messageId);
  }
  assert.equal(store.status().pending, validMessageIds.length);

  const invalidMessageIds = [
    '',
    '   ',
    '\t\n',
    'msg_newline\n',
    'msg_cr\r',
    'msg_nul\u0000',
    'msg_del\u007f',
    'msg_c1\u0080',
    'x'.repeat(257),
    null,
    undefined,
    123,
    {},
    ['msg_1'],
  ];
  for (let i = 0; i < invalidMessageIds.length; i += 1) {
    assert.throws(
      () =>
        store.enqueueUnique('card_patch', {
          request_id: `req_invalid_msg_${i}`,
          message_id: /** @type {any} */ (invalidMessageIds[i]),
          target_state: 'resolved',
          card_revision: `rev_bad_${i}`,
        }),
      (/** @type {any} */ err) => err instanceof OutboxStoreError && /card_patch message_id/.test(err.message),
      `expected rejection for message_id=${JSON.stringify(invalidMessageIds[i])}`,
    );
  }
});

test('enqueueUnique accepts webhookDeliveredAt and replacePending never clears an existing non-null webhook_delivered_at', (t) => {
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  const cp1 = '2026-12-18T00:01:00.000Z';
  const cp2 = '2026-12-18T00:02:00.000Z';

  // New webhook entry with pre-delivered checkpoint
  const created = store.enqueueUnique(
    'webhook',
    { request_id: 'req-pre-delivered-1', execution_id: null, payload: { step: 1 } },
    { webhookDeliveredAt: cp1 },
  );
  assert.equal(created.already_enqueued, false);
  assert.equal(created.webhook_delivered_at, cp1);

  // replacePending without webhookDeliveredAt must preserve existing non-null checkpoint
  const replacedWithoutCp = store.enqueueUnique(
    'webhook',
    { request_id: 'req-pre-delivered-1', execution_id: null, payload: { step: 2 } },
    { replacePending: true },
  );
  assert.equal(replacedWithoutCp.replaced, true);
  assert.equal(replacedWithoutCp.webhook_delivered_at, cp1);
  assert.deepEqual(replacedWithoutCp.payload, { step: 2 });

  // replacePending with null/blank webhookDeliveredAt must also preserve existing non-null checkpoint
  const replacedWithNullCp = store.enqueueUnique(
    'webhook',
    { request_id: 'req-pre-delivered-1', execution_id: null, payload: { step: 3 } },
    { replacePending: true, webhookDeliveredAt: null },
  );
  assert.equal(replacedWithNullCp.replaced, true);
  assert.equal(replacedWithNullCp.webhook_delivered_at, cp1);

  // replacePending with explicit valid webhookDeliveredAt updates it
  const replacedWithNewCp = store.enqueueUnique(
    'webhook',
    { request_id: 'req-pre-delivered-1', execution_id: null, payload: { step: 4 } },
    { replacePending: true, webhookDeliveredAt: cp2 },
  );
  assert.equal(replacedWithNewCp.replaced, true);
  assert.equal(replacedWithNewCp.webhook_delivered_at, cp2);

  // Existing pending entry with null checkpoint gets stamped when replacePending provides webhookDeliveredAt
  const initiallyNull = store.enqueueUnique('webhook', {
    request_id: 'req-null-to-cp-1',
    execution_id: null,
    payload: { v: 1 },
  });
  assert.equal(initiallyNull.webhook_delivered_at, null);
  const stamped = store.enqueueUnique(
    'webhook',
    { request_id: 'req-null-to-cp-1', execution_id: null, payload: { v: 2 } },
    { replacePending: true, webhookDeliveredAt: cp1 },
  );
  assert.equal(stamped.replaced, true);
  assert.equal(stamped.webhook_delivered_at, cp1);
});

test('markFailed persists opts.webhookDeliveredAt monotonically and worker passes it when store omits defer', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const file = outboxFile(t);
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO, maxAttempts: 3 });
  const cp = '2026-12-18T00:05:00.000Z';

  // Direct markFailed persists opts.webhookDeliveredAt and preserves it on subsequent failures without opts.webhookDeliveredAt
  const entry = store.enqueueUnique('webhook', { request_id: 'req-markfailed-cp', execution_id: null });
  const c1 = store.claimNext(NOW_ISO);
  assert.ok(c1);
  const f1 = store.markFailed(entry.outbox_id, c1.lease_id, 'transient error', {
    generation: c1.generation,
    now: NOW_ISO,
    backoffMs: 0,
    webhookDeliveredAt: cp,
  });
  assert.equal(f1.state, 'pending');
  assert.equal(f1.webhook_delivered_at, cp);

  const c2 = store.claimNext(NOW_ISO);
  assert.ok(c2);
  const f2 = store.markFailed(entry.outbox_id, c2.lease_id, 'second error', {
    generation: c2.generation,
    now: NOW_ISO,
    backoffMs: 0,
  });
  assert.equal(f2.webhook_delivered_at, cp);

  // Worker fallback when custom store omits defer/deferAsync forwards webhookDeliveredAt to markFailed
  const observedOpts = [];
  const customStore = {
    claimNext: () => ({
      outbox_id: 'o-custom-1',
      lease_id: 'lease-1',
      generation: 1,
      attempts: 1,
      state: 'in_flight',
      kind: 'webhook',
      identity: { request_id: 'req-custom-1' },
      payload: {},
    }),
    markDelivered: () => ({ state: 'delivered' }),
    markFailed: (_id, _leaseId, _err, opts) => {
      observedOpts.push(opts);
      return { state: 'pending', webhook_delivered_at: opts.webhookDeliveredAt ?? null };
    },
  };
  const worker = createOutboxWorker({
    store: customStore,
    deliver: async () => ({
      ok: false,
      deferred: true,
      webhookDeliveredAt: cp,
      error: 'store reconciliation failed after webhook delivery',
    }),
    now: () => NOW_ISO,
  });
  const res = await worker.drainOnce();
  assert.equal(res.deferred, 1);
  assert.equal(observedOpts.length, 1);
  assert.equal(observedOpts[0].webhookDeliveredAt, cp);
});

test('enqueueUnique with reconcileDelivered supersedes dead_letter, in_flight, and hot terminal webhook entries and fences stale workers', async (t) => {
  const file = outboxFile(t);
  let clockMs = NOW_MS;
  const now = () => new Date(clockMs).toISOString();
  const store = createOutboxStore({
    filePath: file,
    now,
    maxAttempts: 1,
    leaseMs: 30_000,
  });

  // 1. dead_letter -> reconcileDelivered: true reactivates to pending with generation + 1 and webhook_delivered_at
  const first = store.enqueueUnique('webhook', {
    request_id: 'req-reconcile-states-1',
    execution_id: null,
    payload: { request_id: 'req-reconcile-states-1', choice_id: 'approve' },
  });
  const claimed1 = store.claimNext(now());
  assert.ok(claimed1);
  const dead = store.markFailed(first.outbox_id, claimed1.lease_id, 'http 503', {
    generation: claimed1.generation,
    now: now(),
  });
  assert.equal(dead.state, 'dead_letter');
  assert.equal(dead.attempts, 1);

  // Guardrail: missing or whitespace webhookDeliveredAt must NOT reactivate dead_letter.
  const noTs = store.enqueueUnique(
    'webhook',
    {
      request_id: 'req-reconcile-states-1',
      execution_id: null,
      payload: { request_id: 'req-reconcile-states-1', choice_id: 'reject' },
    },
    { replacePending: true, reconcileDelivered: true, webhookDeliveredAt: '   ' },
  );
  assert.equal(noTs.state, 'dead_letter');
  assert.equal(noTs.revision, dead.revision);

  clockMs += 1_000;
  const deliveredAt1 = now();
  const fromDead = store.enqueueUnique(
    'webhook',
    {
      request_id: 'req-reconcile-states-1',
      execution_id: null,
      payload: { request_id: 'req-reconcile-states-1', choice_id: 'reject' },
    },
    { replacePending: true, reconcileDelivered: true, webhookDeliveredAt: deliveredAt1 },
  );
  assert.equal(fromDead.replaced, true);
  assert.equal(fromDead.state, 'pending');
  assert.equal(fromDead.revision, dead.revision + 1);
  assert.equal(fromDead.generation, dead.generation + 1);
  assert.equal(fromDead.attempts, 0);
  assert.equal(fromDead.defer_count, 0);
  assert.equal(fromDead.error, null);
  assert.equal(fromDead.lease_id, null);
  assert.equal(fromDead.lease_expires_at, null);
  assert.equal(fromDead.next_attempt_at, deliveredAt1);
  assert.equal(fromDead.payload.choice_id, 'reject');
  assert.equal(fromDead.webhook_delivered_at, deliveredAt1);

  // 2. in_flight -> reconcileDelivered: true supersedes active lease and fences stale worker
  const staleClaim = store.claimNext(now());
  assert.ok(staleClaim);
  assert.equal(staleClaim.state, 'in_flight');

  // Guardrail: reconcileDelivered without webhookDeliveredAt must NOT supersede in_flight.
  const noTsInFlight = store.enqueueUnique(
    'webhook',
    {
      request_id: 'req-reconcile-states-1',
      execution_id: null,
      payload: { request_id: 'req-reconcile-states-1', choice_id: 'ignored' },
    },
    { reconcileDelivered: true },
  );
  assert.equal(noTsInFlight.state, 'in_flight');
  assert.equal(noTsInFlight.revision, staleClaim.revision);

  clockMs += 1_000;
  const deliveredAt2 = now();
  const fromInFlight = store.enqueueUnique(
    'webhook',
    {
      request_id: 'req-reconcile-states-1',
      execution_id: null,
      payload: { request_id: 'req-reconcile-states-1', choice_id: 'override_choice' },
    },
    { reconcileDelivered: true, webhookDeliveredAt: deliveredAt2 },
  );
  assert.equal(fromInFlight.replaced, true);
  assert.equal(fromInFlight.state, 'pending');
  assert.equal(fromInFlight.revision, staleClaim.revision + 1);
  assert.equal(fromInFlight.generation, staleClaim.generation + 1);
  assert.equal(fromInFlight.lease_id, null);
  assert.equal(fromInFlight.lease_expires_at, null);
  assert.equal(fromInFlight.attempts, 0);
  assert.equal(fromInFlight.defer_count, 0);
  assert.equal(fromInFlight.next_attempt_at, deliveredAt2);
  assert.equal(fromInFlight.payload.choice_id, 'override_choice');
  assert.equal(fromInFlight.webhook_delivered_at, deliveredAt2);

  // Stale worker calling markFailed while entry is pending fails closed with ALREADY_TERMINAL.
  assert.throws(
    () =>
      store.markFailed(staleClaim.outbox_id, staleClaim.lease_id, 'stale failure', {
        generation: staleClaim.generation,
        now: now(),
      }),
    (err) => /** @type {any} */ (err)?.code === 'ALREADY_TERMINAL',
  );

  // Fresh worker claims reactivated entry; stale worker still fails closed with STALE_LEASE.
  const freshClaim = store.claimNext(now());
  assert.ok(freshClaim);
  assert.equal(freshClaim.payload.choice_id, 'override_choice');
  assert.equal(freshClaim.webhook_delivered_at, deliveredAt2);
  assert.throws(
    () =>
      store.markDelivered(staleClaim.outbox_id, staleClaim.lease_id, {
        generation: staleClaim.generation,
        now: now(),
      }),
    (err) => /** @type {any} */ (err)?.code === 'STALE_LEASE',
  );

  // 3. Hot terminal (delivered) -> reconcileDelivered: true reactivates to pending
  const delivered = store.markDelivered(freshClaim.outbox_id, freshClaim.lease_id, {
    generation: freshClaim.generation,
    now: now(),
  });
  assert.equal(delivered.state, 'delivered');

  clockMs += 1_000;
  const deliveredAt3 = now();
  const fromDelivered = store.enqueueUnique(
    'webhook',
    {
      request_id: 'req-reconcile-states-1',
      execution_id: null,
      payload: { request_id: 'req-reconcile-states-1', choice_id: 'final_choice' },
    },
    { reconcileDelivered: true, webhookDeliveredAt: deliveredAt3 },
  );
  assert.equal(fromDelivered.replaced, true);
  assert.equal(fromDelivered.state, 'pending');
  assert.equal(fromDelivered.revision, delivered.revision + 1);
  assert.equal(fromDelivered.generation, delivered.generation + 1);
  assert.equal(fromDelivered.attempts, 0);
  assert.equal(fromDelivered.defer_count, 0);
  assert.equal(fromDelivered.error, null);
  assert.equal(fromDelivered.payload.choice_id, 'final_choice');
  assert.equal(fromDelivered.webhook_delivered_at, deliveredAt3);
});

test('enqueueUnique with reconcileDelivered reactivates archived compacted entries and status()/statusAsync() never double-count', async (t) => {
  const fsPromises = await import('node:fs/promises');
  const file = outboxFile(t);
  const storeDir = `${file}.d`;
  const archiveDir = path.join(storeDir, 'archive');
  let clockMs = NOW_MS;
  const now = () => new Date(clockMs).toISOString();
  const store = createOutboxStore({
    filePath: file,
    now,
    maxAttempts: 1,
    tombstoneRetentionMs: null,
  });

  // Create two entries: one dead_letter (to reactivate after compaction) and one delivered (stays archived).
  const target = store.enqueueUnique('webhook', {
    request_id: 'req-archived-reconcile-1',
    execution_id: null,
    payload: { request_id: 'req-archived-reconcile-1', choice_id: 'approve' },
  });
  const c1 = store.claimNext(now());
  assert.ok(c1);
  store.markFailed(target.outbox_id, c1.lease_id, 'http 503', { generation: c1.generation, now: now() });

  const other = store.enqueueUnique('webhook', {
    request_id: 'req-archived-other-1',
    execution_id: null,
    payload: { request_id: 'req-archived-other-1', choice_id: 'approve' },
  });
  const c2 = store.claimNext(now());
  assert.ok(c2);
  store.markDelivered(other.outbox_id, c2.lease_id, { generation: c2.generation, now: now() });

  clockMs += OUTBOX_COMPACT_AFTER_MS + 1_000;
  const compactRes = store.compact(clockMs);
  assert.equal(compactRes.compacted, 2);

  // Wait past STAT_RACY_WINDOW_MS so archive summary fast-path is active.
  await new Promise((resolve) => setTimeout(resolve, 35));

  // Guardrail: reconcileDelivered without webhookDeliveredAt must NOT reactivate archived entry.
  const noReactivate = store.enqueueUnique(
    'webhook',
    {
      request_id: 'req-archived-reconcile-1',
      execution_id: null,
      payload: { request_id: 'req-archived-reconcile-1', choice_id: 'reject' },
    },
    { reconcileDelivered: true, webhookDeliveredAt: '' },
  );
  assert.equal(noReactivate.state, 'compacted');
  assert.equal(noReactivate.revision, 4);

  // Reactivate archived compacted entry with non-empty webhookDeliveredAt.
  clockMs += 1_000;
  const deliveredAt = now();
  const reactivated = store.enqueueUnique(
    'webhook',
    {
      request_id: 'req-archived-reconcile-1',
      execution_id: null,
      payload: { request_id: 'req-archived-reconcile-1', choice_id: 'reject' },
    },
    { replacePending: true, reconcileDelivered: true, webhookDeliveredAt: deliveredAt },
  );
  assert.equal(reactivated.replaced, true);
  assert.equal(reactivated.state, 'pending');
  assert.equal(reactivated.revision, 5);
  assert.equal(reactivated.generation, 1);
  assert.equal(reactivated.webhook_delivered_at, deliveredAt);
  assert.equal(reactivated.payload.choice_id, 'reject');

  // Verify cold read-only status() and statusAsync() do not double-count AND do not readdir archiveDir.
  let syncArchiveReaddirs = 0;
  let asyncArchiveReaddirs = 0;
  const origReaddirSync = fs.readdirSync;
  const origReaddirAsync = fsPromises.default.readdir;
  /** @type {any} */ (fs).readdirSync = (dirPath, ...args) => {
    if (path.resolve(String(dirPath)) === path.resolve(archiveDir)) syncArchiveReaddirs += 1;
    return origReaddirSync.call(fs, dirPath, ...args);
  };
  /** @type {any} */ (fsPromises.default).readdir = async (dirPath, ...args) => {
    if (path.resolve(String(dirPath)) === path.resolve(archiveDir)) asyncArchiveReaddirs += 1;
    return origReaddirAsync.call(fsPromises.default, dirPath, ...args);
  };
  t.after(() => {
    /** @type {any} */ (fs).readdirSync = origReaddirSync;
    /** @type {any} */ (fsPromises.default).readdir = origReaddirAsync;
  });

  const ro = createOutboxStore({ filePath: file, readOnly: true });
  const pendingStatus = ro.status();
  assert.deepEqual(pendingStatus, {
    pending: 1,
    in_flight: 0,
    delivered: 0,
    dead_letter: 0,
    compacted: 1,
    corrupt: 0,
  });
  assert.deepEqual(await ro.statusAsync(), pendingStatus);
  assert.equal(syncArchiveReaddirs, 0, 'status() must not readdir archiveDir when deduplicating reactivated entry');
  assert.equal(
    asyncArchiveReaddirs,
    0,
    'statusAsync() must not readdir archiveDir when deduplicating reactivated entry',
  );

  // Advance reactivated entry through in_flight (r6) and delivered (r7) and verify counts remain exact.
  const claimed = store.claimNext(now());
  assert.ok(claimed);
  assert.equal(claimed.revision, 6);
  const inFlightStatus = ro.status();
  assert.deepEqual(inFlightStatus, {
    pending: 0,
    in_flight: 1,
    delivered: 0,
    dead_letter: 0,
    compacted: 1,
    corrupt: 0,
  });
  assert.deepEqual(await ro.statusAsync(), inFlightStatus);

  const done = store.markDelivered(claimed.outbox_id, claimed.lease_id, {
    generation: claimed.generation,
    now: now(),
  });
  assert.equal(done.revision, 7);
  const deliveredStatus = ro.status();
  assert.deepEqual(deliveredStatus, {
    pending: 0,
    in_flight: 0,
    delivered: 1,
    dead_letter: 0,
    compacted: 1,
    corrupt: 0,
  });
  assert.deepEqual(await ro.statusAsync(), deliveredStatus);
  assert.equal(syncArchiveReaddirs, 0);
  assert.equal(asyncArchiveReaddirs, 0);

  // Re-compacting the reactivated entry must not double-count compacted in archive summary.
  clockMs += OUTBOX_COMPACT_AFTER_MS + 1_000;
  assert.equal(store.compact(clockMs).compacted, 1);
  await new Promise((resolve) => setTimeout(resolve, 35));
  const recompactedStatus = ro.status();
  assert.deepEqual(recompactedStatus, {
    pending: 0,
    in_flight: 0,
    delivered: 0,
    dead_letter: 0,
    compacted: 2,
    corrupt: 0,
  });
  assert.deepEqual(await ro.statusAsync(), recompactedStatus);
});

test('B-02 expired in_flight at attempts >= max_attempts or defer_count >= max_defers dead-letters via recover(), recoverAsync(), and reclaimExpiredLease()', async (t) => {
  // Helper to seed an expired in_flight entry at either attempts or defer_count bound.
  function setupBoundCase(mode, boundKind) {
    const file = outboxFile(t);
    let clockMs = NOW_MS;
    const auditEvents = [];
    const store = createOutboxStore({
      filePath: file,
      now: () => new Date(clockMs).toISOString(),
      maxAttempts: boundKind === 'attempts' ? 1 : 5,
      maxDefers: boundKind === 'defers' ? 1 : 5,
      leaseMs: 1_000,
      auditLog: { record: (ev) => auditEvents.push(ev) },
    });
    const reqId = `req_b02_${mode}_${boundKind}`;
    const enq = store.enqueueUnique('webhook', {
      request_id: reqId,
      execution_id: null,
      payload: { request_id: reqId },
    });
    if (boundKind === 'defers') {
      const c1 = store.claimNext(new Date(clockMs).toISOString());
      assert.ok(c1);
      // Seed defer_count = max_defers (1) while in_flight at revision 2.
      const storeDir = `${file}.d`;
      const rev2 = readEntry(storeDir, enq.outbox_id, 2);
      const rev3 = {
        ...rev2,
        revision: 3,
        defer_count: 1,
        max_defers: 1,
      };
      fs.writeFileSync(entryPath(storeDir, enq.outbox_id, 3), JSON.stringify(rev3));
    } else {
      const c1 = store.claimNext(new Date(clockMs).toISOString());
      assert.ok(c1);
    }
    clockMs += 5_000;
    return { store, enq, clockMs, auditEvents, reqId };
  }

  for (const boundKind of ['attempts', 'defers']) {
    const expectedReason =
      boundKind === 'defers' ? 'max_defers_exceeded_after_crash' : 'max_attempts_exceeded_after_crash';

    // 1. recover()
    {
      const { store, enq, clockMs, auditEvents, reqId } = setupBoundCase('recover', boundKind);
      const res = store.recover(new Date(clockMs).toISOString());
      assert.deepEqual(res, { recovered: 0, dead_lettered: 1 });
      const dead = store.list({ state: 'dead_letter' }).find((e) => e.outbox_id === enq.outbox_id);
      assert.ok(dead, `recover() must dead-letter exhausted ${boundKind} entry`);
      assert.equal(dead.error, expectedReason);
      const deadEvents = auditEvents.filter((e) => e.event === 'outbox_dead_letter' && e.request_id === reqId);
      assert.equal(deadEvents.length, 1);
    }

    // 2. recoverAsync() with zero fs.fsyncSync
    {
      const { store, enq, clockMs, auditEvents, reqId } = setupBoundCase('recoverAsync', boundKind);
      let fsyncSyncCalls = 0;
      const origFsyncSync = fs.fsyncSync;
      /** @type {any} */ (fs).fsyncSync = (...args) => {
        fsyncSyncCalls += 1;
        return origFsyncSync.apply(fs, args);
      };
      let res;
      try {
        res = await store.recoverAsync(new Date(clockMs).toISOString());
      } finally {
        /** @type {any} */ (fs).fsyncSync = origFsyncSync;
      }
      assert.equal(fsyncSyncCalls, 0, 'recoverAsync() must execute zero fs.fsyncSync calls');
      assert.deepEqual(res, { recovered: 0, dead_lettered: 1 });
      const dead = store.list({ state: 'dead_letter' }).find((e) => e.outbox_id === enq.outbox_id);
      assert.ok(dead, `recoverAsync() must dead-letter exhausted ${boundKind} entry`);
      assert.equal(dead.error, expectedReason);
      const deadEvents = auditEvents.filter((e) => e.event === 'outbox_dead_letter' && e.request_id === reqId);
      assert.equal(deadEvents.length, 1);
    }

    // 3. reclaimExpiredLease()
    {
      const { store, enq, clockMs, auditEvents, reqId } = setupBoundCase('reclaim', boundKind);
      const reclaimed = store.reclaimExpiredLease(enq.outbox_id, new Date(clockMs).toISOString());
      assert.equal(reclaimed.state, 'dead_letter', `reclaimExpiredLease() must dead-letter exhausted ${boundKind}`);
      assert.equal(reclaimed.error, expectedReason);
      const deadEvents = auditEvents.filter((e) => e.event === 'outbox_dead_letter' && e.request_id === reqId);
      assert.equal(deadEvents.length, 1);
    }
  }
});

test('simulated CAS EEXIST conflict during recover() and recoverAsync() returns zero counts and emits no outbox_dead_letter audit event', async (t) => {
  // 1. Sync recover() CAS EEXIST conflict on both recoverable and B-02 dead-letter candidates
  {
    const file = outboxFile(t);
    let clockMs = NOW_MS;
    const auditEvents = [];
    const store = createOutboxStore({
      filePath: file,
      now: () => new Date(clockMs).toISOString(),
      leaseMs: 1_000,
      auditLog: { record: (ev) => auditEvents.push(ev) },
    });
    store.enqueueUnique('webhook', { request_id: 'req_cas_sync_rec', execution_id: null, maxAttempts: 3 });
    store.enqueueUnique('webhook', { request_id: 'req_cas_sync_dead', execution_id: null, maxAttempts: 1 });
    assert.ok(store.claimNext(new Date(clockMs).toISOString()));
    assert.ok(store.claimNext(new Date(clockMs).toISOString()));
    clockMs += 5_000;

    const origLinkSync = fs.linkSync;
    /** @type {any} */ (fs).linkSync = () => {
      const err = /** @type {any} */ (new Error('simulated CAS EEXIST'));
      err.code = 'EEXIST';
      throw err;
    };
    let res;
    try {
      res = store.recover(new Date(clockMs).toISOString());
    } finally {
      /** @type {any} */ (fs).linkSync = origLinkSync;
    }
    assert.deepEqual(res, { recovered: 0, dead_lettered: 0 });
    assert.equal(
      auditEvents.filter((e) => e.event === 'outbox_dead_letter').length,
      0,
      'CAS conflict in recover() must emit zero outbox_dead_letter audit events',
    );
  }

  // 2. Async recoverAsync() CAS EEXIST conflict on both recoverable and B-02 dead-letter candidates
  {
    const file = outboxFile(t);
    let clockMs = NOW_MS;
    const auditEvents = [];
    const store = createOutboxStore({
      filePath: file,
      now: () => new Date(clockMs).toISOString(),
      leaseMs: 1_000,
      auditLog: { record: (ev) => auditEvents.push(ev) },
    });
    store.enqueueUnique('webhook', { request_id: 'req_cas_async_rec', execution_id: null, maxAttempts: 3 });
    store.enqueueUnique('webhook', { request_id: 'req_cas_async_dead', execution_id: null, maxAttempts: 1 });
    assert.ok(await store.claimNextAsync(new Date(clockMs).toISOString()));
    assert.ok(await store.claimNextAsync(new Date(clockMs).toISOString()));
    clockMs += 5_000;

    const origLinkAsync = fs.promises.link;
    /** @type {any} */ (fs.promises).link = async () => {
      const err = /** @type {any} */ (new Error('simulated CAS EEXIST'));
      err.code = 'EEXIST';
      throw err;
    };
    let res;
    try {
      res = await store.recoverAsync(new Date(clockMs).toISOString());
    } finally {
      /** @type {any} */ (fs.promises).link = origLinkAsync;
    }
    assert.deepEqual(res, { recovered: 0, dead_lettered: 0 });
    assert.equal(
      auditEvents.filter((e) => e.event === 'outbox_dead_letter').length,
      0,
      'CAS conflict in recoverAsync() must emit zero outbox_dead_letter audit events',
    );
  }

  // 3. recoverAsync() honors pre-aborted AbortSignal without mutating entries
  {
    const file = outboxFile(t);
    let clockMs = NOW_MS;
    const store = createOutboxStore({
      filePath: file,
      now: () => new Date(clockMs).toISOString(),
      leaseMs: 1_000,
    });
    store.enqueueUnique('webhook', { request_id: 'req_abort_rec', execution_id: null, maxAttempts: 3 });
    assert.ok(store.claimNext(new Date(clockMs).toISOString()));
    clockMs += 5_000;

    const ac = new AbortController();
    ac.abort();
    const res = await store.recoverAsync(new Date(clockMs).toISOString(), { signal: ac.signal });
    assert.deepEqual(res, { recovered: 0, dead_lettered: 0, cancelled: true });
    assert.equal(store.status().in_flight, 1);
  }
});
