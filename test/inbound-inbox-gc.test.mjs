import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createInboundInbox,
  DEFAULT_MAX_REVISIONS_PER_RECORD,
  INBOUND_MAX_RECORD_BYTES,
  MAX_REVISIONS_PER_RECORD_LIMIT,
} from '../src/inbound-inbox.mjs';

const T0 = 1_700_000_000_000;
const ACK_TIMEOUT_MS = 60_000;
const SCRUBBER = (text) => String(text);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbound-inbox-gc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeInbox(dir, options = {}) {
  return createInboundInbox({
    dir,
    now: () => T0,
    ackTimeoutMs: ACK_TIMEOUT_MS,
    coalesceMs: 0,
    scrubber: SCRUBBER,
    ...options,
  });
}

function recordInput(messageId = 'om_1', chatId = 'oc_1') {
  return {
    message_id: messageId,
    chat_id: chatId,
    chat_type: 'p2p',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: `text ${messageId}`,
  };
}

function hashId(messageId) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([messageId]))
    .digest('hex');
}

function revFileName(messageId, rev) {
  return `i-${hashId(messageId)}.r${String(rev).padStart(6, '0')}.json`;
}

function revPath(dir, messageId, rev) {
  const name = revFileName(messageId, rev);
  for (const sub of [path.join(dir, 'active'), path.join(dir, 'terminal'), dir]) {
    const candidate = path.join(sub, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, 'active', name);
}

function revisionNumbers(dir, messageId) {
  const prefix = `i-${hashId(messageId)}.r`;
  const revs = [];
  for (const sub of [path.join(dir, 'active'), path.join(dir, 'terminal'), dir]) {
    if (!fs.existsSync(sub)) continue;
    for (const name of fs.readdirSync(sub)) {
      if (name.startsWith(prefix) && name.endsWith('.json')) {
        revs.push(Number(/\.r(\d{6})\.json$/.exec(name)[1]));
      }
    }
  }
  return revs.sort((a, b) => a - b);
}

function allRevisionFiles(dir) {
  const files = [];
  for (const sub of [path.join(dir, 'active'), path.join(dir, 'terminal'), dir]) {
    if (!fs.existsSync(sub)) continue;
    for (const name of fs.readdirSync(sub)) {
      if (/^i-[0-9a-f]{64}\.r\d{6}\.json$/.test(name)) {
        files.push(path.relative(dir, path.join(sub, name)));
      }
    }
  }
  return files.sort();
}

/** Enqueue + enrichment done (r1..r3): dispatchable `received`. */
function seedDispatchable(inbox, messageId = 'om_1', chatId = 'oc_1') {
  inbox.enqueue(recordInput(messageId, chatId));
  inbox.claimEnrichment(messageId, { at: T0 });
  inbox.completeEnrichment(messageId, { text: `text ${messageId}`, at: T0 });
}

/** r1 enqueue, r2 enrich claimed, r3 enrich done, r4 claimBatch in_flight, r5 releaseClaim received. */
function seedFiveRevisions(inbox, messageId = 'om_1', chatId = 'oc_1') {
  seedDispatchable(inbox, messageId, chatId);
  const claimed = inbox.claimBatch(chatId, { at: T0 });
  assert.equal(claimed[0].state_version, 4);
  const released = inbox.releaseClaim([messageId], { at: T0 + 1, error: 'first failure' });
  assert.equal(released.state_version, 5);
  return released;
}

test('S1-T5 gc: default max revisions constant and bounds validation', (t) => {
  assert.equal(DEFAULT_MAX_REVISIONS_PER_RECORD, 2);
  assert.equal(MAX_REVISIONS_PER_RECORD_LIMIT, 100);
  const dir = tempDir(t);
  const invalid = [0, -1, 1.5, 101, '2', null, NaN, Number.POSITIVE_INFINITY];
  for (const value of invalid) {
    assert.throws(
      () => makeInbox(dir, { maxRevisionsPerRecord: value }),
      /** @type {(error: any) => any} */ (
        (error) =>
          error instanceof TypeError && /maxRevisionsPerRecord must be an integer between 1 and 100/.test(error.message)
      ),
      `value=${String(value)}`,
    );
  }
  // Boundary values are accepted (validated before directory creation).
  for (const value of [1, 100]) {
    const missing = path.join(dir, `missing-${value}`);
    const inbox = makeInbox(missing, { maxRevisionsPerRecord: value, ensureDir: false });
    assert.equal(typeof inbox.gc, 'function');
    assert.equal(fs.existsSync(missing), false);
  }
});

test('S1-T5 gc: prunes older revisions keeping newest maxRevisionsPerRecord and never highest; idempotent', (t) => {
  const dir = tempDir(t);
  const inbox = makeInbox(dir, { maxRevisionsPerRecord: 2 });
  seedFiveRevisions(inbox);
  assert.deepEqual(revisionNumbers(dir, 'om_1'), [1, 2, 3, 4, 5]);

  const first = inbox.gc({ at: T0 + 10 });
  assert.deepEqual(first, { removed: 3, prunedRevisions: 3 });
  assert.deepEqual(revisionNumbers(dir, 'om_1'), [4, 5]);
  const current = inbox.recordFor('om_1');
  assert.equal(current.state, 'received');
  assert.equal(current.state_version, 5);
  assert.equal(current.attempts, 1);

  const second = inbox.gc({ at: T0 + 10 });
  assert.deepEqual(second, { removed: 0, prunedRevisions: 0 });
  assert.deepEqual(revisionNumbers(dir, 'om_1'), [4, 5]);

  // maxRevisionsPerRecord = 1 keeps only the highest revision.
  const dirOne = tempDir(t);
  const inboxOne = makeInbox(dirOne, { maxRevisionsPerRecord: 1 });
  seedFiveRevisions(inboxOne);
  assert.deepEqual(inboxOne.gc({ at: T0 + 10 }), { removed: 4, prunedRevisions: 4 });
  assert.deepEqual(revisionNumbers(dirOne, 'om_1'), [5]);
  assert.equal(inboxOne.recordFor('om_1').state_version, 5);
});

test('S1-T5 gc: active in_flight lease defers pruning until lease expiry', (t) => {
  const dir = tempDir(t);
  const inbox = makeInbox(dir, { maxRevisionsPerRecord: 1 });
  seedDispatchable(inbox);
  const claimed = inbox.claimBatch('oc_1', { at: T0 })[0];
  assert.equal(claimed.state, 'in_flight');
  assert.equal(claimed.state_version, 4);
  assert.equal(claimed.lease_expires_at, T0 + ACK_TIMEOUT_MS);
  assert.deepEqual(revisionNumbers(dir, 'om_1'), [1, 2, 3, 4]);

  // Lease still active → defer the whole group.
  assert.deepEqual(inbox.gc({ at: T0 + ACK_TIMEOUT_MS - 1 }), { removed: 0, prunedRevisions: 0 });
  assert.deepEqual(revisionNumbers(dir, 'om_1'), [1, 2, 3, 4]);

  // After lease expiry reclaim publishes r5 received → pruning resumes.
  const recovered = inbox.reclaimExpiredLease({ at: T0 + ACK_TIMEOUT_MS });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].state_version, 5);
  assert.deepEqual(revisionNumbers(dir, 'om_1'), [1, 2, 3, 4, 5]);
  const pruned = inbox.gc({ at: T0 + ACK_TIMEOUT_MS });
  assert.deepEqual(pruned, { removed: 4, prunedRevisions: 4 });
  assert.deepEqual(revisionNumbers(dir, 'om_1'), [5]);
  assert.equal(inbox.recordFor('om_1').state, 'received');
});

test('S1-T5 gc: corrupt or inconsistent revision anywhere skips the whole group without deleting', (t) => {
  const mutations = /** @type {any[]} */ ([
    ['invalid-json', (file) => fs.writeFileSync(file, '{not json')],
    [
      'illegal-state',
      (file) => {
        const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
        entry.state = 'bogus';
        fs.writeFileSync(file, JSON.stringify(entry));
      },
    ],
    [
      'wrong-inbox-version',
      (file) => {
        const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
        entry.inbox_version = 99;
        fs.writeFileSync(file, JSON.stringify(entry));
      },
    ],
    [
      'wrong-state-version',
      (file) => {
        const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
        entry.state_version = 999;
        fs.writeFileSync(file, JSON.stringify(entry));
      },
    ],
    [
      'wrong-message-id-hash',
      (file) => {
        const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
        entry.message_id = 'om_other';
        fs.writeFileSync(file, JSON.stringify(entry));
      },
    ],
  ]);
  for (const [label, mutate] of mutations) {
    const dir = tempDir(t);
    const inbox = makeInbox(dir, { maxRevisionsPerRecord: 1 });
    seedFiveRevisions(inbox);
    mutate(revPath(dir, 'om_1', 2));
    const before = allRevisionFiles(dir);
    const result = inbox.gc({ at: T0 + 10 });
    assert.deepEqual(result, { removed: 0, prunedRevisions: 0 }, label);
    assert.deepEqual(allRevisionFiles(dir), before, label);

    // Corrupt highest revision is never masked by a stale lower one.
    const dirHighest = tempDir(t);
    const highestInbox = makeInbox(dirHighest, { maxRevisionsPerRecord: 1 });
    seedFiveRevisions(highestInbox);
    fs.writeFileSync(revPath(dirHighest, 'om_1', 5), 'not json');
    const beforeHighest = allRevisionFiles(dirHighest);
    assert.deepEqual(highestInbox.gc({ at: T0 + 10 }), { removed: 0, prunedRevisions: 0 }, label);
    assert.deepEqual(allRevisionFiles(dirHighest), beforeHighest, label);
    assert.throws(
      () => highestInbox.recordFor('om_1'),
      /** @type {(error: any) => any} */ ((error) => error?.code === 'INBOX_CORRUPT'),
      label,
    );
  }
});

test('S1-T5: lower corrupt/pruned revisions do not break recordFor or state transitions', (t) => {
  // recordFor ignores a corrupt lower revision when the highest is valid.
  {
    const dir = tempDir(t);
    const inbox = makeInbox(dir);
    seedFiveRevisions(inbox);
    fs.writeFileSync(revPath(dir, 'om_1', 2), '{corrupt');
    assert.equal(inbox.recordFor('om_1').state, 'received');
    assert.equal(inbox.recordFor('om_1').state_version, 5);
    // gc skips group but record reads still work
    assert.deepEqual(inbox.gc({ at: T0 + 10 }), { removed: 0, prunedRevisions: 0 });
    assert.equal(inbox.recordFor('om_1').state_version, 5);
  }

  // claimBatch ignores corrupt lower revision.
  {
    const dir = tempDir(t);
    const inbox = makeInbox(dir);
    seedDispatchable(inbox); // r1..r3 received dispatchable
    fs.writeFileSync(revPath(dir, 'om_1', 2), '{corrupt');
    const claimed = inbox.claimBatch('oc_1', { at: T0 });
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].state, 'in_flight');
    assert.equal(claimed[0].state_version, 4);
  }

  // markDispatched ignores corrupt lower revision.
  {
    const dir = tempDir(t);
    const inbox = makeInbox(dir);
    seedDispatchable(inbox);
    inbox.claimBatch('oc_1', { at: T0 }); // r4 in_flight
    fs.writeFileSync(revPath(dir, 'om_1', 2), '{corrupt');
    const dispatched = inbox.markDispatched(['om_1'], { at: T0 + 1 });
    assert.equal(dispatched.state, 'dispatched');
    assert.equal(dispatched.state_version, 5);
  }

  // releaseClaim ignores corrupt lower revision.
  {
    const dir = tempDir(t);
    const inbox = makeInbox(dir);
    seedDispatchable(inbox);
    inbox.claimBatch('oc_1', { at: T0 }); // r4 in_flight
    fs.writeFileSync(revPath(dir, 'om_1', 2), '{corrupt');
    const released = inbox.releaseClaim(['om_1'], { at: T0 + 1, error: 'down' });
    assert.equal(released.state, 'received');
    assert.equal(released.state_version, 5);
  }

  // ack ignores corrupt lower revision.
  {
    const dir = tempDir(t);
    const inbox = makeInbox(dir);
    seedDispatchable(inbox);
    const claimed = inbox.claimBatch('oc_1', { at: T0 })[0];
    inbox.markDispatched(['om_1'], { batchId: claimed.batch_id, at: T0 + 1 }); // r5 dispatched
    fs.writeFileSync(revPath(dir, 'om_1', 3), '{corrupt');
    const acked = inbox.ack(['om_1'], { at: T0 + 2 });
    assert.equal(acked.state, 'acked');
    assert.equal(acked.state_version, 6);
  }

  // ackClaimed ignores corrupt lower revision.
  {
    const dir = tempDir(t);
    const inbox = makeInbox(dir);
    seedDispatchable(inbox);
    const claimed = inbox.claimBatch('oc_1', { at: T0 })[0];
    fs.writeFileSync(revPath(dir, 'om_1', 2), '{corrupt');
    const acked = inbox.ackClaimed('om_1', {
      leaseId: claimed.lease_id,
      at: T0 + 2,
    });
    assert.equal(acked.state, 'acked');
    assert.equal(acked.state_version, 5);
  }
});

test('S1-T5: readHighest and gc tolerate concurrent ENOENT and preserve concurrent higher revisions', (t) => {
  // readHighest skips a revision that vanishes between listing and read.
  {
    const dir = tempDir(t);
    const seed = makeInbox(dir);
    seedFiveRevisions(seed);
    let vanished = false;
    const reader = makeInbox(dir, {
      ensureDir: false,
      readFileSync: (filePath, encoding) => {
        if (!vanished && filePath.endsWith(revFileName('om_1', 5))) {
          vanished = true;
          const error = new Error('gone');
          /** @type {any} */ (error).code = 'ENOENT';
          throw error;
        }
        return fs.readFileSync(filePath, encoding);
      },
    });
    const record = reader.recordFor('om_1');
    assert.equal(vanished, true);
    assert.equal(record.state_version, 4);
    assert.equal(record.state, 'in_flight');
  }

  // gc skips an ENOENT candidate during validation without deleting extra files.
  {
    const dir = tempDir(t);
    const seed = makeInbox(dir);
    seedFiveRevisions(seed);
    let vanished = false;
    const reader = makeInbox(dir, {
      ensureDir: false,
      readFileSync: (filePath, encoding) => {
        if (!vanished && filePath.endsWith(revFileName('om_1', 2))) {
          vanished = true;
          const error = new Error('gone');
          /** @type {any} */ (error).code = 'ENOENT';
          throw error;
        }
        return fs.readFileSync(filePath, encoding);
      },
    });
    const result = reader.gc({ at: T0 + 10 });
    assert.equal(vanished, true);
    assert.deepEqual(result, { removed: 2, prunedRevisions: 2 });
    // r1 and r3 pruned; simulated-vanished r2 untouched on disk; r4/r5 kept.
    assert.deepEqual(revisionNumbers(dir, 'om_1'), [2, 4, 5]);
  }

  // gc treats a concurrent unlink ENOENT as already removed and keeps pruning.
  {
    const dir = tempDir(t);
    const seed = makeInbox(dir);
    seedFiveRevisions(seed);
    let raced = false;
    const racer = makeInbox(dir, {
      ensureDir: false,
      unlinkSync: (filePath) => {
        if (!raced && filePath.endsWith(revFileName('om_1', 1))) {
          raced = true;
          const error = new Error('already pruned');
          /** @type {any} */ (error).code = 'ENOENT';
          throw error;
        }
        fs.unlinkSync(filePath);
      },
    });
    const result = racer.gc({ at: T0 + 10 });
    assert.equal(raced, true);
    assert.deepEqual(result, { removed: 2, prunedRevisions: 2 });
    assert.deepEqual(revisionNumbers(dir, 'om_1'), [1, 4, 5]);
  }

  // A higher revision published concurrently during pruning is preserved.
  {
    const dir = tempDir(t);
    const seed = makeInbox(dir);
    seedFiveRevisions(seed);
    let published = false;
    const committer = makeInbox(dir, {
      ensureDir: false,
      unlinkSync: (filePath) => {
        if (!published && filePath.endsWith(revFileName('om_1', 1))) {
          published = true;
          const claimed = seed.claimBatch('oc_1', { at: T0 + 2 });
          assert.equal(claimed[0].state_version, 6);
        }
        fs.unlinkSync(filePath);
      },
    });
    const result = committer.gc({ at: T0 + 10 });
    assert.equal(published, true);
    assert.deepEqual(result, { removed: 3, prunedRevisions: 3 });
    assert.deepEqual(revisionNumbers(dir, 'om_1'), [4, 5, 6]);
    assert.equal(seed.recordFor('om_1').state, 'in_flight');
    assert.equal(seed.recordFor('om_1').state_version, 6);
  }
});

test('S1-T5 gc: pruned inbox keeps working; next publish uses highest+1 and stale CAS conflict fails closed', (t) => {
  // Post-GC transitions continue from highest revision + 1.
  {
    const dir = tempDir(t);
    const inbox = makeInbox(dir, { maxRevisionsPerRecord: 2 });
    seedFiveRevisions(inbox);
    assert.deepEqual(inbox.gc({ at: T0 + 10 }), { removed: 3, prunedRevisions: 3 });
    assert.deepEqual(revisionNumbers(dir, 'om_1'), [4, 5]);
    const claimed = inbox.claimBatch('oc_1', { at: T0 + 20 });
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].state, 'in_flight');
    assert.equal(claimed[0].state_version, 6);
    assert.equal(claimed[0].attempts, 2);
    assert.deepEqual(revisionNumbers(dir, 'om_1'), [4, 5, 6]);
    assert.equal(inbox.recordFor('om_1').state, 'in_flight');
    // Active lease defers pruning at T0+21; after lease expiry gc prunes r4.
    assert.deepEqual(inbox.gc({ at: T0 + 21 }), { removed: 0, prunedRevisions: 0 });
    assert.deepEqual(inbox.recordFor('om_1').state, 'in_flight');
    assert.deepEqual(inbox.gc({ at: T0 + 20 + ACK_TIMEOUT_MS }), { removed: 1, prunedRevisions: 1 });
    assert.deepEqual(revisionNumbers(dir, 'om_1'), [5, 6]);
  }

  // A concurrent writer that already published r6 wins; stale publish fails closed.
  {
    const dir = tempDir(t);
    const inbox = makeInbox(dir, { maxRevisionsPerRecord: 2 });
    seedFiveRevisions(inbox);
    assert.deepEqual(inbox.gc({ at: T0 + 10 }), { removed: 3, prunedRevisions: 3 });
    assert.deepEqual(revisionNumbers(dir, 'om_1'), [4, 5]);
    const target6 = revPath(dir, 'om_1', 6);
    let injected = false;
    const stale = makeInbox(dir, {
      ensureDir: false,
      linkSync: (existingPath, newPath) => {
        if (!injected && newPath === target6) {
          injected = true;
          const competitor = JSON.parse(fs.readFileSync(revPath(dir, 'om_1', 5), 'utf8'));
          competitor.state_version = 6;
          competitor.last_error = 'competitor-writer';
          fs.writeFileSync(target6, JSON.stringify(competitor));
        }
        return fs.linkSync(existingPath, newPath);
      },
    });
    const claimed = stale.claimBatch('oc_1', { at: T0 + 20 });
    assert.equal(injected, true);
    assert.deepEqual(claimed, []);
    const competitor = JSON.parse(fs.readFileSync(target6, 'utf8'));
    assert.equal(competitor.state_version, 6);
    assert.equal(competitor.last_error, 'competitor-writer');
    assert.equal(competitor.state, 'received');
    assert.deepEqual(revisionNumbers(dir, 'om_1'), [4, 5, 6]);
    const current = stale.recordFor('om_1');
    assert.equal(current.state_version, 6);
    assert.equal(current.last_error, 'competitor-writer');
    assert.equal(stale.recordFor('om_1').state, 'received');
    assert.equal(
      fs.readdirSync(dir).some((name) => name.startsWith('.tmp-')),
      false,
    );
  }
});

test('S1-T5 gc: missing directory is a zero-result no-op', (t) => {
  const dir = tempDir(t);
  const missing = path.join(dir, 'absent');
  const inbox = makeInbox(missing, { ensureDir: false });
  assert.deepEqual(inbox.gc({ at: T0 }), { removed: 0, prunedRevisions: 0 });
  assert.equal(fs.existsSync(missing), false);
});

test('regression: gc() removes expired records and old revisions in a single directory scan', (t) => {
  const dir = tempDir(t);
  let readdirCount = 0;
  const inbox = makeInbox(dir, {
    maxRevisionsPerRecord: 2,
    retentionMs: 1_000,
    deadLetterRetentionMs: 5_000,
    readdirSync: (target) => {
      readdirCount += 1;
      return fs.readdirSync(target);
    },
  });

  // 1. Expired acked record (r1..r6)
  seedDispatchable(inbox, 'om_ack', 'oc_1');
  const claimed = inbox.claimBatch('oc_1', { at: T0 });
  inbox.markDispatched(['om_ack'], { batchId: claimed[0].batch_id, at: T0 + 1 });
  inbox.ack(['om_ack'], { at: T0 + 2 });

  // 2. Expired recalled record (r1..r2)
  inbox.enqueue(recordInput('om_recall', 'oc_2'));
  inbox.markRecalled('om_recall', { at: T0 + 3, chatId: 'oc_2', recallType: 'message_owner' });

  // 3. Expired dead_letter record (r1..r2)
  inbox.enqueue(recordInput('om_dl', 'oc_3'));
  inbox.markDeadLetter(['om_dl'], { at: T0 + 4, error: 'failed' });

  // 4. Live record with 5 revisions (should prune r1..r3, keep r4..r5)
  seedFiveRevisions(inbox, 'om_live', 'oc_4');

  // 5. Orphan temp file
  const tmpFile = path.join(dir, '.tmp-orphan-single-scan');
  fs.writeFileSync(tmpFile, 'orphan', 'utf8');
  const oldDate = new Date(T0 - 700_000);
  fs.utimesSync(tmpFile, oldDate, oldDate);

  readdirCount = 0;
  const result = inbox.gc({ at: T0 + 10_000 });
  assert.equal(readdirCount, 3, 'gc() must scan active/, terminal/, and legacy root once each');
  assert.equal(fs.existsSync(tmpFile), false, 'orphan temp removed');
  assert.deepEqual(revisionNumbers(dir, 'om_ack'), [], 'expired acked removed');
  assert.deepEqual(revisionNumbers(dir, 'om_recall'), [], 'expired recalled removed');
  assert.deepEqual(revisionNumbers(dir, 'om_dl'), [], 'expired dead_letter removed');
  assert.deepEqual(revisionNumbers(dir, 'om_live'), [4, 5], 'old revisions pruned');
  assert.equal(result.prunedRevisions, 3);
  assert.equal(result.removed, 7);
});

test('regression: readRevisionCandidate() rejects symlinks and oversized files as corrupt without JSON.parse and never falls back', (t) => {
  // 1. Symlink as highest revision (even pointing to a valid JSON record)
  {
    const dir = tempDir(t);
    const inbox = makeInbox(dir);
    seedFiveRevisions(inbox, 'om_sym', 'oc_1');
    const targetFile = path.join(dir, 'outside-valid.json');
    fs.copyFileSync(revPath(dir, 'om_sym', 5), targetFile);
    fs.symlinkSync(targetFile, revPath(dir, 'om_sym', 6));

    const origParse = JSON.parse;
    let parseCalls = 0;
    JSON.parse = (...args) => {
      parseCalls += 1;
      return origParse(...args);
    };
    try {
      assert.throws(
        () => inbox.recordFor('om_sym'),
        /** @type {(error: any) => any} */ ((error) => error?.code === 'INBOX_CORRUPT'),
        'symlink highest revision must fail closed without falling back to r5',
      );
      assert.equal(parseCalls, 0, 'JSON.parse must not be called for symlink');
      const st = inbox.status();
      assert.equal(st.corrupt, 1);
      assert.equal(st.total, 1);
      assert.equal(parseCalls, 0, 'status() must not call JSON.parse for symlink');
    } finally {
      JSON.parse = origParse;
    }
  }

  // 2. Oversized file (> INBOUND_MAX_RECORD_BYTES) as highest revision
  {
    const dir = tempDir(t);
    const inbox = makeInbox(dir);
    seedFiveRevisions(inbox, 'om_big', 'oc_1');
    const oversized = JSON.stringify({
      inbox_version: 1,
      message_id: 'om_big',
      state: 'received',
      state_version: 6,
      pad: 'x'.repeat(INBOUND_MAX_RECORD_BYTES + 1024),
    });
    assert.ok(Buffer.byteLength(oversized, 'utf8') > INBOUND_MAX_RECORD_BYTES);
    fs.writeFileSync(revPath(dir, 'om_big', 6), oversized, 'utf8');

    const origParse = JSON.parse;
    let parseCalls = 0;
    JSON.parse = (...args) => {
      parseCalls += 1;
      return origParse(...args);
    };
    try {
      assert.throws(
        () => inbox.recordFor('om_big'),
        /** @type {(error: any) => any} */ ((error) => error?.code === 'INBOX_CORRUPT'),
        'oversized highest revision must fail closed without falling back to r5',
      );
      assert.equal(parseCalls, 0, 'JSON.parse must not be called for oversized file');
      const st = inbox.status();
      assert.equal(st.corrupt, 1);
      assert.equal(st.total, 1);
      assert.equal(parseCalls, 0, 'status() must not call JSON.parse for oversized file');
    } finally {
      JSON.parse = origParse;
    }
  }
});

test('gc: deletes expired versionless legacy terminal records while skipping bounded pruning on versionless records', (t) => {
  const dir = tempDir(t);
  const inbox = makeInbox(dir, { retentionMs: 1_000, maxRevisionsPerRecord: 1 });

  // 1. Expired legacy acked record missing state_version -> deleted by retention expiry.
  seedDispatchable(inbox, 'om_legacy_acked', 'oc_1');
  const claimed = inbox.claimBatch('oc_1', { at: T0 });
  inbox.markDispatched(['om_legacy_acked'], { batchId: claimed[0].batch_id, at: T0 });
  inbox.ack(['om_legacy_acked'], { at: T0 });
  const ackedFile = revPath(dir, 'om_legacy_acked', 6);
  const ackedEntry = JSON.parse(fs.readFileSync(ackedFile, 'utf8'));
  delete ackedEntry.state_version;
  fs.writeFileSync(ackedFile, JSON.stringify(ackedEntry), 'utf8');

  // 2. Non-expired legacy received record missing state_version -> not pruned by bounded pruning.
  seedFiveRevisions(inbox, 'om_legacy_live', 'oc_1');
  const liveFile = revPath(dir, 'om_legacy_live', 5);
  const liveEntry = JSON.parse(fs.readFileSync(liveFile, 'utf8'));
  delete liveEntry.state_version;
  fs.writeFileSync(liveFile, JSON.stringify(liveEntry), 'utf8');

  const res = inbox.gc({ at: T0 + 2_000 });
  assert.equal(res.removed, 1, 'expired versionless terminal acked record should be removed');
  assert.equal(res.prunedRevisions, 0, 'versionless non-expired record should not be revision-pruned');
  assert.deepEqual(revisionNumbers(dir, 'om_legacy_acked'), []);
  assert.deepEqual(revisionNumbers(dir, 'om_legacy_live'), [1, 2, 3, 4, 5]);
});

test('gc: cleans stale active/ revisions when terminal/ holds a higher non-expired revision (crash recovery)', (t) => {
  const dir = tempDir(t);
  const activeDir = path.join(dir, 'active');
  const terminalDir = path.join(dir, 'terminal');
  const inbox = makeInbox(dir, { retentionMs: 86_400_000, maxRevisionsPerRecord: 2 });

  seedDispatchable(inbox, 'om_crash_gc', 'oc_1');
  const claimed = inbox.claimBatch('oc_1', { at: T0 });
  const dispatched = inbox.markDispatched(['om_crash_gc'], { batchId: claimed[0].batch_id, at: T0 + 1 });
  assert.equal(dispatched.state_version, 5);

  // Simulate crash: r6 (acked) exists in terminal/ while r1..r5 still linger in active/.
  fs.mkdirSync(terminalDir, { recursive: true, mode: 0o700 });
  const r6 = { ...dispatched, state: 'acked', acked_at: T0 + 2, state_version: 6 };
  fs.writeFileSync(path.join(terminalDir, revFileName('om_crash_gc', 6)), JSON.stringify(r6), { mode: 0o600 });

  // Even though maxRevisionsPerRecord=2 would normally keep r5, r5 is in active/ while latest r6 is in terminal/.
  const res = inbox.gc({ at: T0 + 100 });
  assert.equal(res.prunedRevisions, 5, 'all 5 stale active/ revisions must be reclaimed by gc()');
  assert.deepEqual(
    fs.readdirSync(activeDir).filter((name) => name.endsWith('.json')),
    [],
    'active/ must be completely clean after gc()',
  );
  assert.deepEqual(revisionNumbers(dir, 'om_crash_gc'), [6]);
  assert.equal(inbox.recordFor('om_crash_gc').state, 'acked');
});

test('gc: sweeps orphan .tmp-* files in active/ and terminal/ and expires legacy root records', (t) => {
  const dir = tempDir(t);
  const activeDir = path.join(dir, 'active');
  const terminalDir = path.join(dir, 'terminal');
  const inbox = makeInbox(dir, { retentionMs: 1_000, deadLetterRetentionMs: 5_000 });

  fs.mkdirSync(activeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(terminalDir, { recursive: true, mode: 0o700 });
  const activeTmp = path.join(activeDir, '.tmp-orphan-active');
  const terminalTmp = path.join(terminalDir, '.tmp-orphan-terminal');
  fs.writeFileSync(activeTmp, 'x', 'utf8');
  fs.writeFileSync(terminalTmp, 'x', 'utf8');
  const oldDate = new Date(T0 - 700_000);
  fs.utimesSync(activeTmp, oldDate, oldDate);
  fs.utimesSync(terminalTmp, oldDate, oldDate);

  // Legacy flat-dir acked record in root <inboxDir>
  const legacyAck = {
    inbox_version: 1,
    message_id: 'om_flat_exp',
    chat_id: 'oc_1',
    received_at: T0,
    state: 'acked',
    acked_at: T0,
    state_version: 1,
  };
  const legacyFile = path.join(dir, revFileName('om_flat_exp', 1));
  fs.writeFileSync(legacyFile, JSON.stringify(legacyAck), { mode: 0o600 });

  const res = inbox.gc({ at: T0 + 2_000 });
  assert.equal(fs.existsSync(activeTmp), false);
  assert.equal(fs.existsSync(terminalTmp), false);
  assert.equal(fs.existsSync(legacyFile), false);
  assert.equal(res.removed, 3);
});

test('regression: terminal revision stranded in active/ before promotion is never claimed/previewed and is promoted cleanly by gc()', (t) => {
  const dir = tempDir(t);
  const activeDir = path.join(dir, 'active');
  const terminalDir = path.join(dir, 'terminal');
  const inbox = makeInbox(dir, { retentionMs: 86_400_000, maxRevisionsPerRecord: 2 });

  // Seed a live message and a message whose terminal r4 is stranded in active/ before promotion.
  seedDispatchable(inbox, 'om_stranded', 'oc_crash');
  seedDispatchable(inbox, 'om_live_peer', 'oc_crash');
  const r3 = inbox.recordFor('om_stranded');
  assert.equal(r3.state_version, 3);

  const strandedR4 = {
    ...r3,
    state: 'recalled',
    recalled_at: T0 + 5,
    recall_type: 'message_owner',
    recall_source: 'inbound_event',
    state_version: 4,
  };
  fs.writeFileSync(path.join(activeDir, revFileName('om_stranded', 4)), JSON.stringify(strandedR4), { mode: 0o600 });
  assert.equal(fs.existsSync(path.join(terminalDir, revFileName('om_stranded', 4))), false);

  // Hot-path reads and claimBatch must skip the stranded terminal record.
  assert.deepEqual(
    inbox.snapshot().map((r) => r.message_id),
    ['om_live_peer'],
  );
  const preview = inbox.peekUnacked({ chatId: 'oc_crash' });
  assert.equal(preview.total_batches, 1);
  assert.deepEqual(preview.batches[0].message_ids, ['om_live_peer']);
  const claimed = inbox.claimBatch('oc_crash', { at: T0 + 10 });
  assert.deepEqual(
    claimed.map((r) => r.message_id),
    ['om_live_peer'],
  );

  // Point lookup, status, and listByChat still observe the committed terminal state.
  assert.equal(inbox.recordFor('om_stranded').state, 'recalled');
  assert.equal(inbox.status().recalled, 1);
  assert.equal(inbox.listByChat('oc_crash').find((r) => r.message_id === 'om_stranded')?.state, 'recalled');

  // gc() promotes active/r4 -> terminal/r4 and prunes superseded active/r1..r3.
  const gcRes = inbox.gc({ at: T0 + 20 });
  assert.equal(gcRes.prunedRevisions, 3);
  assert.equal(fs.existsSync(path.join(terminalDir, revFileName('om_stranded', 4))), true);
  assert.equal(fs.existsSync(path.join(activeDir, revFileName('om_stranded', 4))), false);
  assert.deepEqual(revisionNumbers(dir, 'om_stranded'), [4]);
  assert.equal(inbox.recordFor('om_stranded').state, 'recalled');
});
