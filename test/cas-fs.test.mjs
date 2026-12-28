import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_ORPHAN_TMP_MAX_AGE_MS,
  ensurePrivateDir,
  groupRevisionFiles,
  mapBoundedAsync,
  publishCasFile,
  publishCasFileAsync,
  readDirSafe,
  readDirSafeAsync,
  readHardenedText,
  readHardenedTextAsync,
  sweepOrphanTemps,
} from '../src/internal/cas-fs.mjs';
import { sha256Hex } from '../src/internal/utils.mjs';
import { createFeedDedup, FEED_MAX_ENTRY_BYTES } from '../src/feed-dedup.mjs';
import { HITL_MAX_ENTRY_BYTES, HitlRequestStore } from '../src/hitl-store.mjs';
import { createInboundInbox, INBOUND_MAX_RECORD_BYTES } from '../src/inbound-inbox.mjs';
import { createOutboxStore, OUTBOX_MAX_ENTRY_BYTES } from '../src/outbox-store.mjs';

const NOW_ISO = '2026-06-01T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-fs-test-'));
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

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cas-fs-test-'));
}

test('ensurePrivateDir creates nested directories with 0o700 and tolerates chmod failure', () => {
  const root = makeTempDir();
  try {
    const nested = path.join(root, 'a', 'b', 'store.d');
    ensurePrivateDir(nested);
    const stat = fs.statSync(nested);
    assert.equal(stat.isDirectory(), true);
    assert.equal(stat.mode & 0o777, 0o700);

    const calls = [];
    ensurePrivateDir(nested, {
      mkdirSync: /** @type {any} */ (
        (dir, opts) => {
          calls.push(['mkdir', dir, opts]);
        }
      ),
      chmodSync: () => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      },
    });
    assert.deepEqual(calls, [['mkdir', nested, { recursive: true, mode: 0o700 }]]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readDirSafe returns emptyValue on ENOENT and invokes onError on other errors', () => {
  const root = makeTempDir();
  try {
    const missing = path.join(root, 'does-not-exist');
    assert.equal(readDirSafe(missing), null);
    assert.deepEqual(readDirSafe(missing, { emptyValue: [] }), []);

    const regularFile = path.join(root, 'not-a-dir.txt');
    fs.writeFileSync(regularFile, 'hello', 'utf8');
    assert.throws(
      () =>
        readDirSafe(regularFile, {
          onError: (err, dir) => {
            const wrapped = new Error(`wrapped:${dir}`);
            wrapped.cause = err;
            return wrapped;
          },
        }),
      /** @type {(err: any) => any} */ (
        (err) => err.message === `wrapped:${regularFile}` && err.cause?.code === 'ENOTDIR'
      ),
    );

    const injected = readDirSafe('/virtual', {
      readdirSync: /** @type {any} */ (() => ['a.json', 'b.json']),
    });
    assert.deepEqual(injected, ['a.json', 'b.json']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readHardenedText reads multi-chunk UTF-8, returns null on ENOENT, and quarantines symlinks/dirs/oversized', () => {
  const root = makeTempDir();
  try {
    // ENOENT -> not quarantined
    const missing = readHardenedText(path.join(root, 'missing.json'), { maxBytes: 1024 });
    assert.deepEqual(missing, { text: null, quarantined: false });

    // Multi-chunk (> 64 KiB) UTF-8 file
    const largeText = 'a'.repeat(70 * 1024) + '🎉';
    const largeFile = path.join(root, 'large.json');
    fs.writeFileSync(largeFile, largeText, 'utf8');
    const okRead = readHardenedText(largeFile, { maxBytes: 128 * 1024 });
    assert.equal(okRead.quarantined, false);
    assert.equal(okRead.text, largeText);

    // Oversized file -> quarantined
    const overRead = readHardenedText(largeFile, { maxBytes: 64 * 1024 });
    assert.deepEqual(overRead, { text: null, quarantined: true });

    // Symlink -> quarantined (fail-closed)
    const linkPath = path.join(root, 'link.json');
    fs.symlinkSync(largeFile, linkPath);
    const symlinkRead = readHardenedText(linkPath, { maxBytes: 128 * 1024 });
    assert.deepEqual(symlinkRead, { text: null, quarantined: true });

    // Directory (non-regular file) -> quarantined
    const subDir = path.join(root, 'subdir');
    fs.mkdirSync(subDir);
    const dirRead = readHardenedText(subDir, { maxBytes: 128 * 1024 });
    assert.deepEqual(dirRead, { text: null, quarantined: true });

    // Injectable readFileSync callback: happy path, ENOENT, oversized, non-string
    const smallFile = path.join(root, 'small.json');
    fs.writeFileSync(smallFile, '{"ok":true}', 'utf8');
    const injectedOk = readHardenedText(smallFile, {
      maxBytes: 1024,
      readFileSync: () => '{"injected":true}',
    });
    assert.deepEqual(injectedOk, { text: '{"injected":true}', quarantined: false });

    const injectedEnoent = readHardenedText(smallFile, {
      maxBytes: 1024,
      readFileSync: () => {
        throw Object.assign(new Error('vanished'), { code: 'ENOENT' });
      },
    });
    assert.deepEqual(injectedEnoent, { text: null, quarantined: false });

    const injectedOver = readHardenedText(smallFile, {
      maxBytes: 4,
      readFileSync: () => '12345',
    });
    assert.deepEqual(injectedOver, { text: null, quarantined: true });

    const injectedNonString = readHardenedText(smallFile, {
      maxBytes: 1024,
      readFileSync: () => Buffer.from('bytes'),
    });
    assert.deepEqual(injectedNonString, { text: null, quarantined: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('publishCasFile publishes atomically with 0o600, handles EEXIST conflicts, and cleans up temp files', () => {
  const root = makeTempDir();
  try {
    const target = path.join(root, 'r1.json');
    const temp1 = path.join(root, '.tmp-1');
    const res1 = publishCasFile({
      tempPath: temp1,
      targetPath: target,
      text: '{"rev":1}',
      fsync: true,
    });
    assert.deepEqual(res1, { ok: true });
    assert.equal(fs.readFileSync(target, 'utf8'), '{"rev":1}');
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(temp1), false);

    // EEXIST conflict leaves existing target intact and cleans up temp file
    const temp2 = path.join(root, '.tmp-2');
    const res2 = publishCasFile({
      tempPath: temp2,
      targetPath: target,
      text: '{"rev":2}',
      fsync: true,
    });
    assert.deepEqual(res2, { ok: false, conflict: true });
    assert.equal(fs.readFileSync(target, 'utf8'), '{"rev":1}');
    assert.equal(fs.existsSync(temp2), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('publishCasFile cleans up temp file on write, fsync, and link failures and respects injectable callbacks', () => {
  const root = makeTempDir();
  try {
    // Write failure cleans up temp file and calls onWriteError
    const tempWriteFail = path.join(root, '.tmp-write-fail');
    const targetWriteFail = path.join(root, 'write-fail.json');
    let unlinkCalls = 0;
    assert.throws(
      () =>
        publishCasFile({
          tempPath: tempWriteFail,
          targetPath: targetWriteFail,
          text: 'payload',
          writeFileSync: () => {
            throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
          },
          unlinkSync: (p) => {
            unlinkCalls += 1;
            fs.unlinkSync(p);
          },
          onWriteError: (err) => Object.assign(new Error('write-wrapped'), { cause: err }),
        }),
      /** @type {(err: any) => any} */ ((err) => err.message === 'write-wrapped' && err.cause?.code === 'ENOSPC'),
    );
    assert.equal(unlinkCalls, 1);
    assert.equal(fs.existsSync(tempWriteFail), false);
    assert.equal(fs.existsSync(targetWriteFail), false);

    // fsync failure is not swallowed and cleans up temp file
    const tempFsyncFail = path.join(root, '.tmp-fsync-fail');
    const targetFsyncFail = path.join(root, 'fsync-fail.json');
    assert.throws(
      () =>
        publishCasFile({
          tempPath: tempFsyncFail,
          targetPath: targetFsyncFail,
          text: 'payload',
          fsync: true,
          fsyncSync: () => {
            throw Object.assign(new Error('EIO'), { code: 'EIO' });
          },
          onError: (err) => Object.assign(new Error('fsync-wrapped'), { cause: err }),
        }),
      /** @type {(err: any) => any} */ ((err) => err.message === 'fsync-wrapped' && err.cause?.code === 'EIO'),
    );
    assert.equal(fs.existsSync(tempFsyncFail), false);

    // Non-EEXIST link failure cleans up temp file and calls onLinkError
    const tempLinkFail = path.join(root, '.tmp-link-fail');
    const targetLinkFail = path.join(root, 'link-fail.json');
    assert.throws(
      () =>
        publishCasFile({
          tempPath: tempLinkFail,
          targetPath: targetLinkFail,
          text: 'payload',
          linkSync: () => {
            throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          },
          onLinkError: (err) => Object.assign(new Error('link-wrapped'), { cause: err }),
        }),
      /** @type {(err: any) => any} */ ((err) => err.message === 'link-wrapped' && err.cause?.code === 'EACCES'),
    );
    assert.equal(fs.existsSync(tempLinkFail), false);

    // fsync: false skips fsyncSync and stampMs applies utimesSync
    let fsyncCalled = false;
    const stampMs = Date.UTC(2025, 0, 15, 12, 0, 0);
    const tempStamp = path.join(root, '.tmp-stamp');
    const targetStamp = path.join(root, 'stamp.json');
    const stampRes = publishCasFile({
      tempPath: tempStamp,
      targetPath: targetStamp,
      text: '{"stamped":true}',
      fsync: false,
      stampMs,
      fsyncSync: () => {
        fsyncCalled = true;
      },
    });
    assert.deepEqual(stampRes, { ok: true });
    assert.equal(fsyncCalled, false);
    assert.equal(fs.existsSync(tempStamp), false);
    assert.equal(Math.trunc(fs.statSync(targetStamp).mtimeMs / 1000), Math.trunc(stampMs / 1000));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('publishCasFile distinguishes write-phase EEXIST from link-phase CAS conflict when onWriteError is provided', (t) => {
  const dir = makeTmpDir(t);
  const existingTemp = path.join(dir, '.tmp-collision');
  const target = path.join(dir, 'target.json');
  fs.writeFileSync(existingTemp, 'already-exists', 'utf8');

  assert.throws(
    () =>
      publishCasFile({
        tempPath: existingTemp,
        targetPath: target,
        payload: { v: 1 },
        onWriteError: (err, { phase, tempPath }) =>
          Object.assign(new Error(`write-eexist:${phase}:${tempPath}`), { cause: err }),
      }),
    /** @type {(err: any) => any} */ (
      (err) => err.message === `write-eexist:write:${existingTemp}` && err.cause?.code === 'EEXIST'
    ),
  );
  assert.equal(fs.existsSync(existingTemp), true, 'pre-existing temp must not be unlinked');
  assert.equal(fs.existsSync(target), false);
});

test('publishCasFile enforces fsyncSync before linkSync when auto-allocating tempPath', (t) => {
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
    const first = publishCasFile({ dir, ensureDir: true, targetPath: target, payload: { v: 1 } });
    assert.deepEqual(first, { ok: true });
    assert.deepEqual(order, ['fsync', 'link']);
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);

    const second = publishCasFile({ dir, ensureDir: true, targetPath: target, payload: { v: 2 } });
    assert.deepEqual(second, { ok: false, conflict: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { v: 1 });
    assert.equal(
      fs.readdirSync(dir).some((n) => n.startsWith('.tmp-')),
      false,
    );
  } finally {
    fs.fsyncSync = origFsync;
    fs.linkSync = origLink;
  }
});

test('groupRevisionFiles sorts ascending/descending and sweepOrphanTemps respects PID liveness', (t) => {
  const names = ['r-aaa.r000003.json', 'r-aaa.r000001.json', 'r-bbb.r000002.json', '.tmp-ignore'];
  const asc = groupRevisionFiles(names, /^r-([a-z]+)\.r(\d{6})\.json$/);
  assert.deepEqual(
    asc.get('aaa').map((x) => x.revision),
    [1, 3],
  );
  const desc = groupRevisionFiles(names, /^r-([a-z]+)\.r(\d{6})\.json$/, { sortOrder: 'desc' });
  assert.deepEqual(
    desc.get('aaa').map((x) => x.revision),
    [3, 1],
  );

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
    fs.writeFileSync(path.join(storeDir, `f-${bigKey}-r000001.json`), 'b'.repeat(FEED_MAX_ENTRY_BYTES + 128), 'utf8');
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
    assert.throws(
      () => inbox.recordFor(msgId),
      /** @type {(err: any) => any} */ ((err) => err?.code === 'INBOX_CORRUPT'),
    );
    assert.equal(inbox.status().corrupt, 1);

    const bigMsgId = 'om_oversized_msg';
    const bigHash = sha256Hex(JSON.stringify([bigMsgId]));
    fs.writeFileSync(path.join(dir, `i-${bigHash}.r000001.json`), 'c'.repeat(INBOUND_MAX_RECORD_BYTES + 128), 'utf8');
    assert.throws(
      () => inbox.recordFor(bigMsgId),
      /** @type {(err: any) => any} */ ((err) => err?.code === 'INBOX_CORRUPT'),
    );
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
    fs.writeFileSync(path.join(storeDir, `r-${bigHash}.r000001.json`), 'd'.repeat(HITL_MAX_ENTRY_BYTES + 128), 'utf8');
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
    return countReaddirSync(() => feed.decide({ chatId: 'oc_perf', dedupKey: 'key-probe', at: NOW_ISO }));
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
  assert.equal(at10.calls, 1, `expected 1 readdirSync call on non-compacting probe, got ${at10.calls}`);
  assert.equal(at100.calls, 1, `expected 1 readdirSync call on non-compacting probe, got ${at100.calls}`);
});

test('readDirSafeAsync returns emptyValue on ENOENT and invokes onError on other errors', async (t) => {
  const root = makeTmpDir(t);
  const missing = path.join(root, 'does-not-exist');
  assert.equal(await readDirSafeAsync(missing), null);
  assert.deepEqual(await readDirSafeAsync(missing, { emptyValue: [] }), []);

  const regularFile = path.join(root, 'not-a-dir.txt');
  fs.writeFileSync(regularFile, 'hello', 'utf8');
  await assert.rejects(
    () =>
      readDirSafeAsync(regularFile, {
        onError: (err, dir) => {
          const wrapped = new Error(`wrapped:${dir}`);
          wrapped.cause = err;
          return wrapped;
        },
      }),
    /** @type {(err: any) => any} */ (
      (err) => err.message === `wrapped:${regularFile}` && err.cause?.code === 'ENOTDIR'
    ),
  );

  const injected = await readDirSafeAsync('/virtual', {
    readdir: /** @type {any} */ (async () => ['a.json', 'b.json']),
  });
  assert.deepEqual(injected, ['a.json', 'b.json']);
});

test('readHardenedTextAsync reads multi-chunk UTF-8, returns null on ENOENT, and quarantines symlinks/dirs/oversized', async (t) => {
  const root = makeTmpDir(t);

  assert.deepEqual(await readHardenedTextAsync(path.join(root, 'missing.json'), { maxBytes: 1024 }), {
    text: null,
    quarantined: false,
  });

  const largeText = `${'a'.repeat(70 * 1024)}🎉`;
  const largeFile = path.join(root, 'large.json');
  fs.writeFileSync(largeFile, largeText, 'utf8');
  const okRead = await readHardenedTextAsync(largeFile, { maxBytes: 128 * 1024 });
  assert.equal(okRead.quarantined, false);
  assert.equal(okRead.text, largeText);

  assert.deepEqual(await readHardenedTextAsync(largeFile, { maxBytes: 64 * 1024 }), {
    text: null,
    quarantined: true,
  });

  const linkPath = path.join(root, 'link.json');
  fs.symlinkSync(largeFile, linkPath);
  assert.deepEqual(await readHardenedTextAsync(linkPath, { maxBytes: 128 * 1024 }), {
    text: null,
    quarantined: true,
  });

  const subDir = path.join(root, 'subdir');
  fs.mkdirSync(subDir);
  assert.deepEqual(await readHardenedTextAsync(subDir, { maxBytes: 128 * 1024 }), {
    text: null,
    quarantined: true,
  });

  const smallFile = path.join(root, 'small.json');
  fs.writeFileSync(smallFile, '{"ok":true}', 'utf8');
  assert.deepEqual(
    await readHardenedTextAsync(smallFile, {
      maxBytes: 1024,
      readFile: async () => '{"injected":true}',
    }),
    { text: '{"injected":true}', quarantined: false },
  );
  assert.deepEqual(
    await readHardenedTextAsync(smallFile, {
      maxBytes: 1024,
      readFile: async () => {
        throw Object.assign(new Error('vanished'), { code: 'ENOENT' });
      },
    }),
    { text: null, quarantined: false },
  );
  assert.deepEqual(
    await readHardenedTextAsync(smallFile, {
      maxBytes: 4,
      readFile: async () => '12345',
    }),
    { text: null, quarantined: true },
  );
  assert.deepEqual(
    await readHardenedTextAsync(smallFile, {
      maxBytes: 1024,
      readFile: async () => Buffer.from('bytes'),
    }),
    { text: null, quarantined: true },
  );
});

test('mapBoundedAsync bounds concurrency and yields between batches', async () => {
  const items = Array.from({ length: 20 }, (_, i) => i);
  let inFlight = 0;
  let maxInFlight = 0;
  let immediateRan = false;
  const results = await mapBoundedAsync(
    items,
    async (value) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (value === 0) {
        setImmediate(() => {
          immediateRan = true;
        });
      }
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      return value * 2;
    },
    { concurrency: 4 },
  );
  assert.deepEqual(
    results,
    items.map((x) => x * 2),
  );
  assert.ok(maxInFlight <= 4, `expected maxInFlight <= 4, got ${maxInFlight}`);
  assert.equal(immediateRan, true);
});

test('publishCasFileAsync publishes atomically with 0o600, runs fh.sync before link, handles EEXIST, and cleans up temps', async (t) => {
  const root = makeTmpDir(t);
  const target = path.join(root, 'r1.json');
  const temp1 = path.join(root, '.tmp-async-1');
  const order = [];
  const origOpen = fs.promises.open;
  const origLink = fs.promises.link;

  const res1 = await publishCasFileAsync({
    tempPath: temp1,
    targetPath: target,
    text: '{"rev":1}',
    fsync: true,
    open: /** @type {any} */ (
      async (p, flags, mode) => {
        const fh = await origOpen(p, flags, mode);
        const origSync = fh.sync.bind(fh);
        fh.sync = async () => {
          order.push('sync');
          return origSync();
        };
        return fh;
      }
    ),
    link: /** @type {any} */ (
      async (src, dst) => {
        order.push('link');
        return origLink(src, dst);
      }
    ),
  });
  assert.deepEqual(res1, { ok: true });
  assert.deepEqual(order, ['sync', 'link']);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"rev":1}');
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(temp1), false);

  // EEXIST conflict leaves existing target intact and cleans up temp file
  const temp2 = path.join(root, '.tmp-async-2');
  const res2 = await publishCasFileAsync({
    tempPath: temp2,
    targetPath: target,
    text: '{"rev":2}',
    fsync: true,
  });
  assert.deepEqual(res2, { ok: false, conflict: true });
  assert.equal(fs.readFileSync(target, 'utf8'), '{"rev":1}');
  assert.equal(fs.existsSync(temp2), false);
});

test('publishCasFileAsync cleans up temp on write/sync/link errors, respects onWriteError, and supports fsync:false + stampMs', async (t) => {
  const root = makeTmpDir(t);
  const origOpen = fs.promises.open;

  // Write failure cleans up temp file and calls onWriteError
  const tempWriteFail = path.join(root, '.tmp-async-write-fail');
  let unlinkCalls = 0;
  await assert.rejects(
    () =>
      publishCasFileAsync({
        tempPath: tempWriteFail,
        targetPath: path.join(root, 'write-fail.json'),
        text: 'payload',
        open: /** @type {any} */ (
          async (p, flags, mode) => {
            const fh = await origOpen(p, flags, mode);
            fh.writeFile = async () => {
              throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
            };
            return fh;
          }
        ),
        unlink: async (p) => {
          unlinkCalls += 1;
          await fs.promises.unlink(p);
        },
        onWriteError: (err) => Object.assign(new Error('write-wrapped'), { cause: err }),
      }),
    /** @type {(err: any) => any} */ ((err) => err.message === 'write-wrapped' && err.cause?.code === 'ENOSPC'),
  );
  assert.equal(unlinkCalls, 1);
  assert.equal(fs.existsSync(tempWriteFail), false);

  // Sync failure is not swallowed and cleans up temp file
  const tempSyncFail = path.join(root, '.tmp-async-sync-fail');
  await assert.rejects(
    () =>
      publishCasFileAsync({
        tempPath: tempSyncFail,
        targetPath: path.join(root, 'sync-fail.json'),
        text: 'payload',
        fsync: true,
        open: /** @type {any} */ (
          async (p, flags, mode) => {
            const fh = await origOpen(p, flags, mode);
            fh.sync = async () => {
              throw Object.assign(new Error('EIO'), { code: 'EIO' });
            };
            return fh;
          }
        ),
        onError: (err) => Object.assign(new Error('sync-wrapped'), { cause: err }),
      }),
    /** @type {(err: any) => any} */ ((err) => err.message === 'sync-wrapped' && err.cause?.code === 'EIO'),
  );
  assert.equal(fs.existsSync(tempSyncFail), false);

  // Non-EEXIST link failure cleans up temp file and calls onLinkError
  const tempLinkFail = path.join(root, '.tmp-async-link-fail');
  await assert.rejects(
    () =>
      publishCasFileAsync({
        tempPath: tempLinkFail,
        targetPath: path.join(root, 'link-fail.json'),
        text: 'payload',
        link: async () => {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        },
        onLinkError: (err) => Object.assign(new Error('link-wrapped'), { cause: err }),
      }),
    /** @type {(err: any) => any} */ ((err) => err.message === 'link-wrapped' && err.cause?.code === 'EACCES'),
  );
  assert.equal(fs.existsSync(tempLinkFail), false);

  // Write-phase EEXIST with onWriteError does not unlink pre-existing temp
  const existingTemp = path.join(root, '.tmp-async-collision');
  fs.writeFileSync(existingTemp, 'already-exists', 'utf8');
  await assert.rejects(
    () =>
      publishCasFileAsync({
        tempPath: existingTemp,
        targetPath: path.join(root, 'collision-target.json'),
        payload: { v: 1 },
        onWriteError: (err, { phase, tempPath }) =>
          Object.assign(new Error(`write-eexist:${phase}:${tempPath}`), { cause: err }),
      }),
    /** @type {(err: any) => any} */ (
      (err) => err.message === `write-eexist:write:${existingTemp}` && err.cause?.code === 'EEXIST'
    ),
  );
  assert.equal(fs.existsSync(existingTemp), true);

  // fsync: false skips fh.sync and stampMs applies utimes
  let syncCalled = false;
  const stampMs = Date.UTC(2025, 0, 15, 12, 0, 0);
  const targetStamp = path.join(root, 'async-stamp.json');
  const stampRes = await publishCasFileAsync({
    dir: root,
    ensureDir: true,
    targetPath: targetStamp,
    text: '{"stamped":true}',
    fsync: false,
    stampMs,
    open: /** @type {any} */ (
      async (p, flags, mode) => {
        const fh = await origOpen(p, flags, mode);
        fh.sync = async () => {
          syncCalled = true;
        };
        return fh;
      }
    ),
  });
  assert.deepEqual(stampRes, { ok: true });
  assert.equal(syncCalled, false);
  assert.equal(Math.trunc(fs.statSync(targetStamp).mtimeMs / 1000), Math.trunc(stampMs / 1000));
});
