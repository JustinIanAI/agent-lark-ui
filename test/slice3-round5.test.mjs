import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HitlRequestStore, normalizeDecisionRequest } from '../src/index.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-s3r5-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function normalized(overrides = {}) {
  return normalizeDecisionRequest({
    request_id: 'req_r5',
    source_bot: 'router',
    kind: 'approval',
    title: 'Round 5 regression',
    summary: 'Review this decision.',
    ...overrides,
  });
}

test('P1-1 store operations leave no external lock, reclaim or claim artifacts', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file });
  store.register(normalized(), { message_id: 'om_r5', chat_id: 'oc_r5' });
  store.beginProcessing('req_r5', { choice_id: 'approve' });
  store.rollbackPending('req_r5', { reason: 'failed delivery' });
  store.invalidate('req_r5', { reason: 'superseded' });
  const entries = fs.readdirSync(path.dirname(file));
  assert.deepEqual(entries, ['requests.json.d']);
  const all = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full);
      else all.push(name);
    }
  };
  walk(path.join(path.dirname(file), 'requests.json.d'));
  assert.equal(
    all.some((name) => /lock|reclaim|claim|\.tmp/i.test(name)),
    false,
  );
});

test('P1-2 no claim file is created by beginProcessing and strict lease fencing holds', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file });
  store.register(normalized(), { message_id: 'om_r5', chat_id: 'oc_r5' });
  const begun = store.beginProcessing('req_r5', { choice_id: 'approve' });
  assert.equal(begun.ok, true);
  assert.equal(begun.record.processing.lease_id.length >= 8, true);
  assert.equal(typeof begun.record.processing.lease_expires_at, 'string');
  const wrong = store.commitResolved('req_r5', { choice_id: 'approve' }, { lease_id: 'wrong' });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.reason, 'lease_mismatch');
  const names = fs.readdirSync(`${file}.d`);
  assert.equal(
    names.some((name) => /claim|lock|reclaim/i.test(name)),
    false,
  );
});
