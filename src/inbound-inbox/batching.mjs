/**
 * Batch coalescing, topic-root ranking, `append_of` resolution, and
 * all-or-nothing lease-fenced batch claiming for `src/inbound-inbox/`.
 */

import { randomUUID } from 'node:crypto';
import { normalizeContextHint } from '../context-hint.mjs';
import { isRecalledRecord } from '../internal/inbound-validation.mjs';
import {
  CLAIM_STALE_TERMINAL_MAX_RETRIES,
  PRIOR_BATCH_STATES,
  compareIds,
  deriveBatchId,
  deriveTopicBatchId,
  isDispatchable,
  isTerminalState,
  normalizeAppendOf,
  trimmedRootId,
  withRecordDefaults,
} from './policy.mjs';

export function createInboxBatching({ storage, clock, leaseMs, batchByRoot, appendMerge, coalesceMs }) {
  const { terminalDir, readRecord, selfHealStaleActiveFiles, publish, scrubEnvelope, scanRecords, liveRecords } =
    storage;

  function compareClaimOrder(left, right) {
    return (
      (Number(left.received_at) || 0) - (Number(right.received_at) || 0) ||
      String(left.message_id).localeCompare(String(right.message_id))
    );
  }

  function rollbackClaimedMembers(publishedMembers, leaseId) {
    // Lease-fenced rollback in reverse publish order. A rollback CAS loss
    // leaves that member `in_flight` under the shared lease for
    // reclaimExpiredLease recovery; never overwrite-retry.
    for (let index = publishedMembers.length - 1; index >= 0; index -= 1) {
      const original = publishedMembers[index];
      let current;
      try {
        current = readRecord(original.message_id);
      } catch {
        continue;
      }
      if (current.state !== 'in_flight' || current.lease_id !== leaseId) continue;
      const recalled = isRecalledRecord(current);
      const rollback = {
        ...current,
        state: recalled ? 'recalled' : 'received',
        recalled_after_dispatch: false,
        batch_id: original.batch_id ?? null,
        attempts: original.attempts,
        lease_id: null,
        lease_expires_at: null,
        last_error: original.last_error ?? null,
        append_of: original.append_of ?? null,
        state_version: current.state_version + 1,
      };
      try {
        publish(original.message_id, scrubEnvelope(rollback), rollback.state_version);
      } catch {
        // Leave the member for lease-expiry recovery.
      }
    }
  }

  function recordDeliveryIntent(record) {
    return normalizeContextHint(record?.context_hint).delivery_intent;
  }

  function isSteerRecord(record) {
    return recordDeliveryIntent(record) === 'steer';
  }

  function deriveRederivedBatchId(chatId, members) {
    const roots = new Set(members.map((member) => trimmedRootId(member)));
    const root = roots.size === 1 ? [...roots][0] : '';
    const ids = members.map((member) => member.message_id);
    if (batchByRoot && root !== '') {
      return deriveTopicBatchId(chatId, root, ids);
    }
    return deriveBatchId(chatId, ids);
  }

  function batchIdMatchesMembershipFormula(chatId, members, storedBatchId) {
    const ids = members.map((member) => member.message_id);
    if (storedBatchId === deriveBatchId(chatId, ids)) return true;
    const roots = new Set(members.map((member) => trimmedRootId(member)));
    if (roots.size === 1) {
      const root = [...roots][0];
      if (root !== '' && storedBatchId === deriveTopicBatchId(chatId, root, ids)) {
        return true;
      }
    }
    return false;
  }

  function compareClaimCandidate(left, right) {
    if (left.rank !== right.rank) return left.rank - right.rank;
    if (left.kind === 'existing' && right.kind === 'existing') {
      return compareIds(left.batch_id, right.batch_id);
    }
    if (left.kind === 'fresh' && right.kind === 'fresh') {
      if (batchByRoot) {
        const leftEmpty = left.root === '' ? 1 : 0;
        const rightEmpty = right.root === '' ? 1 : 0;
        if (leftEmpty !== rightEmpty) return leftEmpty - rightEmpty;
        const rootCompare = compareIds(left.root, right.root);
        if (rootCompare !== 0) return rootCompare;
      }
      return compareIds(left.members[0]?.message_id ?? '', right.members[0]?.message_id ?? '');
    }
    return left.kind === 'existing' ? -1 : 1;
  }

  function isDeferredByCoalesce(members, nowMs, bypassCoalesce) {
    if (bypassCoalesce === true || !(coalesceMs > 0)) return false;
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return false;
    if (!Array.isArray(members) || members.length === 0) return false;
    const oldestReceivedAt = Number(members[0]?.received_at) || 0;
    return nowMs - oldestReceivedAt < coalesceMs;
  }

  /**
   * Build the deterministic claimable candidates for one chat (ADR-V11-008):
   * rank 0 existing batch_id group with a steer member, rank 1 fresh steer
   * group, rank 2 existing queue-only group, rank 3 fresh queue-only group.
   */
  function buildClaimCandidates(chatId, allRecords, { nowMs = undefined, bypassCoalesce = false } = {}) {
    const dispatchable = allRecords.filter((entry) => entry.chat_id === chatId && isDispatchable(entry));
    const existing = new Map();
    const fresh = [];
    for (const entry of dispatchable) {
      const storedBatchId = typeof entry.batch_id === 'string' && entry.batch_id !== '' ? entry.batch_id : null;
      if (storedBatchId !== null) {
        if (!existing.has(storedBatchId)) existing.set(storedBatchId, []);
        existing.get(storedBatchId).push(entry);
      } else {
        fresh.push(entry);
      }
    }
    const candidates = [];
    for (const [storedBatchId, groupMembers] of existing) {
      const members = [...groupMembers].sort(compareClaimOrder);
      const derivedBatchId = deriveRederivedBatchId(chatId, members);
      const rederived = !batchIdMatchesMembershipFormula(chatId, members, storedBatchId);
      const batchId = rederived ? derivedBatchId : storedBatchId;
      const steer = members.some(isSteerRecord);
      candidates.push({
        kind: 'existing',
        rank: steer ? 0 : 2,
        key: batchId,
        batch_id: batchId,
        stored_batch_id: storedBatchId,
        root: '',
        rederived,
        steer,
        members,
      });
    }
    if (fresh.length > 0) {
      if (batchByRoot) {
        const byRoot = new Map();
        for (const entry of fresh) {
          const root = trimmedRootId(entry);
          if (!byRoot.has(root)) byRoot.set(root, []);
          byRoot.get(root).push(entry);
        }
        for (const [root, groupMembers] of byRoot) {
          const members = [...groupMembers].sort(compareClaimOrder);
          const steer = members.some(isSteerRecord);
          if (!steer && isDeferredByCoalesce(members, nowMs, bypassCoalesce)) continue;
          const ids = members.map((member) => member.message_id);
          const batchId = root !== '' ? deriveTopicBatchId(chatId, root, ids) : deriveBatchId(chatId, ids);
          candidates.push({
            kind: 'fresh',
            rank: steer ? 1 : 3,
            key: root,
            batch_id: batchId,
            stored_batch_id: null,
            root,
            rederived: false,
            steer,
            members,
          });
        }
      } else {
        const members = [...fresh].sort(compareClaimOrder);
        const steer = members.some(isSteerRecord);
        if (steer || !isDeferredByCoalesce(members, nowMs, bypassCoalesce)) {
          const batchId = deriveBatchId(
            chatId,
            members.map((member) => member.message_id),
          );
          candidates.push({
            kind: 'fresh',
            rank: steer ? 1 : 3,
            key: chatId,
            batch_id: batchId,
            stored_batch_id: null,
            root: '',
            rederived: false,
            steer,
            members,
          });
        }
      }
    }
    candidates.sort(compareClaimCandidate);
    return candidates;
  }

  /**
   * Shared candidate listing for claim/preview/consumers. `steerOnly: true`
   * restricts to steer-containing candidates (ranks 0/1) for Early Flush.
   */
  function listClaimCandidates(chatId, { steerOnly = false, at = undefined } = {}) {
    let candidates = buildClaimCandidates(chatId, liveRecords(), { nowMs: at });
    if (steerOnly === true) {
      candidates = candidates.filter((candidate) => candidate.rank <= 1);
    }
    return candidates.map((candidate) => ({
      rank: candidate.rank,
      kind: candidate.kind,
      key: candidate.key,
      members: candidate.members,
    }));
  }

  /**
   * Compute the `append_of` relation for a fresh/split batch: only when
   * `appendMerge` is enabled, every member shares the same non-empty trimmed
   * `root_id` in one chat, and there is a prior non-recalled batch
   * (`in_flight`/`dispatched`/`acked`) in the same chat/root.
   */
  function resolveAppendOf({
    chatId = undefined,
    records = undefined,
    excludeMessageIds = undefined,
    at: _at = undefined,
    allRecords = undefined,
  } = {}) {
    if (!appendMerge) return null;
    if (!Array.isArray(records) || records.length === 0) return null;
    if (typeof chatId !== 'string' || chatId === '') return null;
    const root = trimmedRootId(records[0]);
    if (root === '') return null;
    for (const record of records) {
      if (!record || typeof record !== 'object') return null;
      if (isRecalledRecord(record)) return null;
      if (record.chat_id !== chatId) return null;
      if (trimmedRootId(record) !== root) return null;
    }
    const exclude = new Set();
    if (Array.isArray(excludeMessageIds)) {
      for (const id of excludeMessageIds) exclude.add(id);
    } else if (excludeMessageIds instanceof Set) {
      for (const id of excludeMessageIds) exclude.add(id);
    }
    for (const record of records) exclude.add(record.message_id);

    const activeSource = Array.isArray(allRecords) ? allRecords : liveRecords();
    const terminalSource = scanRecords([terminalDir]);
    const mergedById = new Map();
    for (const entry of activeSource) {
      if (!entry || typeof entry.message_id !== 'string' || entry.message_id === '') continue;
      mergedById.set(entry.message_id, entry);
    }
    for (const entry of terminalSource) {
      if (!entry || typeof entry.message_id !== 'string' || entry.message_id === '') continue;
      const existing = mergedById.get(entry.message_id);
      if (!existing || (Number(entry.state_version) || 0) >= (Number(existing.state_version) || 0)) {
        mergedById.set(entry.message_id, entry);
      }
    }
    const groups = new Map();
    for (const entry of mergedById.values()) {
      if (entry.chat_id !== chatId) continue;
      if (exclude.has(entry.message_id)) continue;
      if (!PRIOR_BATCH_STATES.has(entry.state)) continue;
      if (isRecalledRecord(entry)) continue;
      if (typeof entry.batch_id !== 'string' || entry.batch_id === '') continue;
      if (trimmedRootId(entry) !== root) continue;
      const stamp = Math.max(
        typeof entry.dispatched_at === 'number' && Number.isFinite(entry.dispatched_at) ? entry.dispatched_at : 0,
        typeof entry.acked_at === 'number' && Number.isFinite(entry.acked_at) ? entry.acked_at : 0,
        typeof entry.received_at === 'number' && Number.isFinite(entry.received_at) ? entry.received_at : 0,
      );
      let group = groups.get(entry.batch_id);
      if (!group) {
        group = { batch_id: entry.batch_id, message_ids: new Set(), sortKey: stamp };
        groups.set(entry.batch_id, group);
      }
      group.message_ids.add(entry.message_id);
      if (stamp > group.sortKey) group.sortKey = stamp;
    }
    if (groups.size === 0) return null;
    const chosen = [...groups.values()].sort(
      (left, right) => right.sortKey - left.sortKey || compareIds(left.batch_id, right.batch_id),
    )[0];
    return {
      batch_id: chosen.batch_id,
      message_ids: [...chosen.message_ids].sort(compareIds),
      root_id: root,
    };
  }

  function storedAppendOfForGroup(members) {
    if (members.length === 0) return null;
    const first = normalizeAppendOf(members[0].append_of);
    if (!first) return null;
    const key = JSON.stringify(first);
    for (const member of members) {
      const value = normalizeAppendOf(member.append_of);
      if (!value || JSON.stringify(value) !== key) return null;
    }
    return first;
  }

  /**
   * Claim a chat's next dispatchable candidate (P1-1 group lock) with
   * all-or-nothing per-group CAS and lease-fenced rollback on contention.
   */
  function claimBatch(chatId, options = {}) {
    const { at, steerOnly = false, records, bypassCoalesce = false } = options ?? {};
    const nowMs = at ?? clock();
    let pool = Array.isArray(records) ? [...records] : liveRecords();
    const excludedIds = new Set();

    for (let attempt = 0; attempt <= CLAIM_STALE_TERMINAL_MAX_RETRIES; attempt += 1) {
      const currentPool = excludedIds.size > 0 ? pool.filter((entry) => !excludedIds.has(entry.message_id)) : pool;
      const candidates = buildClaimCandidates(chatId, currentPool, {
        nowMs,
        bypassCoalesce: bypassCoalesce === true,
      });
      const eligible = steerOnly === true ? candidates.filter((candidate) => candidate.rank <= 1) : candidates;
      if (eligible.length === 0) return [];
      const selected = eligible[0];
      const orderedMembers = selected.members;
      const batchId = selected.batch_id;
      const appendOf = !appendMerge
        ? null
        : selected.kind === 'existing' && !selected.rederived
          ? storedAppendOfForGroup(orderedMembers)
          : resolveAppendOf({
              chatId,
              records: orderedMembers,
              excludeMessageIds: orderedMembers.map((member) => member.message_id),
              at: nowMs,
              allRecords: currentPool,
            });
      const leaseId = randomUUID();
      const leaseExpiresAt = nowMs + leaseMs;
      const claimed = [];
      const publishedOriginals = [];
      let terminalConflictMember = null;
      let terminalConflict = null;
      for (const member of orderedMembers) {
        const next = {
          ...member,
          state: 'in_flight',
          attempts: member.attempts + 1,
          batch_id: batchId,
          lease_id: leaseId,
          lease_expires_at: leaseExpiresAt,
          last_error: null,
          append_of: appendOf,
          state_version: member.state_version + 1,
        };
        let published;
        try {
          published = publish(member.message_id, scrubEnvelope(next), next.state_version);
        } catch (error) {
          rollbackClaimedMembers(publishedOriginals, leaseId);
          throw error;
        }
        if (!published.ok) {
          rollbackClaimedMembers(publishedOriginals, leaseId);
          if (published.entry && isTerminalState(published.entry.state)) {
            terminalConflictMember = member;
            terminalConflict = published;
            break;
          }
          return [];
        }
        publishedOriginals.push(member);
        claimed.push(
          withRecordDefaults({
            ...(published.entry ?? next),
            state_version: published.revision,
          }),
        );
      }
      if (!terminalConflictMember) {
        return claimed;
      }
      selfHealStaleActiveFiles(terminalConflict);
      excludedIds.add(terminalConflictMember.message_id);
      if (publishedOriginals.length > 0) {
        const refreshedById = new Map();
        for (const original of publishedOriginals) {
          try {
            const latest = readRecord(original.message_id);
            if (isTerminalState(latest.state)) {
              excludedIds.add(original.message_id);
            } else {
              refreshedById.set(original.message_id, latest);
            }
          } catch {
            excludedIds.add(original.message_id);
          }
        }
        pool = pool.map((entry) => refreshedById.get(entry.message_id) ?? entry);
      }
    }
    return [];
  }

  return {
    compareClaimCandidate,
    buildClaimCandidates,
    listClaimCandidates,
    resolveAppendOf,
    storedAppendOfForGroup,
    claimBatch,
  };
}
