import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ensurePrivateDir,
  publishCasFile,
  readDirSafe,
  readHardenedText,
} from '../src/internal/cas-fs.mjs';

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
      mkdirSync: (dir, opts) => calls.push(['mkdir', dir, opts]),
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
      (err) => err.message === `wrapped:${regularFile}` && err.cause?.code === 'ENOTDIR',
    );

    const injected = readDirSafe('/virtual', {
      readdirSync: () => ['a.json', 'b.json'],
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
      (err) => err.message === 'write-wrapped' && err.cause?.code === 'ENOSPC',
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
      (err) => err.message === 'fsync-wrapped' && err.cause?.code === 'EIO',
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
      (err) => err.message === 'link-wrapped' && err.cause?.code === 'EACCES',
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
