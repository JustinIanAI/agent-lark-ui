/**
 * Bounded TTL + LRU cache used to suppress Feishu event redeliveries.
 *
 * Keys are inserted with an absolute expiry. Because every entry uses the
 * same TTL and insertion order is preserved by Map, pruning from the front is
 * enough to drop expired entries in O(expired) time.
 */
export class DedupeCache {
  #ttlMs;
  #maxEntries;
  #now;
  #entries = new Map();

  /**
   * @param {object} [options]
   * @param {number} [options.ttlMs] how long a key is remembered
   * @param {number} [options.maxEntries] hard capacity bound
   * @param {() => number} [options.now] injectable clock (ms)
   */
  constructor({ ttlMs = 10 * 60 * 1000, maxEntries = 2000, now = Date.now } = {}) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError('ttlMs must be a positive number.');
    }
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('maxEntries must be a positive integer.');
    }
    this.#ttlMs = ttlMs;
    this.#maxEntries = maxEntries;
    this.#now = now;
  }

  get size() {
    this.#prune(this.#now());
    return this.#entries.size;
  }

  #prune(now) {
    for (const [key, expiresAt] of this.#entries) {
      if (expiresAt > now) break;
      this.#entries.delete(key);
    }
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      this.#entries.delete(oldest);
    }
  }

  has(key) {
    if (typeof key !== 'string' || key === '') return false;
    const expiresAt = this.#entries.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.#now()) {
      this.#entries.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Read-only check for whether any non-empty key is currently remembered.
   * Prunes expired entries without inserting or refreshing keys.
   *
   * @param {Array<string|undefined|null>} keys
   * @returns {boolean}
   */
  hasAny(keys) {
    const now = this.#now();
    this.#prune(now);
    if (!Array.isArray(keys)) return false;

    for (const key of keys) {
      if (typeof key !== 'string' || key.length === 0) continue;
      const expiresAt = this.#entries.get(key);
      if (expiresAt !== undefined && expiresAt > now) return true;
      if (expiresAt !== undefined) this.#entries.delete(key);
    }
    return false;
  }

  /**
   * Remember a key. Returns false when it was already present.
   */
  add(key) {
    if (this.has(key)) return false;
    this.#entries.set(key, this.#now() + this.#ttlMs);
    this.#prune(this.#now());
    return true;
  }

  /**
   * Atomically check and remember several keys (e.g. event_id + message_id).
   * Returns false when ANY key was already seen; nothing is added in that case.
   *
   * @param {Array<string|undefined|null>} keys
   * @returns {boolean} true when all keys were new and have been recorded
   */
  checkAndAddMany(keys) {
    const now = this.#now();
    this.#prune(now);

    const present = keys.filter((key) => typeof key === 'string' && key.length > 0);
    for (const key of present) {
      const expiresAt = this.#entries.get(key);
      if (expiresAt !== undefined && expiresAt > now) return false;
      if (expiresAt !== undefined) this.#entries.delete(key);
    }

    for (const key of present) {
      this.#entries.set(key, now + this.#ttlMs);
    }
    this.#prune(now);
    return true;
  }

  /**
   * Remove a remembered key so a legitimate later redelivery is accepted.
   * Returns true when a key was actually removed.
   */
  remove(key) {
    if (typeof key !== 'string' || key === '') return false;
    return this.#entries.delete(key);
  }

  /**
   * Remove several keys (e.g. event_id + message_id after a failed forward).
   * Returns the number of removed keys.
   */
  deleteMany(keys) {
    if (!Array.isArray(keys)) return 0;
    let removed = 0;
    for (const key of keys) {
      if (this.remove(key)) removed += 1;
    }
    return removed;
  }

  clear() {
    this.#entries.clear();
  }
}
