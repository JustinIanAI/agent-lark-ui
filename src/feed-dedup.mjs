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

import path from 'node:path';
import {
  DEFAULT_ORPHAN_TMP_MAX_AGE_MS,
  groupRevisionFiles,
  isoNow,
  publishCasFile,
  readDirSafe,
  readHardenedText,
  sweepOrphanTemps,
  unlinkBestEffort,
} from './internal/cas-fs.mjs';
import { sha256Hex } from './internal/utils.mjs';

export const FEED_DEDUP_VERSION = 1;
export const FEED_CHAT_ID_MAX = 128;
export const FEED_DEDUP_KEY_MAX = 512;
export const DEFAULT_COOLDOWN_MS = 30_000;
export const DEFAULT_BURST_WINDOW_MS = 300_000;
export const DEFAULT_BURST_CAP_PER_WINDOW = 5;
export const FEED_MAX_ENTRY_BYTES = 256_000;
export const FEED_COMPACT_AFTER_REVISIONS = 32;
export const DEFAULT_MAX_CAS_ATTEMPTS = 64;

const FEED_ENTRY_RE = /^f-([0-9a-f]{64})-r(\d{6})\.json$/;
const FEED_CHAT_RE = /^chat-([0-9a-f]{64})-r(\d{6})\.json$/;
const CHAT_TMP_PREFIX = '.chat-tmp-';
const TMP_FILE_PREFIX = '.tmp-';
// BLOCK-5 (Codex R1): reject ALL C0/C1 controls including \t \n \r —
// any of these could smuggle a second record or break line-based feed files.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const FEED_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

export class FeedDedupError extends Error {
  constructor(message, { cause = undefined } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'FeedDedupError';
  }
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
    throw new FeedDedupError(`feed ${label} must be at most ${max} characters (got ${normalized.length}).`);
  }
  return normalized;
}

export function createFeedDedup({
  filePath = null,
  now = () => new Date().toISOString(),
  cooldownMs = DEFAULT_COOLDOWN_MS,
  burstWindowMs = DEFAULT_BURST_WINDOW_MS,
  burstCapPerWindow = DEFAULT_BURST_CAP_PER_WINDOW,
  maxCasAttempts = DEFAULT_MAX_CAS_ATTEMPTS,
  autoCompact = true,
} = {}) {
  if (!Number.isFinite(cooldownMs) || !Number.isInteger(cooldownMs) || cooldownMs < 0) {
    throw new TypeError('cooldownMs must be a non-negative integer.');
  }
  if (!Number.isFinite(burstWindowMs) || !Number.isInteger(burstWindowMs) || burstWindowMs < 0) {
    throw new TypeError('burstWindowMs must be a non-negative integer.');
  }
  if (burstWindowMs < cooldownMs) {
    throw new FeedDedupError('burstWindowMs must be >= cooldownMs (the burst window spans the cooldown).');
  }
  if (!Number.isFinite(burstCapPerWindow) || !Number.isInteger(burstCapPerWindow) || burstCapPerWindow < 1) {
    throw new TypeError('burstCapPerWindow must be a positive integer.');
  }
  if (!Number.isFinite(maxCasAttempts) || !Number.isInteger(maxCasAttempts) || maxCasAttempts < 1) {
    throw new TypeError('maxCasAttempts must be a positive integer.');
  }
  if (typeof autoCompact !== 'boolean') {
    throw new TypeError('autoCompact must be a boolean.');
  }

  const resolvedPath = filePath ? path.resolve(filePath) : null;
  const storeDir = resolvedPath ? path.join(path.dirname(resolvedPath), `${path.basename(resolvedPath)}.d`) : null;
  const clock = now;
  // In-memory window state (filePath omitted): same envelope shape as disk.
  const memoryWindows = new Map();
  // Chat-wide burst-window reservations (BLOCK-4): one shared CAS revision
  // per chat atomically serializes cross-key burst-cap admission.
  const memoryChatWindows = new Map();

  function readDirNames() {
    return (
      readDirSafe(storeDir, {
        emptyValue: null,
        onError: (error) => new FeedDedupError(`Unable to read feed dedup directory (${storeDir}).`, { cause: error }),
      }) ?? []
    );
  }

  function readText(file) {
    return readHardenedText(file, { maxBytes: FEED_MAX_ENTRY_BYTES });
  }

  function parseRevisionItems(items, parser) {
    const entries = [];
    for (const item of items) {
      const file = path.join(storeDir, item.name);
      const read = readText(file);
      if (read.quarantined || read.text === null) continue;
      try {
        entries.push(parser(read.text, file));
      } catch {
        // corrupt revision: skip
      }
    }
    return entries;
  }

  function parseFirstValidRevision(items, parser) {
    for (const item of items) {
      const file = path.join(storeDir, item.name);
      const read = readText(file);
      if (read.quarantined || read.text === null) continue;
      try {
        return parser(read.text, file);
      } catch {
        // corrupt revision: fall back to next lower revision
      }
    }
    return null;
  }

  function parseVersionedEnvelope(text, file, label, hashField) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new FeedDedupError(`${label} is corrupt (${file}); refusing to read.`);
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.store_version !== FEED_DEDUP_VERSION ||
      !Number.isInteger(parsed.revision) ||
      parsed.revision < 1 ||
      typeof parsed[hashField] !== 'string' ||
      !/^[0-9a-f]{64}$/.test(parsed[hashField])
    ) {
      throw new FeedDedupError(`${label} is corrupt (${file}); invalid envelope.`);
    }
    return parsed;
  }

  function parseEnvelope(text, file) {
    return parseVersionedEnvelope(text, file, 'Feed dedup entry file', 'canonical_key');
  }

  function entryPath(canonicalKey, revision) {
    return path.join(storeDir, `f-${canonicalKey}-r${String(revision).padStart(6, '0')}.json`);
  }

  function chatPath(chatHash, revision) {
    return path.join(storeDir, `chat-${chatHash}-r${String(revision).padStart(6, '0')}.json`);
  }

  function chatHashOf(chat) {
    return sha256Hex(chat);
  }

  function parseChatEnvelope(text, file) {
    return parseVersionedEnvelope(text, file, 'Feed chat file', 'chat_hash');
  }

  function highestChatRevision(chat, dirNames = null) {
    const chatHash = chatHashOf(chat);
    if (!storeDir) {
      const memory = memoryChatWindows.get(chatHash);
      return memory
        ? { revision: memory.revision, maxOnDiskRevision: memory.revision, count: 1, entry: memory.entry }
        : { revision: 0, maxOnDiskRevision: 0, count: 0, entry: null };
    }
    const names = dirNames ?? readDirNames();
    const items =
      groupRevisionFiles(names, FEED_CHAT_RE, {
        filterKey: (k) => k === chatHash,
        sortOrder: 'desc',
      }).get(chatHash) ?? [];
    const maxOnDiskRevision = items.length > 0 ? items[0].revision : 0;
    const entry = parseFirstValidRevision(items, parseChatEnvelope);
    return entry
      ? { revision: entry.revision, maxOnDiskRevision, count: items.length, entry }
      : { revision: 0, maxOnDiskRevision, count: items.length, entry: null };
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
   * window (we coalesce). Bounded iterative retries reconcile against the
   * winning revision and leapfrog any corrupt tail file.
   */
  function reserveChatWindow(chat, canonicalKey, atMs, subjectId, initialDirNames = null) {
    const chatHash = chatHashOf(chat);
    let current = highestChatRevision(chat, initialDirNames);
    let lastAttemptedRevision = 0;

    for (let attempt = 0; attempt < maxCasAttempts; attempt += 1) {
      const liveWindow = [];
      const window = current.entry?.window ?? [];
      for (const item of window) {
        if (Date.parse(item.at) > atMs - burstWindowMs) liveWindow.push(item);
      }
      if (liveWindow.length >= burstCapPerWindow) {
        return { allowed: false, reason: 'burst_cap_exceeded', count: liveWindow.length };
      }
      const nextRevision = Math.max(current.revision || 0, current.maxOnDiskRevision || 0) + 1;
      lastAttemptedRevision = nextRevision;
      const candidate = buildChatEnvelope(chatHash, nextRevision, {
        chatId: chat,
        window: [
          ...liveWindow,
          { key: canonicalKey, at: isoNow(atMs), priority: 'normal', subject_id: subjectId ?? null },
        ],
      });
      const published = publishChat(candidate);
      if (published.ok) {
        return { allowed: true, revision: published.revision, revisionCount: current.count + 1 };
      }
      // CAS conflict: refresh directory listing and reconcile against the winning revision.
      const freshNames = storeDir ? readDirNames() : null;
      const winner = highestChatRevision(chat, freshNames);
      const winnerWindow = winner.entry?.window ?? [];
      const liveWinner = winnerWindow.filter((item) => Date.parse(item.at) > atMs - burstWindowMs);
      for (const item of liveWinner) {
        if (item.key === canonicalKey) {
          return { allowed: true, revision: winner.revision, revisionCount: winner.count };
        }
      }
      if (liveWinner.length >= burstCapPerWindow) {
        return { allowed: false, reason: 'burst_cap_exceeded', count: liveWinner.length };
      }
      current = winner;
    }

    throw new FeedDedupError(
      `Feed chat CAS conflict limit exceeded after ${maxCasAttempts} attempts (chat ${chatHash}, last attempted revision ${lastAttemptedRevision}).`,
    );
  }

  function publishChat(envelope) {
    if (!storeDir) {
      memoryChatWindows.set(envelope.chat_hash, {
        revision: envelope.revision,
        entry: envelope,
      });
      return { ok: true, revision: envelope.revision };
    }
    const target = chatPath(envelope.chat_hash, envelope.revision);
    const published = publishCasFile({
      dir: storeDir,
      tmpPrefix: CHAT_TMP_PREFIX,
      ensureDir: true,
      targetPath: target,
      payload: envelope,
      fsync: true,
      onError: (error) => new FeedDedupError(`Unable to publish feed chat revision (${target}).`, { cause: error }),
    });
    return published.ok ? { ok: true, revision: envelope.revision } : { ok: false, conflict: true };
  }

  /**
   * wx temp + fsync + linkSync CAS publish.
   * Returns { ok: false, conflict: true } on EEXIST conflict so callers re-read
   * and reconcile. In-memory mode (no filePath) persists straight into the
   * window map.
   */
  function publish(revision, envelope) {
    if (!storeDir) {
      memoryWindows.set(envelope.canonical_key, {
        revision,
        entry: envelope,
      });
      return { ok: true, revision, entry: envelope };
    }
    const target = entryPath(envelope.canonical_key, revision);
    const published = publishCasFile({
      dir: storeDir,
      tmpPrefix: TMP_FILE_PREFIX,
      ensureDir: true,
      targetPath: target,
      payload: envelope,
      fsync: true,
      onError: (error) => new FeedDedupError(`Unable to publish feed dedup revision (${target}).`, { cause: error }),
    });
    if (!published.ok) return { ok: false, conflict: true };
    return {
      ok: true,
      revision,
      entry: envelope,
    };
  }

  function readRevisions(canonicalKey) {
    if (!storeDir) return [];
    const items =
      groupRevisionFiles(readDirNames(), FEED_ENTRY_RE, { filterKey: (k) => k === canonicalKey }).get(canonicalKey) ??
      [];
    return parseRevisionItems(items, parseEnvelope);
  }

  function highestRevision(canonicalKey, dirNames = null) {
    if (!storeDir) {
      const memory = memoryWindows.get(canonicalKey);
      return memory
        ? { revision: memory.revision, maxOnDiskRevision: memory.revision, count: 1, entry: memory.entry }
        : { revision: 0, maxOnDiskRevision: 0, count: 0, entry: null };
    }
    const names = dirNames ?? readDirNames();
    const items =
      groupRevisionFiles(names, FEED_ENTRY_RE, {
        filterKey: (k) => k === canonicalKey,
        sortOrder: 'desc',
      }).get(canonicalKey) ?? [];
    const maxOnDiskRevision = items.length > 0 ? items[0].revision : 0;
    const entry = parseFirstValidRevision(items, parseEnvelope);
    return entry
      ? { revision: entry.revision, maxOnDiskRevision, count: items.length, entry }
      : { revision: 0, maxOnDiskRevision, count: items.length, entry: null };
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
  /**
   * @param {Record<string, any>} params
   */
  function decide({ chatId, dedupKey, priority, urgency, subjectId, eventType, at }) {
    // 1. Priority bypass (B-05 lock): approvals/critical ALWAYS send, never
    // suppressed or coalesced, and never count against the burst cap.
    if (priority === 'approval' || priority === 'critical' || urgency === 'critical' || eventType === 'approval') {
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

    let dirNames = storeDir ? readDirNames() : null;
    let reservation = null;
    let lastAttemptedRevision = 0;

    for (let attempt = 0; attempt < maxCasAttempts; attempt += 1) {
      // 3. Cooldown (read-only reporting; the atomic reservation below is the
      // authority). Reuse one directory listing across key lookup, chat lookup,
      // and orphan temp sweep; CAS retries refresh the listing.
      const current = highestRevision(canonicalKey, dirNames);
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

      // 4-5. BLOCK-4: atomically reserve the chat-wide burst slot at most ONCE
      // per decide() call BEFORE publishing the key envelope — two concurrent
      // processes cannot both pass the burst cap with different keys. On a key
      // CAS conflict, subsequent iterations re-check cooldown first and reuse
      // the existing chat reservation instead of consuming another burst slot.
      if (!reservation) {
        reservation = reserveChatWindow(chat, canonicalKey, atMs, subjectId, dirNames);
        if (!reservation.allowed) {
          return {
            action: 'coalesce',
            reason: 'burst_cap_exceeded',
            suppressed_count: Math.max(reservation.count ?? 0, 1),
            next_allowed_at: isoNow(atMs + cooldownMs),
          };
        }
      }

      const nextRevision = Math.max(current.revision || 0, current.maxOnDiskRevision || 0) + 1;
      lastAttemptedRevision = nextRevision;
      const published = publish(
        nextRevision,
        buildEnvelope(canonicalKey, nextRevision, {
          chatId: chat,
          lastSentAt: isoNow(atMs),
          window: [...live, { at: isoNow(atMs), priority: 'normal', subject_id: subjectId ?? null }],
        }),
      );
      if (published.ok) {
        if (storeDir) {
          const keyRevisionCount = current.count + 1;
          const chatRevisionCount = reservation.revisionCount ?? 0;
          if (
            autoCompact &&
            (keyRevisionCount >= FEED_COMPACT_AFTER_REVISIONS || chatRevisionCount >= FEED_COMPACT_AFTER_REVISIONS)
          ) {
            compact();
          } else if (dirNames) {
            sweepOrphanTemps(storeDir, dirNames, {
              prefixes: [TMP_FILE_PREFIX, CHAT_TMP_PREFIX],
              nowMs: atMs,
              maxAgeMs: DEFAULT_ORPHAN_TMP_MAX_AGE_MS,
            });
          }
        }
        return {
          action: 'send',
          reason: 'within_burst_budget',
          suppressed_count: 0,
          next_allowed_at: null,
        };
      }

      // CAS conflict on the key envelope: refresh directory listing and
      // re-evaluate against the winning revision on the next iteration.
      dirNames = storeDir ? readDirNames() : null;
    }

    throw new FeedDedupError(
      `Feed dedup key CAS conflict limit exceeded after ${maxCasAttempts} attempts (key ${canonicalKey}, last attempted revision ${lastAttemptedRevision}).`,
    );
  }

  /**
   * Compaction (Round 3 note): publish the FULL active-window snapshot as
   * revision r(k+1) via linkSync CAS BEFORE unlinking r1..rk. A concurrent
   * reservation racing compaction hits EEXIST, re-reads the snapshot and
   * never loses active cooldown/burst state.
   */
  function compact() {
    if (!storeDir) return { compacted: 0 };
    const names = readDirNames();
    sweepOrphanTemps(storeDir, names, {
      prefixes: [TMP_FILE_PREFIX, CHAT_TMP_PREFIX],
      nowMs: Date.parse(clock()),
      maxAgeMs: DEFAULT_ORPHAN_TMP_MAX_AGE_MS,
    });
    let compacted = 0;
    for (const [key, items] of groupRevisionFiles(names, FEED_ENTRY_RE, { sortOrder: 'desc' }).entries()) {
      if (items.length < FEED_COMPACT_AFTER_REVISIONS) continue;
      const maxOnDiskRevision = items[0].revision;
      const entry = parseFirstValidRevision(items, parseEnvelope);
      if (!entry) continue;
      if (entry.type === 'snapshot' && entry.revision === maxOnDiskRevision) continue;
      const nextRevision = Math.max(entry.revision, maxOnDiskRevision) + 1;
      // Snapshot FIRST (linkSync CAS), then unlink all older and corrupt revisions.
      const snapshot = buildEnvelope(key, nextRevision, {
        chatId: entry.chat_id,
        lastSentAt: entry.last_sent_at,
        window: entry.window ?? [],
        type: 'snapshot',
      });
      const published = publish(nextRevision, snapshot);
      if (!published.ok) continue;
      for (const item of items) unlinkBestEffort(path.join(storeDir, item.name));
      compacted += 1;
    }
    for (const [chatHash, items] of groupRevisionFiles(names, FEED_CHAT_RE, { sortOrder: 'desc' }).entries()) {
      if (items.length < FEED_COMPACT_AFTER_REVISIONS) continue;
      const maxOnDiskRevision = items[0].revision;
      const entry = parseFirstValidRevision(items, parseChatEnvelope);
      if (!entry) continue;
      if (entry.type === 'chat_snapshot' && entry.revision === maxOnDiskRevision) continue;
      const nextRevision = Math.max(entry.revision, maxOnDiskRevision) + 1;
      // Snapshot FIRST (linkSync CAS), then unlink all older and corrupt revisions.
      const snapshot = buildChatEnvelope(chatHash, nextRevision, {
        chatId: entry.chat_id,
        window: entry.window ?? [],
        type: 'chat_snapshot',
      });
      const published = publishChat(snapshot);
      if (!published.ok) continue;
      for (const item of items) unlinkBestEffort(path.join(storeDir, item.name));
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
