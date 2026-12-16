import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  HitlRequestStore,
  HitlStoreError,
  normalizeDecisionRequest,
} from '../src/index.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-s3r5-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function approval(overrides = {}) {
  return {
    request_id: 'req_r5',
    source_bot: 'router',
    kind: 'approval',
    title: 'Round 5 regression',
    summary: 'Review this decision.',
    ...overrides,
  };
}

function normalized(overrides = {}) {
  return normalizeDecisionRequest(approval(overrides));
}

// ---------------------------------------------------------------------------
// P1-1: normal release never silently abandons the main lock
// ---------------------------------------------------------------------------

test('P1-1 normal release falls back to verified inode+token unlink when .reclaim stays occupied', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const lockPath = `${file}.lock`;
  const reclaimPath = `${lockPath}.reclaim`;
  const store = new HitlRequestStore({ filePath: file });
  let createdExternalReclaim = false;
  const originalOpen = fs.openSync;
  fs.openSync = (target, flags, mode) => {
    const resolved = path.resolve(String(target));
    if (resolved === reclaimPath && flags === 'wx' && !createdExternalReclaim) {
      createdExternalReclaim = true;
      // Another live process holds a fresh .reclaim for the whole release.
      fs.writeFileSync(
        reclaimPath,
        JSON.stringify({
          pid: process.pid,
          token: 'external-reclaim-owner',
          acquired_at: new Date().toISOString(),
        }),
        'utf8',
      );
    }
    return originalOpen(target, flags, mode);
  };
  let registered;
  try {
    registered = store.register(normalized(), {
      message_id: 'om_r5',
      chat_id: 'oc_chat_r5',
    });
  } finally {
    fs.openSync = originalOpen;
  }
  assert.equal(createdExternalReclaim, true);
  assert.equal(registered.ok, true);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(reclaimPath), true);
  assert.equal(
    JSON.parse(fs.readFileSync(reclaimPath, 'utf8')).token,
    'external-reclaim-owner',
  );
});

test('P1-1 release clears a stale .reclaim owned by a confirmed dead pid', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const lockPath = `${file}.lock`;
  const reclaimPath = `${lockPath}.reclaim`;
  const store = new HitlRequestStore({ filePath: file });
  const originalRename = fs.renameSync;
  let injected = false;
  fs.renameSync = (...args) => {
    if (args[1] === file && !injected) {
      injected = true;
      fs.writeFileSync(
        reclaimPath,
        JSON.stringify({
          pid: 999999,
          token: 'dead-reclaim-token',
          acquired_at: '2020-01-01T00:00:00.000Z',
        }),
        'utf8',
      );
      const old = new Date('2020-01-01T00:00:00.000Z');
      fs.utimesSync(reclaimPath, old, old);
    }
    return originalRename(...args);
  };
  let registered;
  try {
    registered = store.register(normalized(), {
      message_id: 'om_r5',
      chat_id: 'oc_chat_r5',
    });
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(injected, true);
  assert.equal(registered.ok, true);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(reclaimPath), false);
});

// ---------------------------------------------------------------------------
// P1-2: stale reclaim requires a valid positive integer pid confirmed ESRCH
// ---------------------------------------------------------------------------

const INVALID_PID_LOCKS = [
  ['missing pid', JSON.stringify({ token: 'no-pid', acquired_at: '2020-01-01T00:00:00.000Z' })],
  ['string pid', JSON.stringify({ pid: '999999', token: 'string-pid', acquired_at: '2020-01-01T00:00:00.000Z' })],
  ['zero pid', JSON.stringify({ pid: 0, token: 'zero-pid', acquired_at: '2020-01-01T00:00:00.000Z' })],
  ['negative pid', JSON.stringify({ pid: -1, token: 'negative-pid', acquired_at: '2020-01-01T00:00:00.000Z' })],
  ['float pid', JSON.stringify({ pid: 1.5, token: 'float-pid', acquired_at: '2020-01-01T00:00:00.000Z' })],
  ['empty file', ''],
  ['partial write', '{"pid":'],
];

test('P1-2 stale reclaim never treats missing, invalid or unparseable pid as dead', (t) => {
  const dir = tmpDir(t);
  for (const [index, [label, content]] of INVALID_PID_LOCKS.entries()) {
    const file = path.join(dir, `case-${index}.json`);
    const lockPath = `${file}.lock`;
    fs.writeFileSync(lockPath, content, 'utf8');
    const old = new Date('2020-01-01T00:00:00.000Z');
    fs.utimesSync(lockPath, old, old);

    const store = new HitlRequestStore({ filePath: file });
    const originalOpen = fs.openSync;
    let mainAttempts = 0;
    fs.openSync = (target, flags, mode) => {
      const resolved = path.resolve(String(target));
      if (resolved === lockPath && flags === 'wx') {
        mainAttempts += 1;
        if (mainAttempts === 2) {
          const stop = new Error(`stop after reclaim attempt (${label})`);
          stop.code = 'ESTOP';
          throw stop;
        }
      }
      return originalOpen(target, flags, mode);
    };
    let caught = null;
    try {
      store.register(normalized({ request_id: `req_r5_${index}` }), {
        message_id: `om_r5_${index}`,
        chat_id: 'oc_chat_r5',
      });
    } catch (error) {
      caught = error;
    } finally {
      fs.openSync = originalOpen;
    }
    assert.ok(caught instanceof HitlStoreError, `${label} exits via injected stop`);
    assert.equal(mainAttempts, 2, `${label} retried main lock`);
    assert.equal(fs.existsSync(lockPath), true, `${label} lock must remain`);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), content, `${label} lock untouched`);
  }
});

test('P1-2 stale lock with a nonexistent numeric pid is still reclaimed', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const lockPath = `${file}.lock`;
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      pid: 999999,
      token: 'dead-positive-pid',
      acquired_at: '2020-01-01T00:00:00.000Z',
    }),
    'utf8',
  );
  const store = new HitlRequestStore({ filePath: file });
  const result = store.register(normalized(), {
    message_id: 'om_r5',
    chat_id: 'oc_chat_r5',
  });
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(lockPath), false);
});
