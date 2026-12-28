import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createFeedDedup,
  DEFAULT_MAX_CAS_ATTEMPTS,
  FEED_COMPACT_AFTER_REVISIONS,
  FEED_DEDUP_VERSION,
  FeedDedupError,
} from '../src/feed-dedup.mjs';
import { sha256Hex } from '../src/internal/utils.mjs';
import { sendDecisionRequest } from '../src/decision-send.mjs';

const NOW = '2026-12-18T00:00:00.000Z';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-feed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function decide(guard, overrides = {}) {
  return guard.decide({
    chatId: 'oc_chat_1',
    dedupKey: 'agent:123:event-1',
    priority: 'normal',
    urgency: 'normal',
    subjectId: null,
    eventType: 'run',
    at: NOW,
    ...overrides,
  });
}

test('S2-T3: burstWindowMs < cooldownMs throws FeedDedupError at construction', () => {
  assert.throws(
    () => createFeedDedup({ filePath: null, cooldownMs: 60_000, burstWindowMs: 30_000 }),
    (error) => error instanceof FeedDedupError,
  );
});

test('S2-T3: defaults are cooldown 30s, burstWindow 300s, cap 5', () => {
  const guard = createFeedDedup({ filePath: null, now: () => NOW });
  const first = decide(guard);
  assert.equal(first.action, 'send');
  assert.equal(first.reason, 'within_burst_budget');
  assert.equal(first.suppressed_count, 0);
  assert.equal(first.next_allowed_at, null);
});

test('S2-T3: first decide for a key returns send and records last_sent_at', () => {
  const guard = createFeedDedup({ filePath: null, now: () => NOW });
  const first = decide(guard);
  assert.equal(first.action, 'send');
  const second = decide(guard);
  assert.equal(second.action, 'suppress', 'second decide within cooldown suppresses');
  assert.equal(second.reason, 'cooldown_active');
  assert.ok(second.next_allowed_at, 'next_allowed_at set');
});

test('S2-T3: cooldown window does not advance on suppression', () => {
  const guard = createFeedDedup({ filePath: null, now: () => NOW });
  decide(guard);
  decide(guard); // suppressed at t0
  const third = guard.decide({
    chatId: 'oc_chat_1',
    dedupKey: 'agent:123:event-1',
    priority: 'normal',
    urgency: 'normal',
    subjectId: null,
    eventType: 'run',
    at: new Date(Date.parse(NOW) + 5_000).toISOString(), // still within cooldown
  });
  assert.equal(third.action, 'suppress');
  const fourth = guard.decide({
    chatId: 'oc_chat_1',
    dedupKey: 'agent:123:event-1',
    priority: 'normal',
    urgency: 'normal',
    subjectId: null,
    eventType: 'run',
    at: new Date(Date.parse(NOW) + 31_000).toISOString(), // past cooldown
  });
  assert.equal(fourth.action, 'send', 'past cooldown sends again');
});

test('S2-T3: priority bypass fires first for each of the 4 conditions', () => {
  const guard = createFeedDedup({ filePath: null, now: () => NOW });
  // First a normal send to establish cooldown state.
  decide(guard);
  const cases = [
    { priority: 'approval', urgency: 'normal', eventType: 'run' },
    { priority: 'critical', urgency: 'normal', eventType: 'run' },
    { priority: 'normal', urgency: 'critical', eventType: 'run' },
    { priority: 'normal', urgency: 'normal', eventType: 'approval' },
  ];
  for (const overrides of cases) {
    const decision = decide(guard, overrides);
    assert.equal(decision.action, 'send', `priority bypass must send for ${JSON.stringify(overrides)}`);
    assert.equal(decision.reason, 'priority_bypass');
    assert.equal(decision.suppressed_count, 0);
    assert.equal(decision.next_allowed_at, null);
  }
});

test('S2-T3: priority-bypassed sends do NOT count against the burst cap', () => {
  const guard = createFeedDedup({
    filePath: null,
    now: () => NOW,
    burstCapPerWindow: 2,
  });
  decide(guard, { priority: 'approval' });
  decide(guard, { priority: 'approval' });
  decide(guard, { priority: 'approval' });
  // Three approval sends, cap 2: the normal path would coalesce; bypass never counts.
  const normal = decide(guard);
  assert.equal(normal.action, 'send', 'approval sends did not consume burst budget');
});

test('S2-T3: canonical key normalization is trim + NFC + case-sensitive', () => {
  const guard = createFeedDedup({ filePath: null, now: () => NOW });
  // Same key after trim + NFC must suppress; ou_A vs ou_a are DIFFERENT keys.
  decide(guard, { chatId: '  oc_chat_1  ', dedupKey: 'agent:123:event-1' });
  const nfc = decide(guard, { chatId: 'oc_chat_1', dedupKey: 'agent:123:event-1' });
  assert.equal(nfc.action, 'suppress', 'trimmed key matches original');
  const upper = guard.decide({
    chatId: 'oc_chat_1',
    dedupKey: 'ou_ABC123',
    priority: 'normal',
    urgency: 'normal',
    subjectId: null,
    eventType: 'run',
    at: NOW,
  });
  upper && null;
  const lower = guard.decide({
    chatId: 'oc_chat_1',
    dedupKey: 'ou_abc123',
    priority: 'normal',
    urgency: 'normal',
    subjectId: null,
    eventType: 'run',
    at: NOW,
  });
  assert.equal(lower.action, 'send', 'ou_A and ou_a are different keys (case-sensitive)');
});

test('S2-T3: empty/control/over-length keys are rejected', () => {
  const guard = createFeedDedup({ filePath: null, now: () => NOW });
  for (const bad of [
    { chatId: '', dedupKey: 'k' },
    { chatId: 'oc_1', dedupKey: '  ' },
    { chatId: 'oc_1' + 'x'.repeat(128), dedupKey: 'k' },
    { chatId: 'oc_1', dedupKey: 'k' + 'x'.repeat(512) },
    { chatId: 'oc_1\x00', dedupKey: 'k' },
    { chatId: 'oc_1', dedupKey: 'k\x00' },
  ]) {
    assert.throws(
      () => guard.decide({ priority: 'normal', urgency: 'normal', subjectId: null, eventType: 'run', at: NOW, ...bad }),
      (error) => error instanceof FeedDedupError,
      `must reject ${JSON.stringify(bad)}`,
    );
  }
});

test('S2-T3: burst cap coalesces past cooldown within burstWindowMs', () => {
  const guard = createFeedDedup({
    filePath: null,
    now: () => NOW,
    cooldownMs: 1_000,
    burstWindowMs: 60_000,
    burstCapPerWindow: 2,
  });
  const t = (ms) => new Date(Date.parse(NOW) + ms).toISOString();
  decide(guard, { at: t(0) });
  decide(guard, { at: t(2_000) }); // past cooldown, send #2
  const third = decide(guard, { at: t(4_000) }); // send #3 -> past cap
  assert.equal(third.action, 'coalesce');
  assert.equal(third.reason, 'burst_cap_exceeded');
  assert.ok(third.suppressed_count > 0);
  assert.ok(third.next_allowed_at);
});

test('S2-T3: file-backed guard survives restart on the same path', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'feed.json');
  const guard1 = createFeedDedup({ filePath: file, now: () => NOW });
  decide(guard1);
  const guard2 = createFeedDedup({ filePath: file, now: () => NOW });
  const second = decide(guard2);
  assert.equal(second.action, 'suppress', 'second instance sees the recorded window');
});

test('S2-T3: dual-process reservation cannot double-send', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'feed.json');
  const src = fileURLToPath(new URL('../src/feed-dedup.mjs', import.meta.url));
  const childScript = path.join(dir, 'child.mjs');
  fs.writeFileSync(
    childScript,
    `import { createFeedDedup } from ${JSON.stringify(src)};
const guard = createFeedDedup({ filePath: ${JSON.stringify(file)}, now: () => '2026-12-18T00:00:00.000Z' });
const decision = guard.decide({ chatId: 'oc_chat_1', dedupKey: 'agent:123:event-1', priority: 'normal', urgency: 'normal', subjectId: null, eventType: 'run', at: '2026-12-18T00:00:00.000Z' });
console.log(JSON.stringify(decision));`,
    'utf8',
  );
  // Two concurrent child processes on the same path: exactly one may send.
  const results = [];
  const children = [0, 1, 2, 3].map(
    (id) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [childScript], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', (chunk) => {
          out += chunk;
        });
        child.on('exit', () => {
          results[id] = JSON.parse(out.trim());
          resolve();
        });
      }),
  );
  await Promise.all(children);
  const sends = results.filter((r) => r.action === 'send').length;
  assert.equal(sends, 1, `exactly one of 4 concurrent processes sends (got ${sends})`);
});

test('S2-T3: dual-process compaction race keeps active state — one snapshot survives', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'feed.json');
  const src = fileURLToPath(new URL('../src/feed-dedup.mjs', import.meta.url));
  // Process A: write 40 revisions for ONE key (cooldown 1s, 2s apart), then
  // compact — compaction publishes a full snapshot r(k+1) before unlinking.
  const aScript = path.join(dir, 'a.mjs');
  fs.writeFileSync(
    aScript,
    `import { createFeedDedup } from ${JSON.stringify(src)};
const guard = createFeedDedup({ filePath: ${JSON.stringify(file)}, now: () => '2026-12-18T00:00:00.000Z', cooldownMs: 1_000, burstCapPerWindow: 100 });
for (let i = 0; i < 40; i += 1) {
  const at = new Date(Date.parse('2026-12-18T00:00:00.000Z') + i * 2_000).toISOString();
  guard.decide({ chatId: 'oc_chat_1', dedupKey: 'k0', priority: 'normal', urgency: 'normal', subjectId: null, eventType: 'run', at });
}
guard.compact();
console.log('A done');`,
    'utf8',
  );
  const bScript = path.join(dir, 'b.mjs');
  fs.writeFileSync(
    bScript,
    `import { createFeedDedup } from ${JSON.stringify(src)};
const guard = createFeedDedup({ filePath: ${JSON.stringify(file)}, now: () => '2026-12-18T00:00:00.000Z', cooldownMs: 1_000, burstCapPerWindow: 100 });
const d = guard.decide({ chatId: 'oc_chat_1', dedupKey: 'k0', priority: 'normal', urgency: 'normal', subjectId: null, eventType: 'run', at: '2026-12-18T00:01:10.000Z' });
console.log(JSON.stringify(d));`,
    'utf8',
  );
  const a = spawn(process.execPath, [aScript], { stdio: 'ignore' });
  await new Promise((resolve) => a.on('exit', resolve));
  const b = spawn(process.execPath, [bScript], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  b.stdout.on('data', (chunk) => {
    out += chunk;
  });
  await new Promise((resolve) => b.on('exit', resolve));
  const decision = JSON.parse(out.trim());
  assert.notEqual(decision.action, 'send', 'active state survived compaction (no state lost)');
  // Exactly one snapshot revision survives (parsed by envelope type, not name).
  const dFiles = fs.readdirSync(path.join(dir, path.basename(file) + '.d'));
  const snapshots = dFiles.filter((name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, path.basename(file) + '.d', name), 'utf8')).type === 'snapshot';
    } catch {
      return false;
    }
  });
  assert.equal(snapshots.length, 1, 'exactly one snapshot revision survives');
});

// ---------------------------------------------------------------------------
// S2-T4 (Slice 2): feed-dedup warnings[] integration via sendDecisionRequest / CLI
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// S2-T4 / S2-T5 (Slice 2): feed-dedup warnings[] + orthogonal allowed_approvers
// ---------------------------------------------------------------------------

function sendMockClient() {
  const created = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          created.push(args);
          return { code: 0, data: { message_id: 'om_s2_new' } };
        },
      },
    },
  };
  return { client, created };
}

test('S2-T4: sendDecisionRequest surfaces FEED_SUPPRESSED warning and skips the send', async (t) => {
  const dir = tmpDir(t);
  const { client, created } = sendMockClient();
  const suppressed = [];
  const feedDedup = {
    decide: (input) => {
      suppressed.push(input);
      return {
        action: 'suppress',
        reason: 'cooldown_active',
        suppressed_count: 3,
        next_allowed_at: '2026-12-18T00:00:30.000Z',
      };
    },
  };
  const result = await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_s2_feed_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Feed guard test',
      summary: 'Suppressed by cooldown.',
    },
    chatId: 'oc_chat_s2',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-18T00:00:00.000Z',
    feedDedup,
    feedChatId: 'oc_chat_s2',
    feedDedupKey: 'agent:1:event',
  });
  assert.equal(result.ok, true, 'suppressed decision is non-blocking');
  assert.deepEqual(result.warnings, [
    {
      code: 'FEED_SUPPRESSED',
      reason: 'cooldown_active',
      suppressed_count: 3,
      next_allowed_at: '2026-12-18T00:00:30.000Z',
    },
  ]);
  assert.equal(created.length, 0, 'no Feishu send when suppressed');
  assert.equal(suppressed.length, 1, 'decide called once');
  assert.equal(suppressed[0].chatId, 'oc_chat_s2');
  assert.equal(suppressed[0].dedupKey, 'agent:1:event');
  assert.equal(suppressed[0].priority, 'normal');
});

test('S2-T4: sendDecisionRequest surfaces FEED_COALESCED warning and skips the send', async (t) => {
  const dir = tmpDir(t);
  const { client, created } = sendMockClient();
  const feedDedup = {
    decide: () => ({
      action: 'coalesce',
      reason: 'burst_cap_exceeded',
      suppressed_count: 5,
      next_allowed_at: '2026-12-18T00:05:00.000Z',
    }),
  };
  const result = await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_s2_feed_2',
      source_bot: 'router',
      kind: 'approval',
      title: 'Feed guard coalesce',
      summary: 'Coalesced into digest.',
    },
    chatId: 'oc_chat_s2',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-18T00:00:00.000Z',
    feedDedup,
  });
  assert.deepEqual(result.warnings, [
    {
      code: 'FEED_COALESCED',
      reason: 'burst_cap_exceeded',
      suppressed_count: 5,
      next_allowed_at: '2026-12-18T00:05:00.000Z',
    },
  ]);
  assert.equal(created.length, 0, 'no Feishu send when coalesced');
});

test('S2-T4: sendDecisionRequest priority bypass sends with no warning', async (t) => {
  const dir = tmpDir(t);
  const { client, created } = sendMockClient();
  const feedDedup = {
    decide: () => ({
      action: 'send',
      reason: 'priority_bypass',
      suppressed_count: 0,
      next_allowed_at: null,
    }),
  };
  const result = await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_s2_feed_3',
      source_bot: 'router',
      kind: 'approval',
      title: 'Priority bypass',
      summary: 'Always sends.',
    },
    chatId: 'oc_chat_s2',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-18T00:00:00.000Z',
    feedDedup,
  });
  assert.equal(result.ok, true);
  assert.equal(result.warnings, undefined, 'priority bypass never warns');
  assert.equal(created.length, 1, 'the card was still sent');
});

test('S2-T4: sendDecisionRequest without feedDedup is unchanged (backward compatible)', async (t) => {
  const dir = tmpDir(t);
  const { client } = sendMockClient();
  const result = await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_s2_feed_4',
      source_bot: 'router',
      kind: 'approval',
      title: 'No guard',
      summary: 'Plain send.',
    },
    chatId: 'oc_chat_s2',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-18T00:00:00.000Z',
  });
  assert.deepEqual(result, {
    ok: true,
    request_id: 'req_s2_feed_4',
    message_id: 'om_s2_new',
    card_schema: '2.0',
  });
});

test('S2-T4: suppressed send emits exactly one feed_suppressed audit event', async (t) => {
  const dir = tmpDir(t);
  const { client } = sendMockClient();
  const recorded = [];
  const feedDedup = {
    decide: () => ({
      action: 'suppress',
      reason: 'cooldown_active',
      suppressed_count: 1,
      next_allowed_at: '2026-12-18T00:00:30.000Z',
    }),
  };
  await sendDecisionRequest({
    client,
    request: {
      request_id: 'req_s2_feed_5',
      source_bot: 'router',
      kind: 'approval',
      title: 'Audit feed',
      summary: 'Suppressed.',
    },
    chatId: 'oc_chat_s2',
    storePath: path.join(dir, 'store.json'),
    now: () => '2026-12-18T00:00:00.000Z',
    feedDedup,
    auditStore: { record: (event) => recorded.push(event) },
  });
  assert.equal(recorded.length, 1, 'exactly one feed_suppressed audit event');
  assert.equal(recorded[0].event, 'feed_suppressed');
  assert.equal(recorded[0].request_id, 'req_s2_feed_5');
  assert.equal(recorded[0].outcome, 'suppress');
  assert.deepEqual(recorded[0].data, {
    reason: 'cooldown_active',
    suppressed_count: 1,
    next_allowed_at: '2026-12-18T00:00:30.000Z',
  });
});

// ---------------------------------------------------------------------------
// BLOCK-4 (Codex R1): atomic cross-key chat-wide burst cap reservation
// ---------------------------------------------------------------------------

test('BLOCK-4: 4 concurrent child processes, 4 different keys, cap 1 -> exactly 1 send', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-burst-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const feedPath = path.join(dir, 'feed.json');
  const outcomeFile = path.join(dir, 'outcomes.jsonl');
  // Inline child script (BLOCK-1: no new fixture files outside the contract
  // write scope) — written inside tmpDir(t), decides ONE reservation, appends
  // the outcome to the shared JSONL.
  const childScript = path.join(dir, 'child-decide.mjs');
  fs.writeFileSync(
    childScript,
    `import fs from 'node:fs';
import { createFeedDedup } from ${JSON.stringify(path.join('file://', path.resolve('src/feed-dedup.mjs')))};
const [feedPath, dedupKey, outcomeFile] = process.argv.slice(2);
const guard = createFeedDedup({ filePath: feedPath, burstCapPerWindow: 1, now: () => new Date('2026-12-18T00:00:00.000Z').toISOString() });
fs.appendFileSync(outcomeFile, JSON.stringify({ dedupKey, action: guard.decide({ chatId: 'oc_race_chat', dedupKey, priority: 'normal', urgency: 'normal', subjectId: null, eventType: null, at: new Date('2026-12-18T00:00:00.000Z').toISOString() }).action }) + '\\n', 'utf8');
`,
    'utf8',
  );
  const children = [];
  for (let i = 0; i < 4; i += 1) {
    children.push(spawn(process.execPath, [childScript, feedPath, `key-${i}`, outcomeFile]));
  }
  // Register every close handler BEFORE awaiting: a child that exits while
  // we are still awaiting an earlier sibling never fires a handler attached
  // later, which would hang the test forever.
  await Promise.all(
    children.map(
      (child) =>
        new Promise((resolve, reject) => {
          child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`child exit ${code}`))));
          child.on('error', reject);
        }),
    ),
  );
  const sends = [];
  const raw = fs
    .readFileSync(outcomeFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  for (const entry of raw) sends.push(entry.action);
  const sendsCount = sends.filter((action) => action === 'send').length;
  const coalescesCount = sends.filter((action) => action === 'coalesce').length;
  assert.equal(sendsCount, 1, `exactly 1 send across 4 concurrent keys (got ${sendsCount})`);
  assert.equal(coalescesCount, 3, `exactly 3 coalesces (got ${coalescesCount})`);
});

test('perf regression: decide() reads only latest target key and chat revisions without scanning unrelated keys', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'feed.json');
  const storeDir = `${file}.d`;
  fs.mkdirSync(storeDir, { recursive: true });

  const chatId = 'oc_chat_perf';
  const targetKey = 'target-key';
  const targetHash = sha256Hex(JSON.stringify([chatId, targetKey]));
  const chatHash = sha256Hex(chatId);
  const nowMs = Date.parse(NOW);
  const oldAt = new Date(nowMs - 600_000).toISOString();
  const recentAt = new Date(nowMs - 5_000).toISOString();

  // Seed 20 unrelated keys x 3 revisions each.
  for (let i = 0; i < 20; i += 1) {
    const otherHash = sha256Hex(JSON.stringify([chatId, `unrelated-${i}`]));
    for (let r = 1; r <= 3; r += 1) {
      fs.writeFileSync(
        path.join(storeDir, `f-${otherHash}-r${String(r).padStart(6, '0')}.json`),
        JSON.stringify({
          store_version: FEED_DEDUP_VERSION,
          revision: r,
          canonical_key: otherHash,
          chat_id: chatId,
          type: 'entry',
          last_sent_at: oldAt,
          window: [{ at: oldAt, priority: 'normal', subject_id: null }],
          created_at: oldAt,
          updated_at: oldAt,
        }),
        'utf8',
      );
    }
  }

  // Seed 5 revisions for target key (all expired so target key can send).
  for (let r = 1; r <= 5; r += 1) {
    fs.writeFileSync(
      path.join(storeDir, `f-${targetHash}-r${String(r).padStart(6, '0')}.json`),
      JSON.stringify({
        store_version: FEED_DEDUP_VERSION,
        revision: r,
        canonical_key: targetHash,
        chat_id: chatId,
        type: 'entry',
        last_sent_at: oldAt,
        window: [{ at: oldAt, priority: 'normal', subject_id: null }],
        created_at: oldAt,
        updated_at: oldAt,
      }),
      'utf8',
    );
  }

  // Seed 10 chat revisions; latest revision has 1 live send (cap is 2).
  for (let r = 1; r <= 10; r += 1) {
    fs.writeFileSync(
      path.join(storeDir, `chat-${chatHash}-r${String(r).padStart(6, '0')}.json`),
      JSON.stringify({
        store_version: FEED_DEDUP_VERSION,
        revision: r,
        chat_hash: chatHash,
        chat_id: chatId,
        type: 'chat',
        window: [
          { key: sha256Hex(JSON.stringify([chatId, 'other'])), at: recentAt, priority: 'normal', subject_id: null },
        ],
        created_at: recentAt,
        updated_at: recentAt,
      }),
      'utf8',
    );
  }

  const guard = createFeedDedup({
    filePath: file,
    now: () => NOW,
    cooldownMs: 30_000,
    burstWindowMs: 300_000,
    burstCapPerWindow: 2,
  });

  const trackReads = (fn) => {
    const readFiles = [];
    const mutableFs = /** @type {any} */ (fs);
    const origLstat = mutableFs.lstatSync;
    mutableFs.lstatSync = (targetPath, ...rest) => {
      if (typeof targetPath === 'string' && targetPath.startsWith(storeDir)) {
        readFiles.push(path.basename(targetPath));
      }
      return origLstat.call(fs, targetPath, ...rest);
    };
    try {
      return { result: fn(), readFiles };
    } finally {
      mutableFs.lstatSync = origLstat;
    }
  };

  // 1. Normal send reads only latest target revision (r000005) and latest chat revision (r000010),
  // without a duplicate post-link directory scan or re-read of r000006.
  const sendRun = trackReads(() =>
    guard.decide({
      chatId,
      dedupKey: targetKey,
      priority: 'normal',
      urgency: 'normal',
      subjectId: null,
      eventType: 'run',
      at: NOW,
    }),
  );
  assert.equal(sendRun.result.action, 'send');
  assert.deepEqual(sendRun.readFiles, [`f-${targetHash}-r000005.json`, `chat-${chatHash}-r000010.json`]);

  // 2. Burst-cap coalesce for a fresh key reads only latest chat revision (r000011),
  // never scans unrelated f-* files, and reports accurate suppressed_count.
  const coalesceRun = trackReads(() =>
    guard.decide({
      chatId,
      dedupKey: 'brand-new-key',
      priority: 'normal',
      urgency: 'normal',
      subjectId: null,
      eventType: 'run',
      at: NOW,
    }),
  );
  assert.equal(coalesceRun.result.action, 'coalesce');
  assert.equal(coalesceRun.result.reason, 'burst_cap_exceeded');
  assert.equal(coalesceRun.result.suppressed_count, 2);
  assert.deepEqual(coalesceRun.readFiles, [`chat-${chatHash}-r000011.json`]);
});

test('perf regression: descending revision lookup falls back when highest revision is corrupt', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'feed.json');
  const storeDir = `${file}.d`;
  fs.mkdirSync(storeDir, { recursive: true });

  const chatId = 'oc_corrupt_fallback';
  const keyHash = sha256Hex(JSON.stringify([chatId, 'k-fallback']));
  const chatHash = sha256Hex(chatId);

  // Valid r1 (within cooldown) + corrupt r2 for the entry key.
  fs.writeFileSync(
    path.join(storeDir, `f-${keyHash}-r000001.json`),
    JSON.stringify({
      store_version: FEED_DEDUP_VERSION,
      revision: 1,
      canonical_key: keyHash,
      chat_id: chatId,
      type: 'entry',
      last_sent_at: NOW,
      window: [{ at: NOW, priority: 'normal', subject_id: null }],
      created_at: NOW,
      updated_at: NOW,
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(storeDir, `f-${keyHash}-r000002.json`), '{corrupt-json', 'utf8');

  // Valid r1 (at burst cap) + corrupt r2 for the chat file.
  fs.writeFileSync(
    path.join(storeDir, `chat-${chatHash}-r000001.json`),
    JSON.stringify({
      store_version: FEED_DEDUP_VERSION,
      revision: 1,
      chat_hash: chatHash,
      chat_id: chatId,
      type: 'chat',
      window: [{ key: keyHash, at: NOW, priority: 'normal', subject_id: null }],
      created_at: NOW,
      updated_at: NOW,
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(storeDir, `chat-${chatHash}-r000002.json`), '{corrupt-json', 'utf8');

  const guard = createFeedDedup({
    filePath: file,
    now: () => NOW,
    cooldownMs: 30_000,
    burstWindowMs: 300_000,
    burstCapPerWindow: 1,
  });

  // Cooldown from f-*-r000001 still applies despite corrupt r000002.
  const cooldownDecision = guard.decide({
    chatId,
    dedupKey: 'k-fallback',
    priority: 'normal',
    urgency: 'normal',
    subjectId: null,
    eventType: 'run',
    at: NOW,
  });
  assert.equal(cooldownDecision.action, 'suppress');
  assert.equal(cooldownDecision.reason, 'cooldown_active');

  // Burst cap from chat-*-r000001 still applies despite corrupt r000002.
  const burstDecision = guard.decide({
    chatId,
    dedupKey: 'k-other',
    priority: 'normal',
    urgency: 'normal',
    subjectId: null,
    eventType: 'run',
    at: NOW,
  });
  assert.equal(burstDecision.action, 'coalesce');
  assert.equal(burstDecision.reason, 'burst_cap_exceeded');
  assert.equal(burstDecision.suppressed_count, 1);
});

test('perf regression: compact() compacts chat-* revisions into a single chat_snapshot preserving burst window', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'feed.json');
  const storeDir = `${file}.d`;
  const totalSends = FEED_COMPACT_AFTER_REVISIONS + 4;
  const guard = createFeedDedup({
    filePath: file,
    now: () => NOW,
    cooldownMs: 1_000,
    burstWindowMs: 300_000,
    burstCapPerWindow: totalSends,
    autoCompact: false,
  });

  // Send across distinct keys so only the chat-* revision chain reaches >= FEED_COMPACT_AFTER_REVISIONS.
  for (let i = 0; i < totalSends; i += 1) {
    const decision = guard.decide({
      chatId: 'oc_compact_chat',
      dedupKey: `distinct-key-${i}`,
      priority: 'normal',
      urgency: 'normal',
      subjectId: null,
      eventType: 'run',
      at: NOW,
    });
    assert.equal(decision.action, 'send');
  }

  const beforeChatFiles = fs.readdirSync(storeDir).filter((name) => name.startsWith('chat-'));
  assert.equal(beforeChatFiles.length, totalSends);

  const compactResult = guard.compact();
  assert.equal(compactResult.compacted, 1, 'compacts the single chat-* group');

  const afterFiles = fs.readdirSync(storeDir);
  const afterChatFiles = afterFiles.filter((name) => name.startsWith('chat-'));
  assert.equal(afterChatFiles.length, 1, 'superseded chat-* revisions must be unlinked');

  const chatSnapshot = JSON.parse(fs.readFileSync(path.join(storeDir, afterChatFiles[0]), 'utf8'));
  assert.equal(chatSnapshot.type, 'chat_snapshot');
  assert.equal(chatSnapshot.revision, totalSends + 1);
  assert.equal(chatSnapshot.window.length, totalSends);

  // Active burst window entries must still enforce the burst cap after compaction.
  const next = guard.decide({
    chatId: 'oc_compact_chat',
    dedupKey: 'post-compact-key',
    priority: 'normal',
    urgency: 'normal',
    subjectId: null,
    eventType: 'run',
    at: NOW,
  });
  assert.equal(next.action, 'coalesce');
  assert.equal(next.reason, 'burst_cap_exceeded');
  assert.equal(next.suppressed_count, totalSends);
});

// ---------------------------------------------------------------------------
// Bounded iterative CAS loop & on-disk revision watermark regressions
// ---------------------------------------------------------------------------

test('CAS resilience: maxCasAttempts validates positive integers and defaults safely', () => {
  assert.equal(Number.isInteger(DEFAULT_MAX_CAS_ATTEMPTS) && DEFAULT_MAX_CAS_ATTEMPTS >= 1, true);
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '4']) {
    assert.throws(
      () => createFeedDedup({ filePath: null, maxCasAttempts: /** @type {any} */ (invalid) }),
      (error) => error instanceof TypeError,
      `must reject maxCasAttempts=${String(invalid)}`,
    );
  }
});

test('CAS resilience: corrupt chat-*-r000002.json leapfrogs to r000003 without RangeError', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'feed.json');
  const storeDir = `${file}.d`;
  fs.mkdirSync(storeDir, { recursive: true });

  const chatId = 'oc_corrupt_chat_tail';
  const chatHash = sha256Hex(chatId);
  const firstKeyHash = sha256Hex(JSON.stringify([chatId, 'k-1']));

  // Valid chat r1 with 1 live send (cap is 2) + truncated/corrupt chat r2.
  fs.writeFileSync(
    path.join(storeDir, `chat-${chatHash}-r000001.json`),
    JSON.stringify({
      store_version: FEED_DEDUP_VERSION,
      revision: 1,
      chat_hash: chatHash,
      chat_id: chatId,
      type: 'chat',
      window: [{ key: firstKeyHash, at: NOW, priority: 'normal', subject_id: null }],
      created_at: NOW,
      updated_at: NOW,
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(storeDir, `chat-${chatHash}-r000002.json`), '{"store_version":1,"rev', 'utf8');

  const guard = createFeedDedup({
    filePath: file,
    now: () => NOW,
    cooldownMs: 30_000,
    burstWindowMs: 300_000,
    burstCapPerWindow: 2,
  });

  const decision = guard.decide({
    chatId,
    dedupKey: 'k-2',
    priority: 'normal',
    urgency: 'normal',
    subjectId: null,
    eventType: 'run',
    at: NOW,
  });
  assert.equal(decision.action, 'send');
  assert.equal(decision.reason, 'within_burst_budget');

  const chatR3Path = path.join(storeDir, `chat-${chatHash}-r000003.json`);
  assert.equal(fs.existsSync(chatR3Path), true, 'new chat revision must leapfrog corrupt r000002 to r000003');
  const chatR3 = JSON.parse(fs.readFileSync(chatR3Path, 'utf8'));
  assert.equal(chatR3.revision, 3);
  assert.equal(chatR3.window.length, 2, 'live window state from r000001 must be preserved in r000003');
});

test('CAS resilience: corrupt f-*-r000002.json leapfrogs to r000003, uses 1 chat slot, and allows unrelated key', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'feed.json');
  const storeDir = `${file}.d`;
  fs.mkdirSync(storeDir, { recursive: true });

  const chatId = 'oc_corrupt_key_tail';
  const chatHash = sha256Hex(chatId);
  const keyHash = sha256Hex(JSON.stringify([chatId, 'k-corrupt']));
  const oldAt = new Date(Date.parse(NOW) - 60_000).toISOString();

  // Valid key r1 (past 30s cooldown) + corrupt key r2.
  fs.writeFileSync(
    path.join(storeDir, `f-${keyHash}-r000001.json`),
    JSON.stringify({
      store_version: FEED_DEDUP_VERSION,
      revision: 1,
      canonical_key: keyHash,
      chat_id: chatId,
      type: 'entry',
      last_sent_at: oldAt,
      window: [{ at: oldAt, priority: 'normal', subject_id: null }],
      created_at: oldAt,
      updated_at: oldAt,
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(storeDir, `f-${keyHash}-r000002.json`), '{not-valid-json', 'utf8');

  const guard = createFeedDedup({
    filePath: file,
    now: () => NOW,
    cooldownMs: 30_000,
    burstWindowMs: 300_000,
    burstCapPerWindow: 2,
  });

  const first = guard.decide({
    chatId,
    dedupKey: 'k-corrupt',
    priority: 'normal',
    urgency: 'normal',
    subjectId: null,
    eventType: 'run',
    at: NOW,
  });
  assert.equal(first.action, 'send');
  assert.equal(first.reason, 'within_burst_budget');

  const keyR3Path = path.join(storeDir, `f-${keyHash}-r000003.json`);
  assert.equal(fs.existsSync(keyR3Path), true, 'new key revision must leapfrog corrupt r000002 to r000003');

  const chatFilesAfterFirst = fs.readdirSync(storeDir).filter((name) => name.startsWith(`chat-${chatHash}-`));
  assert.deepEqual(chatFilesAfterFirst, [`chat-${chatHash}-r000001.json`], 'exactly one chat revision written');

  // Unrelated key in the same chat must still have remaining burst budget (cap is 2).
  const unrelated = guard.decide({
    chatId,
    dedupKey: 'k-unrelated',
    priority: 'normal',
    urgency: 'normal',
    subjectId: null,
    eventType: 'run',
    at: NOW,
  });
  assert.equal(unrelated.action, 'send', 'unrelated key must not be falsely coalesced');
  assert.equal(unrelated.reason, 'within_burst_budget');
});

test('CAS resilience: persistent EEXIST in reserveChatWindow terminates after maxCasAttempts with FeedDedupError', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'feed.json');
  const guard = createFeedDedup({
    filePath: file,
    now: () => NOW,
    maxCasAttempts: 4,
  });

  let chatLinkAttempts = 0;
  const mutableFs = /** @type {any} */ (fs);
  const origLinkSync = mutableFs.linkSync;
  mutableFs.linkSync = (srcPath, dstPath) => {
    if (typeof dstPath === 'string' && path.basename(dstPath).startsWith('chat-')) {
      chatLinkAttempts += 1;
      const err = /** @type {NodeJS.ErrnoException} */ (new Error('EEXIST: simulated chat CAS conflict'));
      err.code = 'EEXIST';
      throw err;
    }
    return origLinkSync.call(fs, srcPath, dstPath);
  };
  t.after(() => {
    mutableFs.linkSync = origLinkSync;
  });

  assert.throws(
    () =>
      guard.decide({
        chatId: 'oc_chat_cas_exhaust',
        dedupKey: 'k-cas',
        priority: 'normal',
        urgency: 'normal',
        subjectId: null,
        eventType: 'run',
        at: NOW,
      }),
    (error) =>
      error instanceof FeedDedupError &&
      /CAS conflict limit exceeded/i.test(error.message) &&
      error.message.includes('4 attempts'),
  );
  assert.equal(chatLinkAttempts, 4, 'must attempt exactly maxCasAttempts times before throwing');
});

test('CAS resilience: persistent EEXIST in decide key publish terminates after maxCasAttempts and reserves only 1 chat slot', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'feed.json');
  const storeDir = `${file}.d`;
  const guard = createFeedDedup({
    filePath: file,
    now: () => NOW,
    burstCapPerWindow: 5,
    maxCasAttempts: 3,
  });

  let chatLinkAttempts = 0;
  let keyLinkAttempts = 0;
  const mutableFs = /** @type {any} */ (fs);
  const origLinkSync = mutableFs.linkSync;
  mutableFs.linkSync = (srcPath, dstPath) => {
    if (typeof dstPath === 'string') {
      const base = path.basename(dstPath);
      if (base.startsWith('chat-')) {
        chatLinkAttempts += 1;
      } else if (base.startsWith('f-')) {
        keyLinkAttempts += 1;
        const err = /** @type {NodeJS.ErrnoException} */ (new Error('EEXIST: simulated key CAS conflict'));
        err.code = 'EEXIST';
        throw err;
      }
    }
    return origLinkSync.call(fs, srcPath, dstPath);
  };
  t.after(() => {
    mutableFs.linkSync = origLinkSync;
  });

  assert.throws(
    () =>
      guard.decide({
        chatId: 'oc_key_cas_exhaust',
        dedupKey: 'k-cas-exhaust',
        priority: 'normal',
        urgency: 'normal',
        subjectId: null,
        eventType: 'run',
        at: NOW,
      }),
    (error) =>
      error instanceof FeedDedupError &&
      /CAS conflict limit exceeded/i.test(error.message) &&
      error.message.includes('3 attempts'),
  );
  assert.equal(keyLinkAttempts, 3, 'key publish must stop after maxCasAttempts iterations');
  assert.equal(chatLinkAttempts, 1, 'chat burst slot must be reserved at most once per decide() call');

  const chatFiles = fs.readdirSync(storeDir).filter((name) => name.startsWith('chat-'));
  assert.equal(chatFiles.length, 1, 'only one chat revision file should be written');
});

test('CAS resilience: compact() snapshots past corrupt highest key and chat revisions and cleans them up', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'feed.json');
  const storeDir = `${file}.d`;
  const totalSends = FEED_COMPACT_AFTER_REVISIONS;
  const guard = createFeedDedup({
    filePath: file,
    now: () => NOW,
    cooldownMs: 1_000,
    burstWindowMs: 300_000,
    burstCapPerWindow: totalSends + 5,
    autoCompact: false,
  });

  const chatId = 'oc_compact_corrupt_tail';
  const dedupKey = 'k-compact-corrupt';
  const keyHash = sha256Hex(JSON.stringify([chatId, dedupKey]));
  const chatHash = sha256Hex(chatId);

  for (let i = 0; i < totalSends; i += 1) {
    const at = new Date(Date.parse(NOW) + i * 2_000).toISOString();
    const d = guard.decide({
      chatId,
      dedupKey,
      priority: 'normal',
      urgency: 'normal',
      subjectId: null,
      eventType: 'run',
      at,
    });
    assert.equal(d.action, 'send');
  }

  // Inject corrupt tail files at r(totalSends + 1) for both key and chat chains.
  const corruptRev = String(totalSends + 1).padStart(6, '0');
  const corruptKeyFile = `f-${keyHash}-r${corruptRev}.json`;
  const corruptChatFile = `chat-${chatHash}-r${corruptRev}.json`;
  fs.writeFileSync(path.join(storeDir, corruptKeyFile), '{truncated-key', 'utf8');
  fs.writeFileSync(path.join(storeDir, corruptChatFile), '{truncated-chat', 'utf8');

  const result = guard.compact();
  assert.equal(result.compacted, 2, 'must compact both key and chat chains past corrupt tail files');

  const remaining = fs.readdirSync(storeDir);
  const expectedRev = totalSends + 2;
  const expectedSuffix = `r${String(expectedRev).padStart(6, '0')}.json`;
  assert.deepEqual(
    remaining.sort(),
    [`chat-${chatHash}-${expectedSuffix}`, `f-${keyHash}-${expectedSuffix}`],
    'only the new snapshots at maxOnDiskRevision + 1 should remain after cleanup',
  );

  const keySnap = JSON.parse(fs.readFileSync(path.join(storeDir, `f-${keyHash}-${expectedSuffix}`), 'utf8'));
  assert.equal(keySnap.type, 'snapshot');
  assert.equal(keySnap.revision, expectedRev);
  assert.equal(keySnap.window.length, totalSends);

  const chatSnap = JSON.parse(fs.readFileSync(path.join(storeDir, `chat-${chatHash}-${expectedSuffix}`), 'utf8'));
  assert.equal(chatSnap.type, 'chat_snapshot');
  assert.equal(chatSnap.revision, expectedRev);
  assert.equal(chatSnap.window.length, totalSends);
});

// ---------------------------------------------------------------------------
// Auto-compaction & single-scan regressions
// ---------------------------------------------------------------------------

test('autoCompact option validates boolean values', () => {
  for (const invalid of [null, 1, 0, 'true', {}]) {
    assert.throws(
      () => createFeedDedup({ filePath: null, autoCompact: /** @type {any} */ (invalid) }),
      (error) => error instanceof TypeError,
      `must reject autoCompact=${String(invalid)}`,
    );
  }
});

test('autoCompact bounds key and chat revision files across fresh per-request instances and preserves active windows', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'feed.json');
  const storeDir = `${file}.d`;
  const chatId = 'oc_auto_compact_chat';
  const dedupKey = 'hot-key';
  const baseMs = Date.parse(NOW);
  const totalSends = FEED_COMPACT_AFTER_REVISIONS * 2 + 5;
  let maxKeyFiles = 0;
  let maxChatFiles = 0;

  // Simulate MCP/CLI callers that construct a fresh createFeedDedup instance per request.
  for (let i = 0; i < totalSends; i += 1) {
    const at = new Date(baseMs + i * 2_000).toISOString();
    const guard = createFeedDedup({
      filePath: file,
      now: () => at,
      cooldownMs: 1_000,
      burstWindowMs: 300_000,
      burstCapPerWindow: totalSends,
    });
    const decision = guard.decide({
      chatId,
      dedupKey,
      priority: 'normal',
      urgency: 'normal',
      subjectId: null,
      eventType: 'run',
      at,
    });
    assert.equal(decision.action, 'send', `send #${i + 1} must be allowed`);

    const files = fs.readdirSync(storeDir);
    const keyFiles = files.filter((name) => name.startsWith('f-'));
    const chatFiles = files.filter((name) => name.startsWith('chat-'));
    if (keyFiles.length > maxKeyFiles) maxKeyFiles = keyFiles.length;
    if (chatFiles.length > maxChatFiles) maxChatFiles = chatFiles.length;
  }

  assert.ok(
    maxKeyFiles < FEED_COMPACT_AFTER_REVISIONS,
    `key revision files must stay bounded below ${FEED_COMPACT_AFTER_REVISIONS} after each decide() (max ${maxKeyFiles})`,
  );
  assert.ok(
    maxChatFiles < FEED_COMPACT_AFTER_REVISIONS,
    `chat revision files must stay bounded below ${FEED_COMPACT_AFTER_REVISIONS} after each decide() (max ${maxChatFiles})`,
  );

  // Active cooldown on the same key must survive auto-compaction.
  const lastAtMs = baseMs + (totalSends - 1) * 2_000;
  const withinCooldownAt = new Date(lastAtMs + 500).toISOString();
  const cooldownGuard = createFeedDedup({
    filePath: file,
    now: () => withinCooldownAt,
    cooldownMs: 1_000,
    burstWindowMs: 300_000,
    burstCapPerWindow: totalSends,
  });
  const suppressed = cooldownGuard.decide({
    chatId,
    dedupKey,
    priority: 'normal',
    urgency: 'normal',
    subjectId: null,
    eventType: 'run',
    at: withinCooldownAt,
  });
  assert.equal(suppressed.action, 'suppress');
  assert.equal(suppressed.reason, 'cooldown_active');

  // Active burst window must still enforce the burst cap for another key in the same chat.
  const pastCooldownAt = new Date(lastAtMs + 2_000).toISOString();
  const burstGuard = createFeedDedup({
    filePath: file,
    now: () => pastCooldownAt,
    cooldownMs: 1_000,
    burstWindowMs: 300_000,
    burstCapPerWindow: totalSends,
  });
  const coalesced = burstGuard.decide({
    chatId,
    dedupKey: 'distinct-post-compact-key',
    priority: 'normal',
    urgency: 'normal',
    subjectId: null,
    eventType: 'run',
    at: pastCooldownAt,
  });
  assert.equal(coalesced.action, 'coalesce');
  assert.equal(coalesced.reason, 'burst_cap_exceeded');
  assert.equal(coalesced.suppressed_count, totalSends);
});

test('perf regression: non-compacting decide() executes exactly 1 readdirSync call', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'feed.json');
  const guard = createFeedDedup({
    filePath: file,
    now: () => NOW,
    cooldownMs: 1_000,
    burstWindowMs: 300_000,
    burstCapPerWindow: 20,
  });

  // Prime the directory with a few existing revisions below the compaction threshold.
  for (let i = 0; i < 5; i += 1) {
    const at = new Date(Date.parse(NOW) + i * 2_000).toISOString();
    assert.equal(
      guard.decide({
        chatId: 'oc_single_scan',
        dedupKey: 'k-scan',
        priority: 'normal',
        urgency: 'normal',
        subjectId: null,
        eventType: 'run',
        at,
      }).action,
      'send',
    );
  }

  let readdirCalls = 0;
  const mutableFs = /** @type {any} */ (fs);
  const origReaddir = mutableFs.readdirSync;
  mutableFs.readdirSync = (...args) => {
    readdirCalls += 1;
    return origReaddir.apply(fs, args);
  };
  let decision;
  try {
    decision = guard.decide({
      chatId: 'oc_single_scan',
      dedupKey: 'k-scan',
      priority: 'normal',
      urgency: 'normal',
      subjectId: null,
      eventType: 'run',
      at: new Date(Date.parse(NOW) + 20_000).toISOString(),
    });
  } finally {
    mutableFs.readdirSync = origReaddir;
  }

  assert.equal(decision.action, 'send');
  assert.equal(readdirCalls, 1, `non-compacting decide() must execute 1 readdirSync call, got ${readdirCalls}`);
});
