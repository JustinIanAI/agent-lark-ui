/**
 * Pure read views (`recordFor`, `snapshot`, `listByChat`, `peekUnacked`,
 * `listChatIds`, `status`), sweep watermarks (`sweepCursor`), and retention GC
 * (`gc`) for `src/inbound-inbox/`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { sweepOrphanTemps, unlinkBestEffort } from '../internal/cas-fs.mjs';
import { isRecalledRecord } from '../internal/inbound-validation.mjs';
import { sha256Hex } from '../internal/utils.mjs';
import {
  DISPATCHABLE_ENRICHMENT,
  ENRICHMENT_STATES,
  ORPHAN_TMP_MAX_AGE_MS,
  PEEK_UNACKED_DEFAULT_LIMIT,
  PEEK_UNACKED_MAX_LIMIT,
  RECORD_RE,
  TMP_FILE_PREFIX,
  canonicalTuple,
  deriveBatchId,
  deriveTopicBatchId,
  isTerminalState,
  normalizeAppendOf,
  trimmedRootId,
} from './policy.mjs';

const PENDING_PREVIEW_STATES = new Set(['received', 'in_flight', 'dispatched']);
const PREVIEW_STATE_RANK = Object.freeze({ in_flight: 0, dispatched: 1, received: 2 });

export function createInboxMaintenance({
  storage,
  clock,
  retentionMs,
  deadLetterRetentionMs,
  maxRevisionsPerRecord,
  batchByRoot,
  appendMerge,
  buildClaimCandidates,
  compareClaimCandidate,
  mkdirSync = fs.mkdirSync,
  writeFileSync = fs.writeFileSync,
  statSync = fs.statSync,
  unlinkSync = fs.unlinkSync,
}) {
  const {
    inboxDir,
    activeDir,
    terminalDir,
    allDirs,
    ensureDir,
    readdirSafe,
    collectRevisionGroupsFromDirEntries,
    collectRevisionGroups,
    readRevisionCandidate,
    readHighestFromCandidates,
    readRecord,
    promoteTerminalFileToTerminalDir,
    readFileSafe,
    liveRecords,
    allHistoryRecords,
    watermarkPath,
  } = storage;

  /** PURE read: one record's live state. Never writes. */
  function recordFor(messageId) {
    return readRecord(messageId);
  }

  /** PURE read: single-pass snapshot of all live records. Never writes. */
  function snapshot() {
    return liveRecords();
  }

  /** PURE read: a chat's records, newest first. Never writes. */
  function listByChat(chatId) {
    const out = allHistoryRecords().filter((entry) => entry.chat_id === chatId);
    out.sort(
      (a, b) =>
        b.received_at - a.received_at || b.state_version - a.state_version || b.message_id.localeCompare(a.message_id),
    );
    return out;
  }

  function listChatIds() {
    return [
      ...new Set(
        liveRecords()
          .map((entry) => entry.chat_id)
          .filter(Boolean),
      ),
    ];
  }

  function previewRecordOf(entry) {
    const enrichment = ENRICHMENT_STATES.has(entry.enrichment) ? entry.enrichment : 'pending';
    return {
      ...entry,
      append_of: appendMerge ? entry.append_of : null,
      enrichment,
      enrichment_attempts: Number.isInteger(entry.enrichment_attempts) ? entry.enrichment_attempts : 0,
      enrichment_error: entry.enrichment_error ?? null,
      enrichment_lease_expires_at: entry.enrichment_lease_expires_at ?? null,
      claimable: entry.state === 'received' && DISPATCHABLE_ENRICHMENT.has(enrichment) && !isRecalledRecord(entry),
    };
  }

  function comparePreviewRecords(left, right) {
    return (
      (Number(left.received_at) || 0) - (Number(right.received_at) || 0) ||
      String(left.message_id).localeCompare(String(right.message_id))
    );
  }

  /**
   * PURE read-only preview of unacked pending records (`received`,
   * `in_flight`, `dispatched`). Never creates directories, chmods, writes,
   * leases, prunes, or changes any state.
   */
  function peekUnacked({ chatId = undefined, limit = undefined } = {}) {
    const effectiveLimit = limit === undefined ? PEEK_UNACKED_DEFAULT_LIMIT : limit;
    if (!Number.isInteger(effectiveLimit) || effectiveLimit < 1 || effectiveLimit > PEEK_UNACKED_MAX_LIMIT) {
      throw new RangeError(`limit must be an integer between 1 and ${PEEK_UNACKED_MAX_LIMIT}.`);
    }
    const allRecords = liveRecords();
    const pending = [];
    const candidateChats = new Set();
    const recordsByChat = new Map();
    for (const entry of allRecords) {
      if (chatId !== undefined && chatId !== null && entry.chat_id !== chatId) continue;
      const chat = entry.chat_id ?? '';
      let chatRecords = recordsByChat.get(chat);
      if (!chatRecords) {
        chatRecords = [];
        recordsByChat.set(chat, chatRecords);
      }
      chatRecords.push(entry);
      if (!PENDING_PREVIEW_STATES.has(entry.state)) continue;
      if (isRecalledRecord(entry)) continue;
      pending.push(entry);
      if (entry.state !== 'received') continue;
      const enrichment = ENRICHMENT_STATES.has(entry.enrichment) ? entry.enrichment : 'pending';
      if (!DISPATCHABLE_ENRICHMENT.has(enrichment)) continue;
      candidateChats.add(chat);
    }
    const candidateByMessage = new Map();
    for (const chat of candidateChats) {
      for (const candidate of buildClaimCandidates(chat, recordsByChat.get(chat) ?? [])) {
        for (const member of candidate.members) {
          candidateByMessage.set(member.message_id, {
            candidate,
            batchId: candidate.batch_id,
          });
        }
      }
    }
    const groups = new Map();
    const addRecord = (key, init, record) => {
      if (!groups.has(key)) groups.set(key, { ...init, records: [] });
      groups.get(key).records.push(record);
    };
    for (const entry of pending) {
      const record = previewRecordOf(entry);
      if (entry.state === 'received') {
        if (record.claimable) {
          const meta = candidateByMessage.get(entry.message_id);
          if (meta) {
            const key = `${entry.chat_id ?? ''}\u0000b\u0000${meta.batchId}`;
            addRecord(
              key,
              {
                chat_id: entry.chat_id ?? '',
                batch_id: meta.batchId,
                previewOnly: false,
                enrichment: null,
                candidate: meta.candidate,
              },
              record,
            );
          } else if (typeof entry.batch_id === 'string' && entry.batch_id !== '') {
            const key = `${entry.chat_id ?? ''}\u0000b\u0000${entry.batch_id}`;
            addRecord(
              key,
              {
                chat_id: entry.chat_id ?? '',
                batch_id: entry.batch_id,
                previewOnly: false,
                enrichment: null,
              },
              record,
            );
          } else {
            const chat = entry.chat_id ?? '';
            const root = batchByRoot ? trimmedRootId(entry) : '';
            const batchId =
              batchByRoot && root !== ''
                ? deriveTopicBatchId(chat, root, [entry.message_id])
                : deriveBatchId(chat, [entry.message_id]);
            const key = `${chat}\u0000b\u0000${batchId}`;
            addRecord(
              key,
              {
                chat_id: chat,
                batch_id: batchId,
                previewOnly: false,
                enrichment: null,
              },
              record,
            );
          }
        } else {
          const enrichment = record.enrichment;
          const key = `${entry.chat_id ?? ''}\u0000e\u0000${enrichment}`;
          addRecord(
            key,
            {
              chat_id: entry.chat_id ?? '',
              batch_id: null,
              previewOnly: true,
              enrichment,
            },
            record,
          );
        }
      } else {
        const batchId = typeof entry.batch_id === 'string' && entry.batch_id !== '' ? entry.batch_id : null;
        const chat = entry.chat_id ?? '';
        const key = batchId !== null ? `${chat}\u0000b\u0000${batchId}` : `${chat}\u0000m\u0000${entry.message_id}`;
        addRecord(key, { chat_id: chat, batch_id: batchId, previewOnly: false, enrichment: null }, record);
      }
    }
    const finalize = (group) => {
      const records = [...group.records].sort(comparePreviewRecords);
      let state = 'received';
      let bestRank = PREVIEW_STATE_RANK.received;
      for (const record of records) {
        const rank = PREVIEW_STATE_RANK[record.state];
        if (rank !== undefined && rank < bestRank) {
          bestRank = rank;
          state = record.state;
        }
      }
      const claimable = state === 'received' && records.every((record) => record.claimable === true);
      return {
        batch: {
          chat_id: group.chat_id,
          batch_id: group.batch_id,
          append_of: appendMerge ? normalizeAppendOf(records[0]?.append_of) : null,
          state,
          claimable,
          message_ids: records.map((record) => record.message_id),
          message_count: records.length,
          records,
        },
        previewOnly: group.previewOnly === true,
        enrichment: group.enrichment,
        candidate: claimable ? (group.candidate ?? null) : null,
      };
    };
    const finalized = [...groups.values()].map(finalize);
    const main = finalized
      .filter((item) => !item.previewOnly)
      .sort((left, right) => {
        const chatCompare = String(left.batch.chat_id).localeCompare(String(right.batch.chat_id));
        if (chatCompare !== 0) return chatCompare;
        const stateCompare = PREVIEW_STATE_RANK[left.batch.state] - PREVIEW_STATE_RANK[right.batch.state];
        if (stateCompare !== 0) return stateCompare;
        if (left.batch.state === 'received' && right.batch.state === 'received' && left.candidate && right.candidate) {
          const candidateCompare = compareClaimCandidate(left.candidate, right.candidate);
          if (candidateCompare !== 0) return candidateCompare;
        }
        return String(left.batch.batch_id ?? '').localeCompare(String(right.batch.batch_id ?? ''));
      });
    const previewOnly = finalized
      .filter((item) => item.previewOnly)
      .sort(
        (left, right) =>
          String(left.batch.chat_id).localeCompare(String(right.batch.chat_id)) ||
          String(left.enrichment ?? '').localeCompare(String(right.enrichment ?? '')),
      );
    const all = [...main, ...previewOnly].map((item) => item.batch);
    const total_batches = all.length;
    const batches = all.slice(0, effectiveLimit);
    return { batches, total_batches, truncated: total_batches > batches.length };
  }

  /** Read/write the per-chat sweep cursor. Read-only when called bare. */
  function sweepCursor(chatId, { at = undefined, chatType = undefined } = {}) {
    const file = watermarkPath(chatId);
    if (at === undefined) {
      const parsed = readFileSafe(file);
      return parsed?.create_time ?? 0;
    }
    ensureDir();
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const payload = { chat_id: chatId, create_time: at };
    if (chatType !== undefined) payload.chat_type = chatType;
    writeFileSync(file, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // best-effort
    }
    return at;
  }

  /**
   * Retention GC + orphan `.tmp-*` reclamation + bounded per-record revision
   * pruning (keeps the newest `maxRevisionsPerRecord` validated revisions,
   * never the highest). Whole-group pre-validation fails closed.
   */
  function gc({ at = undefined } = {}) {
    const nowMs = at ?? clock();
    const dirEntries = allDirs.map((target) => ({ dir: target, names: readdirSafe(target) }));
    let removed = 0;
    for (const { dir: entryDir, names } of dirEntries) {
      removed += sweepOrphanTemps(entryDir, names, {
        prefixes: [TMP_FILE_PREFIX],
        nowMs,
        maxAgeMs: ORPHAN_TMP_MAX_AGE_MS,
        statSync,
        unlinkSync,
      });
    }
    let prunedRevisions = 0;
    const revisionGroups = collectRevisionGroupsFromDirEntries(dirEntries);

    for (const [hash, candidates] of revisionGroups) {
      let latest = null;
      let latestIndex = -1;
      let highestCorrupt = false;
      for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index];
        const result = readRevisionCandidate(candidate);
        if (result.kind === 'enoent') continue;
        if (result.kind === 'corrupt') {
          highestCorrupt = true;
          break;
        }
        const parsed = result.entry;
        if (
          typeof parsed.message_id !== 'string' ||
          parsed.message_id === '' ||
          sha256Hex(canonicalTuple([parsed.message_id])) !== hash ||
          (parsed.state_version !== undefined && parsed.state_version !== candidate.revision)
        ) {
          highestCorrupt = true;
          break;
        }
        latest = { dir: candidate.dir, name: candidate.name, revision: candidate.revision, hash, entry: parsed };
        latestIndex = index;
        break;
      }
      if (highestCorrupt || !latest) continue;

      const entry = latest.entry;
      const expiredAckOrRecall =
        retentionMs > 0 &&
        ((entry.state === 'acked' && nowMs - (entry.acked_at ?? entry.received_at) >= retentionMs) ||
          (entry.state === 'recalled' && nowMs - (entry.recalled_at ?? entry.received_at) >= retentionMs));
      const expiredDeadLetter =
        deadLetterRetentionMs > 0 &&
        entry.state === 'dead_letter' &&
        nowMs - (entry.dead_letter_at ?? entry.received_at) >= deadLetterRetentionMs;
      if (expiredAckOrRecall || expiredDeadLetter) {
        for (const candidate of candidates) {
          if (unlinkBestEffort(path.join(candidate.dir, candidate.name), unlinkSync)) {
            removed += 1;
          }
        }
        continue;
      }

      if (entry.state_version !== latest.revision) continue;
      if (entry.state === 'in_flight' && Number.isFinite(entry.lease_expires_at) && entry.lease_expires_at > nowMs) {
        continue;
      }
      if (latest.dir === activeDir && isTerminalState(entry.state)) {
        if (promoteTerminalFileToTerminalDir(latest.name)) {
          latest = { ...latest, dir: terminalDir };
        }
      }
      const latestIsTerminalPartition = latest.dir === terminalDir && isTerminalState(entry.state);
      const keepFromRev = latest.revision - maxRevisionsPerRecord + 1;
      const shouldPruneCandidate = (candidate) =>
        candidate.revision < keepFromRev ||
        (latestIsTerminalPartition &&
          (candidate.dir === activeDir || candidate.dir === inboxDir) &&
          candidate.revision <= latest.revision);
      if (!candidates.some((candidate, index) => index !== latestIndex && shouldPruneCandidate(candidate))) {
        continue;
      }

      let groupValid = true;
      const validated = [latest];
      for (let index = latestIndex + 1; index < candidates.length; index += 1) {
        const candidate = candidates[index];
        const result = readRevisionCandidate(candidate);
        if (result.kind === 'enoent') continue;
        if (result.kind === 'corrupt') {
          groupValid = false;
          break;
        }
        const parsed = result.entry;
        if (
          typeof parsed.message_id !== 'string' ||
          parsed.message_id === '' ||
          sha256Hex(canonicalTuple([parsed.message_id])) !== hash ||
          parsed.state_version !== candidate.revision
        ) {
          groupValid = false;
          break;
        }
        validated.push({ dir: candidate.dir, name: candidate.name, revision: candidate.revision, hash, entry: parsed });
      }
      if (!groupValid) continue;

      const pruneCandidates = validated
        .filter((candidate) => shouldPruneCandidate(candidate))
        .sort((left, right) => left.revision - right.revision);
      for (const candidate of pruneCandidates) {
        const match = RECORD_RE.exec(candidate.name);
        if (!match) continue;
        if (
          match[1] !== candidate.hash ||
          Number(match[2]) !== candidate.revision ||
          !shouldPruneCandidate(candidate)
        ) {
          continue;
        }
        try {
          unlinkSync(path.join(candidate.dir, candidate.name));
          prunedRevisions += 1;
          removed += 1;
        } catch (error) {
          if (error?.code === 'ENOENT') continue;
        }
      }
    }
    return { removed, prunedRevisions };
  }

  /** State counts, corruption included. Pure read. */
  function status() {
    const counts = {
      received: 0,
      in_flight: 0,
      dispatched: 0,
      acked: 0,
      recalled: 0,
      dead_letter: 0,
      corrupt: 0,
      total: 0,
    };
    for (const [hash, candidates] of collectRevisionGroups(allDirs)) {
      const scan = readHighestFromCandidates(candidates);
      if (!scan.corrupt && !scan.entry) continue;
      if (
        scan.corrupt ||
        !scan.entry ||
        typeof scan.entry.message_id !== 'string' ||
        scan.entry.message_id === '' ||
        sha256Hex(canonicalTuple([scan.entry.message_id])) !== hash ||
        (scan.entry.state_version !== undefined && scan.entry.state_version !== scan.revision)
      ) {
        counts.corrupt += 1;
        counts.total += 1;
        continue;
      }
      counts.total += 1;
      if (counts[scan.entry.state] !== undefined) counts[scan.entry.state] += 1;
    }
    return counts;
  }

  return {
    recordFor,
    snapshot,
    listByChat,
    peekUnacked,
    listChatIds,
    sweepCursor,
    gc,
    status,
  };
}
