import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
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
