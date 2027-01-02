/**
 * Composition root assembling `HitlRequestStore` from the focused modules
 * under `src/hitl-store/`.
 */

import path from 'node:path';
import { createHitlGenerations } from './generations.mjs';
import { createHitlLeases } from './leases.mjs';
import { createHitlMaintenance } from './maintenance.mjs';
import {
  DEFAULT_MAX_KNOWN_COMPACTED_HASHES,
  DEFAULT_PROCESSING_LEASE_MS,
  HitlStoreError,
  isExpiredRecord,
  isStaleProcessingRecord,
  validateLeaseMs,
  validateMaxKnownCompactedHashes,
} from './policy.mjs';
import { createHitlReceipts } from './receipts.mjs';
import { createHitlAsyncStorage } from './storage-async.mjs';
import { createHitlStorage } from './storage.mjs';
import { createHitlSupersession } from './supersession.mjs';

export class HitlRequestStore {
  #ctx;
  #storage;
  #asyncStorage;
  #maintenance;
  #supersession;
  #leases;
  #recoverStale;
  #receipts;

  /**
   * @param {object} [options]
   * @param {string|null} [options.filePath] null keeps an in-memory store
   * @param {() => (Date|string|number)} [options.now]
   * @param {number} [options.processingLeaseMs]
   * @param {(text: string) => string} [options.scrubber]
   * @param {number} [options.maxKnownCompactedHashes]
   */
  constructor({
    filePath = null,
    now = () => new Date(),
    processingLeaseMs = DEFAULT_PROCESSING_LEASE_MS,
    scrubber = null,
    maxKnownCompactedHashes = DEFAULT_MAX_KNOWN_COMPACTED_HASHES,
  } = {}) {
    const resolvedFilePath = filePath ? path.resolve(filePath) : null;
    const storeDirPath = resolvedFilePath
      ? path.join(path.dirname(resolvedFilePath), `${path.basename(resolvedFilePath)}.d`)
      : null;
    const validLeaseMs = validateLeaseMs(processingLeaseMs);
    const validMaxCompacted = validateMaxKnownCompactedHashes(maxKnownCompactedHashes);
    if (scrubber !== null && typeof scrubber !== 'function') {
      throw new HitlStoreError('scrubber must be a function.');
    }

    this.#ctx = {
      filePath: resolvedFilePath,
      storeDirPath,
      now,
      processingLeaseMs: validLeaseMs,
      scrubber,
      memory: new Map(),
      memoryByMessageId: new Map(),
      memoryGeneration: new Map(),
      memoryAllocations: new Map(),
      knownCompactedHashes: new Set(),
      maxKnownCompactedHashes: validMaxCompacted,
      legacyAbsent: false,
    };

    this.#storage = createHitlStorage(this.#ctx);
    this.#asyncStorage = createHitlAsyncStorage(this.#ctx, this.#storage);
    const generations = createHitlGenerations(this.#ctx, this.#storage, this.#asyncStorage);
    this.#storage.setAfterWrite(generations.afterWrite);
    this.#maintenance = createHitlMaintenance(this.#ctx, this.#storage, generations, this.#asyncStorage);
    this.#supersession = createHitlSupersession(this.#ctx, this.#storage, generations, this.#maintenance);
    const { reclaimStaleProcessing: recoverStale, ...leaseOps } = createHitlLeases(
      this.#ctx,
      this.#storage,
      generations,
      this.#maintenance,
    );
    this.#leases = leaseOps;
    this.#recoverStale = recoverStale;
    this.#receipts = createHitlReceipts(this.#ctx, this.#storage, this.#maintenance);

    if (this.#ctx.filePath) {
      // Constructor is read-only, but a corrupt legacy store still fails closed.
      this.#ctx.legacyAbsent = this.#storage.readLegacyFile() === null;
    }
  }

  get filePath() {
    return this.#ctx.filePath;
  }

  get processingLeaseMs() {
    return this.#ctx.processingLeaseMs;
  }

  get knownCompactedHashCount() {
    return this.#ctx.knownCompactedHashes.size;
  }

  get maxKnownCompactedHashes() {
    return this.#ctx.maxKnownCompactedHashes;
  }

  get(requestId) {
    return this.#storage.get(requestId);
  }

  /**
   * Look up the lexically smallest active `request_id` associated with
   * `messageId` using the sharded `messages/` secondary index (pure read,
   * zero disk writes).
   *
   * @param {string} messageId
   * @returns {string|null}
   */
  findRequestIdByMessageId(messageId) {
    return this.#storage.findRequestIdByMessageId(messageId);
  }

  /**
   * Pure-read revision inspection that distinguishes `compacted` tombstones
   * from untracked `not_found` requests and exposes the monotonic envelope
   * revision without performing any disk writes.
   *
   * @param {string} requestId
   * @returns {{ found: boolean, compacted: boolean, revision: number, record: any }}
   */
  getRevisionState(requestId) {
    return this.#storage.getRevisionState(requestId);
  }

  async getAsync(requestId) {
    return this.#asyncStorage.getAsync(requestId);
  }

  list() {
    return this.#storage.list();
  }

  async listAsync() {
    return this.#asyncStorage.listAsync();
  }

  getStatus(requestId) {
    return this.#storage.getStatus(requestId);
  }

  async getStatusAsync(requestId) {
    return this.#asyncStorage.getStatusAsync(requestId);
  }

  /**
   * @param {object|null} record
   * @param {Date|string|number} [now]
   */
  isExpired(record, now = this.#ctx.now()) {
    return isExpiredRecord(record, now);
  }

  isProcessingStale(record, now = this.#ctx.now(), leaseMs = undefined) {
    return isStaleProcessingRecord(record, now, this.#ctx.processingLeaseMs, leaseMs);
  }

  /** @param {{ now?: Date|string|number }} [options] */
  maintain(options = {}) {
    return this.#maintenance.maintain(options);
  }

  /** @param {{ now?: Date|string|number }} [options] */
  async maintainAsync(options = {}) {
    return this.#maintenance.maintainAsync(options);
  }

  /** @param {{ now?: Date|string|number }} [options] */
  compact(options = {}) {
    return this.#maintenance.compact(options);
  }

  migrate() {
    return this.#maintenance.migrate();
  }

  register(request, meta = {}, options = {}) {
    return this.#supersession.register(request, meta, options);
  }

  /**
   * @param {object} request normalized DecisionRequest
   * @param {{message_id?: string, chat_id?: string, created_at?: string}} [meta]
   * @param {{now?: Date|string|number, reason?: string}} [options]
   * @returns {{ok: boolean, created: boolean, record: object|null, superseded: object[]}}
   */
  registerAndSupersede(request, meta = {}, options = {}) {
    return this.#supersession.registerAndSupersede(request, meta, options);
  }

  resolve(requestId, resolution, now = this.#ctx.now()) {
    return this.#leases.resolve(requestId, resolution, now);
  }

  reclaimStaleProcessing(now = this.#ctx.now(), options = {}) {
    return this.#recoverStale(now, options);
  }

  invalidate(requestId, options = {}) {
    return this.#leases.invalidate(requestId, options);
  }

  cancel(requestId, options = {}) {
    return this.#leases.cancel(requestId, options);
  }

  invalidateSuperseded(subjectId, currentRevision, options = {}) {
    return this.#leases.invalidateSuperseded(subjectId, currentRevision, options);
  }

  beginProcessing(requestId, processing = {}, now = this.#ctx.now()) {
    return this.#leases.beginProcessing(requestId, processing, now);
  }

  /**
   * @param {string} requestId
   * @param {any} resolution
   * @param {Record<string, any> | string} [options]
   */
  commitResolved(requestId, resolution, options = {}) {
    return this.#leases.commitResolved(requestId, resolution, options);
  }

  /**
   * @param {string} requestId
   * @param {any} resolution
   * @param {Record<string, any>} [options]
   */
  reconcileDelivered(requestId, resolution, options = {}) {
    return this.#leases.reconcileDelivered(requestId, resolution, options);
  }

  /**
   * @param {string} requestId
   * @param {Record<string, any> | string} [options]
   * @param {Record<string, any> | string} [extra]
   */
  rollbackPending(requestId, options = {}, extra = {}) {
    return this.#leases.rollbackPending(requestId, options, extra);
  }

  markExpired(requestId, reason = 'expired', now = this.#ctx.now()) {
    return this.#leases.markExpired(requestId, reason, now);
  }

  /**
   * @param {string} requestId
   * @param {Record<string, any>} [execution]
   */
  recordExecution(requestId, execution = {}) {
    return this.#receipts.recordExecution(requestId, execution);
  }

  /**
   * @param {string} requestId
   * @param {any} [execution]
   * @param {Record<string, any>} [options]
   */
  markApplied(requestId, execution = {}, options = {}) {
    return this.#receipts.markApplied(requestId, execution, options);
  }

  /**
   * @param {string} requestId
   * @param {any} [execution]
   * @param {Record<string, any>} [options]
   */
  markFailed(requestId, execution = {}, options = {}) {
    return this.#receipts.markFailed(requestId, execution, options);
  }

  /**
   * @param {string} requestId
   * @param {Record<string, any>} [patch]
   */
  recordExecutionPatch(requestId, patch = {}) {
    return this.#receipts.recordExecutionPatch(requestId, patch);
  }
}
