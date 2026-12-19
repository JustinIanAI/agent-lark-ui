/**
 * File-backed, lock-free feed dedup/coalescing guard for outbound notifications
 * (v0.8.0 Slice 2, REQ-RA-012 / BLOCK-5).
 *
 * State lives under `<dirname(filePath)>/<basename(filePath)>.d/` as one
 * immutable revision file per canonical key:
 * `f-<sha256_hex(JSON([chatId, dedupKey]))>.r<6-digit-revision>.json`.
 * Writers publish by hard-linking a complete, fully written temp file into
 * place (`fs.linkSync`): there are no mutable files, no `renameSync`
 * overwrites and no lock/claim files anywhere — every concurrency conflict
 * is resolved purely by revision CAS, so two concurrent processes can never
 * both read stale window state and double-send.
 *
 * Decide order is locked (BLOCK-5): (1) priority bypass, (2) canonical key
 * normalization, (3) cooldown, (4) burst cap, (5) send. Compaction publishes
 * a full active-window `type: 'snapshot'` revision r(k+1) via the same
 * linkSync CAS BEFORE unlinking r1..rk, so a concurrent reservation racing
 * compaction hits EEXIST, re-reads the snapshot and never loses active
 * cooldown/burst state.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const FEED_DEDUP_VERSION = 1;
export const FEED_CHAT_ID_MAX = 128;
export const FEED_DEDUP_KEY_MAX = 512;
export const DEFAULT_COOLDOWN_MS = 30_000;
export const DEFAULT_BURST_WINDOW_MS = 300_000;
export const DEFAULT_BURST_CAP_PER_WINDOW = 5;
export const FEED_MAX_ENTRY_BYTES = 256_000;
export const FEED_COMPACT_AFTER_REVISIONS = 32;

const FEED_ENTRY_RE = /^f-([0-9a-f]{64})-r(\d{6})\.json$/;
const FEED_CHAT_RE = /^chat-([0-9a-f]{64})-r(\d{6})\.json$/;
const CHAT_TMP_PREFIX = '.chat-tmp-';
const TMP_FILE_PREFIX = '.tmp-';
// BLOCK-5 (Codex R1): reject ALL C0/C1 controls including \t \n \r —
// any of these could smuggle a second record or break line-based feed files.
const FEED_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

export class FeedDedupError extends Error {
  constructor(message, { cause } = {}) {
    super(message);
    this.name = 'FeedDedupError';
    if (cause !== undefined) this.cause = cause;
  }
}

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isoNow(ms) {
  return new Date(ms).toISOString();
}

function nfcNormalize(value) {
  return typeof value === 'string' ? value.normalize('NFC') : value;
}

/**
 * Validate + normalize a feed key field (trim, NFC, reject empty / control
 * chars / over-length). Case-sensitive — no folding.
 */
function normalizeKey(value, max, label) {
  if (typeof value !== 'string') {
    throw new FeedDedupError(`feed ${label} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new FeedDedupError(`feed ${label} must not be blank.`);
  }
  const normalized = nfcNormalize(trimmed);
  if (normalized === '') {
    throw new FeedDedupError(`feed ${label} must not be blank.`);
  }
  if (FEED_CONTROL_CHAR_RE.test(normalized)) {
    throw new FeedDedupError(`feed ${label} must not contain control characters.`);
  }
  if (normalized.length > max) {
    throw new FeedDedupError(
      `feed ${label} must be at most ${max} characters (got ${normalized.length}).`,
    );
  }
  return normalized;
}

export function createFeedDedup({
  filePath = null,
  now = () => new Date().toISOString(),
  cooldownMs = DEFAULT_COOLDOWN_MS,
  burstWindowMs = DEFAULT_BURST_WINDOW_MS,
  burstCapPerWindow = DEFAULT_BURST_CAP_PER_WINDOW,
} = {}) {
  if (
    !Number.isFinite(cooldownMs) ||
    !Number.isInteger(cooldownMs) ||
    cooldownMs < 0
  ) {
    throw new TypeError('cooldownMs must be a non-negative integer.');
  }
  if (
    !Number.isFinite(burstWindowMs) ||
    !Number.isInteger(burstWindowMs) ||
    burstWindowMs < 0
  ) {
    throw new TypeError('burstWindowMs must be a non-negative integer.');
  }
  if (burstWindowMs < cooldownMs) {
    throw new FeedDedupError(
      'burstWindowMs must be >= cooldownMs (the burst window spans the cooldown).',
    );
  }
  if (
    !Number.isFinite(burstCapPerWindow) ||
    !Number.isInteger(burstCapPerWindow) ||
    burstCapPerWindow < 1
  ) {
    throw new TypeError('burstCapPerWindow must be a positive integer.');
  }

  const resolvedPath = filePath ? path.resolve(filePath) : null;
  const storeDir = resolvedPath
    ? path.join(path.dirname(resolvedPath), `${path.basename(resolvedPath)}.d`)
    : null;
  const clock = now;
  // In-memory window state (filePath omitted): same envelope shape as disk.
  const memoryWindows = new Map();
  // Chat-wide burst-window reservations (BLOCK-4): one shared CAS revision
  // per chat atomically serializes cross-key burst-cap admission.
  const memoryChatWindows = new Map();

  function ensureStoreDir() {
    if (!storeDir) return;
    fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(storeDir, 0o700);
    } catch {
      // best-effort mode hardening
    }
  }

  function readdirSafe(dir) {
    try {
      return fs.readdirSync(dir);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw new FeedDedupError(`Unable to read feed dedup directory (${dir}).`, {
        cause: error,
      });
    }
  }

  /**
   * Hardened read: O_NOFOLLOW open + lstat/fstat regular-file check + bounded
   * byte cap before JSON.parse (mirrors the outbox store).
   */
  function readText(file) {
    let fd = null;
    try {
      const lstat = fs.lstatSync(file);
      if (!lstat.isFile()) return { text: null, quarantined: true };
      let flags = fs.constants.O_RDONLY;
      if (typeof fs.constants.O_NOFOLLOW === 'number') {
        flags |= fs.constants.O_NOFOLLOW;
      }
      fd = fs.openSync(file, flags);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return { text: null, quarantined: true };
      if (stat.size > FEED_MAX_ENTRY_BYTES) {
        return { text: null, quarantined: true };
      }
      const chunks = [];
      let total = 0;
      while (total < stat.size) {
        const chunk = Buffer.alloc(Math.min(64 * 1024, stat.size - total));
        const read = fs.readSync(fd, chunk, 0, chunk.length, total);
        if (read === 0) break;
        chunks.push(chunk.subarray(0, read));
        total += read;
      }
      return { text: Buffer.concat(chunks).toString('utf8'), quarantined: false };
    } catch (error) {
      if (error?.code === 'ENOENT') return { text: null, quarantined: false };
      return { text: null, quarantined: true };
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close failure
        }
      }
    }
  }

  function parseEnvelope(text, file) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new FeedDedupError(`Feed dedup entry file is corrupt (${file}); refusing to read.`);
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.store_version !== FEED_DEDUP_VERSION ||
      !Number.isInteger(parsed.revision) ||
      parsed.revision < 1 ||
      typeof parsed.canonical_key !== 'string' ||
      !/^[0-9a-f]{64}$/.test(parsed.canonical_key)
    ) {
      throw new FeedDedupError(`Feed dedup entry file is corrupt (${file}); invalid envelope.`);
    }
    return parsed;
  }

  function entryPath(canonicalKey, revision) {
    return path.join(
      storeDir,
      `f-${canonicalKey}-r${String(revision).padStart(6, '0')}.json`,
    );
  }

  function chatPath(chatHash, revision) {
    return path.join(
      storeDir,
      `chat-${chatHash}-r${String(revision).padStart(6, '0')}.json`,
    );
  }

  function chatHashOf(chat) {
    return createHash('sha256').update(chat, 'utf8').digest('hex');
  }

  function parseChatEnvelope(text, file) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new FeedDedupError(`Feed chat file is corrupt (${file}); refusing to read.`);
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.store_version !== FEED_DEDUP_VERSION ||
      !Number.isInteger(parsed.revision) ||
      parsed.revision < 1 ||
      typeof parsed.chat_hash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(parsed.chat_hash)
    ) {
      throw new FeedDedupError(`Feed chat file is corrupt (${file}); invalid envelope.`);
    }
    return parsed;
  }

  function readChatRevisions(chat) {
    if (!storeDir) return [];
    const chatHash = chatHashOf(chat);
    const names = readdirSafe(storeDir) ?? [];
    const matched = [];
    for (const name of names) {
      const match = FEED_CHAT_RE.exec(name);
      if (!match || match[1] !== chatHash) continue;
      const revision = Number(match[2]);
      if (!Number.isInteger(revision) || revision < 1) continue;
      matched.push({ name, revision });
    }
    matched.sort((a, b) => a.revision - b.revision);
    const entries = [];
    for (const item of matched) {
      const file = path.join(storeDir, item.name);
      let read;
      try {
        read = readText(file);
      } catch {
        continue;
      }
      if (read.quarantined || read.text === null) continue;
      try {
        entries.push(parseChatEnvelope(read.text, file));
      } catch {
        // corrupt revision: skip
      }
    }
    return entries;
  }

  function highestChatRevision(chat) {
    if (!storeDir) {
      const memory = memoryChatWindows.get(chatHashOf(chat));
      return memory
        ? { revision: memory.revision, entry: memory.entry }
        : { revision: 0, entry: null };
    }
    const entries = readChatRevisions(chat);
    return entries.length
      ? { revision: entries[entries.length - 1].revision, entry: entries[entries.length - 1] }
      : { revision: 0, entry: null };
  }

  function buildChatEnvelope(chatHash, revision, { chatId, window, type = 'chat' }) {
    const stamp = isoNow(clock === undefined ? undefined : Date.parse(clock()));
    return {
      store_version: FEED_DEDUP_VERSION,
      revision,
      chat_hash: chatHash,
      chat_id: chatId ?? null,
      type,
      window: Array.isArray(window) ? window : [],
      created_at: stamp,
      updated_at: stamp,
    };
  }

  /**
   * BLOCK-4: atomically reserve one non-priority send slot in the chat-wide
   * burst window. The shared per-chat revision file (`chat-<hash>-rNNNNNN.json`)
   * is published via the same wx + fsync + linkSync CAS protocol; a concurrent
   * winner either already counted this key (we won the race) or holds a full
   * window (we coalesce). Bounded retries reconcile against the winning revision.
   */
  function reserveChatWindow(chat, canonicalKey, atMs, subjectId) {
    const chatHash = chatHashOf(chat);
    const liveWindow = [];
    const current = highestChatRevision(chat);
    const window = current.entry?.window ?? [];
    for (const item of window) {
      if (Date.parse(item.at) > atMs - burstWindowMs) liveWindow.push(item);
    }
    if (liveWindow.length >= burstCapPerWindow) {
      return { allowed: false, reason: 'burst_cap_exceeded' };
    }
    const candidate = buildChatEnvelope(chatHash, (current.revision || 0) + 1, {
      chatId: chat,
      window: [...liveWindow, { key: canonicalKey, at: isoNow(atMs), priority: 'normal', subject_id: subjectId ?? null }],
    });
    const published = publishChat(candidate);
    if (published.ok) {
      return { allowed: true, revision: published.revision };
    }
    // CAS conflict: reconcile against the winning revision (bounded).
    const winner = highestChatRevision(chat);
    const winnerWindow = winner.entry?.window ?? [];
    const liveWinner = winnerWindow.filter(
      (item) => Date.parse(item.at) > atMs - burstWindowMs,
    );
    for (const item of liveWinner) {
      if (item.key === canonicalKey) {
        return { allowed: true, revision: winner.revision };
      }
    }
    if (liveWinner.length >= burstCapPerWindow) {
      return { allowed: false, reason: 'burst_cap_exceeded' };
    }
    return reserveChatWindow(chat, canonicalKey, atMs, subjectId);
  }

  function publishChat(envelope) {
    if (!storeDir) {
      memoryChatWindows.set(envelope.chat_hash, {
        revision: envelope.revision,
        entry: envelope,
      });
      return { ok: true, revision: envelope.revision };
    }
    ensureStoreDir();
    const target = chatPath(envelope.chat_hash, envelope.revision);
    const temp = path.join(
      storeDir,
      `${CHAT_TMP_PREFIX}${process.pid}-${createHash('sha256').update(`chat:${envelope.revision}:${envelope.chat_hash}`).digest('hex').slice(0, 16)}`,
    );
    let fd = null;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify(envelope), 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.linkSync(temp, target);
    } catch (error) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        fs.unlinkSync(temp);
      } catch {
        // ignore cleanup failure
      }
      if (error?.code === 'EEXIST') return { ok: false, conflict: true };
      throw new FeedDedupError(`Unable to publish feed chat revision (${target}).`, {
        cause: error,
      });
    }
    try {
      fs.unlinkSync(temp);
    } catch {
      // ignore cleanup failure
    }
    return { ok: true, revision: envelope.revision };
  }

  /**
   * wx temp + fsync + linkSync CAS publish (mirror of the outbox store).
   * Returns null on EEXIST conflict so callers re-read and reconcile.
   * In-memory mode (no filePath) persists straight into the window map.
   */
  function publish(revision, envelope) {
    if (!storeDir) {
      memoryWindows.set(envelope.canonical_key, {
        revision,
        entry: envelope,
      });
      return { ok: true, revision, entry: envelope };
    }
    ensureStoreDir();
    const target = entryPath(envelope.canonical_key, revision);
    const temp = path.join(
      storeDir,
      `${TMP_FILE_PREFIX}${process.pid}-${createHash('sha256').update(`${revision}:${envelope.canonical_key}`).digest('hex').slice(0, 16)}`,
    );
    let fd = null;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify(envelope), 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.linkSync(temp, target);
    } catch (error) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        fs.unlinkSync(temp);
      } catch {
        // ignore cleanup failure
      }
      if (error?.code === 'EEXIST') return { ok: false, conflict: true };
      throw new FeedDedupError(`Unable to publish feed dedup revision (${target}).`, {
        cause: error,
      });
    }
    try {
      fs.unlinkSync(temp);
    } catch {
      // ignore cleanup failure
    }
    // Mandatory post-link highest-revision re-scan.
    const current = highestRevision(envelope.canonical_key);
    if (current.entry && current.entry.revision === revision) {
      return { ok: true, revision, entry: current.entry };
    }
    // In-memory mode: persist the envelope straight into the window map.
    if (!storeDir) {
      memoryWindows.set(envelope.canonical_key, {
        revision,
        entry: envelope,
      });
      return { ok: true, revision, entry: envelope };
    }
    return { ok: true, revision, entry: null };
  }

  function readRevisions(canonicalKey) {
    if (!storeDir) return [];
    const names = readdirSafe(storeDir) ?? [];
    const matched = [];
    for (const name of names) {
      const match = FEED_ENTRY_RE.exec(name);
      if (!match || match[1] !== canonicalKey) continue;
      const revision = Number(match[2]);
      if (!Number.isInteger(revision) || revision < 1) continue;
      matched.push({ name, revision });
    }
    matched.sort((a, b) => a.revision - b.revision);
    const entries = [];
    for (const item of matched) {
      const file = path.join(storeDir, item.name);
      let read;
      try {
        read = readText(file);
      } catch {
        continue;
      }
      if (read.quarantined || read.text === null) continue;
      try {
        entries.push(parseEnvelope(read.text, file));
      } catch {
        // corrupt revision: skip
      }
    }
    return entries;
  }

  function highestRevision(canonicalKey) {
    if (!storeDir) {
      const memory = memoryWindows.get(canonicalKey);
      return memory
        ? { revision: memory.revision, entry: memory.entry }
        : { revision: 0, entry: null };
    }
    const entries = readRevisions(canonicalKey);
    return entries.length
      ? { revision: entries[entries.length - 1].revision, entry: entries[entries.length - 1] }
      : { revision: 0, entry: null };
  }

  function buildEnvelope(canonicalKey, revision, { chatId, lastSentAt, window, type = 'entry' }) {
    const stamp = isoNow(clock === undefined ? undefined : Date.parse(clock()));
    return {
      store_version: FEED_DEDUP_VERSION,
      revision,
      canonical_key: canonicalKey,
      chat_id: chatId ?? null,
      type,
      last_sent_at: lastSentAt ?? null,
      window: Array.isArray(window) ? window : [],
      created_at: stamp,
      updated_at: stamp,
    };
  }

  /**
   * Decide one outbound notification in the LOCKED order (BLOCK-5):
   * (1) priority bypass, (2) canonical key normalization, (3) cooldown,
   * (4) burst cap, (5) send. The reservation is published via linkSync CAS
   * so concurrent processes cannot double-send.
   */
  function decide({ chatId, dedupKey, priority, urgency, subjectId, eventType, at }) {
    // 1. Priority bypass (B-05 lock): approvals/critical ALWAYS send, never
    // suppressed or coalesced, and never count against the burst cap.
    if (
      priority === 'approval' ||
      priority === 'critical' ||
      urgency === 'critical' ||
      eventType === 'approval'
    ) {
      return {
        action: 'send',
        reason: 'priority_bypass',
        suppressed_count: 0,
        next_allowed_at: null,
      };
    }

    // 2. Canonical key normalization: trim, NFC, case-sensitive.
    const chat = normalizeKey(chatId, FEED_CHAT_ID_MAX, 'chatId');
    const key = normalizeKey(dedupKey, FEED_DEDUP_KEY_MAX, 'dedupKey');
    const canonicalKey = sha256Hex(JSON.stringify([chat, key]));
    const atMs = Date.parse(at ?? clock());

    // 3. Cooldown (read-only reporting; the atomic reservation below is the
    // authority).
    const current = highestRevision(canonicalKey);
    const live = current.entry?.window?.filter((item) => Date.parse(item.at) > atMs - burstWindowMs) ?? [];
    const lastSent = live.length ? Math.max(...live.map((item) => Date.parse(item.at))) : null;

    if (lastSent !== null && atMs - lastSent < cooldownMs) {
      return {
        action: 'suppress',
        reason: 'cooldown_active',
        suppressed_count: live.length,
        next_allowed_at: isoNow(lastSent + cooldownMs),
      };
    }

    // 4-5. BLOCK-4: atomically reserve the chat-wide burst slot BEFORE
    // publishing the key envelope — two concurrent processes cannot both
    // pass the burst cap with different keys. A non-allowed reservation
    // (full chat window, or our key already reserved by a racing winner)
    // coalesces; an allowed reservation then publishes the key envelope.
    const preCount = countChatWideSends(chat, atMs);
    const reservation = reserveChatWindow(chat, canonicalKey, atMs, subjectId);
    if (!reservation.allowed) {
      return {
        action: 'coalesce',
        reason: 'burst_cap_exceeded',
        suppressed_count: Math.max(preCount, 1),
        next_allowed_at: isoNow(atMs + cooldownMs),
      };
    }
    const published = publish((current.revision || 0) + 1, buildEnvelope(canonicalKey, (current.revision || 0) + 1, {
      chatId: chat,
      lastSentAt: isoNow(atMs),
      window: [...live, { at: isoNow(atMs), priority: 'normal', subject_id: subjectId ?? null }],
    }));
    if (!published.ok) {
      // CAS conflict on the key envelope: the winner published first —
      // re-evaluate deterministically against the new state (its
      // last_sent_at now enforces our cooldown, so this terminates).
      return decide({ chatId, dedupKey, priority, urgency, subjectId, eventType, at });
    }
    return {
      action: 'send',
      reason: 'within_burst_budget',
      suppressed_count: 0,
      next_allowed_at: null,
    };
  }

  /**
   * Chat-wide send count within burstWindowMs (excluding priority-bypassed
   * sends, which never consume budget): scans every key of THIS chat and
   * counts its live-window sends.
   */
  function countChatWideSends(chat, atMs) {
    if (!storeDir) {
      let count = 0;
      for (const memory of memoryWindows.values()) {
        if (memory.entry.chat_id !== chat) continue;
        const window = memory.entry.window ?? [];
        for (const item of window) {
          if (Date.parse(item.at) > atMs - burstWindowMs) count += 1;
        }
      }
      return count;
    }
    const names = readdirSafe(storeDir) ?? [];
    let count = 0;
    const seen = new Set();
    for (const name of names) {
      const match = FEED_ENTRY_RE.exec(name);
      if (!match) continue;
      const key = match[1];
      if (seen.has(key)) continue;
      seen.add(key);
      const entries = readRevisions(key);
      const newest = entries[entries.length - 1];
      if (!newest) continue;
      if (newest.chat_id !== chat) continue;
      const window = newest.window ?? [];
      for (const item of window) {
        if (Date.parse(item.at) > atMs - burstWindowMs) count += 1;
      }
    }
    return count;
  }

  /**
   * Compaction (Round 3 note): publish the FULL active-window snapshot as
   * revision r(k+1) via linkSync CAS BEFORE unlinking r1..rk. A concurrent
   * reservation racing compaction hits EEXIST, re-reads the snapshot and
   * never loses active cooldown/burst state.
   */
  function compact() {
    if (!storeDir) return { compacted: 0 };
    const names = readdirSafe(storeDir) ?? [];
    const groups = new Map();
    for (const name of names) {
      const match = FEED_ENTRY_RE.exec(name);
      if (!match) continue;
      const key = match[1];
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ name, revision: Number(match[2]) });
    }
    let compacted = 0;
    for (const [key, items] of groups.entries()) {
      items.sort((a, b) => a.revision - b.revision);
      const highest = items[items.length - 1];
      const file = path.join(storeDir, highest.name);
      let read;
      try {
        read = readText(file);
      } catch {
        continue;
      }
      if (read.quarantined || read.text === null) continue;
      let entry;
      try {
        entry = parseEnvelope(read.text, file);
      } catch {
        continue;
      }
      if (entry.type === 'snapshot') continue;
      if (items.length < FEED_COMPACT_AFTER_REVISIONS) continue;
      // Snapshot FIRST (linkSync CAS), then unlink the old revisions.
      const snapshot = buildEnvelope(key, highest.revision + 1, {
        chatId: entry.chat_id,
        lastSentAt: entry.last_sent_at,
        window: entry.window ?? [],
        type: 'snapshot',
      });
      const published = publish(highest.revision + 1, snapshot);
      if (!published.ok) continue;
      for (const item of items) {
        const oldPath = path.join(storeDir, item.name);
        try {
          fs.unlinkSync(oldPath);
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            // best-effort exact-enumerated cleanup
          }
        }
      }
      compacted += 1;
    }
    return { compacted };
  }

  return {
    decide,
    compact,
    readRevisions: (key) => readRevisions(key),
  };
}
