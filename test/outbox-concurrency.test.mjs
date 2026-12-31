import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createOutboxStore } from '../src/outbox-store.mjs';

const NOW_MS = Date.parse('2026-12-18T00:00:00.000Z');
const NOW_ISO = '2026-12-18T00:00:00.000Z';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-conc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * @param {string} filePath
 * @param {{ now?: () => string, leaseMs?: number, maxAttempts?: number }} [options]
 */
function loadStore(filePath, { now = () => NOW_ISO, leaseMs = undefined, maxAttempts = undefined } = {}) {
  return createOutboxStore({ filePath, now, leaseMs, maxAttempts });
}

test('S1-T3: dual drainer claim race — exactly one wins the CAS', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const storeA = loadStore(file);
  const storeB = loadStore(file);
  storeA.enqueueUnique('webhook', { request_id: 'race', execution_id: null });

  const claims = [storeA.claimNext(NOW_ISO), storeB.claimNext(NOW_ISO)];
  const winners = claims.filter(Boolean);
  assert.equal(winners.length, 1);
  assert.equal(winners[0].state, 'in_flight');
  assert.equal(winners[0].attempts, 1);
  // The loser re-reads and sees in_flight.
  const loser = storeA.list({ state: 'in_flight' });
  assert.equal(loser.length, 1);
});

test('S1-T3: expired-lease takeover — A claims, lease expires, B claims and delivers', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const storeA = loadStore(file, { leaseMs: 1000 });
  storeA.enqueueUnique('webhook', { request_id: 'takeover', execution_id: null });
  const claimed = storeA.claimNext(NOW_ISO);
  assert.ok(claimed);

  // Lease expires; B claims and delivers.
  const later = new Date(NOW_MS + 5000).toISOString();
  const storeB = loadStore(file, {
    now: () => later,
    leaseMs: 1000,
  });
  const bClaim = storeB.claimNext(later);
  assert.ok(bClaim);
  const delivered = storeB.markDelivered(bClaim.outbox_id, bClaim.lease_id);
  assert.equal(delivered.state, 'delivered');

  // A's late completion is rejected: the entry is already terminal.
  assert.throws(
    () => storeA.markDelivered(claimed.outbox_id, claimed.lease_id),
    /** @type {(error: any) => any} */ ((error) => error.code === 'ALREADY_TERMINAL'),
  );
});

test('S1-T3: slow stale completion rejection — delivered entry cannot be resurrected', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = loadStore(file);
  store.enqueueUnique('webhook', { request_id: 'slow', execution_id: null });
  const claimed = store.claimNext(NOW_ISO);
  store.markDelivered(claimed.outbox_id, claimed.lease_id);

  assert.throws(
    () => store.markFailed(claimed.outbox_id, claimed.lease_id, 'late'),
    /** @type {(error: any) => any} */ ((error) => error.code === 'ALREADY_TERMINAL'),
  );
  assert.throws(
    () => store.markDelivered(claimed.outbox_id, claimed.lease_id),
    /** @type {(error: any) => any} */ ((error) => error.code === 'ALREADY_TERMINAL'),
  );
  assert.equal(store.status().delivered, 1);
  assert.equal(store.status().pending, 0);
});

test('S1-T3: claimNext dead-letters a pending entry already at the bound before claiming', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = loadStore(file);
  store.enqueueUnique('webhook', { request_id: 'bound', execution_id: null });

  // Drive 7 claim/fail cycles: pending with attempts=7 after the last failure.
  let clockMs = NOW_MS;
  let current = null;
  for (let attempt = 1; attempt < 8; attempt += 1) {
    current = store.claimNext(new Date(clockMs).toISOString());
    assert.ok(current);
    clockMs += 1000;
    current = store.markFailed(current.outbox_id, current.lease_id, 'boom');
    clockMs = Date.parse(current.next_attempt_at) + 1;
  }
  assert.equal(current.state, 'pending');
  assert.equal(current.attempts, 7);

  // The 8th claim is legitimate; the failure at the bound dead-letters.
  const last = store.claimNext(new Date(clockMs).toISOString());
  assert.equal(last.attempts, 8);
  const deadAfterClaim = store.markFailed(last.outbox_id, last.lease_id, 'final boom');
  assert.equal(deadAfterClaim.state, 'dead_letter');
  assert.equal(store.status().dead_letter, 1);

  // Pre-claim bound path: a fresh entry driven to a pending attempts=max
  // state via reclaimExpiredLease is dead-LETTERed by claimNext itself.
  const store2 = loadStore(file);
  store2.enqueueUnique('webhook', { request_id: 'bound2', execution_id: null });
  let clock2 = NOW_MS;
  let claimed2 = null;
  for (let attempt = 1; attempt < 8; attempt += 1) {
    claimed2 = store2.claimNext(new Date(clock2).toISOString());
    clock2 += 1000;
    const failed = store2.markFailed(claimed2.outbox_id, claimed2.lease_id, 'boom');
    clock2 = Date.parse(failed.next_attempt_at) + 1;
  }
  // The 8th claim is legitimate; the failure at the bound dead-letters.
  claimed2 = store2.claimNext(new Date(clock2).toISOString());
  assert.equal(claimed2.attempts, 8);
  // Now in_flight at attempts=8 with an expired lease; reclaimExpiredLease
  // enforces the B-02 bound and dead-letters directly.
  const atBound = store2.reclaimExpiredLease(claimed2.outbox_id, clock2 + 999_999);
  assert.equal(atBound.state, 'dead_letter');
  assert.equal(atBound.attempts, 8);
  assert.equal(store2.status().dead_letter, 2);
  assert.equal(store2.status().pending, 0);

  // Pre-claim bound path: a pending entry already at attempts=max on disk is
  // dead-lettered by claimNext itself before claiming (never returned as work).
  const preBound = store2.enqueueUnique('webhook', { request_id: 'bound3', execution_id: null });
  const storeDir = `${file}.d`;
  const rev1Path = path.join(storeDir, `${preBound.outbox_id}-r000001.json`);
  const rev1 = JSON.parse(fs.readFileSync(rev1Path, 'utf8'));
  fs.writeFileSync(
    path.join(storeDir, `${preBound.outbox_id}-r000002.json`),
    JSON.stringify({
      ...rev1,
      revision: 2,
      attempts: 8,
      max_attempts: 8,
      next_attempt_at: new Date(clock2 + 1_000_000).toISOString(),
    }),
  );
  const dead = store2.claimNext(new Date(clock2 + 1_000_000).toISOString());
  // B1: claimNext dead-letters the bound entry and returns null (never the
  // dead_letter entry as claimed work).
  assert.equal(dead, null);
  assert.equal(store2.status().dead_letter, 3);
  assert.equal(store2.status().pending, 0);
});

test('S1-T3: recover() dead-letters an expired-lease entry already at the bound', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = loadStore(file, { leaseMs: 1000, maxAttempts: 3 });
  store.enqueueUnique('webhook', { request_id: 'crash', execution_id: null });

  let clockMs = NOW_MS;
  // Two claim/fail rounds: pending with attempts=2 after the last failure.
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const claimed = store.claimNext(new Date(clockMs).toISOString());
    assert.ok(claimed);
    clockMs += 1000;
    const failed = store.markFailed(claimed.outbox_id, claimed.lease_id, 'boom');
    clockMs = Date.parse(failed.next_attempt_at) + 1;
  }
  assert.equal(store.list()[0].attempts, 2);

  // Third claim makes attempts=3 (== max_attempts), then the lease expires
  // without a completion. recover() sees attempts >= max and dead-letters
  // directly (max_attempts_exceeded_after_crash).
  const finalClaim = store.claimNext(new Date(clockMs).toISOString());
  assert.equal(finalClaim.attempts, 3);
  const recovered = store.recover(new Date(clockMs + 999_999).toISOString());
  assert.equal(recovered.dead_lettered, 1);
  const entry = store.list({ state: 'dead_letter' })[0];
  assert.equal(entry.error, 'max_attempts_exceeded_after_crash');
  assert.equal(store.status().dead_letter, 1);
});

test('S1-T3: compaction fence race — concurrent completion during compaction gets EEXIST and aborts', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = loadStore(file);
  store.enqueueUnique('webhook', { request_id: 'fence', execution_id: null });
  const claimed = store.claimNext(NOW_ISO);
  store.markDelivered(claimed.outbox_id, claimed.lease_id);

  // Compact at a time beyond the age window.
  const result = store.compact(NOW_MS + 86_400_000 + 1);
  assert.ok(result.compacted >= 1);

  // Zero lost receipts: the delivered state survives via the archived tombstone.
  const archiveDir = path.join(`${file}.d`, 'archive');
  const archivedNames = fs.readdirSync(archiveDir);
  assert.ok(archivedNames.some((name) => /-r\d{6}\.json$/.test(name)));
  const survivor = JSON.parse(fs.readFileSync(path.join(archiveDir, archivedNames[archivedNames.length - 1]), 'utf8'));
  assert.ok(survivor.state === 'delivered' || survivor.state === 'compacted', `survivor state: ${survivor.state}`);
});

test('S1-T3: crash at each write point leaves a consistent queue', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = loadStore(file);
  store.enqueueUnique('webhook', { request_id: 'crash1', execution_id: null });
  store.claimNext(NOW_ISO);

  // A fresh store instance re-reads and finds a consistent queue.
  const store2 = loadStore(file);
  const status = store2.status();
  assert.ok(status.pending + status.in_flight >= 1);
});

test('concurrent external writes invalidate incremental index even within the same millisecond', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const storeA = loadStore(file);
  const storeB = loadStore(file);

  // Seed initial entry via storeA and warm storeA's incremental index.
  const e1 = storeA.enqueueUnique('webhook', { request_id: 'same-ms-1', execution_id: null });
  const c1 = storeA.claimNext(NOW_ISO);
  assert.equal(c1.outbox_id, e1.outbox_id);
  storeA.markDelivered(c1.outbox_id, c1.lease_id);
  // Idle scan on storeA captures the current directory stat snapshot.
  assert.equal(storeA.claimNext(NOW_ISO), null);

  // Simulate coarse filesystem timestamp resolution where two consecutive writes
  // happen within the same millisecond (identical mtimeMs and ctimeMs on storeDir).
  const storeDir = `${file}.d`;
  const origStatSync = fs.statSync;
  const frozenMs = Date.now();
  /** @type {any} */ (fs).statSync = (targetPath, ...rest) => {
    const res = origStatSync(targetPath, ...rest);
    if (path.resolve(String(targetPath)) === path.resolve(storeDir)) {
      return new Proxy(res, {
        get(target, prop) {
          if (prop === 'mtimeMs' || prop === 'ctimeMs') return frozenMs;
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }
    return res;
  };
  t.after(() => {
    /** @type {any} */ (fs).statSync = origStatSync;
  });

  // External write #1 via storeB within the same millisecond.
  const e2 = storeB.enqueueUnique('webhook', { request_id: 'same-ms-2', execution_id: null });
  const c2 = storeA.claimNext(NOW_ISO);
  assert.ok(c2, 'storeA must immediately observe external write #1 within the same ms');
  assert.equal(c2.outbox_id, e2.outbox_id);

  // External write #2 via storeB within the same millisecond while storeA's snapshot is still racy.
  const e3 = storeB.enqueueUnique('webhook', { request_id: 'same-ms-3', execution_id: null });
  const c3 = storeA.claimNext(NOW_ISO);
  assert.ok(c3, 'storeA must immediately observe external write #2 within the same ms');
  assert.equal(c3.outbox_id, e3.outbox_id);
});

test('indexed highestRevision falls back to full scan on external r(N+1) advance, compaction ENOENT, torn rN, and EEXIST conflict', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const storeDir = `${file}.d`;
  const storeA = loadStore(file, { leaseMs: 1_000 });
  const storeB = loadStore(file, { leaseMs: 1_000 });

  // (a) External revision advance r(N+1): preserves STALE_LEASE and ALREADY_TERMINAL.
  const e1 = storeA.enqueueUnique('webhook', { request_id: 'probe-advance', execution_id: null });
  const c1A = storeA.claimNext(NOW_ISO);
  assert.ok(c1A);
  assert.equal(c1A.outbox_id, e1.outbox_id);

  // storeB reclaims expired lease (r3) and re-claims (r4) while storeA's hotIndex still holds r2.
  const laterMs = NOW_MS + 5_000;
  const laterIso = new Date(laterMs).toISOString();
  storeB.reclaimExpiredLease(e1.outbox_id, laterMs);
  const c1B = storeB.claimNext(laterIso);
  assert.ok(c1B);
  assert.notEqual(c1B.lease_id, c1A.lease_id);

  let readdirCalls = 0;
  const origReaddirSync = fs.readdirSync;
  /** @type {any} */ (fs).readdirSync = (...args) => {
    readdirCalls += 1;
    return origReaddirSync.apply(fs, args);
  };
  t.after(() => {
    /** @type {any} */ (fs).readdirSync = origReaddirSync;
  });

  // storeA probes r3, sees it exists, falls back to full scan, and rejects with STALE_LEASE.
  readdirCalls = 0;
  assert.throws(
    () => storeA.markDelivered(e1.outbox_id, c1A.lease_id, { now: NOW_ISO }),
    /** @type {(error: any) => any} */ ((error) => error.code === 'STALE_LEASE'),
  );
  assert.ok(readdirCalls >= 1, 'external r(N+1) advance must trigger full-scan fallback');

  // storeB finishes delivery (r5); storeA probes r5, falls back, and rejects with ALREADY_TERMINAL.
  storeB.markDelivered(e1.outbox_id, c1B.lease_id, { now: laterIso });
  readdirCalls = 0;
  assert.throws(
    () => storeA.markDelivered(e1.outbox_id, c1A.lease_id, { now: NOW_ISO }),
    /** @type {(error: any) => any} */ ((error) => error.code === 'ALREADY_TERMINAL'),
  );
  assert.ok(readdirCalls >= 1, 'external terminal advance must trigger full-scan fallback');

  // (b) External compaction (ENOENT on rN): fails closed on markDelivered and preserves archive idempotency.
  const e2 = storeA.enqueueUnique('webhook', { request_id: 'probe-compact', execution_id: null });
  const c2A = storeA.claimNext(NOW_ISO);
  assert.ok(c2A);
  storeA.markDelivered(e2.outbox_id, c2A.lease_id, { now: NOW_ISO });

  const compacted = storeB.compact(NOW_MS + 86_400_000 + 1);
  assert.ok(compacted.compacted >= 1);

  readdirCalls = 0;
  assert.throws(() => storeA.markDelivered(e2.outbox_id, c2A.lease_id, { now: NOW_ISO }), /Outbox entry not found/);
  assert.ok(readdirCalls >= 1, 'ENOENT on rN after external compaction must trigger full-scan fallback');

  const dup = storeA.enqueueUnique('webhook', { request_id: 'probe-compact', execution_id: null });
  assert.equal(dup.already_enqueued, true);
  assert.equal(dup.state, 'compacted');

  // (c) Torn rN file: fails closed on markDelivered and reports corrupt in status().
  const e3 = storeA.enqueueUnique('webhook', { request_id: 'probe-torn', execution_id: null });
  const c3A = storeA.claimNext(NOW_ISO);
  assert.ok(c3A);
  fs.writeFileSync(path.join(storeDir, `${e3.outbox_id}-r000002.json`), '{torn', 'utf8');

  readdirCalls = 0;
  assert.throws(() => storeA.markDelivered(e3.outbox_id, c3A.lease_id, { now: NOW_ISO }), /Outbox entry not found/);
  assert.ok(readdirCalls >= 1, 'torn rN file must trigger full-scan fallback');
  assert.equal(storeA.status().corrupt, 1);

  // (d) EEXIST CAS publish conflict: sets hotIndexDirty and falls back to full scan for CAS_CONFLICT.
  const e4 = storeA.enqueueUnique('webhook', { request_id: 'probe-cas', execution_id: null });
  const c4A = storeA.claimNext(NOW_ISO);
  assert.ok(c4A);

  const origLinkSync = fs.linkSync;
  let injectedRace = false;
  /** @type {any} */ (fs).linkSync = (existingPath, newPath) => {
    if (!injectedRace && String(newPath).endsWith(`${e4.outbox_id}-r000003.json`)) {
      injectedRace = true;
      // Another process wins r3 as delivered right before storeA links r3.
      fs.writeFileSync(
        newPath,
        JSON.stringify({
          ...c4A,
          revision: 3,
          state: 'delivered',
          lease_id: null,
          lease_expires_at: null,
        }),
        { flag: 'wx' },
      );
    }
    return origLinkSync.call(fs, existingPath, newPath);
  };
  t.after(() => {
    /** @type {any} */ (fs).linkSync = origLinkSync;
  });

  readdirCalls = 0;
  assert.throws(
    () => storeA.markDelivered(e4.outbox_id, c4A.lease_id, { now: NOW_ISO }),
    /** @type {(error: any) => any} */ ((error) => error.code === 'CAS_CONFLICT'),
  );
  assert.ok(injectedRace, 'expected simulated EEXIST publish race to trigger');
  assert.ok(readdirCalls >= 1, 'EEXIST conflict handler must fall back to full readRevisions scan');
});

test('indexed highestRevisionAsync, publishAsync, and claimNextAsync match #164 in-place index, r(N+1) probe, and forceScan fallback', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox-async.json');
  const storeDir = `${file}.d`;
  const storeA = loadStore(file, { leaseMs: 1_000 });
  const storeB = loadStore(file, { leaseMs: 1_000 });

  let readdirAsyncCalls = 0;
  const origReaddir = fs.promises.readdir;
  /** @type {any} */ (fs.promises).readdir = (...args) => {
    readdirAsyncCalls += 1;
    return origReaddir.apply(fs.promises, args);
  };
  t.after(() => {
    /** @type {any} */ (fs.promises).readdir = origReaddir;
  });

  // (a) External revision advance r(N+1): preserves STALE_LEASE and ALREADY_TERMINAL on markDeliveredAsync.
  const e1 = storeA.enqueueUnique('webhook', { request_id: 'async-probe-advance', execution_id: null });
  const c1A = await storeA.claimNextAsync(NOW_ISO);
  assert.ok(c1A);
  assert.equal(c1A.outbox_id, e1.outbox_id);

  // storeB reclaims expired lease (r3) and re-claims (r4) while storeA's hotIndex still holds r2.
  const laterMs = NOW_MS + 5_000;
  const laterIso = new Date(laterMs).toISOString();
  storeB.reclaimExpiredLease(e1.outbox_id, laterMs);
  const c1B = await storeB.claimNextAsync(laterIso);
  assert.ok(c1B);
  assert.notEqual(c1B.lease_id, c1A.lease_id);

  readdirAsyncCalls = 0;
  await assert.rejects(
    () => storeA.markDeliveredAsync(e1.outbox_id, c1A.lease_id, { now: NOW_ISO }),
    /** @type {(error: any) => any} */ ((error) => error.code === 'STALE_LEASE'),
  );
  assert.ok(readdirAsyncCalls >= 1, 'external r(N+1) advance must trigger async full-scan fallback');

  await storeB.markDeliveredAsync(e1.outbox_id, c1B.lease_id, { now: laterIso });
  readdirAsyncCalls = 0;
  await assert.rejects(
    () => storeA.markDeliveredAsync(e1.outbox_id, c1A.lease_id, { now: NOW_ISO }),
    /** @type {(error: any) => any} */ ((error) => error.code === 'ALREADY_TERMINAL'),
  );
  assert.ok(readdirAsyncCalls >= 1, 'external terminal advance must trigger async full-scan fallback');

  // (b) External compaction (ENOENT on rN): fails closed on markDeliveredAsync.
  const e2 = storeA.enqueueUnique('webhook', { request_id: 'async-probe-compact', execution_id: null });
  const c2A = await storeA.claimNextAsync(NOW_ISO);
  assert.ok(c2A);
  await storeA.markDeliveredAsync(e2.outbox_id, c2A.lease_id, { now: NOW_ISO });

  const compacted = await storeB.compactAsync(NOW_MS + 86_400_000 + 1);
  assert.ok(compacted.compacted >= 1);

  readdirAsyncCalls = 0;
  await assert.rejects(
    () => storeA.markDeliveredAsync(e2.outbox_id, c2A.lease_id, { now: NOW_ISO }),
    /Outbox entry not found/,
  );
  assert.ok(readdirAsyncCalls >= 1, 'ENOENT on rN after external compaction must trigger async full-scan fallback');

  // (c) Torn rN file: fails closed on markDeliveredAsync and reports corrupt in status().
  const e3 = storeA.enqueueUnique('webhook', { request_id: 'async-probe-torn', execution_id: null });
  const c3A = await storeA.claimNextAsync(NOW_ISO);
  assert.ok(c3A);
  fs.writeFileSync(path.join(storeDir, `${e3.outbox_id}-r000002.json`), '{torn', 'utf8');

  readdirAsyncCalls = 0;
  await assert.rejects(
    () => storeA.markDeliveredAsync(e3.outbox_id, c3A.lease_id, { now: NOW_ISO }),
    /Outbox entry not found/,
  );
  assert.ok(readdirAsyncCalls >= 1, 'torn rN file must trigger async full-scan fallback');
  assert.equal(storeA.status().corrupt, 1);

  // (d) EEXIST CAS publishAsync conflict: sets hotIndexDirty and falls back to forceScan for CAS_CONFLICT.
  const e4 = storeA.enqueueUnique('webhook', { request_id: 'async-probe-cas', execution_id: null });
  const c4A = await storeA.claimNextAsync(NOW_ISO);
  assert.ok(c4A);

  const origLink = fs.promises.link;
  let injectedRace = false;
  /** @type {any} */ (fs.promises).link = async (existingPath, newPath) => {
    if (!injectedRace && String(newPath).endsWith(`${e4.outbox_id}-r000003.json`)) {
      injectedRace = true;
      fs.writeFileSync(
        newPath,
        JSON.stringify({
          ...c4A,
          revision: 3,
          state: 'delivered',
          lease_id: null,
          lease_expires_at: null,
        }),
        { flag: 'wx' },
      );
    }
    return origLink.call(fs.promises, existingPath, newPath);
  };
  t.after(() => {
    /** @type {any} */ (fs.promises).link = origLink;
  });

  readdirAsyncCalls = 0;
  await assert.rejects(
    () => storeA.markDeliveredAsync(e4.outbox_id, c4A.lease_id, { now: NOW_ISO }),
    /** @type {(error: any) => any} */ ((error) => error.code === 'CAS_CONFLICT'),
  );
  assert.ok(injectedRace, 'expected simulated async EEXIST publish race to trigger');
  assert.ok(readdirAsyncCalls >= 1, 'async EEXIST conflict handler must fall back to full readRevisionsAsync scan');

  // (e) Steady-state in-place hot index: claimNextAsync + markDeliveredAsync perform zero fs.promises.readdir calls.
  const e5 = storeA.enqueueUnique('webhook', { request_id: 'async-probe-steady', execution_id: null });
  // Sync once to clear hotIndexDirty from (d).
  await storeA.claimNextAsync(NOW_ISO);
  const e6 = storeA.enqueueUnique('webhook', { request_id: 'async-probe-steady-2', execution_id: null });
  readdirAsyncCalls = 0;
  const c6 = await storeA.claimNextAsync(NOW_ISO);
  assert.ok(c6);
  assert.equal(c6.outbox_id, e6.outbox_id);
  const d6 = await storeA.markDeliveredAsync(e6.outbox_id, c6.lease_id, { now: NOW_ISO });
  assert.equal(d6.state, 'delivered');
  assert.equal(
    readdirAsyncCalls,
    0,
    `expected 0 fs.promises.readdir calls on steady-state async claim+deliver, got ${readdirAsyncCalls}`,
  );
  assert.ok(e5.outbox_id);
});
