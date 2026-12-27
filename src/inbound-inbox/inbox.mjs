/**
 * Composition root assembling `createInboundInbox` from the focused modules
 * under `src/inbound-inbox/`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createInboxBatching } from './batching.mjs';
import { createInboxEnrichment } from './enrichment.mjs';
import { createInboxLifecycle } from './lifecycle.mjs';
import { createInboxMaintenance } from './maintenance.mjs';
import {
  DEFAULT_ACK_TIMEOUT_MS,
  DEFAULT_COALESCE_MS,
  DEFAULT_LEASE_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_REVISIONS_PER_RECORD,
  DEFAULT_RETENTION_MS,
  deriveBatchId,
  deriveBatchKey,
  validateInboxOptions,
} from './policy.mjs';
import { createInboxStorage } from './storage.mjs';

/**
 * @param {Record<string, any>} [options]
 */
export function createInboundInbox({
  dir = undefined,
  // The clock is injected everywhere (zero wall-clock reads in this module);
  // 0 is a loud sentinel default, never a hidden wall-clock read.
  now = () => 0,
  scrubber = undefined,
  maxRetries = DEFAULT_MAX_RETRIES,
  ackTimeoutMs = DEFAULT_ACK_TIMEOUT_MS,
  coalesceMs = DEFAULT_COALESCE_MS,
  retentionMs = DEFAULT_RETENTION_MS,
  deadLetterRetentionMs = retentionMs * 7,
  maxRevisionsPerRecord = DEFAULT_MAX_REVISIONS_PER_RECORD,
  batchByRoot = false,
  appendMerge = true,
  ensureDir: ensureDirOnCreate = true,
  readFileSync = fs.readFileSync,
  writeFileSync = fs.writeFileSync,
  mkdirSync = fs.mkdirSync,
  readdirSync = fs.readdirSync,
  unlinkSync = fs.unlinkSync,
  statSync = fs.statSync,
  linkSync = fs.linkSync,
} = {}) {
  validateInboxOptions({
    scrubber,
    batchByRoot,
    appendMerge,
    maxRetries,
    maxRevisionsPerRecord,
    ackTimeoutMs,
    coalesceMs,
    retentionMs,
    deadLetterRetentionMs,
  });

  const inboxDir = path.resolve(String(dir));
  const clock = typeof now === 'function' ? now : () => now;
  const leaseMs = typeof ackTimeoutMs === 'number' && ackTimeoutMs > 0 ? ackTimeoutMs : DEFAULT_LEASE_MS;

  const storage = createInboxStorage({
    inboxDir,
    scrubber,
    ensureDirOnCreate,
    readFileSync,
    writeFileSync,
    mkdirSync,
    readdirSync,
    unlinkSync,
    linkSync,
  });

  const batching = createInboxBatching({
    storage,
    clock,
    leaseMs,
    batchByRoot,
    appendMerge,
    coalesceMs,
  });

  const lifecycle = createInboxLifecycle({
    storage,
    clock,
    maxRetries,
    batchByRoot,
    appendMerge,
    storedAppendOfForGroup: batching.storedAppendOfForGroup,
  });

  const enrichment = createInboxEnrichment({
    storage,
    clock,
    leaseMs,
  });

  const maintenance = createInboxMaintenance({
    storage,
    clock,
    retentionMs,
    deadLetterRetentionMs,
    maxRevisionsPerRecord,
    batchByRoot,
    appendMerge,
    buildClaimCandidates: batching.buildClaimCandidates,
    compareClaimCandidate: batching.compareClaimCandidate,
    mkdirSync,
    writeFileSync,
    statSync,
    unlinkSync,
  });

  return {
    enqueue: lifecycle.enqueue,
    claimBatch: batching.claimBatch,
    markDispatched: lifecycle.markDispatched,
    releaseClaim: lifecycle.releaseClaim,
    reclaimExpiredLease: lifecycle.reclaimExpiredLease,
    requeueUnacked: lifecycle.requeueUnacked,
    ack: lifecycle.ack,
    ackClaimed: lifecycle.ackClaimed,
    markRecalled: lifecycle.markRecalled,
    assertDispatchable: lifecycle.assertDispatchable,
    listClaimCandidates: batching.listClaimCandidates,
    resolveAppendOf: batching.resolveAppendOf,
    markDeadLetter: lifecycle.markDeadLetter,
    claimEnrichment: enrichment.claimEnrichment,
    completeEnrichment: enrichment.completeEnrichment,
    failEnrichment: enrichment.failEnrichment,
    reclaimExpiredEnrichment: enrichment.reclaimExpiredEnrichment,
    snapshot: maintenance.snapshot,
    recordFor: maintenance.recordFor,
    listByChat: maintenance.listByChat,
    peekUnacked: maintenance.peekUnacked,
    listChatIds: maintenance.listChatIds,
    sweepCursor: maintenance.sweepCursor,
    gc: maintenance.gc,
    status: maintenance.status,
    /** Raw derived batch_id of an exact membership (`sha256` hex). */
    batchIdFor(chatId, messageIds) {
      return deriveBatchId(chatId, messageIds);
    },
    /** Stable Idempotency-Key of an exact membership (`inbound:<batch_id>`). */
    batchKeyFor(chatId, messageIds) {
      return deriveBatchKey(chatId, messageIds);
    },
    get dir() {
      return inboxDir;
    },
  };
}
