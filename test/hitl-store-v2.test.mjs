import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  COMPACTED_STATUS,
  COMPACT_AFTER_RECORDS,
  DEFAULT_PROCESSING_LEASE_MS,
  HitlRequestStore,
  HitlStoreError,
  RESOLVED_COMPACT_MIN_AGE_MS,
  STORE_VERSION,
  isDecisionResolved,
  normalizeDecisionRequest,
} from '../src/index.mjs';
import { createHitlGenerations } from '../src/hitl-store/generations.mjs';
import { createHitlMaintenance } from '../src/hitl-store/maintenance.mjs';
import { createHitlStorage } from '../src/hitl-store/storage.mjs';
import { createHitlSupersession } from '../src/hitl-store/supersession.mjs';

const STORE_MODULE_URL = new URL('../src/hitl-store.mjs', import.meta.url).href;
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const REVISION_RE = /^r-[0-9a-f]{64}\.r\d{6}\.json$/;
const SUBJECT_GEN_RE = /^s-[0-9a-f]{64}\.g\d{6}\.json$/;
const MESSAGE_INDEX_RE = /^m-[0-9a-f]{64}\.[0-9a-f]{64}\.json$/;
const MESSAGE_INDEX_MARKER = '.messages-index-v1.json';
const NOW_ISO = '2026-12-17T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function storeDir(file) {
  return `${file}.d`;
}

function normalized(overrides = {}) {
  return normalizeDecisionRequest({
    request_id: 'req_v2',
    source_bot: 'router',
    kind: 'approval',
    title: 'Store v2 test',
    summary: 'Review this decision.',
    ...overrides,
  });
}

function revPath(file, requestId, revision) {
  const hash = sha256(requestId);
  return path.join(storeDir(file), 'active', hash.slice(0, 2), `r-${hash}.r${String(revision).padStart(6, '0')}.json`);
}

function tombPath(file, requestId, revision) {
  const hash = sha256(requestId);
  return path.join(
    storeDir(file),
    'tombstones',
    hash.slice(0, 2),
    `r-${hash}.r${String(revision).padStart(6, '0')}.json`,
  );
}

function subjectGenPath(file, subjectId, generation) {
  const hash = sha256(subjectId);
  return path.join(
    storeDir(file),
    'subjects',
    hash.slice(0, 2),
    `s-${hash}.g${String(generation).padStart(6, '0')}.json`,
  );
}

function findStoreFile(file, filename) {
  const dir = storeDir(file);
  const revMatch = /^r-([0-9a-f]{64})\.r\d{6}\.json$/.exec(filename);
  if (revMatch) {
    const shard = revMatch[1].slice(0, 2);
    for (const candidate of [
      path.join(dir, 'active', shard, filename),
      path.join(dir, 'tombstones', shard, filename),
      path.join(dir, filename),
    ]) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  const genMatch = /^s-([0-9a-f]{64})\.g\d{6}\.json$/.exec(filename);
  if (genMatch) {
    const shard = genMatch[1].slice(0, 2);
    for (const candidate of [path.join(dir, 'subjects', shard, filename), path.join(dir, filename)]) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return path.join(dir, filename);
}

function listAllStoreFiles(file) {
  const dir = storeDir(file);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full);
      else out.push(name);
    }
  };
  walk(dir);
  return out.sort();
}

function subjectGenFiles(file, subjectId = null) {
  const dir = storeDir(file);
  if (!fs.existsSync(dir)) return [];
  const hash = subjectId === null ? null : sha256(subjectId);
  const found = new Set();
  const scan = (scanDir) => {
    if (!fs.existsSync(scanDir)) return;
    for (const name of fs.readdirSync(scanDir)) {
      if (SUBJECT_GEN_RE.test(name) && (hash === null || name.startsWith(`s-${hash}.`))) {
        found.add(name);
      }
    }
  };
  if (hash !== null) {
    scan(path.join(dir, 'subjects', hash.slice(0, 2)));
  } else {
    const subRoot = path.join(dir, 'subjects');
    if (fs.existsSync(subRoot)) {
      for (const shard of fs.readdirSync(subRoot)) {
        scan(path.join(subRoot, shard));
      }
    }
  }
  scan(dir);
  return [...found].sort();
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

function readEnvelope(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function snapshotTree(dir) {
  if (!fs.existsSync(dir)) return { exists: false, entries: [] };
  const entries = fs
    .readdirSync(dir)
    .sort()
    .map((name) => {
      const full = path.join(dir, name);
      const stat = fs.statSync(full);
      return {
        name,
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        mode: stat.mode & 0o777,
        content: stat.isFile() ? fs.readFileSync(full, 'utf8') : null,
      };
    });
  return { exists: true, entries };
}

function snapshotStoreFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full);
      else out.push({ rel: path.relative(dir, full), content: fs.readFileSync(full, 'utf8') });
    }
  };
  walk(dir);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function rawRecord(requestId, status, overrides = {}) {
  const at = overrides.updated_at ?? NOW_ISO;
  return {
    request_id: requestId,
    status,
    request: { request_id: requestId },
    message_id: `om_${requestId}`,
    chat_id: 'oc_v2',
    created_at: at,
    expires_at: null,
    processing: null,
    last_error: null,
    resolution: null,
    execution: null,
    updated_at: at,
    ...overrides,
  };
}

function writeRawRevision(file, requestId, revision, record) {
  const dir = storeDir(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const target = revPath(file, requestId, revision);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const envelope = {
    store_version: 2,
    revision,
    write_id: `w-${requestId}-${revision}-${randomUUID()}`,
    record,
  };
  fs.writeFileSync(target, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(target, 0o600);
  return target;
}

function assertNoLockArtifacts(dir) {
  const names = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full);
      else names.push(name);
    }
  };
  walk(dir);
  assert.equal(
    names.some((name) => /(\.lock|\.reclaim|\.claim$|\.lock\.)/i.test(name)),
    false,
    `unexpected lock artifacts: ${names.join(', ')}`,
  );
}

function seedManyTerminal(file, count, { status = 'invalidated', baseMs = undefined, offsetMs = 1_000 } = {}) {
  const dir = storeDir(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  for (let i = 0; i < count; i += 1) {
    const id = `req_seed_${String(i).padStart(4, '0')}`;
    const updated_at = new Date(baseMs + i * offsetMs).toISOString();
    const target = revPath(file, id, 1);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const envelope = {
      store_version: 2,
      revision: 1,
      write_id: `w-${id}-1`,
      record: rawRecord(id, status, { updated_at }),
    };
    fs.writeFileSync(target, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(target, 0o600);
  }
}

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
    assert.equal(result.code, 0, `child ${childDefs[index].id} failed: ${result.stderr}`);
  }
  return results.map((result) => {
    const lines = result.stdout.trim().split('\n').filter(Boolean);
    return lines.length ? JSON.parse(lines[lines.length - 1]) : null;
  });
}

// ---------------------------------------------------------------------------
// S1-T1 — revision layout, sha256 names, no locks
// ---------------------------------------------------------------------------

test('S1-T1.1 STORE_VERSION=2 and immutable per-request revision files', (t) => {
  assert.equal(STORE_VERSION, 2);
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  const a = store.register(normalized({ request_id: 'req_a' }), {
    message_id: 'om_a',
    chat_id: 'oc_v2',
  });
  const b = store.register(normalized({ request_id: 'req_b' }), {
    message_id: 'om_b',
    chat_id: 'oc_v2',
  });
  assert.equal(a.created, true);
  assert.equal(b.created, true);

  const names = listAllStoreFiles(file);
  const revisionNames = names.filter((name) => REVISION_RE.test(name));
  const messageIndexNames = names.filter((name) => MESSAGE_INDEX_RE.test(name));
  assert.equal(revisionNames.length, 2);
  assert.equal(messageIndexNames.length, 2);
  assert.equal(names.length, 5);
  assert.ok(names.includes(MESSAGE_INDEX_MARKER));
  const aName = `r-${sha256('req_a')}.r000001.json`;
  const bName = `r-${sha256('req_b')}.r000001.json`;
  assert.ok(revisionNames.includes(aName));
  assert.ok(revisionNames.includes(bName));
  const aEnv = readEnvelope(revPath(file, 'req_a', 1));
  const bEnv = readEnvelope(revPath(file, 'req_b', 1));
  assert.equal(aEnv.store_version, 2);
  assert.equal(aEnv.revision, 1);
  assert.match(aEnv.write_id, /^[0-9a-f-]{8,}$/);
  assert.notEqual(aEnv.write_id, bEnv.write_id);
  assert.equal(aEnv.record.request_id, 'req_a');
  assert.equal(bEnv.record.request_id, 'req_b');

  const aFile = revPath(file, 'req_a', 1);
  const bFile = revPath(file, 'req_b', 1);
  const bBefore = fs.readFileSync(bFile, 'utf8');
  const bStatBefore = fs.statSync(bFile);
  const resolved = store.resolve('req_a', { choice_id: 'approve' });
  assert.equal(resolved.ok, true);
  assert.equal(fs.readFileSync(bFile, 'utf8'), bBefore);
  assert.equal(fs.statSync(bFile).ino, bStatBefore.ino);
  assert.equal(fs.readFileSync(aFile, 'utf8'), JSON.stringify(aEnv));
  assert.deepEqual(
    revFiles(file, 'req_a').map((name) => name.slice(-12)),
    ['r000001.json', 'r000002.json'],
  );
  assert.equal(revFiles(file, 'req_b').length, 1);
  assert.equal(fs.existsSync(file), false);
});

test('S1-T1.2 case-folding ids map to distinct files and mismatched payloads are corrupt', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.register(normalized({ request_id: 'aaa' }), { message_id: 'om_aaa', chat_id: 'oc' });
  store.register(normalized({ request_id: 'aaG' }), { message_id: 'om_aaG', chat_id: 'oc' });
  store.register(normalized({ request_id: 'req_abc' }), { message_id: 'om_abc', chat_id: 'oc' });
  store.register(normalized({ request_id: 'req_abC' }), { message_id: 'om_abC', chat_id: 'oc' });
  assert.notEqual(sha256('aaa'), sha256('aaG'));
  assert.notEqual(sha256('req_abc'), sha256('req_abC'));
  assert.equal(store.get('aaa').message_id, 'om_aaa');
  assert.equal(store.get('aaG').message_id, 'om_aaG');
  assert.equal(store.get('req_abc').message_id, 'om_abc');
  assert.equal(store.get('req_abC').message_id, 'om_abC');
  store.resolve('aaa', { choice_id: 'approve' });
  assert.equal(store.get('aaa').status, 'resolved');
  assert.equal(store.get('aaG').status, 'pending');

  const dir = storeDir(file);
  const crafted = path.join(dir, `r-${sha256('req_craft')}.r000001.json`);
  fs.writeFileSync(
    crafted,
    JSON.stringify({
      store_version: 2,
      revision: 1,
      write_id: 'crafted',
      record: rawRecord('req_other', 'pending'),
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
  assert.throws(
    () => store.get('req_craft'),
    (error) => {
      return error instanceof HitlStoreError && /corrupt/i.test(error.message);
    },
  );
  assert.throws(
    () => store.list(),
    (error) => {
      return error instanceof HitlStoreError && /corrupt/i.test(error.message);
    },
  );
});

test('S1-T1.3 no lock/reclaim/claim artifacts and static source invariants', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  for (const id of ['req_1', 'req_2', 'req_3', 'req_4', 'req_5']) {
    store.register(normalized({ request_id: id }), { message_id: `om_${id}`, chat_id: 'oc' });
  }
  store.beginProcessing('req_1', { choice_id: 'approve' });
  store.rollbackPending('req_1', { reason: 'failed' });
  store.beginProcessing('req_1', { choice_id: 'approve' });
  store.commitResolved(
    'req_1',
    { choice_id: 'approve' },
    {
      lease_id: store.get('req_1').processing.lease_id,
    },
  );
  store.resolve('req_2', { choice_id: 'reject' });
  store.beginProcessing('req_3', { choice_id: 'approve' });
  store.invalidate('req_3', { reason: 'superseded' });
  store.cancel('req_4', { reason: 'withdrawn' });
  store.markExpired('req_5', 'timeout');
  assertNoLockArtifacts(path.dirname(file));

  const files = listAllStoreFiles(file);
  assert.ok(
    files.every(
      (name) =>
        REVISION_RE.test(name) ||
        SUBJECT_GEN_RE.test(name) ||
        MESSAGE_INDEX_RE.test(name) ||
        name === MESSAGE_INDEX_MARKER,
    ),
  );
  assert.equal(
    files.some((name) => /(lock|reclaim|claim)/i.test(name)),
    false,
  );

  const hitlStoreFiles = [
    path.join(ROOT, 'src/hitl-store.mjs'),
    ...fs
      .readdirSync(path.join(ROOT, 'src/hitl-store'))
      .filter((name) => name.endsWith('.mjs'))
      .sort()
      .map((name) => path.join(ROOT, 'src/hitl-store', name)),
  ];
  assert.ok(hitlStoreFiles.length > 1, 'expected split modules under src/hitl-store/');
  for (const sourcePath of hitlStoreFiles) {
    const source = fs.readFileSync(sourcePath, 'utf8');
    for (const banned of [
      'tryCreateLockFile',
      'acquireReclaimLock',
      'releaseFileLock',
      '.reclaim',
      '.claim',
      'Atomics.wait',
    ]) {
      assert.equal(source.includes(banned), false, `${path.relative(ROOT, sourcePath)} must not contain ${banned}`);
    }
    assert.equal(
      /renameSync\([^)]*(revisionPath|target)/.test(source),
      false,
      `${path.relative(ROOT, sourcePath)} must not rename into revisionPath/target`,
    );
    assert.equal(
      /unlinkSync\([^)]*\*/.test(source),
      false,
      `${path.relative(ROOT, sourcePath)} must not wildcard-unlink`,
    );
  }
});

// ---------------------------------------------------------------------------
// S1-T2 — kernel-atomic CAS over existing operations + post-link re-scan
// ---------------------------------------------------------------------------

test('S1-T2.1 active lifecycle retains every revision file r000001..r(k)', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.register(normalized({ request_id: 'req_life' }), {
    message_id: 'om_life',
    chat_id: 'oc',
  });
  const snapshots = [];
  const snapshotRevs = () => {
    const map = {};
    for (const name of revFiles(file, 'req_life')) {
      map[name] = fs.readFileSync(findStoreFile(file, name), 'utf8');
    }
    snapshots.push(map);
    return map;
  };
  assert.equal(revFiles(file, 'req_life').length, 1);
  snapshotRevs();
  const begun1 = store.beginProcessing('req_life', { choice_id: 'approve' });
  assert.equal(begun1.ok, true);
  assert.equal(typeof begun1.record.processing.lease_id, 'string');
  assert.equal(typeof begun1.record.processing.lease_expires_at, 'string');
  snapshotRevs();
  const rolled = store.rollbackPending('req_life', {
    reason: 'transport failed',
    lease_id: begun1.record.processing.lease_id,
  });
  assert.equal(rolled.ok, true);
  assert.equal(rolled.record.status, 'pending');
  snapshotRevs();
  const begun2 = store.beginProcessing('req_life', { choice_id: 'reject' });
  assert.equal(begun2.ok, true);
  assert.notEqual(begun2.record.processing.lease_id, begun1.record.processing.lease_id);
  snapshotRevs();
  const committed = store.commitResolved(
    'req_life',
    { choice_id: 'reject' },
    { lease_id: begun2.record.processing.lease_id },
  );
  assert.equal(committed.ok, true);
  assert.equal(committed.record.status, 'resolved');
  const files = revFiles(file, 'req_life');
  assert.equal(files.length, 5);
  for (let rev = 1; rev <= 5; rev += 1) {
    const name = `r-${sha256('req_life')}.r${String(rev).padStart(6, '0')}.json`;
    assert.ok(files.includes(name), `slot r${rev} retained`);
  }
  for (let index = 0; index < snapshots.length; index += 1) {
    for (const [name, content] of Object.entries(snapshots[index])) {
      assert.equal(
        fs.readFileSync(findStoreFile(file, name), 'utf8'),
        content,
        `historical revision ${name} unchanged`,
      );
    }
  }
});

test('S1-T2.1 all existing operations and in-memory mode preserve semantics', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const clock = NOW_MS;
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(clock) });
  store.register(normalized({ request_id: 'req_t2' }), { message_id: 'om', chat_id: 'oc' });
  assert.equal(store.get('req_t2').execution, null);
  assert.equal(store.getStatus('req_t2').found, true);
  assert.equal(store.getStatus('req_t2').decision_resolved, false);
  assert.equal(store.resolve('req_t2', { choice_id: 'approve' }).ok, true);
  assert.equal(store.getStatus('req_t2').decision_resolved, true);
  assert.equal(store.getStatus('req_t2').resolution.choice_id, 'approve');
  assert.deepEqual(store.reclaimStaleProcessing(), []);

  const mem = new HitlRequestStore({ now: () => new Date(NOW_ISO) });
  mem.register(normalized({ request_id: 'req_mem' }), { message_id: 'om', chat_id: 'oc' });
  const started = mem.beginProcessing('req_mem', { choice_id: 'approve' });
  assert.equal(started.ok, true);
  assert.equal(mem.get('req_mem').processing.lease_id, started.record.processing.lease_id);
  const wrong = mem.commitResolved('req_mem', { choice_id: 'approve' }, { lease_id: 'nope' });
  assert.equal(wrong.reason, 'lease_mismatch');
  const ok = mem.commitResolved('req_mem', { choice_id: 'approve' }, { lease_id: started.record.processing.lease_id });
  assert.equal(ok.ok, true);
  assert.equal(mem.get('req_mem').status, 'resolved');
  assert.equal(mem.list().length, 1);
  assert.equal(mem.getStatus('req_mem').decision_resolved, true);
  assert.equal(isDecisionResolved(mem.get('req_mem')), true);
});

test('S1-T2.2 EEXIST loser re-reads winner state and mapping is state-derived', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.register(normalized({ request_id: 'req_race' }), { message_id: 'om', chat_id: 'oc' });
  const target = revPath(file, 'req_race', 2);
  const originalLink = fs.linkSync;
  let injected = false;
  fs.linkSync = (temp, destination) => {
    if (destination === target && !injected) {
      injected = true;
      const compTemp = path.join(storeDir(file), `.tmp-comp-${randomUUID()}`);
      const envelope = {
        store_version: 2,
        revision: 2,
        write_id: 'competitor',
        record: {
          ...rawRecord('req_race', 'resolved'),
          updated_at: NOW_ISO,
          resolution: { choice_id: 'approve' },
        },
      };
      fs.writeFileSync(compTemp, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
      originalLink(compTemp, target);
      fs.unlinkSync(compTemp);
    }
    return originalLink(temp, destination);
  };
  let result;
  try {
    result = store.resolve('req_race', { choice_id: 'reject' });
  } finally {
    fs.linkSync = originalLink;
  }
  assert.equal(injected, true);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'already_resolved');
  assert.equal(result.record.status, 'resolved');
  const winner = readEnvelope(target);
  assert.equal(winner.write_id, 'competitor');
  assert.deepEqual(winner.record.resolution, { choice_id: 'approve' });
  assert.equal(fs.readdirSync(storeDir(file)).filter((n) => n.startsWith('.tmp-')).length, 0);
});

test('S1-T2.2 post-link re-scan rejects dominated publishes as compacted/revision_conflict', (t) => {
  for (const variant of ['active', 'tombstone']) {
    const file = path.join(tmpDir(t), 'requests.json');
    const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
    store.register(normalized({ request_id: 'req_dom' }), {
      message_id: 'om',
      chat_id: 'oc',
    });
    const target = revPath(file, 'req_dom', 2);
    const higher = revPath(file, 'req_dom', 3);
    const originalLink = fs.linkSync;
    let injected = false;
    fs.linkSync = (temp, destination) => {
      const result = originalLink(temp, destination);
      if (destination === target && !injected) {
        injected = true;
        const extraTemp = path.join(storeDir(file), `.tmp-higher-${randomUUID()}`);
        const envelope =
          variant === 'tombstone'
            ? {
                store_version: 2,
                revision: 3,
                write_id: 'higher-tombstone',
                record: { request_id: 'req_dom', status: COMPACTED_STATUS, compacted_at: NOW_ISO },
              }
            : {
                store_version: 2,
                revision: 3,
                write_id: 'higher-active',
                record: { ...rawRecord('req_dom', 'pending'), updated_at: NOW_ISO },
              };
        fs.writeFileSync(extraTemp, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
        originalLink(extraTemp, higher);
        fs.unlinkSync(extraTemp);
      }
      return result;
    };
    let result;
    try {
      result = store.resolve('req_dom', { choice_id: 'approve' });
    } finally {
      fs.linkSync = originalLink;
    }
    assert.equal(injected, true);
    assert.equal(result.ok, false);
    assert.equal(result.reason, variant === 'tombstone' ? 'compacted' : 'revision_conflict');
    const highest = readEnvelope(higher);
    assert.equal(highest.revision, 3);
    assert.equal(highest.record.status, variant === 'tombstone' ? COMPACTED_STATUS : 'pending');
  }
});

// ---------------------------------------------------------------------------
// S1-T3 — processing lease without separate claim/lock file
// ---------------------------------------------------------------------------

test('S1-T3.1 barrier: concurrent child-process beginProcessing has one winner', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.register(normalized({ request_id: 'req_bar' }), {
    message_id: 'om_bar',
    chat_id: 'oc',
  });
  const children = Array.from({ length: 8 }, (_, index) => ({
    id: `c${index}`,
    body: `
const res = store.beginProcessing('req_bar', { operator_id: 'ou_${index}', choice_id: 'approve' });
console.log(JSON.stringify({ ok: res.ok, reason: res.reason ?? null, lease: res.record?.processing?.lease_id ?? null }));
`,
  }));
  const results = await runBarrierChildren(dir, children);
  const winners = results.filter((entry) => entry.ok === true);
  const losers = results.filter((entry) => entry.ok === false);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 7);
  assert.ok(losers.every((entry) => entry.reason === 'already_processing'));
  assert.equal(new Set(winners.map((entry) => entry.lease)).size, 1);
  assert.equal(revFiles(file, 'req_bar').length, 2);
  const final = store.get('req_bar');
  assert.equal(final.status, 'processing');
  assert.equal(final.processing.lease_id, winners[0].lease);
  assert.equal(typeof final.processing.lease_expires_at, 'string');
  assertNoLockArtifacts(dir);
});

test('S1-T3.1 stale lease_expires_at allows takeover and fences old lease', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  let clock = NOW_MS;
  const store = new HitlRequestStore({
    filePath: file,
    now: () => new Date(clock),
    processingLeaseMs: 1_000,
  });
  store.register(normalized({ request_id: 'req_stale' }), {
    message_id: 'om',
    chat_id: 'oc',
  });
  const first = store.beginProcessing(
    'req_stale',
    { choice_id: 'approve', started_at: new Date(clock).toISOString() },
    new Date(clock),
  );
  assert.equal(first.ok, true);
  const oldLease = first.record.processing.lease_id;
  const oldExpiry = first.record.processing.lease_expires_at;
  // Simulate a stale lease_expires_at fixture independent of started_at.
  const rev2 = revPath(file, 'req_stale', 2);
  const env = readEnvelope(rev2);
  env.record.processing.lease_expires_at = new Date(clock - 1).toISOString();
  env.record.updated_at = new Date(clock).toISOString();
  fs.writeFileSync(rev2, JSON.stringify(env), 'utf8');
  clock += 500;
  const takeover = store.beginProcessing(
    'req_stale',
    { choice_id: 'reject', started_at: new Date(clock).toISOString() },
    new Date(clock),
  );
  assert.equal(takeover.ok, true);
  assert.notEqual(takeover.record.processing.lease_id, oldLease);
  assert.notEqual(takeover.record.processing.lease_expires_at, oldExpiry);
  assert.equal(
    store.commitResolved('req_stale', { choice_id: 'approve' }, { lease_id: oldLease }).reason,
    'lease_mismatch',
  );
  assert.equal(revFiles(file, 'req_stale').length, 3);
  assertNoLockArtifacts(path.dirname(file));
});

test('S1-T3.1 orphan .tmp files are ignored on read and partial revisions never parse', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.register(normalized({ request_id: 'req_tmp' }), { message_id: 'om', chat_id: 'oc' });
  const orphan = path.join(storeDir(file), '.tmp-999999-orphan');
  fs.writeFileSync(orphan, '{"store_version":2,"revision":2', 'utf8');
  const reopened = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  assert.equal(reopened.get('req_tmp').status, 'pending');
  assert.equal(reopened.list().length, 1);
  assert.equal(fs.existsSync(orphan), true);
});

// ---------------------------------------------------------------------------
// S1-T4 — pure-read zero-write path + clean-cutover migration
// ---------------------------------------------------------------------------

function writeLegacyFile(file, requests) {
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, updated_at: NOW_ISO, requests }, null, 2)}\n`, 'utf8');
}

test('S1-T4.1 pure reads perform zero disk writes on legacy-only, empty and v2 stores', (t) => {
  const dir = tmpDir(t);
  // (a) legacy-only
  const legacyFile = path.join(dir, 'legacy-only.json');
  writeLegacyFile(legacyFile, {
    req_old: rawRecord('req_old', 'pending'),
    req_done: rawRecord('req_done', 'resolved', { resolution: { choice_id: 'approve' } }),
  });
  const legacyBefore = fs.readFileSync(legacyFile, 'utf8');
  const statBefore = fs.statSync(legacyFile);
  const dirBefore = snapshotTree(dir);
  const legacyStore = new HitlRequestStore({ filePath: legacyFile });
  assert.equal(legacyStore.get('req_old').execution, null);
  assert.equal(legacyStore.list().length, 2);
  assert.equal(legacyStore.getStatus('req_old').found, true);
  assert.equal(legacyStore.getStatus('req_old').execution, null);
  assert.equal(legacyStore.getStatus('req_done').decision_resolved, true);
  assert.deepEqual(snapshotTree(dir), dirBefore);
  assert.equal(fs.existsSync(storeDir(legacyFile)), false);
  assert.equal(fs.readFileSync(legacyFile, 'utf8'), legacyBefore);
  assert.equal(fs.statSync(legacyFile).ino, statBefore.ino);
  assert.equal(fs.statSync(legacyFile).mtimeMs, statBefore.mtimeMs);

  // (b) empty/nonexistent store
  const emptyFile = path.join(dir, 'empty.json');
  const emptyBefore = snapshotTree(dir);
  const emptyStore = new HitlRequestStore({ filePath: emptyFile });
  assert.equal(emptyStore.get('req_missing'), null);
  assert.deepEqual(emptyStore.list(), []);
  assert.equal(emptyStore.getStatus('req_missing').found, false);
  assert.deepEqual(snapshotTree(dir), emptyBefore);
  assert.equal(fs.existsSync(emptyFile), false);
  assert.equal(fs.existsSync(storeDir(emptyFile)), false);

  // (c) v2 store
  const v2File = path.join(dir, 'v2.json');
  const v2Store = new HitlRequestStore({ filePath: v2File, now: () => new Date(NOW_ISO) });
  v2Store.register(normalized({ request_id: 'req_v2' }), { message_id: 'om', chat_id: 'oc' });
  const v2Before = snapshotStoreFiles(storeDir(v2File));
  const v2TreeBefore = snapshotTree(storeDir(v2File));
  const reader = new HitlRequestStore({ filePath: v2File });
  assert.equal(reader.get('req_v2').status, 'pending');
  assert.equal(reader.list().length, 1);
  assert.equal(reader.getStatus('req_v2').status, 'pending');
  assert.deepEqual(snapshotStoreFiles(storeDir(v2File)), v2Before);
  assert.deepEqual(snapshotTree(storeDir(v2File)), v2TreeBefore);
  assertNoLockArtifacts(dir);
});

test('S1-T4.1 lazy migration on write imports legacy records once and never touches legacy', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  writeLegacyFile(file, {
    req_legacy_pending: rawRecord('req_legacy_pending', 'pending'),
    req_legacy_done: rawRecord('req_legacy_done', 'resolved', {
      resolution: { choice_id: 'approve' },
    }),
  });
  const legacyBeforeText = fs.readFileSync(file, 'utf8');
  const legacyStatBefore = fs.statSync(file);
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  assert.equal(store.get('req_legacy_pending').execution, null);
  assert.equal(fs.existsSync(storeDir(file)), false);

  const created = store.register(normalized({ request_id: 'req_new' }), {
    message_id: 'om_new',
    chat_id: 'oc',
  });
  assert.equal(created.ok, true);
  for (const id of ['req_legacy_pending', 'req_legacy_done']) {
    const files = revFiles(file, id);
    assert.equal(files.length, 1);
    const env = readEnvelope(findStoreFile(file, files[0]));
    assert.equal(env.store_version, 2);
    assert.equal(env.revision, 1);
    assert.equal(env.record.execution, null);
  }
  const migratedPending = store.get('req_legacy_pending');
  assert.equal(migratedPending.execution, null);
  assert.equal(migratedPending.status, 'pending');
  const resolvedLegacy = store.resolve('req_legacy_pending', { choice_id: 'approve' });
  assert.equal(resolvedLegacy.ok, true);
  assert.equal(revFiles(file, 'req_legacy_pending').length, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), legacyBeforeText);
  assert.equal(fs.statSync(file).ino, legacyStatBefore.ino);
  assert.equal(fs.statSync(file).mtimeMs, legacyStatBefore.mtimeMs);

  const markerPath = path.join(storeDir(file), '.migration-v2.json');
  assert.equal(fs.existsSync(markerPath), true);
  const marker = readEnvelope(markerPath);
  assert.equal(marker.version, 2);
  assert.equal(marker.legacy_fingerprint, sha256(legacyBeforeText));
  assert.equal(marker.completed_at, NOW_ISO);
  assert.equal(marker.imported_count, 2);

  // Corrupt/delete marker is non-authoritative for pure reads.
  fs.writeFileSync(markerPath, '{"not":"valid marker"', 'utf8');
  const reader = new HitlRequestStore({ filePath: file });
  assert.equal(reader.get('req_legacy_done').status, 'resolved');
  assert.equal(reader.list().length, 3);
});

test('S1-T4.1 explicit migrate() imports idempotently and returns counts', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  writeLegacyFile(file, {
    req_a: rawRecord('req_a', 'pending'),
    req_b: rawRecord('req_b', 'cancelled'),
  });
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  const first = store.migrate();
  assert.deepEqual(first, { ok: true, imported: 2, skipped: 0, legacy_found: true });
  const markerPath = path.join(storeDir(file), '.migration-v2.json');
  const marker = readEnvelope(markerPath);
  assert.equal(marker.version, 2);
  assert.equal(marker.imported_count, 2);
  assert.equal(marker.legacy_fingerprint, sha256(fs.readFileSync(file, 'utf8')));
  assert.equal(marker.completed_at, NOW_ISO);

  const second = store.migrate();
  assert.deepEqual(second, { ok: true, imported: 0, skipped: 2, legacy_found: true });
  assert.equal(revFiles(file, 'req_a').length, 1);
  assert.equal(revFiles(file, 'req_b').length, 1);
  assert.equal(revFiles(file, 'req_a')[0].endsWith('r000001.json'), true);
  assert.equal(store.get('req_a').status, 'pending');
  assert.equal(store.get('req_b').status, 'cancelled');

  const emptyFile = path.join(tmpDir(t), 'missing.json');
  const empty = new HitlRequestStore({ filePath: emptyFile });
  assert.deepEqual(empty.migrate(), {
    ok: true,
    imported: 0,
    skipped: 0,
    legacy_found: false,
  });
  assert.equal(fs.existsSync(storeDir(emptyFile)), false);
});

test('S1-T4.1 corrupt legacy file fails closed on read and write paths before any import', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  fs.writeFileSync(file, '{not json', 'utf8');
  assert.throws(
    () => new HitlRequestStore({ filePath: file }),
    (error) => error instanceof HitlStoreError && /corrupt/i.test(error.message),
  );
  assert.equal(fs.existsSync(storeDir(file)), false);
  assert.equal(fs.readFileSync(file, 'utf8'), '{not json');

  const validFile = path.join(dir, 'valid.json');
  writeLegacyFile(validFile, { req_ok: rawRecord('req_ok', 'pending') });
  const store = new HitlRequestStore({ filePath: validFile });
  fs.writeFileSync(validFile, '{broken', 'utf8');
  assert.throws(() => store.get('req_ok'), /corrupt/i);
  assert.throws(() => store.list(), /corrupt/i);
  assert.throws(
    () => store.register(normalized({ request_id: 'req_new' }), { message_id: 'om', chat_id: 'oc' }),
    /corrupt/i,
  );
  assert.equal(fs.existsSync(storeDir(validFile)), false);
  assert.equal(fs.readFileSync(validFile, 'utf8'), '{broken');
});

// ---------------------------------------------------------------------------
// S1-T5 — register-first subject supersede + bound-only Gmax
// ---------------------------------------------------------------------------

test('S1-T5.1 sequential subject generations: register-first, bind, invalidate older, never prune', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  const subject = 'pr:acme/service#5';
  const first = store.registerAndSupersede(
    normalized({
      request_id: 'req_g1',
      subject_id: subject,
      subject_revision: 'rev1',
    }),
    { message_id: 'om_g1', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  assert.equal(first.superseded.length, 0);
  assert.equal(revFiles(file, 'req_g1').length, 2);
  const rev1 = readEnvelope(revPath(file, 'req_g1', 1));
  const rev2 = readEnvelope(revPath(file, 'req_g1', 2));
  assert.equal(rev1.record.status, 'pending');
  assert.equal(rev1.record.subject_generation, null);
  assert.equal(rev2.record.status, 'pending');
  assert.equal(rev2.record.subject_generation, 1);
  assert.deepEqual(subjectGenFiles(file, subject), [`s-${sha256(subject)}.g000001.json`]);
  const genEnvelope = readEnvelope(subjectGenPath(file, subject, 1));
  assert.equal(genEnvelope.store_version, 2);
  assert.equal(genEnvelope.generation, 1);
  assert.equal(genEnvelope.subject_id, subject);
  assert.equal(genEnvelope.request_id, 'req_g1');
  assert.equal(genEnvelope.subject_revision, 'rev1');

  const second = store.registerAndSupersede(
    normalized({
      request_id: 'req_g2',
      subject_id: subject,
      subject_revision: 'rev2',
    }),
    { message_id: 'om_g2', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(second.ok, true);
  assert.equal(second.created, true);
  assert.deepEqual(
    second.superseded.map((entry) => entry.request_id),
    ['req_g1'],
  );
  assert.equal(second.superseded[0].record.status, 'invalidated');
  assert.equal(second.superseded[0].record.superseded_by, 'req_g2');
  assert.equal(store.get('req_g1').status, 'invalidated');
  assert.equal(store.get('req_g1').subject_generation, 1);
  assert.equal(store.get('req_g2').status, 'pending');
  assert.equal(store.get('req_g2').subject_generation, 2);
  assert.deepEqual(subjectGenFiles(file, subject), [
    `s-${sha256(subject)}.g000001.json`,
    `s-${sha256(subject)}.g000002.json`,
  ]);
  assert.equal(revFiles(file, 'req_g1').length, 3);

  // Duplicate bound request id: no generation allocation, idempotent reconciliation.
  const genSnapshot = subjectGenFiles(file, subject).map((name) => [
    name,
    fs.readFileSync(findStoreFile(file, name), 'utf8'),
  ]);
  const g2Revs = revFiles(file, 'req_g2');
  const duplicate = store.registerAndSupersede(
    normalized({
      request_id: 'req_g2',
      subject_id: subject,
      subject_revision: 'rev2',
    }),
    { message_id: 'om_other', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.record.status, 'pending');
  assert.equal(duplicate.record.subject_generation, 2);
  assert.deepEqual(duplicate.superseded, []);
  assert.deepEqual(
    subjectGenFiles(file, subject).map((name) => [name, fs.readFileSync(findStoreFile(file, name), 'utf8')]),
    genSnapshot,
  );
  assert.deepEqual(revFiles(file, 'req_g2'), g2Revs);
});

test('S1-T5.1 bound-only Gmax ignores orphans/mismatched generations and keeps them unpruned', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  const subject = 'pr:acme/service#5';
  store.register(normalized({ request_id: 'req_base' }), { message_id: 'om', chat_id: 'oc' });
  store.registerAndSupersede(
    normalized({ request_id: 'req_g1', subject_id: subject, subject_revision: 'rev1' }),
    { message_id: 'om1', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  // CP2-style orphan generation referencing an unbound rev1 record.
  store.register(
    normalized({
      request_id: 'req_cp2',
      subject_id: subject,
      subject_revision: 'rev2',
    }),
    { message_id: 'om_cp2', chat_id: 'oc' },
  );
  const orphanGen = path.join(storeDir(file), `s-${sha256(subject)}.g000777.json`);
  fs.writeFileSync(
    orphanGen,
    JSON.stringify({
      store_version: 2,
      generation: 777,
      subject_id: subject,
      request_id: 'req_cp2',
      subject_revision: 'rev2',
      created_at: NOW_ISO,
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
  // Mismatched orphan referencing req_g1 (whose bound generation is 1, not 4).
  const mismatchGen = path.join(storeDir(file), `s-${sha256(subject)}.g000004.json`);
  fs.writeFileSync(
    mismatchGen,
    JSON.stringify({
      store_version: 2,
      generation: 4,
      subject_id: subject,
      request_id: 'req_g1',
      subject_revision: 'rev1',
      created_at: NOW_ISO,
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
  const orphanSnapshot = subjectGenFiles(file, subject).map((name) => [
    name,
    fs.readFileSync(findStoreFile(file, name), 'utf8'),
  ]);

  const retry = store.registerAndSupersede(
    normalized({ request_id: 'req_cp2', subject_id: subject, subject_revision: 'rev2' }),
    { message_id: 'om_cp2', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(retry.ok, true);
  assert.equal(retry.created, false);
  const cp2 = store.get('req_cp2');
  assert.equal(cp2.status, 'pending');
  assert.equal(cp2.subject_generation, 778);
  // Chosen 778 supersedes the older bound generation 1; orphan generations are ignored for Gmax.
  assert.equal(store.get('req_g1').status, 'invalidated');
  assert.equal(store.get('req_g1').superseded_by, 'req_cp2');
  assert.equal(store.get('req_g1').subject_generation, 1);
  // All orphan generation files exist untouched (never pruned, never reused).
  const afterGens = subjectGenFiles(file, subject);
  for (const [name, content] of orphanSnapshot) {
    assert.ok(afterGens.includes(name), `${name} must never be pruned`);
    assert.equal(fs.readFileSync(findStoreFile(file, name), 'utf8'), content);
  }
  assert.ok(afterGens.includes(`s-${sha256(subject)}.g000778.json`));
  assert.equal(subjectGenFiles(file, subject).length, 4);
});

test('S1-T5.1 CP1, CP2, CP3 crash-point retries converge idempotently', (t) => {
  const dir = tmpDir(t);
  const subject = 'pr:acme/service#cp';
  // CP1: rev1 unbound exists.
  const cp1File = path.join(dir, 'cp1.json');
  writeRawRevision(
    cp1File,
    'req_cp1',
    1,
    rawRecord('req_cp1', 'pending', {
      request: normalized({ request_id: 'req_cp1', subject_id: subject, subject_revision: 'rev1' }),
      subject_id: subject,
      subject_generation: null,
    }),
  );
  const cp1 = new HitlRequestStore({ filePath: cp1File, now: () => new Date(NOW_ISO) });
  const cp1Result = cp1.registerAndSupersede(
    normalized({ request_id: 'req_cp1', subject_id: subject, subject_revision: 'rev1' }),
    { message_id: 'om_cp1', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(cp1Result.ok, true);
  assert.equal(cp1Result.record.subject_generation, 1);
  assert.equal(revFiles(cp1File, 'req_cp1').length, 2);

  // CP2: orphan gen exists, request rev1 unbound, retry allocates fresh G.
  const cp2File = path.join(dir, 'cp2.json');
  writeRawRevision(
    cp2File,
    'req_cp2',
    1,
    rawRecord('req_cp2', 'pending', {
      request: normalized({ request_id: 'req_cp2', subject_id: subject, subject_revision: 'rev2' }),
      subject_id: subject,
      subject_generation: null,
    }),
  );
  fs.mkdirSync(storeDir(cp2File), { recursive: true, mode: 0o700 });
  const orphan = path.join(storeDir(cp2File), `s-${sha256(subject)}.g000001.json`);
  fs.writeFileSync(
    orphan,
    JSON.stringify({
      store_version: 2,
      generation: 1,
      subject_id: subject,
      request_id: 'req_cp2',
      subject_revision: 'rev2',
      created_at: NOW_ISO,
    }),
    'utf8',
  );
  const cp2 = new HitlRequestStore({ filePath: cp2File, now: () => new Date(NOW_ISO) });
  const cp2Result = cp2.registerAndSupersede(
    normalized({ request_id: 'req_cp2', subject_id: subject, subject_revision: 'rev2' }),
    { message_id: 'om_cp2', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(cp2Result.ok, true);
  assert.equal(cp2Result.record.subject_generation, 2);
  assert.equal(fs.existsSync(orphan), true);
  assert.equal(fs.existsSync(subjectGenPath(cp2File, subject, 2)), true);

  // CP3: rev2 bound exists, older pending card not yet invalidated.
  const cp3File = path.join(dir, 'cp3.json');
  writeRawRevision(
    cp3File,
    'req_cp3',
    1,
    rawRecord('req_cp3', 'pending', {
      request: normalized({ request_id: 'req_cp3', subject_id: subject, subject_revision: 'rev3' }),
      subject_id: subject,
      subject_generation: 1,
    }),
  );
  writeRawRevision(
    cp3File,
    'req_old3',
    1,
    rawRecord('req_old3', 'pending', {
      request: normalized({ request_id: 'req_old3', subject_id: subject, subject_revision: 'rev1' }),
      subject_id: subject,
      subject_generation: null,
    }),
  );
  const cp3 = new HitlRequestStore({ filePath: cp3File, now: () => new Date(NOW_ISO) });
  const cp3Result = cp3.registerAndSupersede(
    normalized({ request_id: 'req_cp3', subject_id: subject, subject_revision: 'rev3' }),
    { message_id: 'om_cp3', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(cp3Result.ok, true);
  assert.equal(cp3Result.created, false);
  assert.equal(cp3Result.record.status, 'pending');
  assert.deepEqual(
    cp3Result.superseded.map((entry) => entry.request_id),
    ['req_old3'],
  );
  assert.equal(cp3.get('req_old3').status, 'invalidated');
  assert.equal(cp3.get('req_old3').superseded_by, 'req_cp3');
  const genFilesBeforeRetry = subjectGenFiles(cp3File, subject);
  const repeat = cp3.registerAndSupersede(
    normalized({ request_id: 'req_cp3', subject_id: subject, subject_revision: 'rev3' }),
    { message_id: 'om_cp3', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(repeat.superseded.length, 0);
  assert.deepEqual(subjectGenFiles(cp3File, subject), genFilesBeforeRetry);
});

test('S1-T5.1 barrier: same-subject sends converge to one pending max generation', async (t) => {
  const dir = tmpDir(t);
  const subject = 'pr:acme/service#barrier';
  const children = ['req_send_a', 'req_send_b'].map((id, index) => ({
    id: `s${index}`,
    env: { SEND_ID: id, SEND_REV: `rev${index + 1}`, SEND_MSG: `om_${index}` },
    body: `
const request = {
  request_id: process.env.SEND_ID,
  source_bot: 'router',
  kind: 'approval',
  title: 'Barrier send',
  summary: 'same subject',
  subject_id: ${JSON.stringify(subject)},
  subject_revision: process.env.SEND_REV,
};
const res = store.registerAndSupersede(request, { message_id: process.env.SEND_MSG, chat_id: 'oc_v2' }, { now: process.env.FIXED_NOW });
console.log(JSON.stringify({ ok: res.ok, created: res.created, status: res.record?.status ?? null, gen: res.record?.subject_generation ?? null }));
`,
  }));
  const results = await runBarrierChildren(dir, children);
  assert.ok(results.every((entry) => entry.ok === true));
  const file = path.join(dir, 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  const a = store.get('req_send_a');
  const b = store.get('req_send_b');
  assert.ok(a && b);
  const pending = [a, b].filter((record) => record.status === 'pending');
  const invalidated = [a, b].filter((record) => record.status === 'invalidated');
  assert.equal(pending.length, 1);
  assert.equal(invalidated.length, 1);
  assert.equal(pending[0].subject_generation, 2);
  assert.equal(invalidated[0].subject_generation, 1);
  assert.equal(invalidated[0].superseded_by, pending[0].request_id);
  assert.equal(invalidated[0].status, 'invalidated');
  assert.equal(subjectGenFiles(file, subject).length, 2);
  assertNoLockArtifacts(dir);
});

test('S1-T5.1 barrier: concurrent duplicate request id on bound rev1 allocates no new generation', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const subject = 'pr:acme/service#dup';
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.registerAndSupersede(
    normalized({ request_id: 'req_dup', subject_id: subject, subject_revision: 'rev1' }),
    { message_id: 'om_dup', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  const gensBefore = subjectGenFiles(file, subject);
  const revsBefore = revFiles(file, 'req_dup');
  const children = Array.from({ length: 6 }, (_, index) => ({
    id: `d${index}`,
    env: { DUP_MSG: `om_dup_${index}` },
    body: `
const request = {
  request_id: 'req_dup',
  source_bot: 'router',
  kind: 'approval',
  title: 'Duplicate',
  summary: 'duplicate',
  subject_id: ${JSON.stringify(subject)},
  subject_revision: 'rev1',
};
const res = store.registerAndSupersede(request, { message_id: process.env.DUP_MSG, chat_id: 'oc_v2' }, { now: process.env.FIXED_NOW });
console.log(JSON.stringify({ ok: res.ok, created: res.created, status: res.record?.status ?? null, gen: res.record?.subject_generation ?? null }));
`,
  }));
  const results = await runBarrierChildren(dir, children);
  assert.ok(results.every((entry) => entry.ok === true));
  assert.ok(results.every((entry) => entry.created === false));
  assert.deepEqual(subjectGenFiles(file, subject), gensBefore);
  assert.deepEqual(revFiles(file, 'req_dup'), revsBefore);
  assert.equal(store.get('req_dup').status, 'pending');
  assert.equal(store.get('req_dup').subject_generation, 1);
  assert.equal(store.list().length, 1);
});

test('S1-T5.1 duplicate unbound r000001 race: one rev2 winner, loser adopts G_winner, orphan stays', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const subject = 'pr:acme/service#unbound';
  writeRawRevision(
    file,
    'req_unbound',
    1,
    rawRecord('req_unbound', 'pending', {
      request: normalized({
        request_id: 'req_unbound',
        subject_id: subject,
        subject_revision: 'rev1',
      }),
      subject_id: subject,
      subject_generation: null,
    }),
  );
  const children = ['u0', 'u1', 'u2'].map((id) => ({
    id,
    body: `
const request = {
  request_id: 'req_unbound',
  source_bot: 'router',
  kind: 'approval',
  title: 'Unbound race',
  summary: 'duplicate unbound',
  subject_id: ${JSON.stringify(subject)},
  subject_revision: 'rev1',
};
const res = store.registerAndSupersede(request, { message_id: 'om_${id}', chat_id: 'oc_v2' }, { now: process.env.FIXED_NOW });
console.log(JSON.stringify({ ok: res.ok, created: res.created, status: res.record?.status ?? null, gen: res.record?.subject_generation ?? null }));
`,
  }));
  const results = await runBarrierChildren(dir, children);
  assert.ok(results.every((entry) => entry.ok === true));
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  const record = store.get('req_unbound');
  assert.equal(record.status, 'pending');
  assert.equal(Number.isInteger(record.subject_generation), true);
  // Exactly one r000002 file (one winner), and each caller allocated at most one generation.
  assert.equal(fs.existsSync(revPath(file, 'req_unbound', 2)), true);
  const gens = subjectGenFiles(file, subject);
  // Depending on timing, callers that saw the winner's bind allocate no generation;
  // callers that raced on unbound rev1 may leave at most one orphan generation each.
  assert.ok(gens.length >= 1 && gens.length <= 4, `generation files: ${gens.join(',')}`);
  // Bound-only Gmax: only the winner's generation references a record with a matching bound generation.
  let boundCount = 0;
  for (const name of gens) {
    const env = readEnvelope(findStoreFile(file, name));
    const state = store.get(env.request_id);
    if (state && state.subject_generation === env.generation) boundCount += 1;
  }
  assert.equal(boundCount, 1);
  // Window cleanup/compaction must not delete any generation file.
  const genSnapshot = gens.map((name) => [name, fs.readFileSync(findStoreFile(file, name), 'utf8')]);
  store.register(normalized({ request_id: 'req_after' }), { message_id: 'om_after', chat_id: 'oc' });
  for (const [name, content] of genSnapshot) {
    assert.equal(fs.existsSync(findStoreFile(file, name)), true);
    assert.equal(fs.readFileSync(findStoreFile(file, name), 'utf8'), content);
  }
});

test('S1-T5.1 late-registering lower bound generation self-invalidates against Gmax', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const subject = 'pr:acme/service#late';
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  // Simulate an older bound generation G1 record already present.
  store.registerAndSupersede(
    normalized({ request_id: 'req_late', subject_id: subject, subject_revision: 'rev1' }),
    { message_id: 'om_late', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  // A newer bound generation G2 exists on another request.
  store.registerAndSupersede(
    normalized({ request_id: 'req_newer', subject_id: subject, subject_revision: 'rev2' }),
    { message_id: 'om_newer', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(store.get('req_late').status, 'invalidated');
  assert.equal(store.get('req_newer').status, 'pending');
  assert.equal(store.get('req_newer').subject_generation, 2);
  assert.equal(store.get('req_late').superseded_by, 'req_newer');
});

// ---------------------------------------------------------------------------
// S1-T6 — tombstone-fenced compaction, cleanup, corruption, permissions
// ---------------------------------------------------------------------------

test('S1-T6.1 mixed 1500 pending + 1000 terminal does not compact or tombstone', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const dir = storeDir(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const oldMs = NOW_MS - RESOLVED_COMPACT_MIN_AGE_MS - 60_000;
  for (let i = 0; i < 1500; i += 1) {
    const id = `req_pending_${String(i).padStart(4, '0')}`;
    writeRawRevision(file, id, 1, rawRecord(id, 'pending', { updated_at: new Date(oldMs).toISOString() }));
  }
  for (let i = 0; i < 1000; i += 1) {
    const id = `req_term_${String(i).padStart(4, '0')}`;
    writeRawRevision(
      file,
      id,
      1,
      rawRecord(id, i % 2 === 0 ? 'resolved' : 'invalidated', { updated_at: new Date(oldMs).toISOString() }),
    );
  }
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.register(normalized({ request_id: 'req_trigger' }), { message_id: 'om', chat_id: 'oc' });
  assert.equal(store.compact().compacted, 0);
  assert.equal(store.get('req_term_0000').status, 'resolved');
  assert.equal(store.get('req_term_0001').status, 'invalidated');
  const names = listAllStoreFiles(file);
  assert.equal(
    names.some((name) => name.endsWith('.r000002.json')),
    false,
  );
  assert.equal(names.filter((name) => REVISION_RE.test(name)).length, 2501);
});

test('S1-T6.1 compaction threshold, eligibility/grace and exact enumerated unlink', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const dir = storeDir(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Non-terminal old records must never be candidates nor count as terminal.
  writeRawRevision(
    file,
    'req_old_pending',
    1,
    rawRecord('req_old_pending', 'pending', {
      updated_at: new Date(NOW_MS - 72 * 3600_000).toISOString(),
    }),
  );
  writeRawRevision(
    file,
    'req_old_processing',
    1,
    rawRecord('req_old_processing', 'processing', {
      updated_at: new Date(NOW_MS - 72 * 3600_000).toISOString(),
    }),
  );
  // 3 expired oldest (eligible), 2000 invalidated older than 24h, 2 resolved younger than 24h (ineligible).
  for (let i = 0; i < 3; i += 1) {
    const id = `req_exp_${i}`;
    writeRawRevision(
      file,
      id,
      1,
      rawRecord(id, 'expired', {
        updated_at: new Date(NOW_MS - 72 * 3600_000 + i * 1000).toISOString(),
      }),
    );
  }
  const invBase = NOW_MS - 48 * 3600_000;
  for (let i = 0; i < 2000; i += 1) {
    const id = `req_inv_${String(i).padStart(4, '0')}`;
    writeRawRevision(
      file,
      id,
      1,
      rawRecord(id, 'invalidated', {
        updated_at: new Date(invBase + i * 1000).toISOString(),
      }),
    );
  }
  const resolvedYoung = new Date(NOW_MS - 12 * 3600_000).toISOString();
  for (let i = 0; i < 2; i += 1) {
    const id = `req_res_young_${i}`;
    writeRawRevision(file, id, 1, rawRecord(id, 'resolved', { updated_at: resolvedYoung }));
  }
  // Plant an unenumerated sibling file that must never be touched.
  const stray = path.join(dir, `r-${sha256('req_inv_0000')}.backup.json`);
  fs.writeFileSync(stray, 'keep', 'utf8');
  // Plant generation files; compaction must never touch them.
  const subject = 'pr:acme/service#compact';
  const genName = `s-${sha256(subject)}.g000001.json`;
  fs.writeFileSync(
    path.join(dir, genName),
    JSON.stringify({
      store_version: 2,
      generation: 1,
      subject_id: subject,
      request_id: 'req_inv_0000',
      subject_revision: 'rev1',
      created_at: NOW_ISO,
    }),
    'utf8',
  );
  const genBefore = fs.readFileSync(path.join(dir, genName), 'utf8');

  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.register(normalized({ request_id: 'req_trigger' }), { message_id: 'om', chat_id: 'oc' });
  // Synchronous writes never trigger inline compaction.
  assert.equal(fs.existsSync(revPath(file, 'req_exp_0', 1)), true);
  // Explicit maintenance compacts excess eligible terminal records.
  const compactRes = store.compact();
  assert.equal(compactRes.ok, true);
  assert.equal(compactRes.compacted, 5);

  // terminalCount = 3 expired + 2000 invalidated + 2 resolved = 2005; excess = 5.
  const expectedCompacted = ['req_exp_0', 'req_exp_1', 'req_exp_2', 'req_inv_0000', 'req_inv_0001'];
  for (const id of expectedCompacted) {
    const tomb = readEnvelope(tombPath(file, id, 2));
    assert.equal(tomb.revision, 2);
    assert.equal(tomb.store_version, 2);
    assert.equal(tomb.record.status, COMPACTED_STATUS);
    assert.equal(tomb.record.request_id, id);
    assert.equal(typeof tomb.record.compacted_at, 'string');
    assert.equal(fs.existsSync(revPath(file, id, 1)), false, `${id} old rev unlinked`);
    assert.equal(fs.existsSync(revPath(file, id, 2)), false, `${id} active tombstone copy removed`);
    assert.equal(store.get(id), null);
    assert.equal(store.getStatus(id).found, false);
    assert.equal(
      store.list().some((record) => record.request_id === id),
      false,
    );
    assert.equal(store.resolve(id, { choice_id: 'approve' }).reason, 'compacted');
    assert.equal(
      store.register(normalized({ request_id: id }), { message_id: 'om', chat_id: 'oc' }).reason,
      'compacted',
    );
  }
  // Retained non-compacted records stay present with original revisions.
  assert.equal(store.get('req_inv_0002').status, 'invalidated');
  assert.equal(store.get('req_inv_0002').subject_generation ?? null, null);
  assert.equal(fs.existsSync(revPath(file, 'req_inv_0002', 1)), true);
  assert.equal(store.get('req_res_young_0').status, 'resolved');
  assert.equal(store.get('req_old_pending').status, 'pending');
  assert.equal(store.get('req_old_processing').status, 'processing');
  assert.equal(fs.existsSync(stray), true);
  assert.equal(fs.readFileSync(stray, 'utf8'), 'keep');
  assert.equal(fs.existsSync(path.join(dir, genName)), true);
  assert.equal(fs.readFileSync(path.join(dir, genName), 'utf8'), genBefore);
  // No wildcard/temporary debris.
  assert.equal(
    fs.readdirSync(dir).some((name) => name.startsWith('.tmp-')),
    false,
  );
});

test('S1-T6.1 re-verify race skips changed candidate with zero over-pruning', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  // Mark crash-cleanup scan done on an empty store so the candidate file is first read by ranking.
  store.register(normalized({ request_id: 'req_init' }), { message_id: 'om', chat_id: 'oc' });
  seedManyTerminal(file, COMPACT_AFTER_RECORDS + 1, {
    status: 'invalidated',
    baseMs: NOW_MS - 10 * 3600_000,
  });
  const candidate = 'req_seed_0000';
  const candidatePath = revPath(file, candidate, 1);
  const originalRead = fs.readFileSync;
  let candidateReads = 0;
  /** @type {any} */ (fs).readFileSync = (target, ...rest) => {
    if (path.resolve(String(target)) === path.resolve(candidatePath)) {
      candidateReads += 1;
      if (candidateReads >= 2) {
        const envelope = JSON.parse(originalRead(target, 'utf8'));
        envelope.record.updated_at = new Date(NOW_MS - 5 * 3600_000).toISOString();
        return JSON.stringify(envelope);
      }
    }
    return originalRead(target, ...rest);
  };
  try {
    store.compact();
  } finally {
    fs.readFileSync = originalRead;
  }
  assert.ok(candidateReads >= 2);
  assert.equal(fs.existsSync(revPath(file, candidate, 1)), true);
  assert.equal(fs.existsSync(revPath(file, candidate, 2)), false);
  assert.equal(new HitlRequestStore({ filePath: file }).get(candidate).status, 'invalidated');
});

test('S1-T6.1 atomic tombstone fence aborts on EEXIST receipt race and never unlinks', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.register(normalized({ request_id: 'req_init' }), { message_id: 'om', chat_id: 'oc' });
  seedManyTerminal(file, COMPACT_AFTER_RECORDS + 1, {
    status: 'invalidated',
    baseMs: NOW_MS - 10 * 3600_000,
  });
  const candidate = 'req_seed_0000';
  const tombstonePath = revPath(file, candidate, 2);
  const originalLink = fs.linkSync;
  let injected = false;
  fs.linkSync = (temp, destination) => {
    if (path.resolve(String(destination)) === path.resolve(tombstonePath) && !injected) {
      injected = true;
      const receiptTemp = path.join(storeDir(file), `.tmp-receipt-${randomUUID()}`);
      const envelope = {
        store_version: 2,
        revision: 2,
        write_id: 'receipt-winner',
        record: rawRecord(candidate, 'applied', {
          updated_at: NOW_ISO,
          execution: {
            outcome: 'applied',
            summary: null,
            execution_id: null,
            reported_by: null,
            reported_at: NOW_ISO,
            card_patched_at: null,
            card_patch_error: null,
          },
        }),
      };
      fs.writeFileSync(receiptTemp, JSON.stringify(envelope), 'utf8');
      originalLink(receiptTemp, destination);
      fs.unlinkSync(receiptTemp);
    }
    return originalLink(temp, destination);
  };
  try {
    store.compact();
  } finally {
    fs.linkSync = originalLink;
  }
  assert.equal(injected, true);
  assert.equal(fs.existsSync(revPath(file, candidate, 1)), true);
  const winner = readEnvelope(tombstonePath);
  assert.equal(winner.write_id, 'receipt-winner');
  assert.equal(winner.record.status, 'applied');
  assert.equal(new HitlRequestStore({ filePath: file }).get(candidate).status, 'applied');
});

test('S1-T6.1 tombstone post-link re-scan aborts without unlink when higher revision exists', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.register(normalized({ request_id: 'req_init' }), { message_id: 'om', chat_id: 'oc' });
  seedManyTerminal(file, COMPACT_AFTER_RECORDS + 1, {
    status: 'invalidated',
    baseMs: NOW_MS - 10 * 3600_000,
  });
  const candidate = 'req_seed_0000';
  const tombstonePath = revPath(file, candidate, 2);
  const higherPath = revPath(file, candidate, 3);
  const originalLink = fs.linkSync;
  let injected = false;
  fs.linkSync = (temp, destination) => {
    const result = originalLink(temp, destination);
    if (path.resolve(String(destination)) === path.resolve(tombstonePath) && !injected) {
      injected = true;
      const higherTemp = path.join(storeDir(file), `.tmp-higher-${randomUUID()}`);
      const envelope = {
        store_version: 2,
        revision: 3,
        write_id: 'higher-revision',
        record: rawRecord(candidate, 'resolved', { updated_at: NOW_ISO }),
      };
      fs.writeFileSync(higherTemp, JSON.stringify(envelope), 'utf8');
      originalLink(higherTemp, higherPath);
      fs.unlinkSync(higherTemp);
    }
    return result;
  };
  try {
    store.compact();
  } finally {
    fs.linkSync = originalLink;
  }
  assert.equal(injected, true);
  assert.equal(fs.existsSync(revPath(file, candidate, 1)), true);
  assert.equal(readEnvelope(higherPath).record.status, 'resolved');
  assert.equal(new HitlRequestStore({ filePath: file }).get(candidate).status, 'resolved');
});

test('S1-T6.1 lagging writer recreating lower slot after compaction fails closed as compacted', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.register(normalized({ request_id: 'req_init' }), { message_id: 'om', chat_id: 'oc' });
  seedManyTerminal(file, COMPACT_AFTER_RECORDS + 1, {
    status: 'invalidated',
    baseMs: NOW_MS - 10 * 3600_000,
  });
  store.compact();
  const candidate = 'req_seed_0000';
  assert.equal(fs.existsSync(revPath(file, candidate, 1)), false);
  assert.equal(fs.existsSync(tombPath(file, candidate, 2)), true);
  assert.equal(readEnvelope(tombPath(file, candidate, 2)).record.status, COMPACTED_STATUS);
  // Simulate a lagging writer whose snapshot read misses the tombstone; its lower-slot
  // linkSync succeeds, but the mandatory post-link re-scan returns dominated/compacted.
  const tombShard = path.dirname(tombPath(file, candidate, 2));
  const originalReaddir = fs.readdirSync;
  let hid = false;
  /** @type {any} */ (fs).readdirSync = (target, ...rest) => {
    if (!hid && path.resolve(String(target)) === path.resolve(tombShard)) {
      hid = true;
      return [];
    }
    return originalReaddir(target, ...rest);
  };
  let result;
  try {
    result = store.register(normalized({ request_id: candidate }), {
      message_id: 'om_lag',
      chat_id: 'oc',
    });
  } finally {
    fs.readdirSync = originalReaddir;
  }
  assert.equal(hid, true);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'compacted');
  assert.equal(readEnvelope(tombPath(file, candidate, 2)).record.status, COMPACTED_STATUS);
  assert.equal(new HitlRequestStore({ filePath: file }).get(candidate), null);
  assert.equal(new HitlRequestStore({ filePath: file }).getStatus(candidate).found, false);
});

test('S1-T6.1 crash between tombstone and unlink: reads absent, next write cleanup unlinks older revs', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const candidate = 'req_crash_tomb';
  writeRawRevision(
    file,
    candidate,
    1,
    rawRecord(candidate, 'invalidated', {
      updated_at: new Date(NOW_MS - 10 * 3600_000).toISOString(),
    }),
  );
  writeRawRevision(file, candidate, 2, {
    request_id: candidate,
    status: COMPACTED_STATUS,
    compacted_at: NOW_ISO,
  });
  // A generation file must never be touched by cleanup.
  const subject = 'pr:acme/service#crash';
  const genPath = path.join(storeDir(file), `s-${sha256(subject)}.g000001.json`);
  fs.writeFileSync(
    genPath,
    JSON.stringify({
      store_version: 2,
      generation: 1,
      subject_id: subject,
      request_id: candidate,
      subject_revision: 'rev1',
      created_at: NOW_ISO,
    }),
    'utf8',
  );
  const genBefore = fs.readFileSync(genPath, 'utf8');
  const reader = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  assert.equal(reader.get(candidate), null);
  assert.equal(reader.getStatus(candidate).found, false);
  assert.deepEqual(reader.list(), []);
  assert.equal(fs.existsSync(revPath(file, candidate, 1)), true);
  assert.equal(reader.resolve(candidate, { choice_id: 'approve' }).reason, 'compacted');
  // Explicit maintenance cleans enumerated revisions < tombstoneRev.
  const writer = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  writer.register(normalized({ request_id: 'req_other' }), { message_id: 'om', chat_id: 'oc' });
  assert.equal(fs.existsSync(revPath(file, candidate, 1)), true, 'hot write path skips 256-shard crash scan');
  const maintained = writer.maintain();
  assert.equal(maintained.cleaned_leftovers, 1);
  assert.equal(fs.existsSync(revPath(file, candidate, 1)), false);
  assert.equal(fs.existsSync(tombPath(file, candidate, 2)), true);
  assert.equal(fs.readFileSync(genPath, 'utf8'), genBefore);
  assert.equal(writer.get(candidate), null);
});

test('S1-T6.1 orphan .tmp cleanup runs on write paths only and respects 10-minute age', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.register(normalized({ request_id: 'req_tmp_1' }), { message_id: 'om', chat_id: 'oc' });
  const storeDirPath = storeDir(file);
  const oldTemp = path.join(storeDirPath, '.tmp-old-orphan');
  const freshTemp = path.join(storeDirPath, '.tmp-fresh-orphan');
  fs.writeFileSync(oldTemp, 'partial', 'utf8');
  fs.writeFileSync(freshTemp, 'partial', 'utf8');
  const oldDate = new Date(Date.parse(NOW_ISO) - 11 * 60_000);
  const freshDate = new Date(Date.parse(NOW_ISO) - 60_000);
  fs.utimesSync(oldTemp, oldDate, oldDate);
  fs.utimesSync(freshTemp, freshDate, freshDate);

  const reader = new HitlRequestStore({ filePath: file });
  reader.get('req_tmp_1');
  reader.list();
  assert.equal(fs.existsSync(oldTemp), true, 'read paths never cleanup');
  assert.equal(fs.existsSync(freshTemp), true);

  store.register(normalized({ request_id: 'req_tmp_2' }), { message_id: 'om', chat_id: 'oc' });
  assert.equal(fs.existsSync(oldTemp), true, 'hot write path skips orphan temp sweep');
  const maintained = store.maintain();
  assert.equal(maintained.swept_temps, 1);
  assert.equal(fs.existsSync(oldTemp), false);
  assert.equal(fs.existsSync(freshTemp), true);
  fs.unlinkSync(freshTemp);
});

test('S1-T6.1 corrupt revision file fails closed on read/mutation/list without fallback', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.register(normalized({ request_id: 'req_corrupt' }), { message_id: 'om', chat_id: 'oc' });
  const rev2 = revPath(file, 'req_corrupt', 2);
  fs.writeFileSync(rev2, '{bad json', 'utf8');
  assert.throws(() => store.get('req_corrupt'), /corrupt/i);
  assert.throws(() => store.list(), /corrupt/i);
  assert.throws(() => store.resolve('req_corrupt', { choice_id: 'approve' }), /corrupt/i);
  // Envelope store_version must be exactly 2 (clamped/rejected otherwise).
  fs.writeFileSync(
    rev2,
    JSON.stringify({
      store_version: 1,
      revision: 2,
      write_id: 'old-version',
      record: rawRecord('req_corrupt', 'resolved'),
    }),
    'utf8',
  );
  assert.throws(() => store.get('req_corrupt'), /corrupt/i);
  // Repair file shape but mismatch hash prefix/payload.
  const wrongId = path.join(storeDir(file), `r-${sha256('req_corrupt')}.r000002.json`);
  fs.writeFileSync(
    wrongId,
    JSON.stringify({
      store_version: 2,
      revision: 2,
      write_id: 'bad',
      record: rawRecord('someone_else', 'resolved'),
    }),
    'utf8',
  );
  assert.throws(() => store.get('req_corrupt'), /corrupt/i);
  assert.throws(() => store.list(), /corrupt/i);
});

test('S1-T6.1 POSIX file modes are 0600 and store directory mode is 0700', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.register(normalized({ request_id: 'req_mode' }), { message_id: 'om', chat_id: 'oc' });
  store.resolve('req_mode', { choice_id: 'approve' });
  const dir = storeDir(file);
  const checkModes = (current) => {
    assert.equal(fs.statSync(current).mode & 0o777, 0o700, current);
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) checkModes(full);
      else assert.equal(stat.mode & 0o777, 0o600, full);
    }
  };
  checkModes(dir);
});

// ---------------------------------------------------------------------------
// S1-T7 — multi-process barriers, crash safety, no lock artifacts
// ---------------------------------------------------------------------------

test('S1-T7.1 barrier: concurrent different request ids register+resolve keeps all writes', async (t) => {
  const dir = tmpDir(t);
  const children = Array.from({ length: 4 }, (_, index) => ({
    id: `p${index}`,
    env: { REQ_ID: `req_proc_${index}` },
    body: `
const request = {
  request_id: process.env.REQ_ID,
  source_bot: 'router',
  kind: 'approval',
  title: 'Process write',
  summary: 'concurrent',
};
const registered = store.register(request, { message_id: 'om_' + process.env.REQ_ID, chat_id: 'oc_v2' });
const resolved = store.resolve(process.env.REQ_ID, { choice_id: 'approve' });
console.log(JSON.stringify({ registered: registered.ok, resolved: resolved.ok, status: resolved.record?.status ?? null }));
`,
  }));
  const results = await runBarrierChildren(dir, children);
  assert.ok(
    results.every((entry) => entry.registered === true && entry.resolved === true && entry.status === 'resolved'),
  );
  const file = path.join(dir, 'requests.json');
  const store = new HitlRequestStore({ filePath: file });
  for (let index = 0; index < 4; index += 1) {
    const id = `req_proc_${index}`;
    assert.equal(store.get(id).status, 'resolved');
    assert.equal(revFiles(file, id).length, 2);
  }
  assertNoLockArtifacts(dir);
});

test('S1-T7.1 barrier: concurrent resolve vs invalidate publishes exactly one winning revision', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.register(normalized({ request_id: 'req_term_race' }), {
    message_id: 'om_race',
    chat_id: 'oc',
  });
  const children = [
    {
      id: 'resolve',
      body: `
const res = store.resolve('req_term_race', { choice_id: 'approve' });
console.log(JSON.stringify({ method: 'resolve', ok: res.ok, reason: res.reason ?? null, status: res.record?.status ?? null }));
`,
    },
    {
      id: 'invalidate',
      body: `
const res = store.invalidate('req_term_race', { reason: 'superseded' });
console.log(JSON.stringify({ method: 'invalidate', ok: res.ok, reason: res.reason ?? null, status: res.record?.status ?? null }));
`,
    },
  ];
  const results = await runBarrierChildren(dir, children);
  const winners = results.filter((entry) => entry.ok === true);
  const losers = results.filter((entry) => entry.ok === false);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  const final = store.get('req_term_race');
  assert.ok(final.status === 'resolved' || final.status === 'invalidated');
  assert.equal(revFiles(file, 'req_term_race').length, 2);
  const winnerEnv = readEnvelope(revPath(file, 'req_term_race', 2));
  assert.equal(winnerEnv.record.status, final.status);
  assertNoLockArtifacts(dir);
});

test('S1-T7.1 child killed before linkSync leaves prior state readable and no corrupt revision', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  store.register(normalized({ request_id: 'req_kill' }), { message_id: 'om', chat_id: 'oc' });
  const script = `
import fs from 'node:fs';
import { HitlRequestStore } from ${JSON.stringify(STORE_MODULE_URL)};
const originalLink = fs.linkSync;
fs.linkSync = () => {
  process.exit(9);
};
const store = new HitlRequestStore({ filePath: process.env.STORE_PATH, now: () => new Date(process.env.FIXED_NOW) });
store.resolve('req_kill', { choice_id: 'approve' });
`;
  const killed = await runProcess(script, {
    STORE_PATH: file,
    FIXED_NOW: NOW_ISO,
  });
  assert.equal(killed.code, 9);
  const reopened = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  assert.equal(reopened.get('req_kill').status, 'pending');
  assert.equal(revFiles(file, 'req_kill').length, 1);
  const temps = fs.readdirSync(storeDir(file)).filter((name) => name.startsWith('.tmp-'));
  assert.ok(temps.length >= 1, 'child left an orphan temp');
  const recovered = reopened.resolve('req_kill', { choice_id: 'approve' });
  assert.equal(recovered.ok, true);
  assert.equal(reopened.get('req_kill').status, 'resolved');
  assert.equal(revFiles(file, 'req_kill').length, 2);
  assertNoLockArtifacts(dir);
});

test('S1-T7.1 concurrent duplicate registerAndSupersede on same request id keeps one pending', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const subject = 'pr:acme/service#dupbar';
  const children = Array.from({ length: 6 }, (_, index) => ({
    id: `dup${index}`,
    env: { MSG_ID: `om_dup_${index}` },
    body: `
const request = {
  request_id: 'req_dup_bar',
  source_bot: 'router',
  kind: 'approval',
  title: 'Duplicate barrier',
  summary: 'duplicate',
  subject_id: ${JSON.stringify(subject)},
  subject_revision: 'rev1',
};
const res = store.registerAndSupersede(request, { message_id: process.env.MSG_ID, chat_id: 'oc_v2' }, { now: process.env.FIXED_NOW });
console.log(JSON.stringify({ ok: res.ok, created: res.created, status: res.record?.status ?? null, gen: res.record?.subject_generation ?? null }));
`,
  }));
  const results = await runBarrierChildren(dir, children);
  assert.ok(results.every((entry) => entry.ok === true));
  assert.equal(results.filter((entry) => entry.created === true).length, 1);
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  assert.equal(store.list().length, 1);
  const record = store.get('req_dup_bar');
  assert.equal(record.status, 'pending');
  assert.equal(Number.isInteger(record.subject_generation), true);
  // All callers converge on the same bound generation.
  const gens = results.map((entry) => entry.gen);
  assert.ok(gens.every((gen) => gen === record.subject_generation));
  assertNoLockArtifacts(dir);
});

// ---------------------------------------------------------------------------
// S1-T8 — documentation / cutover contract assertions
// ---------------------------------------------------------------------------

test('S1-T8 docs/protocol.md documents v2 layout, bound-only Gmax, compaction and clean cutover', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'docs/protocol.md'), 'utf8');
  for (const needle of [
    'r-<sha256',
    'r000001',
    'linkSync',
    'post-link',
    'subject_generation',
    'Gmax',
    'compacted',
    'tombstone',
    'never pruned',
    'pure-read',
    'clean cutover',
    'stop/drain',
    'no concurrent',
    'rollback',
    'downgrade',
    'terminalCount',
  ]) {
    assert.ok(doc.toLowerCase().includes(needle.toLowerCase()), `docs/protocol.md must document ${needle}`);
  }
  const allHitlSources = [
    path.join(ROOT, 'src/hitl-store.mjs'),
    ...fs
      .readdirSync(path.join(ROOT, 'src/hitl-store'))
      .filter((name) => name.endsWith('.mjs'))
      .sort()
      .map((name) => path.join(ROOT, 'src/hitl-store', name)),
  ]
    .map((filePath) => fs.readFileSync(filePath, 'utf8'))
    .join('\n');
  assert.throws(() => {
    throw new Error(allHitlSources.includes('STORE_VERSION = 2') ? 'v2' : 'missing');
  }, /v2/);
});

// ---------------------------------------------------------------------------
// Round 1 Codex closure (R4-F1, R4-F2)
// ---------------------------------------------------------------------------

test('R4-F1 crash cleanup validates tombstone filename hash before unlinking valid lower revisions', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const victim = 'req_victim';
  writeRawRevision(file, victim, 1, rawRecord(victim, 'pending'));
  const r1 = revPath(file, victim, 1);
  const r2 = revPath(file, victim, 2);
  // Craft a highest revision under req_victim's filename hash whose payload
  // claims a different request_id and status compacted.
  fs.writeFileSync(
    r2,
    JSON.stringify({
      store_version: 2,
      revision: 2,
      write_id: 'crafted-tombstone',
      record: {
        request_id: 'different_request',
        status: COMPACTED_STATUS,
        compacted_at: NOW_ISO,
      },
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
  const r1Before = fs.readFileSync(r1, 'utf8');
  const r1StatBefore = fs.statSync(r1);
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  assert.throws(
    () => store.cancel(victim, { reason: 'should fail closed' }),
    (error) => error instanceof HitlStoreError && /corrupt/i.test(error.message),
  );
  assert.throws(
    () => store.maintain(),
    (error) => error instanceof HitlStoreError && /corrupt/i.test(error.message),
  );
  assert.equal(fs.existsSync(r1), true, 'valid lower revision must not be deleted');
  assert.equal(fs.readFileSync(r1, 'utf8'), r1Before);
  assert.equal(fs.statSync(r1).ino, r1StatBefore.ino);
  assert.equal(fs.statSync(r1).mtimeMs, r1StatBefore.mtimeMs);
  assert.equal(fs.existsSync(r2), true);
});

test('R4-F2 migration rev1 post-link re-scan fails closed when a higher tombstone dominates', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const legacyId = 'req_legacy_dominated';
  writeLegacyFile(file, { [legacyId]: rawRecord(legacyId, 'pending') });
  const target = revPath(file, legacyId, 1);
  const tombstonePath = revPath(file, legacyId, 2);
  const legacyBefore = fs.readFileSync(file, 'utf8');
  const originalLink = fs.linkSync;
  let injected = false;
  fs.linkSync = (temp, destination) => {
    if (path.resolve(String(destination)) === path.resolve(target) && !injected) {
      injected = true;
      // Another writer publishes a valid compacted tombstone at r000002 in the
      // window after migration's scan and before its r000001 linkSync.
      writeRawRevision(file, legacyId, 2, {
        request_id: legacyId,
        status: COMPACTED_STATUS,
        compacted_at: NOW_ISO,
      });
    }
    return originalLink(temp, destination);
  };
  let result;
  try {
    const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
    result = store.migrate();
  } finally {
    fs.linkSync = originalLink;
  }
  assert.equal(injected, true);
  assert.ok(result && typeof result === 'object');
  assert.notEqual(result.ok, true, 'dominated import must not report ok:true');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'compacted');
  assert.notEqual(result.imported, 1);
  assert.equal(result.imported, 0);
  assert.equal(fs.existsSync(tombstonePath), true, 'tombstone must remain intact');
  const tomb = readEnvelope(tombstonePath);
  assert.equal(tomb.revision, 2);
  assert.equal(tomb.record.status, COMPACTED_STATUS);
  assert.equal(tomb.record.request_id, legacyId);
  const markerPath = path.join(storeDir(file), '.migration-v2.json');
  assert.equal(fs.existsSync(markerPath), false, 'no success migration marker');
  assert.equal(fs.readFileSync(file, 'utf8'), legacyBefore);
  const reader = new HitlRequestStore({ filePath: file });
  assert.equal(reader.get(legacyId), null);
});

// ---------------------------------------------------------------------------
// Wave 3 Slice 1 — concurrent bind convergence regression tests (S1-T8)
// ---------------------------------------------------------------------------

function rawSubjectRecord(requestId, status, subject, revision, generation, overrides = {}) {
  return rawRecord(requestId, status, {
    request: normalized({
      request_id: requestId,
      subject_id: subject,
      subject_revision: revision,
    }),
    subject_id: subject,
    subject_generation: generation,
    ...overrides,
  });
}

function writeRawSubjectGeneration(file, subject, generation, requestId, revision = 'rev1') {
  const dir = storeDir(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const target = path.join(dir, `s-${sha256(subject)}.g${String(generation).padStart(6, '0')}.json`);
  fs.writeFileSync(
    target,
    JSON.stringify({
      store_version: STORE_VERSION,
      generation,
      subject_id: subject,
      request_id: requestId,
      subject_revision: revision,
      created_at: NOW_ISO,
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
  fs.chmodSync(target, 0o600);
  return target;
}

test('S1-T5.1 regression: premature lower-generation invalidation is normalized on bind (Rule B)', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const subject = 'pr:acme/service#rule-b-premature';
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  const first = store.registerAndSupersede(
    normalized({ request_id: 'req_g1', subject_id: subject, subject_revision: 'rev1' }),
    { message_id: 'om_g1', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(first.ok, true);
  assert.equal(first.record.subject_generation, 1);

  // Simulate a candidate whose rev2 was prematurely invalidated by a lower
  // generation before it could bind (unbound candidate with invalidation
  // fields + a stale processing payload).
  writeRawRevision(file, 'req_candidate', 1, rawSubjectRecord('req_candidate', 'pending', subject, 'rev2', null));
  writeRawRevision(
    file,
    'req_candidate',
    2,
    rawSubjectRecord('req_candidate', 'invalidated', subject, 'rev2', null, {
      processing: {
        lease_id: 'stale-lease',
        operator_id: 'ou_owner',
        event_id: 'evt_stale',
        choice_id: 'approve',
        choice_label: 'Approve',
        input_text: '',
        started_at: NOW_ISO,
        lease_expires_at: new Date(NOW_MS + DEFAULT_PROCESSING_LEASE_MS).toISOString(),
      },
      invalidated_at: NOW_ISO,
      invalidated_reason: 'premature lower generation',
      superseded_by: 'req_g1',
    }),
  );

  const result = store.registerAndSupersede(
    normalized({ request_id: 'req_candidate', subject_id: subject, subject_revision: 'rev2' }),
    { message_id: 'om_candidate', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(result.ok, true);
  assert.equal(result.created, false);
  assert.equal(result.record.status, 'pending');
  assert.equal(result.record.subject_generation, 2);
  assert.equal(result.record.processing, null);
  assert.equal('invalidated_at' in result.record, false);
  assert.equal('invalidated_reason' in result.record, false);
  assert.equal('superseded_by' in result.record, false);
  assert.deepEqual(
    result.superseded.map((entry) => entry.request_id),
    ['req_g1'],
  );

  const g1 = store.get('req_g1');
  assert.equal(g1.status, 'invalidated');
  assert.equal(g1.superseded_by, 'req_candidate');
  const pending = store.list().filter((record) => record.status === 'pending');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].request_id, 'req_candidate');
  assert.equal(pending[0].subject_generation, 2);
  assert.deepEqual(subjectGenFiles(file, subject), [
    `s-${sha256(subject)}.g000001.json`,
    `s-${sha256(subject)}.g000002.json`,
  ]);
  assert.equal(revFiles(file, 'req_candidate').length, 3);
  const boundRev = readEnvelope(revPath(file, 'req_candidate', 3)).record;
  assert.equal(boundRev.status, 'pending');
  assert.equal(boundRev.subject_generation, 2);
  assert.equal(boundRev.processing, null);
  assert.equal('invalidated_at' in boundRev, false);
  assert.equal('superseded_by' in boundRev, false);
});

test('S1-T5.1 regression: Rule B normalizes pending unbound candidates and removes invalidation fields', (t) => {
  for (const status of ['pending', 'invalidated']) {
    const dir = tmpDir(t);
    const file = path.join(dir, 'requests.json');
    const subject = `pr:acme/service#rule-b-${status}`;
    writeRawRevision(
      file,
      'req_unbound',
      1,
      rawSubjectRecord('req_unbound', status, subject, 'rev1', null, {
        processing: { lease_id: 'stale', started_at: NOW_ISO },
        invalidated_at: NOW_ISO,
        invalidated_reason: 'stale',
        superseded_by: 'req_old',
      }),
    );
    const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
    const result = store.registerAndSupersede(
      normalized({ request_id: 'req_unbound', subject_id: subject, subject_revision: 'rev1' }),
      { message_id: 'om_unbound', chat_id: 'oc' },
      { now: NOW_ISO },
    );
    assert.equal(result.ok, true, status);
    assert.equal(result.created, false, status);
    assert.equal(result.record.status, 'pending', status);
    assert.equal(result.record.subject_generation, 1, status);
    assert.equal(result.record.processing, null, status);
    assert.equal('invalidated_at' in result.record, false, status);
    assert.equal('invalidated_reason' in result.record, false, status);
    assert.equal('superseded_by' in result.record, false, status);
    assert.equal(store.get('req_unbound').status, 'pending', status);
    assert.deepEqual(subjectGenFiles(file, subject), [`s-${sha256(subject)}.g000001.json`]);
  }
});

test('S1-T5.1 regression: processing status and payload are preserved verbatim across bind (disk and memory)', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const subject = 'pr:acme/service#rule-b-processing';
  const processing = {
    lease_id: 'lease-keep',
    operator_id: 'ou_owner',
    event_id: 'evt_keep',
    choice_id: 'approve',
    choice_label: 'Approve',
    input_text: '',
    started_at: NOW_ISO,
    lease_expires_at: new Date(NOW_MS + DEFAULT_PROCESSING_LEASE_MS).toISOString(),
  };
  writeRawRevision(
    file,
    'req_proc',
    1,
    rawSubjectRecord('req_proc', 'processing', subject, 'rev1', null, {
      processing,
    }),
  );
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  const diskResult = store.registerAndSupersede(
    normalized({ request_id: 'req_proc', subject_id: subject, subject_revision: 'rev2' }),
    { message_id: 'om_proc', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(diskResult.ok, true);
  assert.equal(diskResult.record.status, 'processing');
  assert.equal(diskResult.record.subject_generation, 1);
  assert.deepEqual(diskResult.record.processing, processing);
  const storedDisk = store.get('req_proc');
  assert.equal(storedDisk.status, 'processing');
  assert.deepEqual(storedDisk.processing, processing);
  assert.equal(revFiles(file, 'req_proc').length, 2);
  assert.deepEqual(readEnvelope(revPath(file, 'req_proc', 2)).record.processing, processing);
  assert.deepEqual(subjectGenFiles(file, subject), [`s-${sha256(subject)}.g000001.json`]);

  // Memory path: beginProcessing then bind preserves processing verbatim.
  const mem = new HitlRequestStore({ filePath: null, now: () => new Date(NOW_ISO) });
  mem.register(
    normalized({
      request_id: 'req_proc_mem',
      subject_id: 'pr:acme/service#rule-b-processing-mem',
      subject_revision: 'rev1',
    }),
    { message_id: 'om_proc_mem', chat_id: 'oc' },
  );
  const begun = mem.beginProcessing(
    'req_proc_mem',
    { operator_id: 'ou_owner', event_id: 'evt_mem', choice_id: 'approve' },
    new Date(NOW_ISO),
  );
  assert.equal(begun.ok, true);
  const memProcessing = structuredClone(begun.record.processing);
  const memResult = mem.registerAndSupersede(
    normalized({
      request_id: 'req_proc_mem',
      subject_id: 'pr:acme/service#rule-b-processing-mem',
      subject_revision: 'rev2',
    }),
    { message_id: 'om_proc_mem', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(memResult.ok, true);
  assert.equal(memResult.record.status, 'processing');
  assert.equal(memResult.record.subject_generation, 1);
  assert.deepEqual(memResult.record.processing, memProcessing);
  assert.deepEqual(mem.get('req_proc_mem').processing, memProcessing);

  // Memory path: unbound invalidated pending-style candidate normalizes to
  // a clean pending bind with invalidation fields removed.
  const memInv = new HitlRequestStore({ filePath: null, now: () => new Date(NOW_ISO) });
  memInv.register(
    normalized({
      request_id: 'req_inv_mem',
      subject_id: 'pr:acme/service#rule-b-invalidated-mem',
      subject_revision: 'rev1',
    }),
    { message_id: 'om_inv_mem', chat_id: 'oc' },
  );
  const invalidated = memInv.invalidate('req_inv_mem', {
    reason: 'premature',
    superseded_by: 'req_old',
    now: NOW_ISO,
  });
  assert.equal(invalidated.ok, true);
  const memInvResult = memInv.registerAndSupersede(
    normalized({
      request_id: 'req_inv_mem',
      subject_id: 'pr:acme/service#rule-b-invalidated-mem',
      subject_revision: 'rev2',
    }),
    { message_id: 'om_inv_mem', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(memInvResult.ok, true);
  assert.equal(memInvResult.record.status, 'pending');
  assert.equal(memInvResult.record.subject_generation, 1);
  assert.equal(memInvResult.record.processing, null);
  assert.equal('invalidated_at' in memInvResult.record, false);
  assert.equal('invalidated_reason' in memInvResult.record, false);
  assert.equal('superseded_by' in memInvResult.record, false);
});

test('S1-T5.1 regression: Rule A preserves crash-window higher allocated orphan, then retry converges', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const subject = 'pr:acme/service#rule-a-orphan';
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  const bound = store.registerAndSupersede(
    normalized({ request_id: 'req_g1', subject_id: subject, subject_revision: 'rev1' }),
    { message_id: 'om_g1', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(bound.ok, true);
  assert.equal(bound.record.subject_generation, 1);

  // Crash window: generation 2 envelope allocated for req_orphan, but the
  // binder crashed before publishing the bound record (still unbound pending
  // rev1). A lower-generation binder must NOT invalidate it.
  writeRawRevision(file, 'req_orphan', 1, rawSubjectRecord('req_orphan', 'pending', subject, 'rev2', null));
  writeRawSubjectGeneration(file, subject, 2, 'req_orphan', 'rev2');
  const lowerBinder = store.registerAndSupersede(
    normalized({ request_id: 'req_g1', subject_id: subject, subject_revision: 'rev1' }),
    { message_id: 'om_g1', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(lowerBinder.ok, true);
  assert.deepEqual(lowerBinder.superseded, []);
  const orphan = store.get('req_orphan');
  assert.equal(orphan.status, 'pending');
  assert.equal(orphan.subject_generation, null);
  assert.equal(revFiles(file, 'req_orphan').length, 1);
  assert.deepEqual(subjectGenFiles(file, subject), [
    `s-${sha256(subject)}.g000001.json`,
    `s-${sha256(subject)}.g000002.json`,
  ]);
  // Safety over liveness: two pending records may coexist during crash window.
  assert.equal(store.list().filter((record) => record.status === 'pending').length, 2);

  // Retry allocates the next generation (never reusing g2), binds, and
  // invalidates the older bound G1 record.
  const retry = store.registerAndSupersede(
    normalized({ request_id: 'req_orphan', subject_id: subject, subject_revision: 'rev2' }),
    { message_id: 'om_orphan', chat_id: 'oc' },
    { now: NOW_ISO },
  );
  assert.equal(retry.ok, true);
  assert.equal(retry.created, false);
  assert.equal(retry.record.status, 'pending');
  assert.equal(retry.record.subject_generation, 3);
  assert.deepEqual(
    retry.superseded.map((entry) => entry.request_id),
    ['req_g1'],
  );
  const g1 = store.get('req_g1');
  assert.equal(g1.status, 'invalidated');
  assert.equal(g1.superseded_by, 'req_orphan');
  assert.equal(revFiles(file, 'req_orphan').length, 2);
  assert.deepEqual(subjectGenFiles(file, subject), [
    `s-${sha256(subject)}.g000001.json`,
    `s-${sha256(subject)}.g000002.json`,
    `s-${sha256(subject)}.g000003.json`,
  ]);
  const pendingAfter = store.list().filter((record) => record.status === 'pending');
  assert.equal(pendingAfter.length, 1);
  assert.equal(pendingAfter[0].request_id, 'req_orphan');
  assert.equal(pendingAfter[0].subject_generation, 3);
  assertNoLockArtifacts(dir);
});

test('S1-T5.1 regression: terminal non-invalidation candidates abort bind untouched', (t) => {
  for (const status of ['resolved', 'applied', 'failed', 'cancelled', 'expired']) {
    const dir = tmpDir(t);
    const file = path.join(dir, 'requests.json');
    const subject = `pr:acme/service#terminal-${status}`;
    writeRawRevision(
      file,
      'req_terminal',
      1,
      rawSubjectRecord('req_terminal', status, subject, 'rev1', null, {
        resolution:
          status === 'resolved'
            ? {
                choice_id: 'approve',
                choice_label: 'Approve',
                input_text: '',
                operator_id: 'ou_owner',
                resolved_at: NOW_ISO,
                event_id: 'evt_resolved',
              }
            : null,
        execution:
          status === 'applied' || status === 'failed'
            ? { outcome: status, execution_id: 'exec_1', summary: 'done', reported_by: 'worker' }
            : null,
      }),
    );
    const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
    const before = fs.readFileSync(revPath(file, 'req_terminal', 1), 'utf8');
    const result = store.registerAndSupersede(
      normalized({ request_id: 'req_terminal', subject_id: subject, subject_revision: 'rev2' }),
      { message_id: 'om_terminal', chat_id: 'oc' },
      { now: NOW_ISO },
    );
    assert.equal(result.ok, true, status);
    assert.equal(result.created, false, status);
    assert.equal(result.record.status, status, status);
    assert.equal(result.record.subject_generation, null, status);
    assert.deepEqual(result.superseded, [], status);
    assert.deepEqual(revFiles(file, 'req_terminal'), [`r-${sha256('req_terminal')}.r000001.json`], status);
    assert.equal(fs.readFileSync(revPath(file, 'req_terminal', 1), 'utf8'), before, status);
    assert.deepEqual(subjectGenFiles(file, subject), [], status);
    assert.equal(store.get('req_terminal').status, status, status);
    assert.equal(store.get('req_terminal').subject_generation, null, status);
  }
});

test('HitlRequestStore.listAsync matches list() for in-memory, sharded active, flat, compacted tombstone, and legacy stores', async (t) => {
  // 1. In-memory mode
  const mem = new HitlRequestStore({ now: () => new Date(NOW_ISO) });
  mem.register(normalized({ request_id: 'req_mem_b' }), { message_id: 'om_b', chat_id: 'oc' });
  mem.register(normalized({ request_id: 'req_mem_a' }), { message_id: 'om_a', chat_id: 'oc' });
  assert.deepEqual(await mem.listAsync(), mem.list());

  // 2. Sharded active + flat active + compacted tombstone + legacy file (including tombstoned legacy)
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  writeLegacyFile(file, {
    req_legacy_keep: rawRecord('req_legacy_keep', 'pending'),
    req_legacy_override: rawRecord('req_legacy_override', 'pending'),
    req_legacy_tombstoned: rawRecord('req_legacy_tombstoned', 'resolved', {
      resolution: { choice_id: 'approve' },
    }),
  });
  const sDir = storeDir(file);
  // Write a sharded active record overriding req_legacy_override
  writeRawRevision(file, 'req_legacy_override', 2, rawRecord('req_legacy_override', 'resolved'));
  // Write a flat legacy-layout active record directly under .d/
  const flatHash = sha256('req_flat_active');
  fs.mkdirSync(sDir, { recursive: true });
  fs.writeFileSync(
    path.join(sDir, `r-${flatHash}.r000001.json`),
    JSON.stringify({
      store_version: 2,
      revision: 1,
      write_id: 'w-flat',
      record: rawRecord('req_flat_active', 'pending'),
    }),
    'utf8',
  );
  // Write a sharded active record and a higher tombstone for req_compacted
  writeRawRevision(file, 'req_compacted', 1, rawRecord('req_compacted', 'applied'));
  const compHash = sha256('req_compacted');
  const compTombDir = path.join(sDir, 'tombstones', compHash.slice(0, 2));
  fs.mkdirSync(compTombDir, { recursive: true });
  fs.writeFileSync(
    path.join(compTombDir, `r-${compHash}.r000002.json`),
    JSON.stringify({
      store_version: 2,
      revision: 2,
      write_id: 'w-tomb',
      record: { request_id: 'req_compacted', status: COMPACTED_STATUS, compacted_at: NOW_ISO },
    }),
    'utf8',
  );
  // Write a tombstone for req_legacy_tombstoned (no active file)
  const legacyTombHash = sha256('req_legacy_tombstoned');
  const legacyTombDir = path.join(sDir, 'tombstones', legacyTombHash.slice(0, 2));
  fs.mkdirSync(legacyTombDir, { recursive: true });
  fs.writeFileSync(
    path.join(legacyTombDir, `r-${legacyTombHash}.r000001.json`),
    JSON.stringify({
      store_version: 2,
      revision: 1,
      write_id: 'w-legacy-tomb',
      record: { request_id: 'req_legacy_tombstoned', status: COMPACTED_STATUS, compacted_at: NOW_ISO },
    }),
    'utf8',
  );

  const treeBefore = snapshotTree(dir);
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  const syncList = store.list();
  const asyncList = await store.listAsync();
  assert.deepEqual(asyncList, syncList);
  assert.deepEqual(
    asyncList.map((r) => r.request_id),
    ['req_flat_active', 'req_legacy_keep', 'req_legacy_override'],
  );
  assert.deepEqual(snapshotTree(dir), treeBefore, 'listAsync() must perform zero disk writes');

  // 3. Fail-closed on symlinked revision file
  const symDir = tmpDir(t);
  const symFile = path.join(symDir, 'hitl.json');
  const symStore = new HitlRequestStore({ filePath: symFile, now: () => new Date(NOW_ISO) });
  const symStoreDir = storeDir(symFile);
  fs.mkdirSync(symStoreDir, { recursive: true });
  const ext = path.join(symDir, 'ext.json');
  fs.writeFileSync(ext, '{}', 'utf8');
  fs.symlinkSync(ext, path.join(symStoreDir, `r-${sha256('req_sym')}.r000001.json`), 'file');
  await assert.rejects(() => symStore.listAsync(), /corrupt/i);
});

test('getRevisionState exposes revision and distinguishes compacted tombstones from not_found with zero disk writes', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'hitl.json');
  const clockMs = Date.parse(NOW_ISO);
  const store = new HitlRequestStore({
    filePath: file,
    now: () => new Date(clockMs).toISOString(),
  });

  // 1. Not found & invalid inputs
  assert.deepEqual(store.getRevisionState(''), { found: false, compacted: false, revision: 0, record: null });
  assert.deepEqual(store.getRevisionState('req_missing'), {
    found: false,
    compacted: false,
    revision: 0,
    record: null,
  });

  // 2. Monotonic revisions across transitions
  store.register(normalized({ request_id: 'req_rev_state' }), {
    message_id: 'om_rev_state_1',
    chat_id: 'oc_1',
  });
  const rev1 = store.getRevisionState('req_rev_state');
  assert.equal(rev1.found, true);
  assert.equal(rev1.compacted, false);
  assert.equal(rev1.revision, 1);
  assert.equal(rev1.record.status, 'pending');
  assert.equal(rev1.record.message_id, 'om_rev_state_1');

  store.cancel('req_rev_state', { reason: 'cancelled' });
  const rev2 = store.getRevisionState('req_rev_state');
  assert.equal(rev2.found, true);
  assert.equal(rev2.compacted, false);
  assert.equal(rev2.revision, 2);
  assert.equal(rev2.record.status, 'cancelled');

  // 3. Compacted tombstone is distinguished from not_found
  const compHash = sha256('req_rev_state');
  const compTombDir = path.join(storeDir(file), 'tombstones', compHash.slice(0, 2));
  fs.mkdirSync(compTombDir, { recursive: true });
  fs.writeFileSync(
    path.join(compTombDir, `r-${compHash}.r000003.json`),
    JSON.stringify({
      store_version: 2,
      revision: 3,
      write_id: 'w-tomb-rev-state',
      record: { request_id: 'req_rev_state', status: COMPACTED_STATUS, compacted_at: new Date(clockMs).toISOString() },
    }),
    'utf8',
  );
  assert.equal(store.get('req_rev_state'), null);

  const treeBefore = snapshotTree(dir);
  const revCompacted = store.getRevisionState('req_rev_state');
  assert.equal(revCompacted.found, true);
  assert.equal(revCompacted.compacted, true);
  assert.equal(revCompacted.revision, 3);
  assert.equal(revCompacted.record, null);
  assert.deepEqual(snapshotTree(dir), treeBefore, 'getRevisionState() must perform zero disk writes');

  // 4. In-memory mode behaves identically
  const memStore = new HitlRequestStore({ now: () => new Date(clockMs).toISOString() });
  assert.deepEqual(memStore.getRevisionState('req_mem'), {
    found: false,
    compacted: false,
    revision: 0,
    record: null,
  });
  memStore.register(normalized({ request_id: 'req_mem' }), { message_id: 'om_mem_1', chat_id: 'oc_1' });
  const memState = memStore.getRevisionState('req_mem');
  assert.equal(memState.found, true);
  assert.equal(memState.compacted, false);
  assert.equal(memState.revision, 1);
  assert.equal(memState.record.status, 'pending');
});

test('messages/ sharded index: lexical tie-breaking, cross-process visibility, pure-read, and in-memory parity', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const writerA = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  const writerB = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  const reader = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });

  // Empty store lookup is pure-read and returns null.
  assert.equal(reader.findRequestIdByMessageId('om_missing'), null);
  assert.equal(reader.findRequestIdByMessageId('   '), null);
  assert.equal(reader.findRequestIdByMessageId(/** @type {any} */ (null)), null);
  assert.equal(fs.existsSync(storeDir(file)), false);

  // Writer A registers a record with duplicate message_id; Writer B registers a lexically smaller request_id.
  writerA.register(normalized({ request_id: 'req_z_dup' }), { message_id: ' om_shared ', chat_id: 'oc_1' });
  assert.equal(reader.findRequestIdByMessageId('om_shared'), 'req_z_dup');
  assert.equal(fs.existsSync(path.join(storeDir(file), MESSAGE_INDEX_MARKER)), true);

  writerB.registerAndSupersede(
    normalized({ request_id: 'req_a_dup', subject_id: 'subj_1', subject_revision: 'rev_1' }),
    { message_id: 'om_shared', chat_id: 'oc_1' },
  );
  // Reader sees Writer B's new record immediately without cache invalidation and breaks ties lexically.
  const treeBefore = snapshotTree(storeDir(file));
  assert.equal(reader.findRequestIdByMessageId('  om_shared  '), 'req_a_dup');
  assert.equal(reader.findRequestIdByMessageId('om_nonexistent'), null);
  assert.deepEqual(
    snapshotTree(storeDir(file)),
    treeBefore,
    'findRequestIdByMessageId() must perform zero disk writes',
  );

  // Verify sharded messages/<msgHash[0..1]>/m-<msgHash>.<reqHash>.json layout.
  const msgHash = sha256('om_shared');
  const expectedFile = path.join(
    storeDir(file),
    'messages',
    msgHash.slice(0, 2),
    `m-${msgHash}.${sha256('req_a_dup')}.json`,
  );
  assert.equal(fs.existsSync(expectedFile), true);
  assert.deepEqual(readEnvelope(expectedFile), {
    store_version: 2,
    message_id: 'om_shared',
    request_id: 'req_a_dup',
  });

  // In-memory parity (including registerAndSupersede).
  const mem = new HitlRequestStore({ now: () => new Date(NOW_ISO) });
  assert.equal(mem.findRequestIdByMessageId('om_shared'), null);
  mem.register(normalized({ request_id: 'req_mem_z' }), { message_id: ' om_shared ', chat_id: 'oc_1' });
  mem.registerAndSupersede(normalized({ request_id: 'req_mem_a', subject_id: 'subj_mem', subject_revision: 'rev_1' }), {
    message_id: 'om_shared',
    chat_id: 'oc_1',
  });
  assert.equal(mem.findRequestIdByMessageId('om_shared'), 'req_mem_a');
  assert.equal(mem.findRequestIdByMessageId('om_other'), null);
});

test('messages/ sharded index: compaction unlinks stale index files and excludes compacted records even if stale file remains', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');
  const oldMs = NOW_MS - RESOLVED_COMPACT_MIN_AGE_MS - 120_000;

  // Seed COMPACT_AFTER_RECORDS + 2 eligible expired records with message_ids.
  fs.mkdirSync(storeDir(file), { recursive: true, mode: 0o700 });
  const seedCount = COMPACT_AFTER_RECORDS + 2;
  for (let i = 0; i < seedCount; i += 1) {
    const id = `req_comp_${String(i).padStart(4, '0')}`;
    const msgId = `om_comp_${String(i).padStart(4, '0')}`;
    writeRawRevision(
      file,
      id,
      1,
      rawRecord(id, 'expired', {
        message_id: msgId,
        updated_at: new Date(oldMs + i * 1000).toISOString(),
      }),
    );
  }

  // First backfill index via maintain() with a clock before compaction eligibility (or run maintain at oldMs).
  const store = new HitlRequestStore({ filePath: file, now: () => new Date(oldMs + seedCount * 1000) });
  store.migrate();
  assert.equal(fs.existsSync(path.join(storeDir(file), MESSAGE_INDEX_MARKER)), true);
  assert.equal(store.findRequestIdByMessageId('om_comp_0000'), 'req_comp_0000');
  assert.equal(store.findRequestIdByMessageId('om_comp_0001'), 'req_comp_0001');

  // Now run maintain() at NOW_MS so the 2 oldest expired records are compacted.
  const res = store.maintain({ now: new Date(NOW_MS) });
  assert.equal(res.compacted, 2);

  // Stale message index files for the compacted records were unlinked.
  const msg0Hash = sha256('om_comp_0000');
  const msg0File = path.join(
    storeDir(file),
    'messages',
    msg0Hash.slice(0, 2),
    `m-${msg0Hash}.${sha256('req_comp_0000')}.json`,
  );
  assert.equal(fs.existsSync(msg0File), false);
  assert.equal(store.findRequestIdByMessageId('om_comp_0000'), null);
  assert.equal(store.findRequestIdByMessageId('om_comp_0001'), null);
  assert.equal(store.findRequestIdByMessageId('om_comp_0002'), 'req_comp_0002');

  // Simulate crash leaving stale message index file behind after compaction: reader still excludes compacted tombstone.
  fs.writeFileSync(
    msg0File,
    JSON.stringify({ store_version: 2, message_id: 'om_comp_0000', request_id: 'req_comp_0000' }),
    'utf8',
  );
  const freshReader = new HitlRequestStore({ filePath: file });
  assert.equal(freshReader.findRequestIdByMessageId('om_comp_0000'), null);
});

test('messages/ sharded index: pre-upgrade store falls back safely until maintain() or migrate() backfills marker', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'requests.json');

  // Simulate pre-upgrade v2 store: active/ revision files exist, no messages/ dir and no .messages-index-v1.json.
  writeRawRevision(file, 'req_pre_1', 1, rawRecord('req_pre_1', 'pending', { message_id: 'om_pre_1' }));
  writeRawRevision(file, 'req_pre_2', 1, rawRecord('req_pre_2', 'pending', { message_id: 'om_pre_2' }));

  const reader = new HitlRequestStore({ filePath: file, now: () => new Date(NOW_ISO) });
  assert.equal(fs.existsSync(path.join(storeDir(file), MESSAGE_INDEX_MARKER)), false);

  // Fallback read succeeds with zero disk writes.
  const beforeFallback = snapshotStoreFiles(storeDir(file));
  assert.equal(reader.findRequestIdByMessageId('om_pre_1'), 'req_pre_1');
  assert.equal(reader.findRequestIdByMessageId('om_pre_2'), 'req_pre_2');
  assert.equal(reader.findRequestIdByMessageId('om_missing'), null);
  assert.deepEqual(snapshotStoreFiles(storeDir(file)), beforeFallback);

  // New writes on a pre-upgrade store must NOT prematurely write the readiness marker.
  reader.register(normalized({ request_id: 'req_new_1' }), { message_id: 'om_new_1', chat_id: 'oc_1' });
  assert.equal(fs.existsSync(path.join(storeDir(file), MESSAGE_INDEX_MARKER)), false);
  assert.equal(reader.findRequestIdByMessageId('om_pre_1'), 'req_pre_1');
  assert.equal(reader.findRequestIdByMessageId('om_new_1'), 'req_new_1');

  // maintain() backfills messages/ and writes .messages-index-v1.json.
  reader.maintain();
  assert.equal(fs.existsSync(path.join(storeDir(file), MESSAGE_INDEX_MARKER)), true);
  assert.equal(reader.findRequestIdByMessageId('om_pre_1'), 'req_pre_1');
  assert.equal(reader.findRequestIdByMessageId('om_pre_2'), 'req_pre_2');
  assert.equal(reader.findRequestIdByMessageId('om_new_1'), 'req_new_1');

  // Legacy single-file store works both before and after migrate().
  const legacyFile = path.join(tmpDir(t), 'legacy.json');
  writeLegacyFile(legacyFile, {
    req_leg_1: rawRecord('req_leg_1', 'pending', { message_id: 'om_leg_1' }),
  });
  const legacyStore = new HitlRequestStore({ filePath: legacyFile, now: () => new Date(NOW_ISO) });
  assert.equal(legacyStore.findRequestIdByMessageId('om_leg_1'), 'req_leg_1');
  assert.equal(fs.existsSync(storeDir(legacyFile)), false);
  legacyStore.migrate();
  assert.equal(fs.existsSync(path.join(storeDir(legacyFile), MESSAGE_INDEX_MARKER)), true);
  assert.equal(legacyStore.findRequestIdByMessageId('om_leg_1'), 'req_leg_1');
});

test('registerAndSupersede preserves non-stale processing leases and omits them from superseded (disk and memory)', (t) => {
  const leaseMs = 60_000;
  const t0 = new Date(NOW_MS).toISOString();
  const tActive = new Date(NOW_MS + 10_000).toISOString();
  const tCommit = new Date(NOW_MS + 15_000).toISOString();

  for (const mode of ['disk', 'memory']) {
    const filePath = mode === 'disk' ? path.join(tmpDir(t), 'requests.json') : null;
    const store = new HitlRequestStore({
      filePath,
      processingLeaseMs: leaseMs,
      now: () => new Date(t0),
    });
    const subject = `deploy:prod-${mode}`;
    const v1 = store.registerAndSupersede(
      normalized({ request_id: 'req_v1', subject_id: subject, subject_revision: 'v1' }),
      { message_id: 'om_v1', chat_id: 'oc_1' },
      { now: t0 },
    );
    assert.equal(v1.ok, true);
    assert.equal(v1.record.subject_generation, 1);

    const begun = store.beginProcessing(
      'req_v1',
      { operator_id: 'ou_owner', event_id: 'evt_v1', choice_id: 'approve', choice_label: 'Approve' },
      t0,
    );
    assert.equal(begun.ok, true);
    const leaseId = begun.record.processing?.lease_id;
    assert.ok(leaseId);

    const v2 = store.registerAndSupersede(
      normalized({ request_id: 'req_v2', subject_id: subject, subject_revision: 'v2' }),
      { message_id: 'om_v2', chat_id: 'oc_1' },
      { now: tActive },
    );
    assert.equal(v2.ok, true);
    assert.equal(v2.record.status, 'pending');
    assert.equal(v2.record.subject_generation, 2);
    assert.deepEqual(v2.superseded, [], `${mode}: active processing lease must be omitted from superseded`);

    const v1After = store.get('req_v1');
    assert.equal(v1After.status, 'processing', `${mode}: active processing lease must not be clobbered`);
    assert.equal(v1After.processing?.lease_id, leaseId);

    const committed = store.commitResolved(
      'req_v1',
      {
        choice_id: 'approve',
        choice_label: 'Approve',
        operator_id: 'ou_owner',
        resolved_at: tCommit,
      },
      { lease_id: leaseId, now: tCommit },
    );
    assert.equal(committed.ok, true, `${mode}: commitResolved must succeed with preserved lease_id`);
    assert.equal(committed.record.status, 'resolved');
    assert.equal(store.get('req_v1').status, 'resolved');
    assert.equal(store.get('req_v2').status, 'pending');
  }
});

test('registerAndSupersede invalidates stale processing leases once lease_expires_at has elapsed (disk and memory)', (t) => {
  const leaseMs = 60_000;
  const t0 = new Date(NOW_MS).toISOString();
  const tStale = new Date(NOW_MS + leaseMs).toISOString();

  for (const mode of ['disk', 'memory']) {
    const filePath = mode === 'disk' ? path.join(tmpDir(t), 'requests.json') : null;
    const store = new HitlRequestStore({
      filePath,
      processingLeaseMs: leaseMs,
      now: () => new Date(t0),
    });
    const subject = `deploy:stale-${mode}`;
    store.registerAndSupersede(
      normalized({ request_id: 'req_stale_v1', subject_id: subject, subject_revision: 'v1' }),
      { message_id: 'om_stale_v1', chat_id: 'oc_1' },
      { now: t0 },
    );
    const begun = store.beginProcessing(
      'req_stale_v1',
      { operator_id: 'ou_owner', event_id: 'evt_stale_v1', choice_id: 'approve' },
      t0,
    );
    assert.equal(begun.ok, true);

    const v2 = store.registerAndSupersede(
      normalized({ request_id: 'req_stale_v2', subject_id: subject, subject_revision: 'v2' }),
      { message_id: 'om_stale_v2', chat_id: 'oc_1' },
      { now: tStale },
    );
    assert.equal(v2.ok, true);
    assert.deepEqual(
      v2.superseded.map((entry) => entry.request_id),
      ['req_stale_v1'],
      `${mode}: stale processing lease must be returned in superseded`,
    );
    assert.equal(v2.superseded[0].record.status, 'invalidated');
    assert.equal(v2.superseded[0].record.processing, null);
    assert.equal(v2.superseded[0].record.superseded_by, 'req_stale_v2');

    const v1After = store.get('req_stale_v1');
    assert.equal(v1After.status, 'invalidated');
    assert.equal(v1After.processing, null);
    assert.equal(v1After.superseded_by, 'req_stale_v2');
  }
});

test('registerAndSupersede self-invalidation (Gmax > chosen) fences non-stale processing leases and invalidates stale ones (disk and memory)', (t) => {
  const leaseMs = 60_000;
  const t0 = new Date(NOW_MS).toISOString();
  const tActive = new Date(NOW_MS + 10_000).toISOString();
  const tStale = new Date(NOW_MS + leaseMs).toISOString();

  // Disk self-invalidation: active lease preserved vs stale lease invalidated.
  for (const scenario of [
    { name: 'active', callNow: tActive, expectStatus: 'processing' },
    { name: 'stale', callNow: tStale, expectStatus: 'invalidated' },
  ]) {
    const file = path.join(tmpDir(t), `self-${scenario.name}.json`);
    const subject = `deploy:self-disk-${scenario.name}`;
    const processing = {
      lease_id: `lease-disk-${scenario.name}`,
      operator_id: 'ou_owner',
      event_id: `evt-${scenario.name}`,
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      started_at: t0,
      lease_expires_at: tStale,
    };
    writeRawRevision(
      file,
      'req_older',
      1,
      rawSubjectRecord('req_older', 'processing', subject, 'rev1', null, { processing }),
    );
    const ctx = {
      filePath: file,
      storeDirPath: storeDir(file),
      now: () => new Date(scenario.callNow),
      processingLeaseMs: leaseMs,
      scrubber: null,
      memory: new Map(),
      memoryByMessageId: new Map(),
      memoryGeneration: new Map(),
      memoryAllocations: new Map(),
      knownCompactedHashes: new Set(),
      maxKnownCompactedHashes: 10_000,
      legacyAbsent: true,
    };
    const storage = createHitlStorage(ctx);
    const baseGenerations = createHitlGenerations(ctx, storage);
    storage.setAfterWrite(baseGenerations.afterWrite);
    const generations = {
      ...baseGenerations,
      allocateSubjectGeneration(subj, reqId, rev, atIso) {
        const g = baseGenerations.allocateSubjectGeneration(subj, reqId, rev, atIso);
        // Simulate a faster concurrent binder completing a higher generation G+1 before req_older checks Gmax.
        writeRawSubjectGeneration(file, subj, g + 1, 'req_newer', 'rev2');
        writeRawRevision(file, 'req_newer', 1, rawSubjectRecord('req_newer', 'pending', subj, 'rev2', g + 1));
        return g;
      },
    };
    const maintenance = createHitlMaintenance(ctx, storage, generations);
    const supersession = createHitlSupersession(ctx, storage, generations, maintenance);

    const res = supersession.registerAndSupersede(
      normalized({ request_id: 'req_older', subject_id: subject, subject_revision: 'rev1' }),
      { message_id: 'om_older', chat_id: 'oc_1' },
      { now: scenario.callNow },
    );
    assert.equal(res.ok, true);
    assert.equal(res.record.subject_generation, 1);
    assert.deepEqual(res.superseded, []);
    assert.equal(res.record.status, scenario.expectStatus, `disk self-invalidation (${scenario.name})`);
    const stored = storage.get('req_older');
    assert.equal(stored.status, scenario.expectStatus);
    if (scenario.expectStatus === 'processing') {
      assert.equal(stored.processing?.lease_id, processing.lease_id);
    } else {
      assert.equal(stored.processing, null);
      assert.equal(stored.superseded_by, 'req_newer');
    }
  }

  // Memory self-invalidation: active lease preserved vs stale lease invalidated.
  for (const scenario of [
    { name: 'active', callNow: tActive, expectStatus: 'processing' },
    { name: 'stale', callNow: tStale, expectStatus: 'invalidated' },
  ]) {
    const subject = `deploy:self-mem-${scenario.name}`;
    const processing = {
      lease_id: `lease-mem-${scenario.name}`,
      operator_id: 'ou_owner',
      event_id: `evt-mem-${scenario.name}`,
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      started_at: t0,
      lease_expires_at: tStale,
    };
    const ctx = {
      filePath: null,
      storeDirPath: null,
      now: () => new Date(scenario.callNow),
      processingLeaseMs: leaseMs,
      scrubber: null,
      memory: new Map(),
      memoryByMessageId: new Map(),
      memoryGeneration: new Map(),
      memoryAllocations: new Map(),
      knownCompactedHashes: new Set(),
      maxKnownCompactedHashes: 10_000,
      legacyAbsent: true,
    };
    const storage = createHitlStorage(ctx);
    const generations = createHitlGenerations(ctx, storage);
    storage.setAfterWrite(generations.afterWrite);
    const maintenance = createHitlMaintenance(ctx, storage, generations);
    const supersession = createHitlSupersession(ctx, storage, generations, maintenance);

    // Seed a higher bound generation (Gmax = 5) alongside an unbound processing req_older (will bind G = 1).
    ctx.memory.set('req_newer', {
      revision: 1,
      record: rawSubjectRecord('req_newer', 'pending', subject, 'rev2', 5),
    });
    ctx.memory.set('req_older', {
      revision: 1,
      record: rawSubjectRecord('req_older', 'processing', subject, 'rev1', null, { processing }),
    });

    const res = supersession.registerAndSupersede(
      normalized({ request_id: 'req_older', subject_id: subject, subject_revision: 'rev1' }),
      { message_id: 'om_older', chat_id: 'oc_1' },
      { now: scenario.callNow },
    );
    assert.equal(res.ok, true);
    assert.equal(res.record.subject_generation, 1);
    assert.deepEqual(res.superseded, []);
    assert.equal(res.record.status, scenario.expectStatus, `memory self-invalidation (${scenario.name})`);
    const stored = storage.get('req_older');
    assert.equal(stored.status, scenario.expectStatus);
    if (scenario.expectStatus === 'processing') {
      assert.equal(stored.processing?.lease_id, processing.lease_id);
    } else {
      assert.equal(stored.processing, null);
      assert.equal(stored.superseded_by, 'req_newer');
    }
  }
});
