import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  HitlRequestStore,
  isDecisionResolved,
  normalizeDecisionRequest,
} from '../src/index.mjs';

const STORE_MODULE_URL = new URL('../src/hitl-store.mjs', import.meta.url).href;
const NOW_ISO = '2026-12-17T12:00:00.000Z';
const PAST_ISO = '2026-12-16T00:00:00.000Z';
const REVISION_RE = /^r-[0-9a-f]{64}\.r\d{6}\.json$/;
const TERMINAL = [
  'resolved',
  'applied',
  'failed',
  'expired',
  'invalidated',
  'cancelled',
];

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-receipt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function storeDir(file) {
  return `${file}.d`;
}

function revPath(file, requestId, revision) {
  const hash = sha256(requestId);
  return path.join(
    storeDir(file),
    'active',
    hash.slice(0, 2),
    `r-${hash}.r${String(revision).padStart(6, '0')}.json`,
  );
}

function revFiles(file, requestId) {
  const dir = storeDir(file);
  if (!fs.existsSync(dir)) return [];
  const hash = sha256(requestId);
  const prefix = `r-${hash}.r`;
  const found = new Set();
  for (const scanDir of [
    path.join(dir, 'active', hash.slice(0, 2)),
    path.join(dir, 'tombstones', hash.slice(0, 2)),
    dir,
  ]) {
    if (!fs.existsSync(scanDir)) continue;
    for (const name of fs.readdirSync(scanDir)) {
      if (name.startsWith(prefix) && REVISION_RE.test(name)) found.add(name);
    }
  }
  return [...found].sort();
}

function snapshotDir(file) {
  const dir = storeDir(file);
  if (!fs.existsSync(dir)) return null;
  const entries = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = fs.statSync(full);
      entries.push({
        name: path.relative(dir, full),
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        content: stat.isFile() ? fs.readFileSync(full, 'utf8') : null,
      });
      if (stat.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return entries;
}

function normalized(overrides = {}) {
  return normalizeDecisionRequest({
    request_id: 'req_receipt_1',
    source_bot: 'router',
    kind: 'approval',
    title: 'Receipt test',
    summary: 'Review the receipt slice.',
    ...overrides,
  });
}

function rawRecord(requestId, status, overrides = {}) {
  const request = normalized({ request_id: requestId });
  return {
    request_id: requestId,
    status,
    request,
    message_id: `om_${requestId}`,
    chat_id: 'oc_test',
    created_at: PAST_ISO,
    expires_at: null,
    processing: null,
    last_error: null,
    resolution: null,
    execution: null,
    updated_at: NOW_ISO,
    ...overrides,
  };
}

function writeRawRevision(file, requestId, revision, record) {
  const dir = storeDir(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const target = revPath(file, requestId, revision);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    target,
    JSON.stringify({
      store_version: 2,
      revision,
      write_id: `w-${requestId}-${revision}-${randomUUID()}`,
      record,
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
  return target;
}

function seedResolved(t, overrides = {}, { requestId = 'req_receipt_1' } = {}) {
  const file = path.join(tmpDir(t), 'requests.json');
  const resolution = {
    choice_id: 'approve',
    choice_label: '批准',
    input_text: '',
    operator_id: 'ou_owner',
    resolved_at: PAST_ISO,
    event_id: 'evt_seed',
  };
  const record = rawRecord(requestId, 'resolved', { resolution, ...overrides });
  writeRawRevision(file, requestId, 1, record);
  const store = new HitlRequestStore({
    filePath: file,
    now: () => new Date(NOW_ISO),
  });
  return { store, file, requestId, record, resolution };
}

function receiptFor(status) {
  if (status === 'applied' || status === 'failed') {
    return {
      outcome: status,
      summary: null,
      execution_id: null,
      reported_by: null,
      reported_at: PAST_ISO,
      card_patched_at: null,
      card_patch_error: null,
    };
  }
  return null;
}

function seedTerminal(t, status, overrides = {}) {
  const file = path.join(tmpDir(t), 'requests.json');
  const requestId = `req_${status}`;
  const resolution =
    status === 'resolved' || status === 'applied' || status === 'failed'
      ? {
          choice_id: 'approve',
          choice_label: '批准',
          input_text: '',
          operator_id: 'ou_owner',
          resolved_at: PAST_ISO,
          event_id: 'evt_seed',
        }
      : null;
  const record = rawRecord(requestId, status, {
    resolution,
    execution: receiptFor(status),
    expires_at: PAST_ISO,
    ...overrides,
  });
  writeRawRevision(file, requestId, 1, record);
  const store = new HitlRequestStore({
    filePath: file,
    now: () => new Date(NOW_ISO),
  });
  return { store, file, requestId, record };
}

const TERMINAL_REASONS = {
  resolved: 'already_resolved',
  applied: 'already_applied',
  failed: 'already_failed',
  expired: 'expired',
  invalidated: 'invalidated',
  cancelled: 'cancelled',
};

const PRE_EXPIRY_METHODS = [
  ['resolve', (store, id) => store.resolve(id, { choice_id: 'approve' })],
  ['beginProcessing', (store, id) => store.beginProcessing(id)],
  ['commitResolved', (store, id) => store.commitResolved(id, { choice_id: 'approve' })],
  ['rollbackPending', (store, id) => store.rollbackPending(id)],
];

test('S2-T1.1 resolved transitions to applied or failed and preserves immutable fields', (t) => {
  const appliedCase = seedResolved(t, { request_id: 'req_app' }, { requestId: 'req_app' });
  const applied = appliedCase.store.recordExecution('req_app', {
    outcome: 'applied',
    summary: '发布完成',
    execution_id: 'exec-1',
    reported_by: 'deploy-bot',
    now: NOW_ISO,
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.changed, true);
  assert.equal(applied.record.status, 'applied');
  assert.deepEqual(applied.record.resolution, appliedCase.resolution);
  assert.deepEqual(applied.record.execution, {
    outcome: 'applied',
    summary: '发布完成',
    execution_id: 'exec-1',
    reported_by: 'deploy-bot',
    reported_at: NOW_ISO,
    card_patched_at: null,
    card_patch_error: null,
  });
  assert.equal(revFiles(appliedCase.file, 'req_app').length, 2);
  assert.equal(appliedCase.store.get('req_app').status, 'applied');
  assert.equal(isDecisionResolved(applied.record), true);
  const status = appliedCase.store.getStatus('req_app');
  assert.equal(status.found, true);
  assert.equal(status.status, 'applied');
  assert.equal(status.decision_resolved, true);
  assert.equal(status.execution.outcome, 'applied');

  const failedCase = seedResolved(t, {}, { requestId: 'req_fail' });
  const failed = failedCase.store.markFailed('req_fail', {
    summary: '构建失败',
    execution_id: 'exec-2',
    reported_by: 'ci',
    now: NOW_ISO,
  });
  assert.equal(failed.ok, true);
  assert.equal(failed.changed, true);
  assert.equal(failed.record.status, 'failed');
  assert.equal(failed.record.execution.outcome, 'failed');
  assert.equal(failed.record.execution.summary, '构建失败');
  assert.equal(failed.record.execution.execution_id, 'exec-2');
  assert.equal(failed.record.execution.reported_by, 'ci');
  assert.equal(failed.record.execution.reported_at, NOW_ISO);
  assert.deepEqual(failed.record.resolution, failedCase.resolution);
  assert.equal(revFiles(failedCase.file, 'req_fail').length, 2);
});

test('S2-T1.1 markApplied / markFailed wrappers and in-memory mode', () => {
  const memory = new HitlRequestStore({
    filePath: null,
    now: () => new Date(NOW_ISO),
  });
  const request = normalized({ request_id: 'req_mem' });
  memory.register(request, { message_id: 'om_mem', chat_id: 'oc_test' });
  const resolved = memory.resolve('req_mem', { choice_id: 'approve' });
  assert.equal(resolved.ok, true);
  const applied = memory.markApplied('req_mem', {
    summary: 'done',
    execution_id: 'exec-mem',
    reported_by: 'agent',
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.record.status, 'applied');
  assert.equal(applied.record.execution.execution_id, 'exec-mem');
  assert.equal(applied.record.execution.reported_at, NOW_ISO);
  const status = memory.getStatus('req_mem');
  assert.equal(status.status, 'applied');
  assert.equal(status.execution.summary, 'done');
});

test('S2-T1.1 execution_id truth table and opposite outcome conflicts', (t) => {
  for (const status of ['applied', 'failed']) {
    // Idempotent: same outcome, both execution_id null.
    const nullCase = seedResolved(t, {}, { requestId: `req_${status}_null` });
    const method = status === 'applied' ? 'markApplied' : 'markFailed';
    const first = nullCase.store[method](`req_${status}_null`, { now: NOW_ISO });
    assert.equal(first.ok, true);
    assert.equal(first.record.status, status);
    const before = snapshotDir(nullCase.file);
    const repeat = nullCase.store[method](`req_${status}_null`, { now: NOW_ISO });
    assert.equal(repeat.ok, true);
    assert.equal(repeat.idempotent, true);
    assert.equal(repeat.already, true);
    assert.deepEqual(snapshotDir(nullCase.file), before);

    // Same outcome, equal non-null execution_id -> idempotent.
    const equalCase = seedResolved(t, {}, { requestId: `req_${status}_eq` });
    const setFirst = equalCase.store.recordExecution(`req_${status}_eq`, {
      outcome: status,
      execution_id: 'exec-1',
      now: NOW_ISO,
    });
    assert.equal(setFirst.ok, true);
    const equalBefore = snapshotDir(equalCase.file);
    const again = equalCase.store.recordExecution(`req_${status}_eq`, {
      outcome: status,
      execution_id: 'exec-1',
      now: NOW_ISO,
    });
    assert.equal(again.ok, true);
    assert.equal(again.idempotent, true);
    assert.equal(again.already, true);
    assert.deepEqual(snapshotDir(equalCase.file), equalBefore);

    // Same outcome, unequal execution_id -> execution_conflict (null vs exec-1).
    const conflict = equalCase.store.recordExecution(`req_${status}_eq`, {
      outcome: status,
      execution_id: 'exec-2',
      now: NOW_ISO,
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.reason, 'execution_conflict');
    assert.deepEqual(snapshotDir(equalCase.file), equalBefore);

    // null vs "exec-1" conflict on a null-execution record.
    const nullConflict = nullCase.store.recordExecution(`req_${status}_null`, {
      outcome: status,
      execution_id: 'exec-1',
      now: NOW_ISO,
    });
    assert.equal(nullConflict.ok, false);
    assert.equal(nullConflict.reason, 'execution_conflict');
    assert.deepEqual(snapshotDir(nullCase.file), before);

    // Opposite outcome -> already_* and zero writes.
    const opposite = status === 'applied' ? 'failed' : 'applied';
    const expectedReason = status === 'applied' ? 'already_applied' : 'already_failed';
    const oppositeResult = equalCase.store.recordExecution(`req_${status}_eq`, {
      outcome: opposite,
      now: NOW_ISO,
    });
    assert.equal(oppositeResult.ok, false);
    assert.equal(oppositeResult.reason, expectedReason);
    assert.deepEqual(snapshotDir(equalCase.file), equalBefore);
  }
});

test('S2-T1.1 9-status x mutation-method terminal guard matrix with past expires_at', (t) => {
  for (const status of TERMINAL) {
    for (const [name, call] of PRE_EXPIRY_METHODS) {
      const { store, file, requestId } = seedTerminal(t, status);
      const before = snapshotDir(file);
      const result = call(store, requestId);
      assert.equal(result.ok, false, `${name} on ${status}`);
      assert.equal(result.reason, TERMINAL_REASONS[status], `${name} on ${status}`);
      assert.deepEqual(snapshotDir(file), before, `${name} on ${status} wrote`);
      assert.equal(store.get(requestId).status, status);
    }

    {
      const { store, file, requestId } = seedTerminal(t, status);
      const before = snapshotDir(file);
      const result = store.markExpired(requestId, 'gone');
      assert.equal(result.ok, false);
      assert.equal(
        result.reason,
        status === 'expired' ? 'already_expired' : TERMINAL_REASONS[status],
      );
      assert.deepEqual(snapshotDir(file), before);
      assert.equal(store.get(requestId).status, status);
    }

    {
      const { store, file, requestId } = seedTerminal(t, status);
      const before = snapshotDir(file);
      const result = store.invalidate(requestId, { reason: 'nope' });
      if (status === 'invalidated') {
        assert.equal(result.ok, true);
      } else {
        assert.equal(result.ok, false);
        assert.equal(result.reason, TERMINAL_REASONS[status]);
      }
      assert.deepEqual(snapshotDir(file), before);
      assert.equal(store.get(requestId).status, status);
    }

    {
      const { store, file, requestId } = seedTerminal(t, status);
      const before = snapshotDir(file);
      const result = store.cancel(requestId, { reason: 'nope' });
      if (status === 'cancelled') {
        assert.equal(result.ok, true);
      } else {
        assert.equal(result.ok, false);
        assert.equal(result.reason, TERMINAL_REASONS[status]);
      }
      assert.deepEqual(snapshotDir(file), before);
      assert.equal(store.get(requestId).status, status);
    }

    {
      const { store, file, requestId } = seedTerminal(t, status);
      const before = snapshotDir(file);
      const reclaim = store.reclaimStaleProcessing(NOW_ISO);
      assert.deepEqual(reclaim, []);
      assert.deepEqual(snapshotDir(file), before);
      assert.equal(store.get(requestId).status, status);
    }
  }
});

test('S2-T1.1 terminal guard exceptions (a)(b)(c) and not_resolved matrix', (t) => {
  // (a) resolved -> applied/failed even with expires_at in the past.
  for (const outcome of ['applied', 'failed']) {
    const { store, file, requestId } = seedTerminal(t, 'resolved');
    const result = store.recordExecution(requestId, {
      outcome,
      now: NOW_ISO,
    });
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.equal(result.record.status, outcome);
    assert.equal(revFiles(file, requestId).length, 2);
  }

  // (b) idempotent replay on applied/failed.
  for (const status of ['applied', 'failed']) {
    const { store, file, requestId } = seedTerminal(t, status);
    const before = snapshotDir(file);
    const result = store.recordExecution(requestId, {
      outcome: status,
      execution_id: null,
      now: NOW_ISO,
    });
    assert.equal(result.ok, true);
    assert.equal(result.idempotent, true);
    assert.equal(result.already, true);
    assert.deepEqual(snapshotDir(file), before);
  }

  // (c) recordExecutionPatch on applied/failed; not_resolved elsewhere.
  for (const status of ['applied', 'failed']) {
    const { store, file, requestId } = seedTerminal(t, status);
    const result = store.recordExecutionPatch(requestId, {
      ok: false,
      error: 'patch failed',
      now: NOW_ISO,
    });
    assert.equal(result.ok, true);
    assert.equal(result.record.execution.card_patched_at, null);
    assert.equal(result.record.execution.card_patch_error, 'patch failed');
    assert.equal(revFiles(file, requestId).length, 2);
  }
  for (const status of ['resolved', 'expired', 'invalidated', 'cancelled']) {
    const { store, file, requestId } = seedTerminal(t, status);
    const before = snapshotDir(file);
    const result = store.recordExecutionPatch(requestId, {
      ok: true,
      now: NOW_ISO,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'not_resolved');
    assert.deepEqual(snapshotDir(file), before);
  }

  // pending / processing receipt reports -> not_resolved.
  for (const status of ['pending', 'processing']) {
    const file = path.join(tmpDir(t), 'requests.json');
    const requestId = `req_${status}`;
    writeRawRevision(file, requestId, 1, rawRecord(requestId, status));
    const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
    const before = snapshotDir(file);
    const rec = store.recordExecution(requestId, {
      outcome: 'applied',
      now: NOW_ISO,
    });
    assert.equal(rec.ok, false);
    assert.equal(rec.reason, 'not_resolved');
    const patch = store.recordExecutionPatch(requestId, { ok: true, now: NOW_ISO });
    assert.equal(patch.ok, false);
    assert.equal(patch.reason, 'not_resolved');
    assert.deepEqual(snapshotDir(file), before);
  }

  // unknown id -> not_found for receipt methods.
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  const missing = store.recordExecution('req_missing', {
    outcome: 'applied',
    now: NOW_ISO,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'not_found');
  assert.equal(missing.record, null);
  const missingPatch = store.recordExecutionPatch('req_missing', {
    ok: true,
    now: NOW_ISO,
  });
  assert.equal(missingPatch.ok, false);
  assert.equal(missingPatch.reason, 'not_found');
  assert.equal(fs.existsSync(storeDir(file)), false);
});

test('S2-T1.1 compacted tombstone rejects every mutation with compacted and zero writes', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const requestId = 'req_tomb';
  writeRawRevision(
    file,
    requestId,
    1,
    rawRecord(requestId, 'compacted', { compacted_at: PAST_ISO }),
  );
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  const before = snapshotDir(file);
  const calls = [
    ['resolve', () => store.resolve(requestId, { choice_id: 'approve' })],
    ['beginProcessing', () => store.beginProcessing(requestId)],
    ['commitResolved', () => store.commitResolved(requestId, { choice_id: 'approve' })],
    ['rollbackPending', () => store.rollbackPending(requestId)],
    ['markExpired', () => store.markExpired(requestId)],
    ['invalidate', () => store.invalidate(requestId)],
    ['cancel', () => store.cancel(requestId)],
    ['recordExecution', () => store.recordExecution(requestId, { outcome: 'applied' })],
    ['markApplied', () => store.markApplied(requestId)],
    ['markFailed', () => store.markFailed(requestId)],
    ['recordExecutionPatch', () => store.recordExecutionPatch(requestId, { ok: true })],
  ];
  for (const [name, call] of calls) {
    const result = call();
    assert.equal(result.ok, false, name);
    assert.equal(result.reason, 'compacted', name);
    assert.deepEqual(snapshotDir(file), before, `${name} wrote`);
  }
  assert.equal(store.get(requestId), null);
  assert.equal(store.getStatus(requestId).found, false);
  assert.deepEqual(store.list(), []);
});

test('S2-T1.1 validation failures return invalid_execution with zero writes', (t) => {
  const { store, file, requestId } = seedResolved(t);
  const before = snapshotDir(file);
  const invalidCases = [
    ['bad outcome', { outcome: 'done' }],
    ['summary wrong type', { outcome: 'applied', summary: 42 }],
    ['reported_by wrong type', { outcome: 'applied', reported_by: { a: 1 } }],
    ['execution_id bad pattern', { outcome: 'applied', execution_id: 'bad id!' }],
    ['execution_id too long', { outcome: 'applied', execution_id: 'e'.repeat(129) }],
    ['execution_id empty', { outcome: 'applied', execution_id: '' }],
    ['summary too long', { outcome: 'applied', summary: 's'.repeat(501) }],
    ['summary newline', { outcome: 'applied', summary: 'line1\nline2' }],
    ['summary control', { outcome: 'applied', summary: 'x\u0001y' }],
    ['reported_by too long', { outcome: 'applied', reported_by: 'r'.repeat(129) }],
    ['reported_by newline', { outcome: 'applied', reported_by: 'bot\nx' }],
  ];
  for (const [label, input] of invalidCases) {
    const result = store.recordExecution(requestId, { ...input, now: NOW_ISO });
    assert.equal(result.ok, false, label);
    assert.equal(result.reason, 'invalid_execution', label);
    assert.deepEqual(snapshotDir(file), before, `${label} wrote`);
  }
  // Empty/blank free-text values are invalid too.
  for (const summary of ['', '   ']) {
    const result = store.recordExecution(requestId, {
      outcome: 'applied',
      summary,
      now: NOW_ISO,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'invalid_execution');
  }
  assert.equal(store.get(requestId).status, 'resolved');

  // recordExecutionPatch validation failures.
  const patchBefore = snapshotDir(file);
  const patchInvalid = [
    { ok: 'yes' },
    { ok: false, error: 'e'.repeat(501) },
    { ok: false, error: 'line1\nline2' },
    { ok: false, error: 'bad\u0001text' },
  ];
  for (const input of patchInvalid) {
    const result = store.recordExecutionPatch(requestId, { ...input, now: NOW_ISO });
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.equal(result.reason, 'not_resolved', 'resolved rejects before validation');
  }
  // On an applied record, invalid patch inputs report invalid_execution.
  const appliedSeed = seedTerminal(t, 'applied');
  const appliedBefore = snapshotDir(appliedSeed.file);
  for (const input of patchInvalid) {
    const result = appliedSeed.store.recordExecutionPatch(appliedSeed.requestId, {
      ...input,
      now: NOW_ISO,
    });
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.equal(result.reason, 'invalid_execution', JSON.stringify(input));
    assert.deepEqual(snapshotDir(appliedSeed.file), appliedBefore);
  }
  assert.deepEqual(snapshotDir(file), patchBefore);
});

test('S2-T1.4 scrub-before-validate applies built-in redaction and injected scrubber', (t) => {
  const { store, file, requestId } = seedResolved(t);
  const result = store.recordExecution(requestId, {
    outcome: 'applied',
    summary:
      'done Bearer xyz123 token=abc123 password: hunter2 https://host.example/path?q=1',
    reported_by: 'bot token=reptoken',
    now: NOW_ISO,
  });
  assert.equal(result.ok, true);
  const persisted = store.get(requestId).execution;
  assert.match(persisted.summary, /\[REDACTED\]/);
  for (const secret of ['xyz123', 'abc123', 'hunter2', 'host.example', 'reptoken']) {
    assert.equal(persisted.summary.includes(secret), false, secret);
    assert.equal(persisted.reported_by.includes(secret), false, secret);
  }

  // Injected scrubber also runs at store boundary.
  const scrubFile = path.join(tmpDir(t), 'requests.json');
  const scrubId = 'req_scrub';
  writeRawRevision(
    scrubFile,
    scrubId,
    1,
    rawRecord(scrubId, 'resolved', {
      resolution: { choice_id: 'approve', resolved_at: PAST_ISO },
    }),
  );
  const scrubStore = new HitlRequestStore({
    filePath: scrubFile,
    scrubber: (text) => String(text).split('SECRET_TOKEN').join('[REDACTED]'),
    now: () => new Date(NOW_ISO),
  });
  const scrubbed = scrubStore.recordExecution(scrubId, {
    outcome: 'applied',
    summary: 'used SECRET_TOKEN',
    now: NOW_ISO,
  });
  assert.equal(scrubbed.ok, true);
  assert.equal(scrubStore.get(scrubId).execution.summary, 'used [REDACTED]');

  // Long secret shrinks under the 500 limit (raw input > 500).
  const shrinkFile = path.join(tmpDir(t), 'requests.json');
  const shrinkId = 'req_shrink';
  writeRawRevision(
    shrinkFile,
    shrinkId,
    1,
    rawRecord(shrinkId, 'resolved', {
      resolution: { choice_id: 'approve', resolved_at: PAST_ISO },
    }),
  );
  const longSecret = 'S'.repeat(50);
  const shrinkStore = new HitlRequestStore({
    filePath: shrinkFile,
    scrubber: (text) => String(text).split(longSecret).join('[REDACTED]'),
    now: () => new Date(NOW_ISO),
  });
  const raw = `${'a'.repeat(450)}${longSecret}${'b'.repeat(20)}`;
  assert.ok(raw.length > 500);
  const shrunk = shrinkStore.recordExecution(shrinkId, {
    outcome: 'applied',
    summary: raw,
    now: NOW_ISO,
  });
  assert.equal(shrunk.ok, true);
  const stored = shrinkStore.get(shrinkId).execution.summary;
  assert.equal(stored.includes(longSecret), false);
  assert.ok(stored.length <= 500);
  assert.match(stored, /\[REDACTED\]/);

  // Short secret expansion pushes a raw <=500 value over 500 -> rejected.
  const expandFile = path.join(tmpDir(t), 'requests.json');
  const expandId = 'req_expand';
  writeRawRevision(
    expandFile,
    expandId,
    1,
    rawRecord(expandId, 'resolved', {
      resolution: { choice_id: 'approve', resolved_at: PAST_ISO },
    }),
  );
  const expandStore = new HitlRequestStore({
    filePath: expandFile,
    scrubber: (text) => String(text).split('zz').join('[REDACTED]'),
    now: () => new Date(NOW_ISO),
  });
  const expandRaw = `${'x'.repeat(496)}zz`;
  assert.ok(expandRaw.length <= 500);
  const expanded = expandStore.recordExecution(expandId, {
    outcome: 'applied',
    summary: expandRaw,
    now: NOW_ISO,
  });
  assert.equal(expanded.ok, false);
  assert.equal(expanded.reason, 'invalid_execution');

  // Built-in token redaction expansion also rejects after scrubbing:
  // 491 x's + "token=abc" (9) = 500 raw, becomes 491 + "[REDACTED]" (10) = 501.
  const builtinCase = seedResolved(t, {}, { requestId: 'req_builtin_expand' });
  const builtinExpand = builtinCase.store.recordExecution('req_builtin_expand', {
    outcome: 'applied',
    summary: `${'x'.repeat(491)}token=abc`,
    now: NOW_ISO,
  });
  assert.equal(builtinExpand.ok, false);
  assert.equal(builtinExpand.reason, 'invalid_execution');
  assert.equal(builtinCase.store.get('req_builtin_expand').status, 'resolved');

  // Control chars are rejected even after scrubbing runs.
  const controlCase = seedResolved(t, {}, { requestId: 'req_control_after_scrub' });
  const controlAfterScrub = controlCase.store.recordExecution(
    'req_control_after_scrub',
    {
      outcome: 'applied',
      summary: 'ok\u0007SECRET',
      now: NOW_ISO,
    },
  );
  assert.equal(controlAfterScrub.ok, false);
  assert.equal(controlAfterScrub.reason, 'invalid_execution');
  assert.equal(controlCase.store.get('req_control_after_scrub').status, 'resolved');
  assert.equal(revFiles(controlCase.file, 'req_control_after_scrub').length, 1);
  assert.equal(revFiles(file, requestId).length, 2);
});

test('S2-T1.1 recordExecutionPatch records patch metadata and is guarded', (t) => {
  const { store, file, requestId } = seedTerminal(t, 'applied');
  const failedPatch = store.recordExecutionPatch(requestId, {
    ok: false,
    error: 'Bearer abc123 request failed\nstack line',
    now: NOW_ISO,
  });
  // Newlines are rejected even after scrubbing (store rejects multi-line).
  assert.equal(failedPatch.ok, false);
  assert.equal(failedPatch.reason, 'invalid_execution');

  const failedPatchOneLine = store.recordExecutionPatch(requestId, {
    ok: false,
    error: 'request failed token=abc123',
    now: NOW_ISO,
  });
  assert.equal(failedPatchOneLine.ok, true);
  let record = store.get(requestId);
  assert.equal(record.status, 'applied');
  assert.equal(record.execution.card_patched_at, null);
  assert.equal(record.execution.card_patch_error, 'request failed [REDACTED]');
  assert.equal(record.execution.card_patch_error.includes('abc123'), false);

  const repaired = store.recordExecutionPatch(requestId, { ok: true, now: NOW_ISO });
  assert.equal(repaired.ok, true);
  record = store.get(requestId);
  assert.equal(record.execution.card_patched_at, NOW_ISO);
  assert.equal(record.execution.card_patch_error, null);
  assert.equal(revFiles(file, requestId).length, 3);
});

test('S2-T1.1 legacy records read execution:null and can be marked after lazy import', (t) => {
  const dir = tmpDir(t);
  const legacyFile = path.join(dir, 'requests.json');
  const request = normalized({ request_id: 'req_legacy_r' });
  const legacyRecord = {
    request_id: 'req_legacy_r',
    status: 'resolved',
    request,
    message_id: 'om_legacy',
    chat_id: 'oc_test',
    created_at: PAST_ISO,
    expires_at: null,
    processing: null,
    last_error: null,
    resolution: { choice_id: 'approve', resolved_at: PAST_ISO },
    updated_at: PAST_ISO,
  };
  fs.writeFileSync(
    legacyFile,
    `${JSON.stringify({ version: 1, updated_at: PAST_ISO, requests: { req_legacy_r: legacyRecord } })}\n`,
    'utf8',
  );
  const store = new HitlRequestStore({
    filePath: legacyFile,
    now: () => new Date(NOW_ISO),
  });
  assert.equal(store.get('req_legacy_r').execution, null);
  assert.equal(store.getStatus('req_legacy_r').execution, null);
  assert.equal(store.getStatus('req_legacy_r').decision_resolved, true);
  assert.equal(fs.existsSync(storeDir(legacyFile)), false);

  const marked = store.markApplied('req_legacy_r', {
    summary: 'legacy done',
    now: NOW_ISO,
  });
  assert.equal(marked.ok, true);
  assert.equal(marked.record.status, 'applied');
  assert.equal(marked.record.execution.summary, 'legacy done');
  assert.equal(marked.record.resolution.choice_id, 'approve');
  // Legacy transition publishes revision 2 after the lazy rev 1 import.
  assert.equal(revFiles(legacyFile, 'req_legacy_r').length, 2);
});

function runProcess(script, env) {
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

async function runBarrierChildren(dir, childDefs) {
  const readyDir = path.join(dir, 'ready');
  const barrier = path.join(dir, 'barrier');
  fs.mkdirSync(readyDir, { recursive: true });
  const spawns = childDefs.map((def) => {
    const script = `
import fs from 'node:fs';
import path from 'node:path';
import { HitlRequestStore } from ${JSON.stringify(STORE_MODULE_URL)};
const store = new HitlRequestStore({ filePath: process.env.STORE_PATH, now: () => new Date(process.env.FIXED_NOW) });
fs.writeFileSync(path.join(process.env.READY_DIR, process.env.CHILD_ID + '.ready'), '1');
while (!fs.existsSync(process.env.BARRIER_PATH)) {
  await new Promise((resolve) => setTimeout(resolve, 2));
}
${def.body}
`;
    return runProcess(script, {
      STORE_PATH: path.join(dir, 'requests.json'),
      FIXED_NOW: NOW_ISO,
      READY_DIR: readyDir,
      BARRIER_PATH: barrier,
      CHILD_ID: def.id,
      ...(def.env ?? {}),
    });
  });
  const deadline = Date.now() + 15_000;
  for (;;) {
    const ready = fs.existsSync(readyDir) ? fs.readdirSync(readyDir).length : 0;
    if (ready >= childDefs.length) break;
    if (Date.now() > deadline) throw new Error('children did not become ready');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  fs.writeFileSync(barrier, 'go');
  const results = await Promise.all(spawns);
  for (const [index, result] of results.entries()) {
    assert.equal(
      result.code,
      0,
      `child ${childDefs[index].id} failed: ${result.stderr}`,
    );
  }
  return results.map((result) => {
    const lines = result.stdout.trim().split('\n').filter(Boolean);
    return lines.length ? JSON.parse(lines[lines.length - 1]) : null;
  });
}

test('S2-T1.1 barrier: concurrent applied vs failed reports have exactly one winner', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const requestId = 'req_race';
  writeRawRevision(
    file,
    requestId,
    1,
    rawRecord(requestId, 'resolved', {
      resolution: { choice_id: 'approve', resolved_at: PAST_ISO },
    }),
  );
  const results = await runBarrierChildren(dir, [
    {
      id: 'applied',
      body: `const r = store.recordExecution('req_race', { outcome: 'applied', execution_id: 'exec-a', now: process.env.FIXED_NOW }); console.log(JSON.stringify({ status: r.record?.status ?? null, result: r }));`,
    },
    {
      id: 'failed',
      body: `const r = store.recordExecution('req_race', { outcome: 'failed', execution_id: 'exec-f', now: process.env.FIXED_NOW }); console.log(JSON.stringify({ status: r.record?.status ?? null, result: r }));`,
    },
  ]);
  const winners = results.filter((entry) => entry.result.ok === true);
  const losers = results.filter((entry) => entry.result.ok !== true);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.equal(winners[0].result.changed, true);
  const finalStatus = winners[0].result.record.status;
  assert.ok(finalStatus === 'applied' || finalStatus === 'failed');
  const expectedLoserReason =
    finalStatus === 'applied' ? 'already_applied' : 'already_failed';
  assert.equal(losers[0].result.reason, expectedLoserReason);
  const revisions = revFiles(file, requestId);
  assert.equal(revisions.length, 2);
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  assert.equal(store.get(requestId).status, finalStatus);
});

test('R1-F1 guard order: existence and terminal guards precede malformed input', (t) => {
  const now = () => new Date(NOW_ISO);
  const malformedExecs = [
    ['bad outcome', { outcome: 'done' }],
    ['bad summary type', { outcome: 'applied', summary: 42 }],
    ['bad summary newline', { outcome: 'applied', summary: 'bad\n' }],
    ['bad execution id', { outcome: 'applied', execution_id: 'bad space' }],
    ['bad reported_by', { outcome: 'applied', reported_by: 'bad\u0001' }],
  ];

  // Missing id: existence guard wins before any input validation (no throw).
  const missingFile = path.join(tmpDir(t), 'requests.json');
  const missingStore = new HitlRequestStore({ filePath: missingFile, now });
  for (const [label, exec] of malformedExecs) {
    const recorded = missingStore.recordExecution('req_missing', {
      ...exec,
      now: NOW_ISO,
    });
    assert.equal(recorded.ok, false, `missing recordExecution ${label}`);
    assert.equal(recorded.reason, 'not_found', `missing recordExecution ${label}`);
  }
  for (const exec of ['not-object', { summary: 'bad\n' }, { execution_id: 'bad space' }]) {
    const applied = missingStore.markApplied('req_missing', exec);
    const failed = missingStore.markFailed('req_missing', exec);
    assert.equal(applied.reason, 'not_found', `missing markApplied ${JSON.stringify(exec)}`);
    assert.equal(failed.reason, 'not_found', `missing markFailed ${JSON.stringify(exec)}`);
  }
  const missingInvalidate = missingStore.invalidate('req_missing', { reason: 'bad\n' });
  const missingCancel = missingStore.cancel('req_missing', { reason: 'bad\n' });
  assert.equal(missingInvalidate.reason, 'not_found');
  assert.equal(missingCancel.reason, 'not_found');
  assert.equal(fs.existsSync(storeDir(missingFile)), false);

  // Compacted tombstone: fails closed with compacted before any input validation.
  const compactFile = path.join(tmpDir(t), 'requests.json');
  const compactId = 'req_compacted_r1';
  writeRawRevision(
    compactFile,
    compactId,
    1,
    rawRecord(compactId, 'compacted', { compacted_at: PAST_ISO }),
  );
  const compactStore = new HitlRequestStore({ filePath: compactFile, now });
  const compactBefore = snapshotDir(compactFile);
  const compactCalls = [
    ['recordExecution', () => compactStore.recordExecution(compactId, { outcome: 'applied', summary: 'bad\n', now: NOW_ISO })],
    ['markApplied', () => compactStore.markApplied(compactId, 'not-object')],
    ['markFailed', () => compactStore.markFailed(compactId, { summary: 42 })],
    ['invalidate', () => compactStore.invalidate(compactId, { reason: 'bad\n' })],
    ['cancel', () => compactStore.cancel(compactId, { reason: 'bad\n' })],
  ];
  for (const [name, call] of compactCalls) {
    const result = call();
    assert.equal(result.ok, false, name);
    assert.equal(result.reason, 'compacted', name);
  }
  assert.deepEqual(snapshotDir(compactFile), compactBefore);

  // 9-status matrix with malformed input.
  for (const status of ['resolved', 'applied', 'failed', 'expired', 'invalidated', 'cancelled']) {
    const { store, file, requestId } = seedTerminal(t, status);
    const before = snapshotDir(file);

    if (status === 'resolved') {
      for (const [label, exec] of malformedExecs) {
        const result = store.recordExecution(requestId, { ...exec, now: NOW_ISO });
        assert.equal(result.ok, false, `resolved ${label}`);
        assert.equal(result.reason, 'invalid_execution', `resolved ${label}`);
      }
      assert.equal(store.markApplied(requestId, 'not-object').reason, 'invalid_execution');
      assert.equal(store.markFailed(requestId, { summary: 'bad\n' }).reason, 'invalid_execution');
      const inv = store.invalidate(requestId, { reason: 'bad\n' });
      const can = store.cancel(requestId, { reason: 'bad\n' });
      assert.equal(inv.reason, 'already_resolved');
      assert.equal(can.reason, 'already_resolved');
      assert.deepEqual(snapshotDir(file), before);
      continue;
    }

    if (status === 'applied' || status === 'failed') {
      const expectedTerminal = status === 'applied' ? 'already_applied' : 'already_failed';
      // Exception (b) idempotent replay ignores malformed unused free text.
      const replay = store.recordExecution(requestId, {
        outcome: status,
        summary: 'bad\n',
        reported_by: 'bad\u0001',
        now: NOW_ISO,
      });
      assert.equal(replay.ok, true, `${status} idempotent malformed summary`);
      assert.equal(replay.idempotent, true);
      assert.equal(replay.already, true);
      // Same outcome, unequal (malformed) execution_id -> truth-table conflict.
      const conflict = store.recordExecution(requestId, {
        outcome: status,
        execution_id: 'bad space',
        summary: 'bad\n',
        now: NOW_ISO,
      });
      assert.equal(conflict.reason, 'execution_conflict', `${status} malformed id`);
      // Wrong/missing outcome defaults to terminal rejection before validation.
      for (const badOutcome of ['done', undefined]) {
        const terminalDefault = store.recordExecution(requestId, {
          outcome: badOutcome,
          summary: 'bad\n',
          now: NOW_ISO,
        });
        assert.equal(terminalDefault.reason, expectedTerminal, `${status} outcome ${badOutcome}`);
      }
      const opposite = store.recordExecution(requestId, {
        outcome: status === 'applied' ? 'failed' : 'applied',
        summary: 'bad\n',
        now: NOW_ISO,
      });
      assert.equal(opposite.reason, expectedTerminal, `${status} opposite malformed`);

      const sameMethod = status === 'applied' ? 'markApplied' : 'markFailed';
      const otherMethod = status === 'applied' ? 'markFailed' : 'markApplied';
      const sameWrapper = store[sameMethod](requestId, { summary: 'bad\n' });
      assert.equal(sameWrapper.ok, true, `${status} ${sameMethod} malformed summary`);
      assert.equal(sameWrapper.idempotent, true);
      const otherWrapper = store[otherMethod](requestId, { summary: 'bad\n' });
      assert.equal(otherWrapper.reason, expectedTerminal, `${status} ${otherMethod}`);
      assert.equal(store[sameMethod](requestId, 'not-object').reason, expectedTerminal);

      const inv = store.invalidate(requestId, { reason: 'bad\n' });
      const can = store.cancel(requestId, { reason: 'bad\n' });
      assert.equal(inv.reason, TERMINAL_REASONS[status]);
      assert.equal(can.reason, TERMINAL_REASONS[status]);
      assert.deepEqual(snapshotDir(file), before);
      continue;
    }

    for (const [label, exec] of malformedExecs) {
      const result = store.recordExecution(requestId, { ...exec, now: NOW_ISO });
      assert.equal(result.reason, 'not_resolved', `${status} recordExecution ${label}`);
    }
    assert.equal(store.markApplied(requestId, 'not-object').reason, 'not_resolved');
    assert.equal(store.markFailed(requestId, { summary: 'bad\n' }).reason, 'not_resolved');
    const inv = store.invalidate(requestId, { reason: 'bad\n' });
    const can = store.cancel(requestId, { reason: 'bad\n' });
    if (status === 'invalidated') assert.equal(inv.ok, true);
    else assert.equal(inv.reason, TERMINAL_REASONS[status]);
    if (status === 'cancelled') assert.equal(can.ok, true);
    else assert.equal(can.reason, TERMINAL_REASONS[status]);
    assert.deepEqual(snapshotDir(file), before);
  }

  // Non-terminal pending/processing: malformed input validation runs after guards.
  for (const status of ['pending', 'processing']) {
    const file = path.join(tmpDir(t), 'requests.json');
    const requestId = `req_${status}_r1`;
    writeRawRevision(file, requestId, 1, rawRecord(requestId, status));
    const store = new HitlRequestStore({ filePath: file, now });
    const before = snapshotDir(file);
    assert.equal(
      store.recordExecution(requestId, { outcome: 'applied', summary: 'bad\n', now: NOW_ISO }).reason,
      'not_resolved',
    );
    assert.equal(store.markApplied(requestId, 'not-object').reason, 'not_resolved');
    assert.equal(store.markFailed(requestId, { summary: 42 }).reason, 'not_resolved');
    assert.throws(() => store.invalidate(requestId, { reason: 'bad\n' }), /C0\/C1/);
    assert.throws(() => store.cancel(requestId, { reason: 'bad\n' }), /C0\/C1/);
    assert.deepEqual(snapshotDir(file), before);
  }
});
