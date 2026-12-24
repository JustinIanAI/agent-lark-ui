import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  COMPACT_AFTER_RECORDS,
  COMPACTED_STATUS,
  HitlRequestStore,
} from '../src/hitl-store.mjs';

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

test('HitlRequestStore caches compacted tombstones and avoids re-scanning them on subsequent writes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-compact-perf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  fs.mkdirSync(storeDir, { recursive: true });

  // Seed COMPACT_AFTER_RECORDS + 50 permanent tombstone files.
  const totalTombstones = COMPACT_AFTER_RECORDS + 50;
  for (let i = 0; i < totalTombstones; i += 1) {
    const id = `req_old_${i}`;
    const hash = sha256Hex(id);
    const file = path.join(storeDir, `r-${hash}.r000001.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({
        store_version: 2,
        revision: 1,
        write_id: `w-${i}`,
        record: {
          request_id: id,
          status: COMPACTED_STATUS,
          compacted_at: '2026-12-01T00:00:00.000Z',
        },
      }),
    );
  }

  const store = new HitlRequestStore({ filePath: storePath });

  // First write discovers & caches compacted tombstones (stays under 3s SLA).
  const t0 = Date.now();
  store.register({
    request_id: 'req_new_1',
    source_bot: 'assistant',
    kind: 'approval',
    title: 'New request 1',
    summary: 'Perf check',
    options: [
      { id: 'approve', label: 'Approve' },
      { id: 'reject', label: 'Reject' },
    ],
  });
  const firstWriteMs = Date.now() - t0;

  // Subsequent writes must be dramatically faster because tombstones are cached
  // and excluded from COMPACT_AFTER_RECORDS threshold counting.
  const t1 = Date.now();
  for (let i = 2; i <= 21; i += 1) {
    store.register({
      request_id: `req_new_${i}`,
      source_bot: 'assistant',
      kind: 'approval',
      title: `New request ${i}`,
      summary: 'Perf check',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    });
  }
  const twentyWritesMs = Date.now() - t1;

  assert.equal(store.get('req_new_21').status, 'pending');
  assert.equal(store.get('req_old_0'), null);
  assert.ok(
    firstWriteMs < 3000,
    `first write with ${totalTombstones} tombstones should stay <3s, got ${firstWriteMs}ms`,
  );
  assert.ok(
    twentyWritesMs < 1000,
    `20 subsequent writes should stay <1s with tombstone cache, got ${twentyWritesMs}ms`,
  );
});
