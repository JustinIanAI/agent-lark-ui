import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { COMPACT_AFTER_RECORDS, COMPACTED_STATUS, HitlRequestStore, HitlStoreError } from '../src/hitl-store.mjs';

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

test('Rule A crash-window orphan safety during subject generation pruning', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-prune-rule-a-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  const subject = 'pr:acme/service#prune-rule-a';
  const subjectHash = sha256Hex(subject);
  const subjectShardDir = path.join(storeDir, 'subjects', subjectHash.slice(0, 2));
  fs.mkdirSync(subjectShardDir, { recursive: true, mode: 0o700 });

  const nowIso = '2026-12-20T12:00:00.000Z';
  const store = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date(nowIso),
  });

  // Seed 65 historical terminal generations (g1..g65) strictly below Gmax.
  for (let g = 1; g <= 65; g += 1) {
    const id = `req_hist_${g}`;
    const hash = sha256Hex(id);
    const revDir = path.join(storeDir, g <= 30 ? 'tombstones' : 'active', hash.slice(0, 2));
    fs.mkdirSync(revDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(revDir, `r-${hash}.r000001.json`),
      JSON.stringify({
        store_version: 2,
        revision: 1,
        write_id: `w-hist-${g}`,
        record:
          g <= 30
            ? {
                request_id: id,
                status: COMPACTED_STATUS,
                compacted_at: '2026-12-19T00:00:00.000Z',
              }
            : {
                request_id: id,
                status: 'invalidated',
                subject_id: subject,
                subject_generation: g,
                request: {
                  request_id: id,
                  subject_id: subject,
                  subject_revision: `rev_${g}`,
                },
                updated_at: '2026-12-19T00:00:00.000Z',
              },
      }),
    );
    fs.writeFileSync(
      path.join(subjectShardDir, `s-${subjectHash}.g${String(g).padStart(6, '0')}.json`),
      JSON.stringify({
        store_version: 2,
        generation: g,
        subject_id: subject,
        request_id: id,
        subject_revision: `rev_${g}`,
        created_at: '2026-12-19T00:00:00.000Z',
      }),
    );
  }

  // Register a new bound generation (g66) via registerAndSupersede, which
  // exceeds PRUNE_SUBJECT_GENERATIONS_THRESHOLD (64) and triggers pruning.
  // First plant a Rule A crash-window orphan at g67 (unbound pending request)
  // AND an older non-terminal pending request at g68? Wait: plant unbound orphan
  // at g70 (> bound Gmax) so it MUST be preserved per Rule A.
  store.register(
    {
      request_id: 'req_orphan_rule_a',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Orphan',
      summary: 'Crash-window orphan',
      subject_id: subject,
      subject_revision: 'rev_orphan',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_orphan', chat_id: 'oc_1' },
  );
  fs.writeFileSync(
    path.join(subjectShardDir, `s-${subjectHash}.g000070.json`),
    JSON.stringify({
      store_version: 2,
      generation: 70,
      subject_id: subject,
      request_id: 'req_orphan_rule_a',
      subject_revision: 'rev_orphan',
      created_at: nowIso,
    }),
  );

  // Trigger registerAndSupersede: allocates g71 (highest + 1), binds g71 as Gmax,
  // and prunes terminal/compacted generations strictly below g71 while keeping
  // g71 (active bound Gmax) and any non-terminal/orphan records.
  // Also test an unbound orphan ABOVE Gmax by planting g75 before triggering compaction.
  const bound = store.registerAndSupersede(
    {
      request_id: 'req_current_71',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Current 71',
      summary: 'Latest bound',
      subject_id: subject,
      subject_revision: 'rev_71',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_71', chat_id: 'oc_1' },
    { now: nowIso },
  );
  assert.equal(bound.ok, true);
  assert.equal(bound.record.subject_generation, 71);

  // Terminal generations strictly below Gmax=71 are pruned in a bounded batch
  // (highest obsolete generations pruned first), while active bound Gmax=71 is preserved.
  const remaining = fs.readdirSync(subjectShardDir).sort();
  assert.equal(remaining.includes(`s-${subjectHash}.g000065.json`), false);
  assert.equal(remaining.includes(`s-${subjectHash}.g000040.json`), false);
  assert.ok(remaining.length < 40, `expected bounded batch pruning, remaining=${remaining.length}`);
  // Active bound Gmax=71 is preserved.
  assert.equal(remaining.includes(`s-${subjectHash}.g000071.json`), true);
  // Now plant an unbound crash-window orphan ABOVE Gmax (g75) and verify
  // subsequent pruning preserves both Gmax and g75 (Rule A).
  store.register(
    {
      request_id: 'req_orphan_above',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Orphan above Gmax',
      summary: 'Rule A orphan above Gmax',
      subject_id: subject,
      subject_revision: 'rev_75',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_75', chat_id: 'oc_1' },
  );
  fs.writeFileSync(
    path.join(subjectShardDir, `s-${subjectHash}.g000075.json`),
    JSON.stringify({
      store_version: 2,
      generation: 75,
      subject_id: subject,
      request_id: 'req_orphan_above',
      subject_revision: 'rev_75',
      created_at: nowIso,
    }),
  );
  // Re-calling registerAndSupersede for bound req_current_71 must not invalidate
  // req_orphan_above (Rule A) and must not prune g75.
  const idempotent = store.registerAndSupersede(
    {
      request_id: 'req_current_71',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Current 71',
      summary: 'Latest bound',
      subject_id: subject,
      subject_revision: 'rev_71',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_71', chat_id: 'oc_1' },
    { now: nowIso },
  );
  assert.equal(idempotent.ok, true);
  assert.equal(store.get('req_orphan_above').status, 'pending');
  assert.equal(fs.existsSync(path.join(subjectShardDir, `s-${subjectHash}.g000075.json`)), true);
});

test('sharded store keeps cold/warm beginProcessing <50ms, registerAndSupersede <100ms, and getStatus <2ms at 10,000 tombstones + 200 generations', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-shard-bench-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  const subject = 'pr:acme/service#bench-200';
  const subjectHash = sha256Hex(subject);
  const subjectShard = path.join(storeDir, 'subjects', subjectHash.slice(0, 2));
  fs.mkdirSync(subjectShard, { recursive: true, mode: 0o700 });

  // Pre-create 256 tombstone shards and seed 10,000 compacted tombstones.
  for (let b = 0; b < 256; b += 1) {
    fs.mkdirSync(path.join(storeDir, 'tombstones', b.toString(16).padStart(2, '0')), { recursive: true, mode: 0o700 });
  }
  for (let i = 0; i < 10_000; i += 1) {
    const id = `req_tomb_${i}`;
    const hash = sha256Hex(id);
    const tombFile = path.join(storeDir, 'tombstones', hash.slice(0, 2), `r-${hash}.r000002.json`);
    fs.writeFileSync(
      tombFile,
      JSON.stringify({
        store_version: 2,
        revision: 2,
        write_id: `w-tomb-${i}`,
        record: {
          request_id: id,
          status: COMPACTED_STATUS,
          compacted_at: '2026-12-01T00:00:00.000Z',
        },
      }),
    );
  }
  // Seed 200 historical subject generations pointing to compacted tombstones.
  for (let g = 1; g <= 200; g += 1) {
    fs.writeFileSync(
      path.join(subjectShard, `s-${subjectHash}.g${String(g).padStart(6, '0')}.json`),
      JSON.stringify({
        store_version: 2,
        generation: g,
        subject_id: subject,
        request_id: `req_tomb_${g}`,
        subject_revision: `rev_${g}`,
        created_at: '2026-12-01T00:00:00.000Z',
      }),
    );
  }

  const seedStore = new HitlRequestStore({ filePath: storePath });
  seedStore.register(
    {
      request_id: 'req_cold_cb',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Cold callback target',
      summary: 'Test cold beginProcessing',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_cold', chat_id: 'oc_1' },
  );
  seedStore.register(
    {
      request_id: 'req_warm_cb',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Warm callback target',
      summary: 'Test warm beginProcessing',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_warm', chat_id: 'oc_1' },
  );

  // Cold beginProcessing (fresh store instance, zero tombstone parsing).
  const tColdBegin = performance.now();
  const coldStore = new HitlRequestStore({ filePath: storePath });
  const coldBegin = coldStore.beginProcessing('req_cold_cb', {
    operator_id: 'ou_1',
    choice_id: 'approve',
  });
  const coldBeginMs = performance.now() - tColdBegin;
  assert.equal(coldBegin.ok, true);
  assert.ok(coldBeginMs < 50, `cold beginProcessing must stay <50ms, got ${coldBeginMs.toFixed(2)}ms`);

  // Warm beginProcessing.
  const tWarmBegin = performance.now();
  const warmBegin = coldStore.beginProcessing('req_warm_cb', {
    operator_id: 'ou_1',
    choice_id: 'approve',
  });
  const warmBeginMs = performance.now() - tWarmBegin;
  assert.equal(warmBegin.ok, true);
  assert.ok(warmBeginMs < 50, `warm beginProcessing must stay <50ms, got ${warmBeginMs.toFixed(2)}ms`);

  // Cold registerAndSupersede with 200 historical generations + 10,000 tombstones.
  const tColdSup = performance.now();
  const coldSupStore = new HitlRequestStore({ filePath: storePath });
  const coldSup = coldSupStore.registerAndSupersede(
    {
      request_id: 'req_sup_201',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Supersede 201',
      summary: 'Cold supersede',
      subject_id: subject,
      subject_revision: 'rev_201',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_201', chat_id: 'oc_1' },
  );
  const coldSupMs = performance.now() - tColdSup;
  assert.equal(coldSup.ok, true);
  assert.equal(coldSup.record.subject_generation, 201);
  assert.ok(coldSupMs < 100, `cold registerAndSupersede must stay <100ms, got ${coldSupMs.toFixed(2)}ms`);

  // Warm registerAndSupersede (historical generations were pruned on first supersede).
  const tWarmSup = performance.now();
  const warmSup = coldSupStore.registerAndSupersede(
    {
      request_id: 'req_sup_202',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Supersede 202',
      summary: 'Warm supersede',
      subject_id: subject,
      subject_revision: 'rev_202',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_202', chat_id: 'oc_1' },
  );
  const warmSupMs = performance.now() - tWarmSup;
  assert.equal(warmSup.ok, true);
  assert.equal(warmSup.record.subject_generation, 202);
  assert.deepEqual(
    warmSup.superseded.map((entry) => entry.request_id),
    ['req_sup_201'],
  );
  assert.ok(warmSupMs < 100, `warm registerAndSupersede must stay <100ms, got ${warmSupMs.toFixed(2)}ms`);

  // Average getStatus poll latency across 50 polls.
  const tPoll = performance.now();
  for (let i = 0; i < 50; i += 1) {
    const st = coldSupStore.getStatus('req_sup_202');
    assert.equal(st.found, true);
    assert.equal(st.status, 'pending');
  }
  const avgGetStatusMs = (performance.now() - tPoll) / 50;
  assert.ok(avgGetStatusMs < 2, `getStatus average must stay <2ms, got ${avgGetStatusMs.toFixed(2)}ms`);
});

test('transparent flat v2 store read fallback preserves pure-read semantics and upgrades cleanly on write', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-flat-fallback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });

  const subject = 'pr:acme/service#flat';
  const flatActiveId = 'req_flat_active';
  const flatTombId = 'req_flat_tomb';
  const activeHash = sha256Hex(flatActiveId);
  const tombHash = sha256Hex(flatTombId);
  const subjectHash = sha256Hex(subject);

  // Seed legacy flat files directly in <file>.d/ (no active/, tombstones/, subjects/).
  fs.writeFileSync(
    path.join(storeDir, `r-${activeHash}.r000001.json`),
    JSON.stringify({
      store_version: 2,
      revision: 1,
      write_id: 'w-flat-1',
      record: {
        request_id: flatActiveId,
        status: 'pending',
        subject_id: subject,
        subject_generation: 1,
        message_id: 'om_flat_1',
        chat_id: 'oc_flat',
        request: {
          request_id: flatActiveId,
          subject_id: subject,
          subject_revision: 'rev1',
        },
        created_at: '2026-12-10T00:00:00.000Z',
        updated_at: '2026-12-10T00:00:00.000Z',
      },
    }),
  );
  fs.writeFileSync(
    path.join(storeDir, `r-${tombHash}.r000001.json`),
    JSON.stringify({
      store_version: 2,
      revision: 1,
      write_id: 'w-flat-tomb',
      record: {
        request_id: flatTombId,
        status: COMPACTED_STATUS,
        compacted_at: '2026-12-10T00:00:00.000Z',
      },
    }),
  );
  fs.writeFileSync(
    path.join(storeDir, `s-${subjectHash}.g000001.json`),
    JSON.stringify({
      store_version: 2,
      generation: 1,
      subject_id: subject,
      request_id: flatActiveId,
      subject_revision: 'rev1',
      created_at: '2026-12-10T00:00:00.000Z',
    }),
  );

  // Pure reads must work transparently with zero writes or directory creation.
  const reader = new HitlRequestStore({ filePath: storePath });
  assert.equal(reader.get(flatActiveId).status, 'pending');
  assert.equal(reader.getStatus(flatActiveId).found, true);
  assert.equal(reader.get(flatTombId), null);
  assert.equal(
    reader
      .list()
      .map((r) => r.request_id)
      .join(','),
    flatActiveId,
  );
  assert.equal(fs.existsSync(path.join(storeDir, 'active')), false);
  assert.equal(fs.existsSync(path.join(storeDir, 'tombstones')), false);
  assert.equal(fs.existsSync(path.join(storeDir, 'subjects')), false);

  // Write path supersedes the flat record and allocates generation 2 in subjects/<shard>/.
  const next = reader.registerAndSupersede(
    {
      request_id: 'req_sharded_2',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Sharded 2',
      summary: 'Supersedes flat',
      subject_id: subject,
      subject_revision: 'rev2',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_2', chat_id: 'oc_flat' },
  );
  assert.equal(next.ok, true);
  assert.equal(next.record.subject_generation, 2);
  assert.deepEqual(
    next.superseded.map((entry) => entry.request_id),
    [flatActiveId],
  );
  assert.equal(reader.get(flatActiveId).status, 'invalidated');
  assert.equal(reader.get('req_sharded_2').status, 'pending');
});

test('regression benchmark: 2,005 terminal records across 256 active shards keeps beginProcessing <5ms p95 with zero inline shard scans', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-2005-bench-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  const activeRoot = path.join(storeDir, 'active');

  const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
  const oldBaseMs = nowMs - 48 * 3600_000;

  // Pre-create all 256 active shard directories and seed 2,005 eligible terminal records.
  for (let b = 0; b < 256; b += 1) {
    fs.mkdirSync(path.join(activeRoot, b.toString(16).padStart(2, '0')), { recursive: true, mode: 0o700 });
  }
  const totalTerminal = COMPACT_AFTER_RECORDS + 5;
  for (let i = 0; i < totalTerminal; i += 1) {
    const id = `req_term_${String(i).padStart(4, '0')}`;
    const hash = sha256Hex(id);
    const shardDir = path.join(activeRoot, hash.slice(0, 2));
    fs.writeFileSync(
      path.join(shardDir, `r-${hash}.r000001.json`),
      JSON.stringify({
        store_version: 2,
        revision: 1,
        write_id: `w-term-${i}`,
        record: {
          request_id: id,
          status: 'invalidated',
          created_at: new Date(oldBaseMs + i * 1000).toISOString(),
          updated_at: new Date(oldBaseMs + i * 1000).toISOString(),
          expires_at: null,
          processing: null,
          resolution: null,
          execution: null,
          request: { request_id: id },
        },
      }),
    );
  }

  // Seed 20 pending requests to benchmark beginProcessing.
  const sampleCount = 20;
  for (let i = 0; i < sampleCount; i += 1) {
    const id = `req_live_${String(i).padStart(2, '0')}`;
    const hash = sha256Hex(id);
    const shardDir = path.join(activeRoot, hash.slice(0, 2));
    fs.writeFileSync(
      path.join(shardDir, `r-${hash}.r000001.json`),
      JSON.stringify({
        store_version: 2,
        revision: 1,
        write_id: `w-live-${i}`,
        record: {
          request_id: id,
          status: 'pending',
          created_at: new Date(nowMs - 1_000).toISOString(),
          updated_at: new Date(nowMs - 1_000).toISOString(),
          expires_at: null,
          processing: null,
          resolution: null,
          execution: null,
          request: { request_id: id },
        },
      }),
    );
  }

  const store = new HitlRequestStore({ filePath: storePath, now: () => new Date(nowMs) });
  const originalReaddirSync = fs.readdirSync;
  const activeRootResolved = path.resolve(activeRoot);
  let activeRootScans = 0;
  /** @type {any} */ (fs).readdirSync = (target, ...rest) => {
    if (path.resolve(String(target)) === activeRootResolved) {
      activeRootScans += 1;
    }
    return originalReaddirSync(target, ...rest);
  };

  const samples = [];
  const fsyncSamples = [];
  const originalFsyncSync = fs.fsyncSync;
  /** @type {any} */ (fs).fsyncSync = (fd) => {
    const f0 = performance.now();
    const out = originalFsyncSync(fd);
    fsyncSamples.push(performance.now() - f0);
    return out;
  };
  try {
    for (let i = 0; i < sampleCount; i += 1) {
      const id = `req_live_${String(i).padStart(2, '0')}`;
      const fsyncBefore = fsyncSamples.length;
      const t0 = performance.now();
      const res = store.beginProcessing(id, { operator_id: 'ou_bench', choice_id: 'approve' });
      const elapsed = performance.now() - t0;
      const fsyncMs = fsyncSamples.slice(fsyncBefore).reduce((sum, v) => sum + v, 0);
      assert.equal(res.ok, true);
      samples.push({ elapsed, nonFsyncMs: Math.max(0, elapsed - fsyncMs) });
    }
  } finally {
    /** @type {any} */ (fs).readdirSync = originalReaddirSync;
    /** @type {any} */ (fs).fsyncSync = originalFsyncSync;
  }

  const p95Index = Math.min(samples.length - 1, Math.ceil(samples.length * 0.95) - 1);
  const elapsedP95 = samples.map((s) => s.elapsed).sort((a, b) => a - b)[p95Index];
  const nonFsyncP95 = samples.map((s) => s.nonFsyncMs).sort((a, b) => a - b)[p95Index];
  assert.equal(activeRootScans, 0, 'beginProcessing must never scan active/ shard root inline');
  assert.ok(
    elapsedP95 < 50,
    `beginProcessing p95 across 2,005 terminal records must stay within 50ms Fast-ACK budget, got ${elapsedP95.toFixed(2)}ms`,
  );
  assert.ok(
    nonFsyncP95 < 5,
    `beginProcessing non-fsync p95 across 2,005 terminal records must stay <5ms, got ${nonFsyncP95.toFixed(2)}ms`,
  );

  // Explicit maintain() compacts the 5 excess terminal records outside the hot path.
  const maintained = store.maintain();
  assert.equal(maintained.ok, true);
  assert.equal(maintained.compacted, 5);
});

test('HitlRequestStore.get() skips #readLegacyFile() when record exists in active shards or is compacted', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-get-shortcircuit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;

  // Write a legacy store file containing a legacy-only record so #legacyAbsent is false.
  fs.writeFileSync(
    storePath,
    JSON.stringify({
      requests: {
        req_legacy_only: {
          request_id: 'req_legacy_only',
          status: 'pending',
          created_at: '2026-12-01T00:00:00.000Z',
          updated_at: '2026-12-01T00:00:00.000Z',
          request: { request_id: 'req_legacy_only' },
        },
      },
    }),
    'utf8',
  );

  // Seed one active record and one compacted tombstone in sharded layout.
  const activeHash = sha256Hex('req_active_hit');
  const activeDir = path.join(storeDir, 'active', activeHash.slice(0, 2));
  fs.mkdirSync(activeDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(activeDir, `r-${activeHash}.r000001.json`),
    JSON.stringify({
      store_version: 2,
      revision: 1,
      write_id: 'w-active-1',
      record: {
        request_id: 'req_active_hit',
        status: 'pending',
        created_at: '2026-12-10T00:00:00.000Z',
        updated_at: '2026-12-10T00:00:00.000Z',
        request: { request_id: 'req_active_hit' },
      },
    }),
  );

  const tombHash = sha256Hex('req_compacted_hit');
  const tombDir = path.join(storeDir, 'tombstones', tombHash.slice(0, 2));
  fs.mkdirSync(tombDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(tombDir, `r-${tombHash}.r000002.json`),
    JSON.stringify({
      store_version: 2,
      revision: 2,
      write_id: 'w-tomb-1',
      record: {
        request_id: 'req_compacted_hit',
        status: COMPACTED_STATUS,
        compacted_at: '2026-12-10T00:00:00.000Z',
      },
    }),
  );

  const store = new HitlRequestStore({ filePath: storePath });
  const resolvedLegacyPath = path.resolve(storePath);
  const originalLstatSync = fs.lstatSync;
  let legacyAccesses = 0;
  /** @type {any} */ (fs).lstatSync = (target, ...rest) => {
    if (path.resolve(String(target)) === resolvedLegacyPath) {
      legacyAccesses += 1;
    }
    return originalLstatSync(target, ...rest);
  };

  try {
    const activeRec = store.get('req_active_hit');
    assert.equal(activeRec?.status, 'pending');
    assert.equal(legacyAccesses, 0, 'get() must not read legacy file when record is found in active shards');

    const compactedRec = store.get('req_compacted_hit');
    assert.equal(compactedRec, null);
    assert.equal(legacyAccesses, 0, 'get() must not read legacy file when record is compacted');

    const legacyRec = store.get('req_legacy_only');
    assert.equal(legacyRec?.status, 'pending');
    assert.equal(legacyAccesses, 1, 'get() must still fall back to legacy file when absent from shards');
  } finally {
    /** @type {any} */ (fs).lstatSync = originalLstatSync;
  }
});

test('HitlRequestStore bounds #knownCompactedHashes to maxKnownCompactedHashes with oldest-entry eviction', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-hash-cap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  const activeRoot = path.join(storeDir, 'active');

  assert.throws(
    () => new HitlRequestStore({ filePath: storePath, maxKnownCompactedHashes: 0 }),
    (error) => error instanceof HitlStoreError,
  );
  assert.throws(
    () => new HitlRequestStore({ filePath: storePath, maxKnownCompactedHashes: -5 }),
    (error) => error instanceof HitlStoreError,
  );

  const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
  const oldBaseMs = nowMs - 48 * 3600_000;
  const excessCount = 12;
  const cap = 5;

  for (let i = 0; i < COMPACT_AFTER_RECORDS + excessCount; i += 1) {
    const id = `req_cap_${String(i).padStart(4, '0')}`;
    const hash = sha256Hex(id);
    const shardDir = path.join(activeRoot, hash.slice(0, 2));
    fs.mkdirSync(shardDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(shardDir, `r-${hash}.r000001.json`),
      JSON.stringify({
        store_version: 2,
        revision: 1,
        write_id: `w-cap-${i}`,
        record: {
          request_id: id,
          status: 'invalidated',
          created_at: new Date(oldBaseMs + i * 1000).toISOString(),
          updated_at: new Date(oldBaseMs + i * 1000).toISOString(),
          expires_at: null,
          processing: null,
          resolution: null,
          execution: null,
          request: { request_id: id },
        },
      }),
    );
  }

  const store = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date(nowMs),
    maxKnownCompactedHashes: cap,
  });
  const res = store.compact();
  assert.equal(res.ok, true);
  assert.equal(res.compacted, excessCount);
  assert.equal(store.maxKnownCompactedHashes, cap);
  assert.equal(store.knownCompactedHashCount, cap, '#knownCompactedHashes must stay capped at maxKnownCompactedHashes');

  // Even evicted compacted hashes remain permanently fail-closed via on-disk tombstones.
  for (let i = 0; i < excessCount; i += 1) {
    const id = `req_cap_${String(i).padStart(4, '0')}`;
    assert.equal(store.get(id), null);
    assert.equal(store.resolve(id, { choice_id: 'approve' }).reason, 'compacted');
  }
});

test('targeted registerAndSupersede, invalidateSuperseded, and reclaimStaleProcessing avoid 256-shard active scans', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-targeted-lookups-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  const activeRoot = path.join(storeDir, 'active');

  // Pre-create all 256 active shards and seed 64 unrelated active records.
  for (let b = 0; b < 256; b += 1) {
    fs.mkdirSync(path.join(activeRoot, b.toString(16).padStart(2, '0')), { recursive: true, mode: 0o700 });
  }
  for (let i = 0; i < 64; i += 1) {
    const id = `req_unrelated_${i}`;
    const hash = sha256Hex(id);
    fs.writeFileSync(
      path.join(activeRoot, hash.slice(0, 2), `r-${hash}.r000001.json`),
      JSON.stringify({
        store_version: 2,
        revision: 1,
        write_id: `w-unrel-${i}`,
        record: {
          request_id: id,
          status: 'pending',
          subject_id: `other:subj#${i}`,
          subject_generation: null,
          created_at: '2026-12-20T00:00:00.000Z',
          updated_at: '2026-12-20T00:00:00.000Z',
          expires_at: null,
          processing: null,
          resolution: null,
          execution: null,
          request: {
            request_id: id,
            subject_id: `other:subj#${i}`,
            subject_revision: 'rev0',
          },
        },
      }),
    );
  }

  let nowIso = '2026-12-20T12:00:00.000Z';
  const store = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date(nowIso),
    processingLeaseMs: 60_000,
  });

  const makeReq = (id, subjectId, subjectRevision) => ({
    request_id: id,
    source_bot: 'assistant',
    kind: 'approval',
    title: `Title ${id}`,
    summary: 'Targeted lookup test',
    ...(subjectId ? { subject_id: subjectId, subject_revision: subjectRevision } : {}),
    options: [
      { id: 'approve', label: 'Approve' },
      { id: 'reject', label: 'Reject' },
    ],
  });

  const subject = 'pr:acme/service#targeted';
  const g1 = store.registerAndSupersede(makeReq('req_subj_1', subject, 'rev1'), {
    message_id: 'om_1',
    chat_id: 'oc_1',
  });
  assert.equal(g1.ok, true);
  assert.equal(g1.record.subject_generation, 1);

  const staleTarget = 'req_stale_target';
  const staleOther = 'req_stale_other';
  store.register(makeReq(staleTarget), { message_id: 'om_st1', chat_id: 'oc_1' });
  store.register(makeReq(staleOther), { message_id: 'om_st2', chat_id: 'oc_1' });
  assert.equal(
    store.beginProcessing(staleTarget, { operator_id: 'ou_1', choice_id: 'approve', started_at: nowIso }).ok,
    true,
  );
  assert.equal(
    store.beginProcessing(staleOther, { operator_id: 'ou_2', choice_id: 'approve', started_at: nowIso }).ok,
    true,
  );

  const resolvedActiveRoot = path.resolve(activeRoot);
  const originalReaddirSync = fs.readdirSync;
  const activeShardsRead = new Set();
  /** @type {any} */ (fs).readdirSync = (target, ...rest) => {
    const resolved = path.resolve(String(target));
    if (resolved.startsWith(`${resolvedActiveRoot}${path.sep}`)) {
      activeShardsRead.add(path.relative(resolvedActiveRoot, resolved));
    }
    return originalReaddirSync(target, ...rest);
  };

  try {
    // 1. registerAndSupersede (g2 superseding g1) must not scan all 256 active shards.
    activeShardsRead.clear();
    nowIso = '2026-12-20T12:01:00.000Z';
    const g2 = store.registerAndSupersede(makeReq('req_subj_2', subject, 'rev2'), {
      message_id: 'om_2',
      chat_id: 'oc_1',
    });
    assert.equal(g2.ok, true);
    assert.equal(g2.record.subject_generation, 2);
    assert.deepEqual(
      g2.superseded.map((entry) => entry.request_id),
      ['req_subj_1'],
    );
    assert.equal(store.get('req_subj_1')?.status, 'invalidated');
    assert.ok(
      activeShardsRead.size <= 4,
      `registerAndSupersede must only touch candidate shards, touched ${activeShardsRead.size}`,
    );

    // 2. invalidateSuperseded on an indexed subject must not scan all 256 active shards.
    activeShardsRead.clear();
    nowIso = '2026-12-20T12:02:00.000Z';
    const inv = store.invalidateSuperseded(subject, 'rev3', { superseded_by: 'req_subj_3', now: nowIso });
    assert.deepEqual(
      inv.map((entry) => entry.request_id),
      ['req_subj_2'],
    );
    assert.equal(store.get('req_subj_2')?.status, 'invalidated');
    assert.ok(
      activeShardsRead.size <= 4,
      `invalidateSuperseded must only touch candidate shards, touched ${activeShardsRead.size}`,
    );

    // 3. reclaimStaleProcessing with requestId must only touch the target shard and leave other stale records intact.
    activeShardsRead.clear();
    nowIso = '2026-12-20T12:05:00.000Z';
    const targetedReclaim = store.reclaimStaleProcessing(nowIso, { leaseMs: 60_000, requestId: staleTarget });
    assert.deepEqual(targetedReclaim, [staleTarget]);
    assert.equal(store.get(staleTarget)?.status, 'pending');
    assert.equal(store.get(staleOther)?.status, 'processing');
    assert.ok(
      activeShardsRead.size <= 2,
      `targeted reclaimStaleProcessing must only touch target shard, touched ${activeShardsRead.size}`,
    );

    // 4. Repeated targeted reclaim on non-processing or missing record returns [].
    assert.deepEqual(store.reclaimStaleProcessing(nowIso, { leaseMs: 60_000, requestId: staleTarget }), []);
    assert.deepEqual(store.reclaimStaleProcessing(nowIso, { leaseMs: 60_000, requestId: 'req_missing' }), []);
    assert.deepEqual(store.reclaimStaleProcessing(nowIso, { leaseMs: 60_000, requestId: '' }), []);

    // 5. Store-wide reclaimStaleProcessing (without requestId) still reclaims remaining stale records.
    const sweepReclaim = store.reclaimStaleProcessing(nowIso, { leaseMs: 60_000 });
    assert.deepEqual(sweepReclaim, [staleOther]);
    assert.equal(store.get(staleOther)?.status, 'pending');
  } finally {
    /** @type {any} */ (fs).readdirSync = originalReaddirSync;
  }
});

test('invalidateSuperseded and registerAndSupersede fall back cleanly when subject envelopes are absent', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-envelope-fallback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const store = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date('2026-12-20T12:00:00.000Z'),
  });

  const subjectA = 'pr:acme/service#unindexed-inv';
  const subjectB = 'pr:acme/service#unindexed-sup';
  store.register(
    {
      request_id: 'req_unindexed_a',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Unindexed A',
      summary: 'Created via register()',
      subject_id: subjectA,
      subject_revision: 'rev1',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_a', chat_id: 'oc_1' },
  );
  store.register(
    {
      request_id: 'req_unindexed_b',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Unindexed B',
      summary: 'Created via register()',
      subject_id: subjectB,
      subject_revision: 'rev1',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_b', chat_id: 'oc_1' },
  );

  // invalidateSuperseded falls back when no envelopes exist for subjectA.
  const invA = store.invalidateSuperseded(subjectA, 'rev2', { superseded_by: 'req_new_a' });
  assert.deepEqual(
    invA.map((entry) => entry.request_id),
    ['req_unindexed_a'],
  );
  assert.equal(store.get('req_unindexed_a')?.status, 'invalidated');

  // registerAndSupersede (g1) falls back when no older envelopes exist for subjectB.
  const supB = store.registerAndSupersede(
    {
      request_id: 'req_new_b',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'New B',
      summary: 'Supersedes unindexed B',
      subject_id: subjectB,
      subject_revision: 'rev2',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_new_b', chat_id: 'oc_1' },
  );
  assert.equal(supB.ok, true);
  assert.deepEqual(
    supB.superseded.map((entry) => entry.request_id),
    ['req_unindexed_b'],
  );
  assert.equal(store.get('req_unindexed_b')?.status, 'invalidated');
});

async function measureMaxTimerStall(fn, intervalMs = 5) {
  let lastTick = performance.now();
  let maxStallMs = 0;
  const probe = setInterval(() => {
    const now = performance.now();
    const stall = Math.max(0, now - lastTick - intervalMs);
    if (stall > maxStallMs) maxStallMs = stall;
    lastTick = now;
  }, intervalMs);
  try {
    const result = await fn();
    const finalStall = Math.max(0, performance.now() - lastTick - intervalMs);
    if (finalStall > maxStallMs) maxStallMs = finalStall;
    return { result, maxStallMs };
  } finally {
    clearInterval(probe);
  }
}

test('maintainAsync() matches maintain() parity: orphan temps, leftovers, compaction, generation pruning, and bounded hash cache', async (t) => {
  // 1. In-memory store and missing store dir return zeroed no-op shape.
  const memStore = new HitlRequestStore({ filePath: null });
  assert.deepEqual(await memStore.maintainAsync(), {
    ok: true,
    compacted: 0,
    swept_temps: 0,
    cleaned_leftovers: 0,
    pruned_generations: 0,
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-maintain-async-parity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
  const oldBaseMs = nowMs - 48 * 3600_000;

  const missingDirStore = new HitlRequestStore({ filePath: storePath, now: () => new Date(nowMs) });
  assert.deepEqual(await missingDirStore.maintainAsync(), {
    ok: true,
    compacted: 0,
    swept_temps: 0,
    cleaned_leftovers: 0,
    pruned_generations: 0,
  });

  // 2. Seed storeDir with orphan temps, crash-leftover revision beneath tombstone,
  // COMPACT_AFTER_RECORDS + 8 eligible terminal records, and prunable subject generations.
  const activeRoot = path.join(storeDir, 'active');
  fs.mkdirSync(activeRoot, { recursive: true, mode: 0o700 });

  // Orphan temp files: one stale dead-PID temp (should sweep), one fresh live-PID temp (should keep).
  const staleTmp = path.join(storeDir, '.tmp-99999999-stale-orphan');
  const freshTmp = path.join(storeDir, `.tmp-${process.pid}-fresh-active`);
  fs.writeFileSync(staleTmp, '{}');
  fs.writeFileSync(freshTmp, '{}');
  const staleAt = new Date(nowMs - 20 * 60_000);
  fs.utimesSync(staleTmp, staleAt, staleAt);
  const freshAt = new Date();
  fs.utimesSync(freshTmp, freshAt, freshAt);

  // Crash-leftover lower revision in active/<shard>/ beneath a flat tombstone in storeDir.
  const leftoverId = 'req_leftover_async';
  const leftoverHash = sha256Hex(leftoverId);
  const leftoverActDir = path.join(activeRoot, leftoverHash.slice(0, 2));
  fs.mkdirSync(leftoverActDir, { recursive: true, mode: 0o700 });
  const leftoverRev1 = path.join(leftoverActDir, `r-${leftoverHash}.r000001.json`);
  const leftoverTombFlat = path.join(storeDir, `r-${leftoverHash}.r000002.json`);
  fs.writeFileSync(
    leftoverRev1,
    JSON.stringify({
      store_version: 2,
      revision: 1,
      write_id: 'w-leftover-1',
      record: {
        request_id: leftoverId,
        status: 'invalidated',
        created_at: new Date(oldBaseMs).toISOString(),
        updated_at: new Date(oldBaseMs).toISOString(),
        request: { request_id: leftoverId },
      },
    }),
  );
  fs.writeFileSync(
    leftoverTombFlat,
    JSON.stringify({
      store_version: 2,
      revision: 2,
      write_id: 'w-leftover-2',
      record: {
        request_id: leftoverId,
        status: COMPACTED_STATUS,
        compacted_at: new Date(oldBaseMs + 1000).toISOString(),
      },
    }),
  );

  // Seed COMPACT_AFTER_RECORDS + 8 eligible terminal records.
  const excess = 8;
  for (let i = 0; i < COMPACT_AFTER_RECORDS + excess; i += 1) {
    const id = `req_async_term_${String(i).padStart(4, '0')}`;
    const hash = sha256Hex(id);
    const shardDir = path.join(activeRoot, hash.slice(0, 2));
    fs.mkdirSync(shardDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(shardDir, `r-${hash}.r000001.json`),
      JSON.stringify({
        store_version: 2,
        revision: 1,
        write_id: `w-at-${i}`,
        record: {
          request_id: id,
          status: 'invalidated',
          created_at: new Date(oldBaseMs + i * 1000).toISOString(),
          updated_at: new Date(oldBaseMs + i * 1000).toISOString(),
          expires_at: null,
          processing: null,
          resolution: null,
          execution: null,
          request: { request_id: id },
        },
      }),
    );
  }

  // Seed subject generations: g1..g4 pointing to terminal records, g5 bound active Gmax.
  const subject = 'pr:acme/service#async-prune';
  const subjectHash = sha256Hex(subject);
  const subjectDir = path.join(storeDir, 'subjects', subjectHash.slice(0, 2));
  fs.mkdirSync(subjectDir, { recursive: true, mode: 0o700 });
  for (let g = 1; g <= 4; g += 1) {
    const reqId = `req_async_term_${String(g).padStart(4, '0')}`;
    fs.writeFileSync(
      path.join(subjectDir, `s-${subjectHash}.g${String(g).padStart(6, '0')}.json`),
      JSON.stringify({
        store_version: 2,
        generation: g,
        subject_id: subject,
        request_id: reqId,
        subject_revision: `rev_${g}`,
        created_at: new Date(oldBaseMs + g * 1000).toISOString(),
      }),
    );
  }
  const boundId = 'req_async_bound_g5';
  const boundHash = sha256Hex(boundId);
  const boundShard = path.join(activeRoot, boundHash.slice(0, 2));
  fs.mkdirSync(boundShard, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(boundShard, `r-${boundHash}.r000001.json`),
    JSON.stringify({
      store_version: 2,
      revision: 1,
      write_id: 'w-bound-g5',
      record: {
        request_id: boundId,
        status: 'pending',
        subject_id: subject,
        subject_generation: 5,
        created_at: new Date(nowMs - 5_000).toISOString(),
        updated_at: new Date(nowMs - 5_000).toISOString(),
        request: { request_id: boundId, subject_id: subject, subject_revision: 'rev_5' },
      },
    }),
  );
  fs.writeFileSync(
    path.join(subjectDir, `s-${subjectHash}.g000005.json`),
    JSON.stringify({
      store_version: 2,
      generation: 5,
      subject_id: subject,
      request_id: boundId,
      subject_revision: 'rev_5',
      created_at: new Date(nowMs - 5_000).toISOString(),
    }),
  );

  const cap = 5;
  const store = new HitlRequestStore({
    filePath: storePath,
    now: () => new Date(nowMs),
    maxKnownCompactedHashes: cap,
  });
  const res = await store.maintainAsync();
  assert.equal(res.ok, true);
  assert.equal(res.swept_temps, 1);
  assert.equal(res.cleaned_leftovers, 1);
  assert.equal(res.compacted, excess);
  assert.equal(res.pruned_generations, 4);

  // Verify filesystem side effects match maintain().
  assert.equal(fs.existsSync(staleTmp), false);
  assert.equal(fs.existsSync(freshTmp), true);
  assert.equal(fs.existsSync(leftoverRev1), false);
  assert.equal(fs.existsSync(leftoverTombFlat), false);
  assert.equal(
    fs.existsSync(path.join(storeDir, 'tombstones', leftoverHash.slice(0, 2), `r-${leftoverHash}.r000002.json`)),
    true,
  );
  assert.equal(store.knownCompactedHashCount, cap);
  for (let i = 0; i < excess; i += 1) {
    const id = `req_async_term_${String(i).padStart(4, '0')}`;
    assert.equal(store.get(id), null);
    assert.equal(store.resolve(id, { choice_id: 'approve' }).reason, 'compacted');
  }
  assert.equal(fs.readdirSync(subjectDir).length, 1);
  assert.equal(fs.existsSync(path.join(subjectDir, `s-${subjectHash}.g000005.json`)), true);
});

test('maintainAsync() preserves Rule A crash-window orphans above bound Gmax during subject generation pruning', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-maintain-async-rule-a-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  const activeRoot = path.join(storeDir, 'active');
  const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
  const oldBaseMs = nowMs - 48 * 3600_000;

  // Seed COMPACT_AFTER_RECORDS + 2 eligible terminal records so compaction triggers generation pruning.
  for (let i = 0; i < COMPACT_AFTER_RECORDS + 2; i += 1) {
    const id = `req_ra_term_${String(i).padStart(4, '0')}`;
    const hash = sha256Hex(id);
    const shardDir = path.join(activeRoot, hash.slice(0, 2));
    fs.mkdirSync(shardDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(shardDir, `r-${hash}.r000001.json`),
      JSON.stringify({
        store_version: 2,
        revision: 1,
        write_id: `w-ra-${i}`,
        record: {
          request_id: id,
          status: 'invalidated',
          created_at: new Date(oldBaseMs + i * 1000).toISOString(),
          updated_at: new Date(oldBaseMs + i * 1000).toISOString(),
          request: { request_id: id },
        },
      }),
    );
  }

  const subject = 'pr:acme/service#async-rule-a';
  const subjectHash = sha256Hex(subject);
  const subjectDir = path.join(storeDir, 'subjects', subjectHash.slice(0, 2));
  fs.mkdirSync(subjectDir, { recursive: true, mode: 0o700 });

  const store = new HitlRequestStore({ filePath: storePath, now: () => new Date(nowMs) });
  // g1..g2 terminal, g3 bound Gmax, g4 unbound crash-window orphan above Gmax.
  for (let g = 1; g <= 2; g += 1) {
    fs.writeFileSync(
      path.join(subjectDir, `s-${subjectHash}.g${String(g).padStart(6, '0')}.json`),
      JSON.stringify({
        store_version: 2,
        generation: g,
        subject_id: subject,
        request_id: `req_ra_term_${String(g).padStart(4, '0')}`,
        subject_revision: `rev_${g}`,
        created_at: new Date(oldBaseMs + g * 1000).toISOString(),
      }),
    );
  }
  const bound = store.registerAndSupersede(
    {
      request_id: 'req_ra_bound',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Bound Gmax',
      summary: 'Active bound generation',
      subject_id: subject,
      subject_revision: 'rev_3',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_bound', chat_id: 'oc_1' },
  );
  assert.equal(bound.ok, true);
  assert.equal(bound.record.subject_generation, 3);

  store.register(
    {
      request_id: 'req_ra_orphan_g4',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Rule A orphan',
      summary: 'Unbound crash-window orphan above Gmax',
      subject_id: subject,
      subject_revision: 'rev_4',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_orphan', chat_id: 'oc_1' },
  );
  fs.writeFileSync(
    path.join(subjectDir, `s-${subjectHash}.g000004.json`),
    JSON.stringify({
      store_version: 2,
      generation: 4,
      subject_id: subject,
      request_id: 'req_ra_orphan_g4',
      subject_revision: 'rev_4',
      created_at: new Date(nowMs).toISOString(),
    }),
  );

  const res = await store.maintainAsync();
  assert.equal(res.ok, true);
  assert.equal(res.compacted, 2);
  assert.equal(res.pruned_generations, 2);
  assert.equal(fs.existsSync(path.join(subjectDir, `s-${subjectHash}.g000001.json`)), false);
  assert.equal(fs.existsSync(path.join(subjectDir, `s-${subjectHash}.g000002.json`)), false);
  assert.equal(fs.existsSync(path.join(subjectDir, `s-${subjectHash}.g000003.json`)), true);
  assert.equal(fs.existsSync(path.join(subjectDir, `s-${subjectHash}.g000004.json`)), true);
  assert.equal(store.get('req_ra_orphan_g4')?.status, 'pending');
});

test('maintainAsync() fails closed on corrupt revision and subject-generation files', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-maintain-async-corrupt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  const id = 'req_corrupt_leftover';
  const hash = sha256Hex(id);
  const shardDir = path.join(storeDir, 'active', hash.slice(0, 2));
  fs.mkdirSync(shardDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(shardDir, `r-${hash}.r000001.json`), '{corrupt json');
  fs.writeFileSync(
    path.join(shardDir, `r-${hash}.r000002.json`),
    JSON.stringify({
      store_version: 2,
      revision: 2,
      write_id: 'w-2',
      record: {
        request_id: id,
        status: COMPACTED_STATUS,
        compacted_at: '2026-12-19T00:00:00.000Z',
      },
    }),
  );

  const store = new HitlRequestStore({ filePath: storePath });
  await assert.rejects(
    () => store.maintainAsync(),
    (error) => error instanceof HitlStoreError,
  );
  // Fail-closed: corrupt lower revision must not be unlinked.
  assert.equal(fs.existsSync(path.join(shardDir, `r-${hash}.r000001.json`)), true);
});

test('maintainAsync() skips concurrently mutated candidates and CAS EEXIST conflicts safely', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-maintain-async-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  const activeRoot = path.join(storeDir, 'active');
  const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
  const oldBaseMs = nowMs - 48 * 3600_000;

  const excess = 4;
  for (let i = 0; i < COMPACT_AFTER_RECORDS + excess; i += 1) {
    const id = `req_race_${String(i).padStart(4, '0')}`;
    const hash = sha256Hex(id);
    const shardDir = path.join(activeRoot, hash.slice(0, 2));
    fs.mkdirSync(shardDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(shardDir, `r-${hash}.r000001.json`),
      JSON.stringify({
        store_version: 2,
        revision: 1,
        write_id: `w-race-${i}`,
        record: {
          request_id: id,
          status: 'invalidated',
          created_at: new Date(oldBaseMs + i * 1000).toISOString(),
          updated_at: new Date(oldBaseMs + i * 1000).toISOString(),
          request: { request_id: id },
        },
      }),
    );
  }

  // Candidate 0 will encounter a CAS EEXIST conflict during publishRevisionAsync.
  const conflictId = 'req_race_0000';
  const conflictHash = sha256Hex(conflictId);
  const conflictTarget = path.resolve(activeRoot, conflictHash.slice(0, 2), `r-${conflictHash}.r000002.json`);

  // Candidate 1 will be mutated to revision 2 before its pre-compaction readStateAsync check.
  const mutatedId = 'req_race_0001';
  const mutatedHash = sha256Hex(mutatedId);
  const mutatedShardDir = path.resolve(activeRoot, mutatedHash.slice(0, 2));

  const originalLink = fsPromises.link;
  const originalReaddir = fsPromises.readdir;
  let conflictInjected = false;
  let mutationInjected = false;
  let activeShardScanCount = 0;

  /** @type {any} */ (fsPromises).readdir = async (target, ...rest) => {
    const resolved = path.resolve(String(target));
    if (resolved === mutatedShardDir) {
      activeShardScanCount += 1;
      // Scan 1 is cleanupCompactedLeftoversAsync, Scan 2 is collectActiveRevisionFilesAsync,
      // Scan 3 is readAllRevisionGroupsAsync, Scan 4 is readStateAsync for candidate 1.
      if (activeShardScanCount === 4 && !mutationInjected) {
        mutationInjected = true;
        fs.writeFileSync(
          path.join(mutatedShardDir, `r-${mutatedHash}.r000002.json`),
          JSON.stringify({
            store_version: 2,
            revision: 2,
            write_id: 'w-concurrent-mutation',
            record: {
              request_id: mutatedId,
              status: 'invalidated',
              created_at: new Date(oldBaseMs + 1000).toISOString(),
              updated_at: new Date(nowMs - 1000).toISOString(),
              request: { request_id: mutatedId },
            },
          }),
        );
      }
    }
    return originalReaddir(target, ...rest);
  };

  /** @type {any} */ (fsPromises).link = async (existingPath, newPath) => {
    if (!conflictInjected && path.resolve(String(newPath)) === conflictTarget) {
      conflictInjected = true;
      const err = Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
      throw err;
    }
    return originalLink(existingPath, newPath);
  };

  const store = new HitlRequestStore({ filePath: storePath, now: () => new Date(nowMs) });
  try {
    const res = await store.maintainAsync();
    assert.equal(res.ok, true);
    assert.equal(conflictInjected, true);
    assert.equal(mutationInjected, true);
    // Candidates 2 and 3 compact; candidate 0 (CAS EEXIST) and candidate 1 (concurrent mutation) are skipped.
    assert.equal(res.compacted, 2);
    assert.equal(store.get(conflictId)?.status, 'invalidated');
    assert.equal(store.get(mutatedId)?.status, 'invalidated');
    assert.equal(store.get('req_race_0002'), null);
    assert.equal(store.get('req_race_0003'), null);
  } finally {
    /** @type {any} */ (fsPromises).link = originalLink;
    /** @type {any} */ (fsPromises).readdir = originalReaddir;
  }
});

test('maintainAsync() keeps event-loop timer latency <50ms during 1,500-record scan and 100-record compaction', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-maintain-async-latency-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  const activeRoot = path.join(storeDir, 'active');
  const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
  const oldBaseMs = nowMs - 48 * 3600_000;

  for (let b = 0; b < 256; b += 1) {
    fs.mkdirSync(path.join(activeRoot, b.toString(16).padStart(2, '0')), { recursive: true, mode: 0o700 });
  }

  const seedRange = (start, end) => {
    for (let i = start; i < end; i += 1) {
      const id = `req_lat_${String(i).padStart(4, '0')}`;
      const hash = sha256Hex(id);
      const shardDir = path.join(activeRoot, hash.slice(0, 2));
      fs.writeFileSync(
        path.join(shardDir, `r-${hash}.r000001.json`),
        JSON.stringify({
          store_version: 2,
          revision: 1,
          write_id: `w-lat-${i}`,
          record: {
            request_id: id,
            status: 'invalidated',
            created_at: new Date(oldBaseMs + i * 1000).toISOString(),
            updated_at: new Date(oldBaseMs + i * 1000).toISOString(),
            expires_at: null,
            processing: null,
            resolution: null,
            execution: null,
            request: { request_id: id },
          },
        }),
      );
    }
  };

  // Phase 1: 1,500 records (scan-only, below COMPACT_AFTER_RECORDS).
  seedRange(0, 1500);
  const store = new HitlRequestStore({ filePath: storePath, now: () => new Date(nowMs) });
  const scan1500 = await measureMaxTimerStall(() => store.maintainAsync());
  assert.equal(scan1500.result.ok, true);
  assert.equal(scan1500.result.compacted, 0);
  assert.ok(
    scan1500.maxStallMs < 50,
    `maintainAsync() 1,500-record scan must keep event-loop stall <50ms, got ${scan1500.maxStallMs.toFixed(2)}ms`,
  );

  // Phase 2: 2,100 records (compacts 100 records).
  seedRange(1500, COMPACT_AFTER_RECORDS + 100);
  const compact100 = await measureMaxTimerStall(() => store.maintainAsync());
  assert.equal(compact100.result.ok, true);
  assert.equal(compact100.result.compacted, 100);
  assert.ok(
    compact100.maxStallMs < 50,
    `maintainAsync() 100-record compaction must keep event-loop stall <50ms, got ${compact100.maxStallMs.toFixed(2)}ms`,
  );
});

const MESSAGE_INDEX_MARKER = '.messages-index-v1.json';

function messageIndexFile(storeDir, messageId, requestId) {
  const msgHash = sha256Hex(messageId);
  const reqHash = sha256Hex(requestId);
  return path.join(storeDir, 'messages', msgHash.slice(0, 2), `m-${msgHash}.${reqHash}.json`);
}

function countMessageIndexFiles(storeDir) {
  const messagesRoot = path.join(storeDir, 'messages');
  if (!fs.existsSync(messagesRoot)) return 0;
  let total = 0;
  for (const shard of fs.readdirSync(messagesRoot)) {
    const shardDir = path.join(messagesRoot, shard);
    if (!fs.statSync(shardDir).isDirectory()) continue;
    for (const name of fs.readdirSync(shardDir)) {
      if (name.startsWith('m-') && name.endsWith('.json')) total += 1;
    }
  }
  return total;
}

test('maintainAsync() unlinks messages/ index files during compaction (>2000 records)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-maintain-async-msg-compact-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  const activeRoot = path.join(storeDir, 'active');
  const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
  const oldBaseMs = nowMs - 48 * 3600_000;
  const excess = 5;
  const totalRecords = COMPACT_AFTER_RECORDS + excess;

  fs.mkdirSync(activeRoot, { recursive: true, mode: 0o700 });
  for (let i = 0; i < totalRecords; i += 1) {
    const id = `req_msg_comp_${String(i).padStart(4, '0')}`;
    const msgId = `om_msg_comp_${String(i).padStart(4, '0')}`;
    const hash = sha256Hex(id);
    const shardDir = path.join(activeRoot, hash.slice(0, 2));
    fs.mkdirSync(shardDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(shardDir, `r-${hash}.r000001.json`),
      JSON.stringify({
        store_version: 2,
        revision: 1,
        write_id: `w-mc-${i}`,
        record: {
          request_id: id,
          status: 'expired',
          message_id: msgId,
          created_at: new Date(oldBaseMs + i * 1000).toISOString(),
          updated_at: new Date(oldBaseMs + i * 1000).toISOString(),
          expires_at: null,
          processing: null,
          resolution: null,
          execution: null,
          request: { request_id: id },
        },
      }),
    );
    const idxFile = messageIndexFile(storeDir, msgId, id);
    fs.mkdirSync(path.dirname(idxFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(idxFile, JSON.stringify({ store_version: 2, message_id: msgId, request_id: id }));
  }
  fs.writeFileSync(
    path.join(storeDir, MESSAGE_INDEX_MARKER),
    JSON.stringify({
      store_version: 2,
      index: 'messages',
      version: 1,
      ready_at: new Date(oldBaseMs).toISOString(),
    }),
  );

  assert.equal(countMessageIndexFiles(storeDir), totalRecords);

  const store = new HitlRequestStore({ filePath: storePath, now: () => new Date(nowMs) });
  const res = await store.maintainAsync();
  assert.deepEqual(res, {
    ok: true,
    compacted: excess,
    swept_temps: 0,
    cleaned_leftovers: 0,
    pruned_generations: 0,
  });
  assert.equal(countMessageIndexFiles(storeDir), COMPACT_AFTER_RECORDS);

  for (let i = 0; i < excess; i += 1) {
    const id = `req_msg_comp_${String(i).padStart(4, '0')}`;
    const msgId = `om_msg_comp_${String(i).padStart(4, '0')}`;
    assert.equal(fs.existsSync(messageIndexFile(storeDir, msgId, id)), false);
    assert.equal(store.findRequestIdByMessageId(msgId), null);
  }
  assert.equal(
    store.findRequestIdByMessageId(`om_msg_comp_${String(excess).padStart(4, '0')}`),
    `req_msg_comp_${String(excess).padStart(4, '0')}`,
  );
  assert.equal(
    store.findRequestIdByMessageId(`om_msg_comp_${String(totalRecords - 1).padStart(4, '0')}`),
    `req_msg_comp_${String(totalRecords - 1).padStart(4, '0')}`,
  );
});

test('maintainAsync() unlinks messages/ index files during crash-leftover recovery and fails closed on corrupt revisions', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-maintain-async-msg-leftover-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  const activeRoot = path.join(storeDir, 'active');
  const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
  const oldMs = nowMs - 48 * 3600_000;

  const leftoverId = 'req_leftover_msg_async';
  const leftoverHash = sha256Hex(leftoverId);
  const shardDir = path.join(activeRoot, leftoverHash.slice(0, 2));
  fs.mkdirSync(shardDir, { recursive: true, mode: 0o700 });

  const rev1File = path.join(shardDir, `r-${leftoverHash}.r000001.json`);
  const rev2File = path.join(shardDir, `r-${leftoverHash}.r000002.json`);
  const tombFile = path.join(storeDir, `r-${leftoverHash}.r000003.json`);
  fs.writeFileSync(
    rev1File,
    JSON.stringify({
      store_version: 2,
      revision: 1,
      write_id: 'w-lo-1',
      record: {
        request_id: leftoverId,
        status: 'pending',
        message_id: 'om_leftover_rev1',
        created_at: new Date(oldMs).toISOString(),
        updated_at: new Date(oldMs).toISOString(),
        request: { request_id: leftoverId },
      },
    }),
  );
  fs.writeFileSync(
    rev2File,
    JSON.stringify({
      store_version: 2,
      revision: 2,
      write_id: 'w-lo-2',
      record: {
        request_id: leftoverId,
        status: 'expired',
        message_id: '  om_leftover_rev2  ',
        created_at: new Date(oldMs).toISOString(),
        updated_at: new Date(oldMs + 1000).toISOString(),
        request: { request_id: leftoverId },
      },
    }),
  );
  fs.writeFileSync(
    tombFile,
    JSON.stringify({
      store_version: 2,
      revision: 3,
      write_id: 'w-lo-3',
      record: {
        request_id: leftoverId,
        status: COMPACTED_STATUS,
        compacted_at: new Date(oldMs + 2000).toISOString(),
      },
    }),
  );

  const idx1 = messageIndexFile(storeDir, 'om_leftover_rev1', leftoverId);
  const idx2 = messageIndexFile(storeDir, 'om_leftover_rev2', leftoverId);
  for (const [idxFile, msgId] of [
    [idx1, 'om_leftover_rev1'],
    [idx2, 'om_leftover_rev2'],
  ]) {
    fs.mkdirSync(path.dirname(idxFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(idxFile, JSON.stringify({ store_version: 2, message_id: msgId, request_id: leftoverId }));
  }
  fs.writeFileSync(
    path.join(storeDir, MESSAGE_INDEX_MARKER),
    JSON.stringify({ store_version: 2, index: 'messages', version: 1, ready_at: new Date(oldMs).toISOString() }),
  );

  const store = new HitlRequestStore({ filePath: storePath, now: () => new Date(nowMs) });
  const res = await store.maintainAsync();
  assert.deepEqual(res, {
    ok: true,
    compacted: 0,
    swept_temps: 0,
    cleaned_leftovers: 2,
    pruned_generations: 0,
  });
  assert.equal(fs.existsSync(rev1File), false);
  assert.equal(fs.existsSync(rev2File), false);
  assert.equal(fs.existsSync(idx1), false);
  assert.equal(fs.existsSync(idx2), false);
  assert.equal(countMessageIndexFiles(storeDir), 0);

  // Fail-closed: corrupt lower revision beneath a tombstone must throw and unlink nothing.
  const corruptId = 'req_corrupt_leftover_msg';
  const corruptHash = sha256Hex(corruptId);
  const corruptShard = path.join(activeRoot, corruptHash.slice(0, 2));
  fs.mkdirSync(corruptShard, { recursive: true, mode: 0o700 });
  const corruptRev1 = path.join(corruptShard, `r-${corruptHash}.r000001.json`);
  const corruptRev2 = path.join(corruptShard, `r-${corruptHash}.r000002.json`);
  const corruptTomb = path.join(corruptShard, `r-${corruptHash}.r000003.json`);
  fs.writeFileSync(
    corruptRev1,
    JSON.stringify({
      store_version: 2,
      revision: 1,
      write_id: 'w-cl-1',
      record: {
        request_id: corruptId,
        status: 'expired',
        message_id: 'om_corrupt_keep',
        created_at: new Date(oldMs).toISOString(),
        updated_at: new Date(oldMs).toISOString(),
        request: { request_id: corruptId },
      },
    }),
  );
  fs.writeFileSync(corruptRev2, '{not valid json');
  fs.writeFileSync(
    corruptTomb,
    JSON.stringify({
      store_version: 2,
      revision: 3,
      write_id: 'w-cl-3',
      record: {
        request_id: corruptId,
        status: COMPACTED_STATUS,
        compacted_at: new Date(oldMs + 1000).toISOString(),
      },
    }),
  );
  const corruptIdx = messageIndexFile(storeDir, 'om_corrupt_keep', corruptId);
  fs.mkdirSync(path.dirname(corruptIdx), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    corruptIdx,
    JSON.stringify({ store_version: 2, message_id: 'om_corrupt_keep', request_id: corruptId }),
  );

  await assert.rejects(
    () => store.maintainAsync(),
    (error) => error instanceof HitlStoreError,
  );
  assert.equal(fs.existsSync(corruptRev1), true);
  assert.equal(fs.existsSync(corruptRev2), true);
  assert.equal(fs.existsSync(corruptIdx), true);
});

test('maintainAsync() backfills pre-upgrade messages/ index and enables indexed findRequestIdByMessageId() without scanning active/', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-maintain-async-backfill-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  const activeRoot = path.join(storeDir, 'active');
  const nowMs = Date.parse('2026-12-20T12:00:00.000Z');

  // Seed pre-upgrade v2 store: active revisions exist, no messages/ dir and no .messages-index-v1.json.
  const seeded = [
    { id: 'req_pre_async_1', msgId: 'om_pre_async_1' },
    { id: 'req_pre_async_2', msgId: '  om_pre_async_2  ' },
    { id: 'req_pre_async_nomsg', msgId: null },
  ];
  for (const item of seeded) {
    const hash = sha256Hex(item.id);
    const shardDir = path.join(activeRoot, hash.slice(0, 2));
    fs.mkdirSync(shardDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(shardDir, `r-${hash}.r000001.json`),
      JSON.stringify({
        store_version: 2,
        revision: 1,
        write_id: `w-${item.id}`,
        record: {
          request_id: item.id,
          status: 'pending',
          message_id: item.msgId,
          created_at: new Date(nowMs - 5_000).toISOString(),
          updated_at: new Date(nowMs - 5_000).toISOString(),
          request: { request_id: item.id },
        },
      }),
    );
  }

  const markerPath = path.join(storeDir, MESSAGE_INDEX_MARKER);
  assert.equal(fs.existsSync(markerPath), false);
  assert.equal(countMessageIndexFiles(storeDir), 0);

  const store = new HitlRequestStore({ filePath: storePath, now: () => new Date(nowMs) });
  const res = await store.maintainAsync();
  assert.deepEqual(res, {
    ok: true,
    compacted: 0,
    swept_temps: 0,
    cleaned_leftovers: 0,
    pruned_generations: 0,
  });
  assert.equal(fs.existsSync(markerPath), true);
  assert.equal(countMessageIndexFiles(storeDir), 2);
  assert.equal(fs.existsSync(messageIndexFile(storeDir, 'om_pre_async_1', 'req_pre_async_1')), true);
  assert.equal(fs.existsSync(messageIndexFile(storeDir, 'om_pre_async_2', 'req_pre_async_2')), true);

  // Verify subsequent findRequestIdByMessageId() calls use the messages/ index and never scan active/.
  const resolvedActiveRoot = path.resolve(activeRoot);
  const originalReaddirSync = fs.readdirSync;
  let activeRootScans = 0;
  /** @type {any} */ (fs).readdirSync = (target, ...rest) => {
    if (path.resolve(String(target)) === resolvedActiveRoot) {
      activeRootScans += 1;
    }
    return originalReaddirSync(target, ...rest);
  };
  try {
    assert.equal(store.findRequestIdByMessageId('om_pre_async_1'), 'req_pre_async_1');
    assert.equal(store.findRequestIdByMessageId('om_pre_async_2'), 'req_pre_async_2');
    assert.equal(store.findRequestIdByMessageId('om_missing_async'), null);
    assert.equal(activeRootScans, 0, 'indexed findRequestIdByMessageId() must not scan active/');
  } finally {
    /** @type {any} */ (fs).readdirSync = originalReaddirSync;
  }

  // Fail-closed: corrupt active revision file during backfill throws HitlStoreError and does not write marker.
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-maintain-async-backfill-corrupt-'));
  t.after(() => fs.rmSync(corruptDir, { recursive: true, force: true }));
  const corruptStorePath = path.join(corruptDir, 'hitl.json');
  const corruptStoreDir = `${corruptStorePath}.d`;
  const badHash = sha256Hex('req_bad_backfill');
  const badShard = path.join(corruptStoreDir, 'active', badHash.slice(0, 2));
  fs.mkdirSync(badShard, { recursive: true, mode: 0o700 });
  const badFile = path.join(badShard, `r-${badHash}.r000001.json`);
  fs.writeFileSync(badFile, '{corrupt active revision');

  const corruptStore = new HitlRequestStore({ filePath: corruptStorePath, now: () => new Date(nowMs) });
  await assert.rejects(
    () => corruptStore.maintainAsync(),
    (error) => error instanceof HitlStoreError,
  );
  assert.equal(fs.existsSync(badFile), true);
  assert.equal(fs.existsSync(path.join(corruptStoreDir, MESSAGE_INDEX_MARKER)), false);
});

test('maintainAsync() keeps event-loop timer latency <50ms during messages/ backfill and 100-record compaction with index cleanup', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-maintain-async-msg-latency-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'hitl.json');
  const storeDir = `${storePath}.d`;
  const activeRoot = path.join(storeDir, 'active');
  const nowMs = Date.parse('2026-12-20T12:00:00.000Z');
  const oldBaseMs = nowMs - 48 * 3600_000;

  for (let b = 0; b < 256; b += 1) {
    fs.mkdirSync(path.join(activeRoot, b.toString(16).padStart(2, '0')), { recursive: true, mode: 0o700 });
  }

  const seedRange = (start, end, { writeIndex }) => {
    for (let i = start; i < end; i += 1) {
      const id = `req_mlat_${String(i).padStart(4, '0')}`;
      const msgId = `om_mlat_${String(i).padStart(4, '0')}`;
      const hash = sha256Hex(id);
      const shardDir = path.join(activeRoot, hash.slice(0, 2));
      fs.writeFileSync(
        path.join(shardDir, `r-${hash}.r000001.json`),
        JSON.stringify({
          store_version: 2,
          revision: 1,
          write_id: `w-mlat-${i}`,
          record: {
            request_id: id,
            status: 'invalidated',
            message_id: msgId,
            created_at: new Date(oldBaseMs + i * 1000).toISOString(),
            updated_at: new Date(oldBaseMs + i * 1000).toISOString(),
            expires_at: null,
            processing: null,
            resolution: null,
            execution: null,
            request: { request_id: id },
          },
        }),
      );
      if (writeIndex) {
        const idxFile = messageIndexFile(storeDir, msgId, id);
        fs.mkdirSync(path.dirname(idxFile), { recursive: true, mode: 0o700 });
        fs.writeFileSync(idxFile, JSON.stringify({ store_version: 2, message_id: msgId, request_id: id }));
      }
    }
  };

  // Phase 1: Pre-upgrade backfill of 400 records with message_ids (no marker, no messages/ dir).
  seedRange(0, 400, { writeIndex: false });
  const store = new HitlRequestStore({ filePath: storePath, now: () => new Date(nowMs) });
  const backfill = await measureMaxTimerStall(() => store.maintainAsync());
  assert.equal(backfill.result.ok, true);
  assert.equal(backfill.result.compacted, 0);
  assert.equal(fs.existsSync(path.join(storeDir, MESSAGE_INDEX_MARKER)), true);
  assert.equal(countMessageIndexFiles(storeDir), 400);
  assert.ok(
    backfill.maxStallMs < 50,
    `maintainAsync() pre-upgrade messages/ backfill must keep event-loop stall <50ms, got ${backfill.maxStallMs.toFixed(2)}ms`,
  );

  // Phase 2: 2,100 total records with message_ids (compacts 100 records + unlinks 100 messages/ index files).
  seedRange(400, COMPACT_AFTER_RECORDS + 100, { writeIndex: true });
  const compact100 = await measureMaxTimerStall(() => store.maintainAsync());
  assert.equal(compact100.result.ok, true);
  assert.equal(compact100.result.compacted, 100);
  assert.equal(countMessageIndexFiles(storeDir), COMPACT_AFTER_RECORDS);
  assert.ok(
    compact100.maxStallMs < 50,
    `maintainAsync() 100-record compaction with messages/ unlink must keep event-loop stall <50ms, got ${compact100.maxStallMs.toFixed(2)}ms`,
  );
});
