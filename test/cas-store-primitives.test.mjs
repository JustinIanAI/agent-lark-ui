import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DEFAULT_ORPHAN_TMP_MAX_AGE_MS,
  groupRevisionFiles,
  publishCasFile,
  readHardenedText,
  sha256Hex,
  sweepOrphanTemps,
} from '../src/cas-store-primitives.mjs';
import { createFeedDedup, FEED_MAX_ENTRY_BYTES } from '../src/feed-dedup.mjs';
import { HITL_MAX_ENTRY_BYTES, HitlRequestStore } from '../src/hitl-store.mjs';
import { createInboundInbox, INBOUND_MAX_RECORD_BYTES } from '../src/inbound-inbox.mjs';
import { createOutboxStore, OUTBOX_MAX_ENTRY_BYTES } from '../src/outbox-store.mjs';

const NOW_ISO = '2026-06-01T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-cas-prim-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function countReaddirSync(fn) {
  const original = fs.readdirSync;
  let calls = 0;
  fs.readdirSync = (...args) => {
    calls += 1;
    return original.apply(fs, args);
  };
  try {
    const result = fn();
    return { calls, result };
  } finally {
    fs.readdirSync = original;
  }
}

test('cas-store-primitives: readHardenedText rejects symlinks, directories, oversized files, and reports enoent', (t) => {
  const dir = makeTmpDir(t);
  const externalSecret = path.join(makeTmpDir(t), 'secret.json');
  fs.writeFileSync(externalSecret, JSON.stringify({ secret: 'TOP_SECRET_LEAK' }), 'utf8');

  const regular = path.join(dir, 'ok.json');
  fs.writeFileSync(regular, '{"ok":true}', 'utf8');
  const okRes = readHardenedText(regular, { maxBytes: 1024 });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.kind, 'ok');
  assert.equal(okRes.text, '{"ok":true}');

  const missingRes = readHardenedText(path.join(dir, 'missing.json'), { maxBytes: 1024 });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.kind, 'enoent');
  assert.equal(missingRes.quarantined, false);

  const sym = path.join(dir, 'link.json');
  fs.symlinkSync(externalSecret, sym, 'file');
  const symRes = readHardenedText(sym, { maxBytes: 1024 });
  assert.equal(symRes.ok, false);
  assert.equal(symRes.kind, 'quarantined');
  assert.equal(symRes.text, null);

  const subDir = path.join(dir, 'subdir');
  fs.mkdirSync(subDir);
  const dirRes = readHardenedText(subDir, { maxBytes: 1024 });
  assert.equal(dirRes.ok, false);
  assert.equal(dirRes.kind, 'quarantined');

  const big = path.join(dir, 'big.json');
  fs.writeFileSync(big, 'x'.repeat(2048), 'utf8');
  const bigRes = readHardenedText(big, { maxBytes: 1024 });
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.kind, 'quarantined');
});

test('cas-store-primitives: publishCasFile enforces wx, 0600, fsyncSync before linkSync, and EEXIST conflict', (t) => {
  const dir = makeTmpDir(t);
  const target = path.join(dir, 'item-r000001.json');
  const order = [];
  const origFsync = fs.fsyncSync;
  const origLink = fs.linkSync;
  fs.fsyncSync = (...args) => {
    order.push('fsync');
    return origFsync.apply(fs, args);
  };
  fs.linkSync = (...args) => {
    order.push('link');
    return origLink.apply(fs, args);
  };
  try {
    const first = publishCasFile(dir, target, { v: 1 });
    assert.deepEqual(first, { ok: true, conflict: false });
    assert.deepEqual(order, ['fsync', 'link']);
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);

    const second = publishCasFile(dir, target, { v: 2 });
    assert.deepEqual(second, { ok: false, conflict: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { v: 1 });
    assert.equal(fs.readdirSync(dir).some((n) => n.startsWith('.tmp-')), false);
  } finally {
    fs.fsyncSync = origFsync;
    fs.linkSync = origLink;
  }
});

test('cas-store-primitives: groupRevisionFiles sorts ascending/descending and sweepOrphanTemps respects PID liveness', (t) => {
  const names = [
    'r-aaa.r000003.json',
    'r-aaa.r000001.json',
    'r-bbb.r000002.json',
    '.tmp-ignore',
  ];
  const asc = groupRevisionFiles(names, /^r-([a-z]+)\.r(\d{6})\.json$/);
  assert.deepEqual(asc.get('aaa').map((x) => x.revision), [1, 3]);
  const desc = groupRevisionFiles(names, /^r-([a-z]+)\.r(\d{6})\.json$/, { sortOrder: 'desc' });
  assert.deepEqual(desc.get('aaa').map((x) => x.revision), [3, 1]);

  const dir = makeTmpDir(t);
  const liveOwnerTmp = path.join(dir, `.tmp-${process.pid}-live`);
  const deadOwnerTmp = path.join(dir, '.tmp-999999-dead');
  fs.writeFileSync(liveOwnerTmp, 'x', 'utf8');
  fs.writeFileSync(deadOwnerTmp, 'x', 'utf8');
  // Skew logical clock +1 hour forward while real wall-clock mtime is fresh:
  // live owner temp must be preserved; dead owner temp must be swept.
  const skewedNow = Date.now() + 3_600_000;
  const removed = sweepOrphanTemps(dir, fs.readdirSync(dir), {
    nowMs: skewedNow,
    realNowMs: Date.now(),
    maxAgeMs: DEFAULT_ORPHAN_TMP_MAX_AGE_MS,
    checkOwnerAlive: true,
  });
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(liveOwnerTmp), true, 'live-PID temp must not be swept on logical clock skew');
  assert.equal(fs.existsSync(deadOwnerTmp), false, 'dead-PID stale temp must be swept');
});

test('security: all four stores reject symlinked and oversized revision files fail-closed', (t) => {
  const extDir = makeTmpDir(t);
  const secretToken = 'EXTERNAL_SYMLINK_SECRET_DO_NOT_LEAK';

  // 1. outbox-store
  {
    const dir = makeTmpDir(t);
    const file = path.join(dir, 'outbox.json');
    const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
    const storeDir = `${file}.d`;
    fs.mkdirSync(storeDir, { recursive: true });
    const hash = sha256Hex('symlink-outbox');
    const ext = path.join(extDir, 'outbox-secret.json');
    fs.writeFileSync(
      ext,
      JSON.stringify({
        store_version: 1,
        revision: 1,
        outbox_id: `o-${hash}`,
        kind: 'webhook',
        state: 'pending',
        payload: { secret: secretToken },
        updated_at: NOW_ISO,
      }),
      'utf8',
    );
    fs.symlinkSync(ext, path.join(storeDir, `o-${hash}-r000001.json`), 'file');
    assert.equal(store.status().corrupt, 1);
    assert.equal(store.list().length, 0);

    const bigHash = sha256Hex('oversized-outbox');
    fs.writeFileSync(
      path.join(storeDir, `o-${bigHash}-r000001.json`),
      'a'.repeat(OUTBOX_MAX_ENTRY_BYTES + 128),
      'utf8',
    );
    assert.equal(store.status().corrupt, 2);
  }

  // 2. feed-dedup
  {
    const dir = makeTmpDir(t);
    const file = path.join(dir, 'feed.json');
    const feed = createFeedDedup({ filePath: file, now: () => NOW_ISO });
    const storeDir = `${file}.d`;
    fs.mkdirSync(storeDir, { recursive: true });
    const key = sha256Hex(JSON.stringify(['oc_chat', 'sym-key']));
    const ext = path.join(extDir, 'feed-secret.json');
    fs.writeFileSync(
      ext,
      JSON.stringify({
        store_version: 1,
        revision: 1,
        canonical_key: key,
        chat_id: 'oc_chat',
        window: [{ at: NOW_ISO, subject_id: secretToken }],
      }),
      'utf8',
    );
    fs.symlinkSync(ext, path.join(storeDir, `f-${key}-r000001.json`), 'file');
    assert.deepEqual(feed.readRevisions(key), []);

    const bigKey = sha256Hex(JSON.stringify(['oc_chat', 'big-key']));
    fs.writeFileSync(
      path.join(storeDir, `f-${bigKey}-r000001.json`),
      'b'.repeat(FEED_MAX_ENTRY_BYTES + 128),
      'utf8',
    );
    assert.deepEqual(feed.readRevisions(bigKey), []);
  }

  // 3. inbound-inbox
  {
    const dir = makeTmpDir(t);
    const inbox = createInboundInbox({ dir, now: () => NOW_MS, scrubber: (s) => s });
    const msgId = 'om_symlink_msg';
    const hash = sha256Hex(JSON.stringify([msgId]));
    const ext = path.join(extDir, 'inbox-secret.json');
    fs.writeFileSync(
      ext,
      JSON.stringify({
        inbox_version: 1,
        message_id: msgId,
        chat_id: 'oc_1',
        state: 'received',
        state_version: 1,
        text: secretToken,
      }),
      'utf8',
    );
    fs.symlinkSync(ext, path.join(dir, `i-${hash}.r000001.json`), 'file');
    assert.throws(() => inbox.recordFor(msgId), (err) => err?.code === 'INBOX_CORRUPT');
    assert.equal(inbox.status().corrupt, 1);

    const bigMsgId = 'om_oversized_msg';
    const bigHash = sha256Hex(JSON.stringify([bigMsgId]));
    fs.writeFileSync(
      path.join(dir, `i-${bigHash}.r000001.json`),
      'c'.repeat(INBOUND_MAX_RECORD_BYTES + 128),
      'utf8',
    );
    assert.throws(() => inbox.recordFor(bigMsgId), (err) => err?.code === 'INBOX_CORRUPT');
    assert.equal(inbox.status().corrupt, 2);
  }

  // 4. hitl-store
  {
    const dir = makeTmpDir(t);
    const file = path.join(dir, 'hitl.json');
    const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
    const storeDir = `${file}.d`;
    fs.mkdirSync(storeDir, { recursive: true });
    const reqId = 'req_symlink_1';
    const hash = sha256Hex(reqId);
    const ext = path.join(extDir, 'hitl-secret.json');
    fs.writeFileSync(
      ext,
      JSON.stringify({
        store_version: 2,
        revision: 1,
        write_id: 'w-1',
        record: { request_id: reqId, status: 'pending', title: secretToken },
      }),
      'utf8',
    );
    const symPath = path.join(storeDir, `r-${hash}.r000001.json`);
    fs.symlinkSync(ext, symPath, 'file');
    assert.throws(() => store.get(reqId), /corrupt/i);
    assert.throws(() => store.list(), /corrupt/i);
    fs.unlinkSync(symPath);

    const bigReqId = 'req_oversized_1';
    const bigHash = sha256Hex(bigReqId);
    fs.writeFileSync(
      path.join(storeDir, `r-${bigHash}.r000001.json`),
      'd'.repeat(HITL_MAX_ENTRY_BYTES + 128),
      'utf8',
    );
    assert.throws(() => store.get(bigReqId), /corrupt/i);
  }
});

test('durability: hitl-store calls fs.fsyncSync before fs.linkSync on revision publish', (t) => {
  const dir = makeTmpDir(t);
  const file = path.join(dir, 'hitl.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  const events = [];
  const origFsync = fs.fsyncSync;
  const origLink = fs.linkSync;
  fs.fsyncSync = (...args) => {
    events.push('fsync');
    return origFsync.apply(fs, args);
  };
  fs.linkSync = (...args) => {
    events.push('link');
    return origLink.apply(fs, args);
  };
  try {
    store.register(
      {
        request_id: 'req_fsync_check',
        title: 'Check fsync',
        prompt: 'Verify fsync before link',
        options: [{ id: 'ok', label: 'OK' }],
      },
      { message_id: 'om_1', chat_id: 'oc_1' },
    );
  } finally {
    fs.fsyncSync = origFsync;
    fs.linkSync = origLink;
  }
  assert.ok(events.length >= 2);
  assert.equal(events[0], 'fsync');
  assert.equal(events[1], 'link');
});

test('orphan cleanup: feed-dedup sweeps stale .tmp-* and .chat-tmp-* files while keeping fresh ones', (t) => {
  const dir = makeTmpDir(t);
  const file = path.join(dir, 'feed.json');
  const feed = createFeedDedup({ filePath: file, now: () => NOW_ISO });
  feed.decide({ chatId: 'oc_1', dedupKey: 'k1', at: NOW_ISO });

  const storeDir = `${file}.d`;
  const staleTmp = path.join(storeDir, '.tmp-999999-stale');
  const staleChatTmp = path.join(storeDir, '.chat-tmp-999999-stale');
  const freshTmp = path.join(storeDir, '.tmp-999999-fresh');
  fs.writeFileSync(staleTmp, '{}', 'utf8');
  fs.writeFileSync(staleChatTmp, '{}', 'utf8');
  fs.writeFileSync(freshTmp, '{}', 'utf8');
  const staleDate = new Date(NOW_MS - 15 * 60_000);
  const freshDate = new Date(NOW_MS - 30_000);
  fs.utimesSync(staleTmp, staleDate, staleDate);
  fs.utimesSync(staleChatTmp, staleDate, staleDate);
  fs.utimesSync(freshTmp, freshDate, freshDate);

  feed.compact();
  assert.equal(fs.existsSync(staleTmp), false, 'stale .tmp-* must be swept');
  assert.equal(fs.existsSync(staleChatTmp), false, 'stale .chat-tmp-* must be swept');
  assert.equal(fs.existsSync(freshTmp), true, 'fresh .tmp-* must be preserved');
});

test('complexity: outbox-store status() and list() execute exactly 1 readdirSync call at N=100', (t) => {
  const dir = makeTmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  for (let i = 0; i < 100; i += 1) {
    store.enqueueUnique('webhook', { request_id: `req-${i}`, execution_id: null });
  }

  const statusRun = countReaddirSync(() => store.status());
  assert.equal(statusRun.result.pending, 100);
  assert.equal(statusRun.calls, 1, `status() must run 1 readdirSync, got ${statusRun.calls}`);

  const listRun = countReaddirSync(() => store.list({ limit: 200 }));
  assert.equal(listRun.result.length, 100);
  assert.equal(listRun.calls, 1, `list() must run 1 readdirSync, got ${listRun.calls}`);
});

test('complexity: feed-dedup decide() executes constant readdirSync calls independent of N', (t) => {
  const runAtN = (n) => {
    const dir = makeTmpDir(t);
    const file = path.join(dir, `feed-${n}.json`);
    const feed = createFeedDedup({
      filePath: file,
      now: () => NOW_ISO,
      cooldownMs: 30_000,
      burstWindowMs: 300_000,
      burstCapPerWindow: n + 50,
    });
    for (let i = 0; i < n; i += 1) {
      feed.decide({ chatId: 'oc_perf', dedupKey: `key-${i}`, at: NOW_ISO });
    }
    return countReaddirSync(() =>
      feed.decide({ chatId: 'oc_perf', dedupKey: 'key-probe', at: NOW_ISO }),
    );
  };

  const at10 = runAtN(10);
  const at100 = runAtN(100);
  assert.equal(at10.result.action, 'send');
  assert.equal(at100.result.action, 'send');
  assert.equal(
    at100.calls,
    at10.calls,
    `decide() readdirSync calls must be constant across N (N=10: ${at10.calls}, N=100: ${at100.calls})`,
  );
  assert.ok(at100.calls <= 5, `expected constant <= 5 readdirSync calls, got ${at100.calls}`);
});
