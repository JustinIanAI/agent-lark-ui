import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  HitlRequestStore,
  normalizeDecisionRequest,
  renderCancelledDecisionCard,
  renderInvalidatedDecisionCard,
  sendDecisionRequest,
} from '../src/index.mjs';
import { DEFAULT_SUPERSEDED_PATCH_CONCURRENCY } from '../src/decision-delivery.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-s3r2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function approval(overrides = {}) {
  return {
    request_id: 'req_r2',
    source_bot: 'router',
    kind: 'approval',
    title: 'Round 2 regression',
    summary: 'Review this decision.',
    ...overrides,
  };
}

function normalized(overrides = {}) {
  return normalizeDecisionRequest(approval(overrides));
}

function markdownText(node, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) markdownText(item, out);
    return out.join('\n');
  }
  if (!node || typeof node !== 'object') return out.join('\n');
  if (node.tag === 'markdown' && typeof node.content === 'string') {
    out.push(node.content);
  }
  for (const value of Object.values(node)) markdownText(value, out);
  return out.join('\n');
}

function snapshotStoreDir(filePath) {
  const dirPath = `${filePath}.d`;
  if (!fs.existsSync(dirPath)) return [];
  const entries = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      if (name.startsWith('.tmp-')) continue;
      const full = path.join(current, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full);
      else entries.push([path.relative(dirPath, full), fs.readFileSync(full, 'utf8')]);
    }
  };
  walk(dirPath);
  return entries;
}

function withFailingPublish(fn) {
  const original = fs.linkSync;
  fs.linkSync = () => {
    const error = new Error('simulated persist failure');
    /** @type {any} */ (error).code = 'EIO';
    throw error;
  };
  try {
    return fn();
  } finally {
    fs.linkSync = original;
  }
}

// ---------------------------------------------------------------------------
// P1-1: strict lease_id fencing whenever record.processing.lease_id exists
// ---------------------------------------------------------------------------

test('P1-1 commitResolved/rollbackPending reject missing lease_id after beginProcessing', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({
    filePath: file,
    now: () => new Date('2026-12-17T15:00:00.000Z'),
  });
  store.register(normalized(), { message_id: 'om_1', chat_id: 'oc_1' });
  const begun = store.beginProcessing('req_r2', { choice_id: 'approve' });
  assert.equal(begun.ok, true);
  const leaseId = begun.record.processing.lease_id;
  const before = snapshotStoreDir(file);

  for (const [label, call] of /** @type {any[]} */ ([
    ['commit missing option', () => store.commitResolved('req_r2', { choice_id: 'approve' })],
    ['commit empty option', () => store.commitResolved('req_r2', { choice_id: 'approve' }, {})],
    ['commit undefined lease', () => store.commitResolved('req_r2', { choice_id: 'approve' }, { lease_id: undefined })],
    ['rollback missing option', () => store.rollbackPending('req_r2')],
    ['rollback reason only', () => store.rollbackPending('req_r2', { reason: 'down' })],
    ['rollback undefined lease', () => store.rollbackPending('req_r2', { reason: 'down', lease_id: undefined })],
  ])) {
    const result = call();
    assert.equal(result.ok, false, label);
    assert.equal(result.reason, 'lease_mismatch', label);
    assert.equal(result.record.status, 'processing', label);
    assert.equal(result.record.processing.lease_id, leaseId, label);
    assert.deepEqual(snapshotStoreDir(file), before, `${label} zero write`);
  }

  const committed = store.commitResolved('req_r2', { choice_id: 'approve' }, { lease_id: leaseId });
  assert.equal(committed.ok, true);
  assert.equal(committed.record.status, 'resolved');
  assert.equal(committed.record.processing, null);
});

test('P1-1 legacy v0.5.1 processing records without lease_id still allow omitting lease_id', (t) => {
  const dir = tmpDir(t);
  for (const method of ['commit', 'rollback']) {
    const file = path.join(dir, `${method}.json`);
    const now = '2026-12-17T15:10:00.000Z';
    fs.writeFileSync(
      file,
      `${JSON.stringify(
        {
          version: 1,
          updated_at: now,
          requests: {
            req_legacy: {
              request_id: 'req_legacy',
              status: 'processing',
              request: normalized({ request_id: 'req_legacy' }),
              message_id: 'om_legacy',
              chat_id: 'oc_legacy',
              created_at: now,
              expires_at: null,
              resolution: null,
              updated_at: now,
              processing: {
                operator_id: 'ou_owner',
                event_id: 'evt_legacy',
                choice_id: 'approve',
                choice_label: 'approve',
                input_text: '',
                started_at: now,
              },
            },
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    const store = new HitlRequestStore({
      filePath: file,
      now: () => new Date(now),
    });
    const result =
      method === 'commit'
        ? store.commitResolved('req_legacy', { choice_id: 'approve' })
        : store.rollbackPending('req_legacy', { reason: 'legacy rollback' });
    assert.equal(result.ok, true, method);
    assert.equal(result.record.status, method === 'commit' ? 'resolved' : 'pending', method);
  }
});

// ---------------------------------------------------------------------------
// P1-2: #syncFromDisk uses the operation-level now clock
// ---------------------------------------------------------------------------

test('P1-2 beginProcessing syncs stale local processing with the operation clock, not constructor clock', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const t0 = '2026-12-17T15:20:00.000Z';
  const tOp = '2026-12-17T15:20:05.000Z';
  const daemon = new HitlRequestStore({
    filePath: file,
    now: () => new Date(t0),
    processingLeaseMs: 1_000,
  });
  daemon.register(normalized(), { message_id: 'om_1', chat_id: 'oc_1' });
  assert.equal(daemon.beginProcessing('req_r2', { choice_id: 'approve', started_at: t0 }, t0).ok, true);

  const other = new HitlRequestStore({
    filePath: file,
    now: () => new Date(tOp),
    processingLeaseMs: 1_000,
  });
  const takeover = other.beginProcessing('req_r2', { choice_id: 'reject', started_at: tOp }, tOp);
  assert.equal(takeover.ok, true);
  const otherLease = takeover.record.processing.lease_id;

  // The constructor clock still says t0 (local lease looks fresh), but the
  // operation clock says tOp and must adopt the newer disk processing record.
  const attempt = daemon.beginProcessing('req_r2', { choice_id: 'approve' }, tOp);
  assert.equal(attempt.ok, false);
  assert.equal(attempt.reason, 'already_processing');
  assert.equal(attempt.record.processing.lease_id, otherLease);
  assert.equal(attempt.record.processing.choice_id, 'reject');
});

test('P1-2 reclaimStaleProcessing syncs with its operation clock', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const t0 = '2026-12-17T15:30:00.000Z';
  const tOp = '2026-12-17T15:30:05.000Z';
  const daemon = new HitlRequestStore({
    filePath: file,
    now: () => new Date(t0),
    processingLeaseMs: 1_000,
  });
  daemon.register(normalized(), { message_id: 'om_1', chat_id: 'oc_1' });
  daemon.beginProcessing('req_r2', { choice_id: 'approve', started_at: t0 }, t0);

  const other = new HitlRequestStore({
    filePath: file,
    now: () => new Date(tOp),
    processingLeaseMs: 1_000,
  });
  const takeover = other.beginProcessing('req_r2', { choice_id: 'reject', started_at: tOp }, tOp);
  const otherLease = takeover.record.processing.lease_id;

  assert.deepEqual(daemon.reclaimStaleProcessing(tOp), []);
  const synced = daemon.get('req_r2');
  assert.equal(synced.status, 'processing');
  assert.equal(synced.processing.lease_id, otherLease);
});

// ---------------------------------------------------------------------------
// P1-3: cross-process read-modify-write atomic store lock
// ---------------------------------------------------------------------------

const STORE_MODULE_URL = new URL('../src/hitl-store.mjs', import.meta.url).href;

function childScript({ mode: _mode }) {
  return `
import fs from 'node:fs';
import { HitlRequestStore } from ${JSON.stringify(STORE_MODULE_URL)};
const originalLink = fs.linkSync;
fs.linkSync = (...args) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
  return originalLink(...args);
};
const store = new HitlRequestStore({ filePath: process.env.R2_STORE });
const mode = process.env.R2_MODE;
const prefix = process.env.R2_PREFIX;
const start = Number(process.env.R2_START);
const count = Number(process.env.R2_COUNT);
if (mode === 'register') {
  for (let i = 0; i < count; i += 1) {
    store.register({
      request_id: prefix + '_' + i,
      source_bot: 'router',
      kind: 'approval',
      title: 'concurrent',
      summary: 'concurrent write',
    });
  }
} else {
  for (let i = start; i < start + count; i += 1) {
    const result = store.invalidate('req_shared_' + i, {
      reason: 'concurrent invalidate',
    });
    if (!result.ok) {
      console.error('invalidate failed', i, result.reason);
      process.exit(3);
    }
  }
}
`;
}

function runChild(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

test('P1-3 two processes registering concurrently never overwrite each other', async (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const script = childScript({ mode: 'register' });
  const results = await Promise.all([
    runChild(script, {
      R2_STORE: file,
      R2_MODE: 'register',
      R2_PREFIX: 'req_a',
      R2_START: '0',
      R2_COUNT: '6',
    }),
    runChild(script, {
      R2_STORE: file,
      R2_MODE: 'register',
      R2_PREFIX: 'req_b',
      R2_START: '0',
      R2_COUNT: '6',
    }),
  ]);
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr);
  }
  const disk = new HitlRequestStore({ filePath: file });
  const keys = disk
    .list()
    .map((record) => record.request_id)
    .sort();
  const expected = [
    ...Array.from({ length: 6 }, (_, i) => `req_a_${i}`),
    ...Array.from({ length: 6 }, (_, i) => `req_b_${i}`),
  ].sort();
  assert.deepEqual(keys, expected);
  for (const key of keys) {
    assert.equal(disk.get(key).status, 'pending', key);
  }
});

test('P1-3 two processes invalidating concurrently never clobber each other', async (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file });
  for (let i = 0; i < 8; i += 1) {
    store.register(normalized({ request_id: `req_shared_${i}` }), {
      message_id: `om_${i}`,
      chat_id: 'oc_1',
    });
  }
  const script = childScript({ mode: 'invalidate' });
  const results = await Promise.all([
    runChild(script, {
      R2_STORE: file,
      R2_MODE: 'invalidate',
      R2_START: '0',
      R2_COUNT: '4',
    }),
    runChild(script, {
      R2_STORE: file,
      R2_MODE: 'invalidate',
      R2_START: '4',
      R2_COUNT: '4',
    }),
  ]);
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr);
  }
  const disk = new HitlRequestStore({ filePath: file });
  for (let i = 0; i < 8; i += 1) {
    assert.equal(disk.get(`req_shared_${i}`).status, 'invalidated', `req_shared_${i}`);
  }
});

// ---------------------------------------------------------------------------
// P2-1: complete markdown/tag metacharacter escaping in locked cards
// ---------------------------------------------------------------------------

const MARKDOWN_META_CHARS = ['\\', '`', '*', '_', '~', '[', ']', '(', ')', '<', '>', '#', '|', '!'];

test('P2-1 locked cards escape every markdown/tag metacharacter', () => {
  const raw = `x${MARKDOWN_META_CHARS.join('')}y`;
  const request = normalized({
    subject_id: `sid${raw}`,
    subject_revision: `rev${raw}`,
  });
  const invalidated = renderInvalidatedDecisionCard(request, {
    reason: `reason${raw}`,
    superseded_by: `sup${raw}`,
    at: '2026-12-17T15:40:00.000Z',
  });
  const invalidatedBody = markdownText(invalidated.body);
  for (const char of MARKDOWN_META_CHARS) {
    const escaped = `\\${char}`;
    assert.ok(invalidatedBody.includes(escaped), `invalidated card must escape ${JSON.stringify(char)}`);
  }

  const cancelled = renderCancelledDecisionCard(normalized(), {
    reason: `cancel${raw}`,
    at: '2026-12-17T15:40:00.000Z',
  });
  const cancelledBody = markdownText(cancelled.body);
  for (const char of MARKDOWN_META_CHARS) {
    const escaped = `\\${char}`;
    assert.ok(cancelledBody.includes(escaped), `cancelled card must escape ${JSON.stringify(char)}`);
  }
});

// ---------------------------------------------------------------------------
// P2-2: persist failure restores memory snapshot; superseded patch errors reported
// ---------------------------------------------------------------------------

test('P2-2 registerAndSupersede restores in-memory state when persist fails', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const store = new HitlRequestStore({
    filePath: file,
    now: () => new Date('2026-12-17T15:50:00.000Z'),
  });
  store.register(
    normalized({
      request_id: 'req_old',
      subject_id: 'pr:acme/service#7',
      subject_revision: 'rev1',
    }),
    { message_id: 'om_old', chat_id: 'oc_1' },
  );

  assert.throws(
    () =>
      withFailingPublish(() =>
        store.registerAndSupersede(
          normalized({
            request_id: 'req_new',
            subject_id: 'pr:acme/service#7',
            subject_revision: 'rev2',
          }),
          { message_id: 'om_new', chat_id: 'oc_1' },
          { now: '2026-12-17T15:50:01.000Z' },
        ),
      ),
    /simulated persist failure/,
  );

  assert.equal(store.get('req_new'), null);
  const oldRecord = store.get('req_old');
  assert.equal(oldRecord.status, 'pending');
  assert.equal(oldRecord.superseded_by, undefined);
  assert.equal(oldRecord.superseded_by ?? null, null);
  const disk = snapshotStoreDir(file);
  const reopened = new HitlRequestStore({ filePath: file });
  assert.equal(reopened.get('req_new'), null);
  assert.equal(reopened.get('req_old').status, 'pending');
  assert.ok(disk.every(([name]) => !name.includes('req_new')));
  assert.equal(fs.existsSync(`${file}.lock`), false);
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')),
    [],
  );

  const retried = store.registerAndSupersede(
    normalized({
      request_id: 'req_new',
      subject_id: 'pr:acme/service#7',
      subject_revision: 'rev2',
    }),
    { message_id: 'om_new', chat_id: 'oc_1' },
    { now: '2026-12-17T15:50:02.000Z' },
  );
  assert.equal(retried.ok, true);
  assert.equal(store.get('req_old').status, 'invalidated');
  assert.equal(store.get('req_new').status, 'pending');
});

test('P2-2 other write operations restore memory when persist fails', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const store = new HitlRequestStore({
    filePath: file,
    now: () => new Date('2026-12-17T15:55:00.000Z'),
  });
  store.register(normalized(), { message_id: 'om_1', chat_id: 'oc_1' });

  for (const [label, call] of /** @type {any[]} */ ([
    ['invalidate', () => store.invalidate('req_r2', { reason: 'bad' })],
    ['cancel', () => store.cancel('req_r2', { reason: 'bad' })],
    ['beginProcessing', () => store.beginProcessing('req_r2', { choice_id: 'approve' })],
    ['markExpired', () => store.markExpired('req_r2', 'timeout')],
  ])) {
    assert.throws(() => withFailingPublish(call), /simulated persist failure/, label);
    const record = store.get('req_r2');
    assert.equal(record.status, 'pending', label);
    assert.equal(record.processing ?? null, null, label);
    assert.equal(fs.existsSync(`${file}.lock`), false, `${label} lock released`);
    assert.equal(new HitlRequestStore({ filePath: file }).get('req_r2').status, 'pending', `${label} disk unchanged`);
  }
});

test('P2-2 sendDecisionRequest records scrubbed superseded_patch_errors and keeps ids accurate', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const now = () => '2026-12-17T16:00:00.000Z';
  const store = new HitlRequestStore({ filePath: storePath, now });
  for (const [requestId, messageId] of /** @type {any[]} */ ([
    ['req_old_a', 'om_old_a'],
    ['req_old_b', 'om_old_b'],
  ])) {
    store.register(
      normalized({
        request_id: requestId,
        subject_id: 'pr:acme/service#7',
        subject_revision: 'rev1',
      }),
      { message_id: messageId, chat_id: 'oc_chat_r1' },
    );
  }
  const secret = 'secret-token-12345';
  const patchAttempts = [];
  const client = {
    im: {
      message: {
        create: async () => ({ code: 0, data: { message_id: 'om_new' } }),
        patch: async (args) => {
          const messageId = args.path.message_id;
          patchAttempts.push(messageId);
          if (messageId === 'om_old_a') {
            throw new Error(`patch failed with ${secret}`);
          }
          return { code: 0 };
        },
      },
    },
  };
  const result = await sendDecisionRequest({
    client,
    request: normalized({
      request_id: 'req_new',
      subject_id: 'pr:acme/service#7',
      subject_revision: 'rev2',
    }),
    chatId: 'oc_chat_r1',
    storePath,
    now,
    secrets: [secret],
  });
  assert.equal(result.ok, true);
  assert.deepEqual([...result.superseded_request_ids].sort(), ['req_old_a', 'req_old_b']);
  assert.equal(patchAttempts.length, 2);
  assert.equal(result.superseded_patch_errors.length, 1);
  const entry = result.superseded_patch_errors[0];
  assert.equal(entry.request_id, 'req_old_a');
  assert.equal(entry.message_id, 'om_old_a');
  assert.ok(entry.error.includes('[REDACTED]'));
  assert.equal(JSON.stringify(result).includes(secret), false);
  const disk = new HitlRequestStore({ filePath: storePath, now });
  assert.equal(disk.get('req_new').status, 'pending');
  assert.equal(disk.get('req_old_a').status, 'invalidated');
  assert.equal(disk.get('req_old_b').status, 'invalidated');
});

test('sendDecisionRequest patches superseded cards with bounded concurrency and clamps invalid limits', async (t) => {
  assert.equal(DEFAULT_SUPERSEDED_PATCH_CONCURRENCY, 4);

  const runScenario = async (concurrencyOption) => {
    const dir = tmpDir(t);
    const storePath = path.join(dir, 'store.json');
    const now = () => '2026-12-17T16:10:00.000Z';
    const store = new HitlRequestStore({ filePath: storePath, now });
    const count = 10;
    for (let i = 0; i < count; i += 1) {
      store.register(
        normalized({
          request_id: `req_old_${i}`,
          subject_id: 'pr:acme/service#pool',
          subject_revision: 'rev1',
        }),
        { message_id: `om_old_${i}`, chat_id: 'oc_chat_pool' },
      );
    }

    let inFlight = 0;
    let maxInFlight = 0;
    const patchedIds = [];
    const client = {
      im: {
        message: {
          create: async () => ({ code: 0, data: { message_id: 'om_new_pool' } }),
          patch: async (args) => {
            inFlight += 1;
            if (inFlight > maxInFlight) maxInFlight = inFlight;
            await new Promise((resolve) => setTimeout(resolve, 25));
            patchedIds.push(args.path.message_id);
            inFlight -= 1;
            return { code: 0 };
          },
        },
      },
    };

    const result = await sendDecisionRequest({
      client,
      request: normalized({
        request_id: 'req_new_pool',
        subject_id: 'pr:acme/service#pool',
        subject_revision: 'rev2',
      }),
      chatId: 'oc_chat_pool',
      storePath,
      now,
      ...(concurrencyOption !== undefined ? { supersededPatchConcurrency: concurrencyOption } : {}),
    });

    assert.equal(result.ok, true);
    assert.equal(result.superseded_request_ids.length, count);
    assert.deepEqual(result.superseded_patch_errors, []);
    assert.equal(patchedIds.length, count);
    return maxInFlight;
  };

  assert.equal(await runScenario(undefined), DEFAULT_SUPERSEDED_PATCH_CONCURRENCY);
  assert.equal(await runScenario(2), 2);
  assert.equal(await runScenario(0), DEFAULT_SUPERSEDED_PATCH_CONCURRENCY);
  assert.equal(await runScenario(-3), DEFAULT_SUPERSEDED_PATCH_CONCURRENCY);
  assert.equal(await runScenario(Number.NaN), DEFAULT_SUPERSEDED_PATCH_CONCURRENCY);
});

test('sendDecisionRequest preserves superseded_patch_errors input order under staggered latencies', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const now = () => '2026-12-17T16:15:00.000Z';
  const store = new HitlRequestStore({ filePath: storePath, now });
  for (let i = 0; i < 5; i += 1) {
    store.register(
      normalized({
        request_id: `req_stagger_${i}`,
        subject_id: 'pr:acme/service#stagger',
        subject_revision: 'rev1',
      }),
      { message_id: `om_stagger_${i}`, chat_id: 'oc_chat_stagger' },
    );
  }

  const secret = 'stagger-secret-98765';
  const delaysByMsg = new Map([
    ['om_stagger_0', 80],
    ['om_stagger_1', 10],
    ['om_stagger_2', 5],
    ['om_stagger_3', 30],
    ['om_stagger_4', 20],
  ]);
  const completionOrder = [];
  const client = {
    im: {
      message: {
        create: async () => ({ code: 0, data: { message_id: 'om_new_stagger' } }),
        patch: async (args) => {
          const messageId = args.path.message_id;
          await new Promise((resolve) => setTimeout(resolve, delaysByMsg.get(messageId) ?? 5));
          completionOrder.push(messageId);
          if (messageId === 'om_stagger_0') {
            throw new Error(`slow failure ${secret}`);
          }
          if (messageId === 'om_stagger_2') {
            return { code: 99999, msg: `api rejected ${secret}` };
          }
          if (messageId === 'om_stagger_4') {
            throw new Error('tail failure');
          }
          return { code: 0 };
        },
      },
    },
  };

  const result = await sendDecisionRequest({
    client,
    request: normalized({
      request_id: 'req_new_stagger',
      subject_id: 'pr:acme/service#stagger',
      subject_revision: 'rev2',
    }),
    chatId: 'oc_chat_stagger',
    storePath,
    now,
    secrets: [secret],
    supersededPatchConcurrency: 4,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.superseded_request_ids, [
    'req_stagger_0',
    'req_stagger_1',
    'req_stagger_2',
    'req_stagger_3',
    'req_stagger_4',
  ]);
  // om_stagger_2 finishes before om_stagger_0, yet errors must follow input order.
  assert.ok(completionOrder.indexOf('om_stagger_2') < completionOrder.indexOf('om_stagger_0'));
  assert.deepEqual(
    result.superseded_patch_errors.map((e) => e.request_id),
    ['req_stagger_0', 'req_stagger_2', 'req_stagger_4'],
  );
  assert.deepEqual(
    result.superseded_patch_errors.map((e) => e.message_id),
    ['om_stagger_0', 'om_stagger_2', 'om_stagger_4'],
  );
  assert.ok(result.superseded_patch_errors[0].error.includes('[REDACTED]'));
  assert.ok(result.superseded_patch_errors[1].error.includes('[REDACTED]'));
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test('sendDecisionRequest does not head-of-line block on a slow card and isolates missing message_id or render errors', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const now = () => '2026-12-17T16:20:00.000Z';

  let slowFinished = false;
  const completedBeforeSlow = [];
  const patchedIds = [];
  const client = {
    im: {
      message: {
        create: async () => ({ code: 0, data: { message_id: 'om_new_iso' } }),
        patch: async (args) => {
          const messageId = args.path.message_id;
          patchedIds.push(messageId);
          if (messageId === 'om_slow') {
            await new Promise((resolve) => setTimeout(resolve, 120));
            slowFinished = true;
            return { code: 0 };
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (!slowFinished) completedBeforeSlow.push(messageId);
          return { code: 0 };
        },
      },
    },
  };

  const validRequest = normalized({
    request_id: 'req_valid',
    subject_id: 'pr:acme/service#iso',
    subject_revision: 'rev1',
  });
  const baseRecord = {
    invalidated_reason: 'superseded',
    superseded_by: 'req_new_iso',
    invalidated_at: now(),
  };
  let savedRecord = null;
  const fakeStore = {
    registerAndSupersede: (req, meta) => {
      savedRecord = {
        request_id: req.request_id,
        status: 'pending',
        message_id: meta.message_id,
        chat_id: meta.chat_id,
        request: req,
      };
      return {
        record: savedRecord,
        superseded: [
          { request_id: 'req_slow', message_id: 'om_slow', request: validRequest, record: baseRecord },
          { request_id: 'req_no_msg', message_id: null, request: validRequest, record: baseRecord },
          { request_id: 'req_bad_render', message_id: 'om_bad_render', request: null, record: baseRecord },
          { request_id: 'req_fast_1', message_id: 'om_fast_1', request: validRequest, record: baseRecord },
          { request_id: 'req_fast_2', message_id: 'om_fast_2', request: validRequest, record: baseRecord },
          { request_id: 'req_fast_3', message_id: 'om_fast_3', request: validRequest, record: baseRecord },
        ],
      };
    },
    getStatus: () => ({
      found: true,
      status: savedRecord.status,
      message_id: savedRecord.message_id,
      chat_id: savedRecord.chat_id,
    }),
    get: () => savedRecord,
  };

  const result = await sendDecisionRequest({
    client,
    request: normalized({
      request_id: 'req_new_iso',
      subject_id: 'pr:acme/service#iso',
      subject_revision: 'rev2',
    }),
    chatId: 'oc_chat_iso',
    storePath,
    now,
    storeFactory: () => fakeStore,
    readbackStore: fakeStore,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.superseded_request_ids, [
    'req_slow',
    'req_no_msg',
    'req_bad_render',
    'req_fast_1',
    'req_fast_2',
    'req_fast_3',
  ]);
  // Entry without message_id is never patched, and render failure never calls patch.
  assert.equal(patchedIds.includes(null), false);
  assert.equal(patchedIds.includes('om_bad_render'), false);
  assert.deepEqual([...patchedIds].sort(), ['om_fast_1', 'om_fast_2', 'om_fast_3', 'om_slow']);
  // Fast cards completed while om_slow was still in flight.
  assert.deepEqual([...completedBeforeSlow].sort(), ['om_fast_1', 'om_fast_2', 'om_fast_3']);
  // Render error is isolated and surfaced in superseded_patch_errors.
  assert.equal(result.superseded_patch_errors.length, 1);
  assert.equal(result.superseded_patch_errors[0].request_id, 'req_bad_render');
  assert.equal(result.superseded_patch_errors[0].message_id, 'om_bad_render');
  assert.ok(result.superseded_patch_errors[0].error.length > 0);
});
