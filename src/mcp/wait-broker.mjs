/**
 * Pure-read, coalesced `fs.watch` wait broker and shared `HitlRequestStore`
 * cache for `wait_for_decision`.
 *
 * Guarantees:
 * - Zero disk writes: never creates `<store>.d/` or shard directories.
 * - One cached `HitlRequestStore` per canonical `storePath`.
 * - Concurrent waiters on the same `(storePath, requestId)` share one
 *   subscription, one single-flight `getStatusAsync` read, and ref-counted
 *   directory watchers on existing `active/<shard>`, `tombstones/<shard>`,
 *   and `<store>.d/` directories.
 * - Silent degradation to bounded async polling on `ENOENT`, `EMFILE`, or
 *   watcher error events, with immediate cleanup on release/abort.
 */

import fs from 'node:fs';
import path from 'node:path';

import { HitlRequestStore } from '../hitl-store.mjs';
import { sha256Hex } from '../internal/utils.mjs';

const REVISION_PREFIX_LENGTH = 68; // 'r-' (2) + 64 hex chars + '.r' (2)

export const DEFAULT_MAX_RETAINED_STORES = 64;

function resolveMaxRetainedStores(value) {
  if (Number.isInteger(value) && value > 0) {
    return value;
  }
  return DEFAULT_MAX_RETAINED_STORES;
}

function storeDirFor(filePath) {
  return path.join(path.dirname(filePath), `${path.basename(filePath)}.d`);
}

function watchDirsFor(filePath, hash) {
  const dir = storeDirFor(filePath);
  const shard = hash.slice(0, 2);
  return [path.join(dir, 'active', shard), path.join(dir, 'tombstones', shard), dir];
}

function normalizeFilename(filename) {
  if (typeof filename === 'string' && filename !== '') return filename;
  if (Buffer.isBuffer(filename) && filename.length > 0) return filename.toString('utf8');
  return null;
}

/**
 * Create a wait broker that shares `HitlRequestStore` instances per canonical
 * `storePath` and coalesces concurrent `wait_for_decision` waiters behind
 * ref-counted `fs.watch` listeners and single-flight async status reads.
 *
 * @param {object} [options]
 * @param {boolean} [options.retainStores] Keep constructed stores cached when idle
 * @param {number} [options.maxRetainedStores] Maximum cached stores to retain (LRU eviction of idle entries)
 * @param {typeof fs.watch} [options.watch] Injectable `fs.watch` for testing
 * @param {(filePath: string) => HitlRequestStore} [options.storeFactory]
 */
export function createWaitBroker({
  retainStores = false,
  maxRetainedStores = DEFAULT_MAX_RETAINED_STORES,
  watch = fs.watch,
  storeFactory = (filePath) => new HitlRequestStore({ filePath }),
} = {}) {
  const storeCacheCap = resolveMaxRetainedStores(maxRetainedStores);
  /** @type {Map<string, { store: HitlRequestStore, refCount: number }>} */
  const stores = new Map();
  /** @type {Map<string, any>} */
  const subscriptions = new Map();
  /** @type {Map<string, { watcher: any, subscriptions: Set<any>, byPrefix: Map<string, Set<any>> }>} */
  const dirWatchers = new Map();

  const wakeSubscription = (sub) => {
    sub.eventSeq += 1;
    if (sub.waiters.size === 0) return;
    for (const waiter of [...sub.waiters]) {
      if (typeof waiter.wake === 'function') {
        waiter.wake();
      }
    }
  };

  const detachSubFromDir = (sub, dirPath) => {
    if (!sub.attachedDirs.delete(dirPath)) return;
    const entry = dirWatchers.get(dirPath);
    if (!entry) return;
    entry.subscriptions.delete(sub);
    const prefixSet = entry.byPrefix.get(sub.prefix);
    if (prefixSet) {
      prefixSet.delete(sub);
      if (prefixSet.size === 0) entry.byPrefix.delete(sub.prefix);
    }
    if (entry.subscriptions.size === 0) {
      dirWatchers.delete(dirPath);
      try {
        entry.watcher.close();
      } catch {
        // ignore close failure
      }
    }
  };

  const closeDirWatcher = (dirPath, { wakeWaiters = false } = {}) => {
    const entry = dirWatchers.get(dirPath);
    if (!entry) return;
    dirWatchers.delete(dirPath);
    const affected = [...entry.subscriptions];
    for (const sub of affected) {
      sub.attachedDirs.delete(dirPath);
    }
    entry.subscriptions.clear();
    entry.byPrefix.clear();
    try {
      entry.watcher.close();
    } catch {
      // ignore close failure
    }
    if (wakeWaiters) {
      for (const sub of affected) {
        wakeSubscription(sub);
      }
    }
  };

  const onDirEvent = (dirPath, _eventType, rawFilename) => {
    const entry = dirWatchers.get(dirPath);
    if (!entry || entry.subscriptions.size === 0) return;
    const name = normalizeFilename(rawFilename);
    if (name === null) {
      // Some platforms emit null filenames; conservatively wake all subscribers on this dir.
      for (const sub of [...entry.subscriptions]) {
        wakeSubscription(sub);
      }
      return;
    }
    if (name.startsWith('.tmp-')) return;
    if (name.startsWith('r-') && name.length >= REVISION_PREFIX_LENGTH) {
      const prefix = name.slice(0, REVISION_PREFIX_LENGTH);
      const matched = entry.byPrefix.get(prefix);
      if (matched) {
        for (const sub of [...matched]) {
          wakeSubscription(sub);
        }
      }
    }
  };

  const attachSubToDir = (sub, dirPath) => {
    if (sub.attachedDirs.has(dirPath)) return true;
    let entry = dirWatchers.get(dirPath);
    if (!entry) {
      let watcher;
      try {
        watcher = watch(dirPath, { persistent: false }, (eventType, filename) => {
          onDirEvent(dirPath, eventType, filename);
        });
      } catch {
        // ENOENT / EMFILE / ENFILE / EACCES / ENOSPC: degrade cleanly to fallback polling.
        return false;
      }
      if (!watcher || typeof watcher.close !== 'function') {
        return false;
      }
      if (typeof watcher.on === 'function') {
        watcher.on('error', () => {
          closeDirWatcher(dirPath, { wakeWaiters: true });
        });
      }
      entry = {
        watcher,
        subscriptions: new Set(),
        byPrefix: new Map(),
      };
      dirWatchers.set(dirPath, entry);
    }
    entry.subscriptions.add(sub);
    let prefixSet = entry.byPrefix.get(sub.prefix);
    if (!prefixSet) {
      prefixSet = new Set();
      entry.byPrefix.set(sub.prefix, prefixSet);
    }
    prefixSet.add(sub);
    sub.attachedDirs.add(dirPath);
    return true;
  };

  const ensureWatchers = (sub) => {
    for (const dirPath of sub.watchDirsList) {
      attachSubToDir(sub, dirPath);
    }
  };

  const evictIdleStores = () => {
    if (stores.size <= storeCacheCap) return;
    for (const [key, entry] of stores) {
      if (stores.size <= storeCacheCap) break;
      if (entry.refCount === 0) {
        stores.delete(key);
      }
    }
  };

  const getOrCreateStoreEntry = (storePath) => {
    const canonicalPath = path.resolve(storePath);
    let entry = stores.get(canonicalPath);
    if (entry) {
      stores.delete(canonicalPath);
      stores.set(canonicalPath, entry);
    } else {
      const store = storeFactory(canonicalPath);
      entry = { store, refCount: 0 };
      stores.set(canonicalPath, entry);
    }
    return { canonicalPath, entry };
  };

  const getStore = (storePath) => {
    const { entry } = getOrCreateStoreEntry(storePath);
    evictIdleStores();
    return entry.store;
  };

  const acquire = (storePath, requestId, { watchDirs = true } = {}) => {
    const { canonicalPath, entry: storeEntry } = getOrCreateStoreEntry(storePath);
    storeEntry.refCount += 1;
    evictIdleStores();

    const subKey = `${canonicalPath}\0${requestId}`;
    let sub = subscriptions.get(subKey);
    if (!sub) {
      const hash = sha256Hex(String(requestId ?? ''));
      const dirs = watchDirsFor(canonicalPath, hash);
      sub = {
        key: subKey,
        storePath: canonicalPath,
        requestId,
        hash,
        prefix: `r-${hash}.r`,
        activeShardDir: dirs[0],
        watchDirsList: dirs,
        waiters: new Set(),
        inFlight: null,
        eventSeq: 0,
        attachedDirs: new Set(),
      };
      subscriptions.set(subKey, sub);
    }

    /** @type {{ wake: (() => void) | null }} */
    const waiter = { wake: null };
    sub.waiters.add(waiter);

    if (watchDirs) {
      ensureWatchers(sub);
    }

    let released = false;

    const readStatus = () => {
      if (sub.inFlight !== null) return sub.inFlight;
      const promise = Promise.resolve().then(() => storeEntry.store.getStatusAsync(sub.requestId));
      sub.inFlight = promise;
      const clearInFlight = () => {
        if (sub.inFlight === promise) {
          sub.inFlight = null;
        }
      };
      promise.then(clearInFlight, clearInFlight);
      return promise;
    };

    const waitForChange = (waitMs, signal, seenSeq) => {
      if (released || signal?.aborted || sub.eventSeq !== seenSeq || waitMs <= 0) {
        return Promise.resolve();
      }
      if (watchDirs && !sub.attachedDirs.has(sub.activeShardDir)) {
        ensureWatchers(sub);
      }
      return new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          waiter.wake = null;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          if (typeof signal?.removeEventListener === 'function') {
            signal.removeEventListener('abort', finish);
          }
          resolve();
        };
        waiter.wake = finish;
        timer = setTimeout(finish, Math.max(0, waitMs));
        if (typeof signal?.addEventListener === 'function') {
          signal.addEventListener('abort', finish, { once: true });
        }
      });
    };

    const release = () => {
      if (released) return;
      released = true;
      waiter.wake = null;
      sub.waiters.delete(waiter);
      if (sub.waiters.size === 0) {
        for (const dirPath of [...sub.attachedDirs]) {
          detachSubFromDir(sub, dirPath);
        }
        if (subscriptions.get(sub.key) === sub) {
          subscriptions.delete(sub.key);
        }
      }
      storeEntry.refCount = Math.max(0, storeEntry.refCount - 1);
      if (storeEntry.refCount === 0) {
        if (!retainStores && stores.get(canonicalPath) === storeEntry) {
          stores.delete(canonicalPath);
        }
        evictIdleStores();
      }
    };

    return {
      get eventSeq() {
        return sub.eventSeq;
      },
      get hasPrimaryWatch() {
        return sub.attachedDirs.has(sub.activeShardDir);
      },
      readStatus,
      waitForChange,
      release,
    };
  };

  const stats = () => {
    let waiters = 0;
    for (const sub of subscriptions.values()) {
      waiters += sub.waiters.size;
    }
    return {
      stores: stores.size,
      subscriptions: subscriptions.size,
      dirWatchers: dirWatchers.size,
      waiters,
    };
  };

  const close = () => {
    for (const sub of [...subscriptions.values()]) {
      wakeSubscription(sub);
      sub.waiters.clear();
      sub.attachedDirs.clear();
    }
    subscriptions.clear();
    for (const dirPath of [...dirWatchers.keys()]) {
      closeDirWatcher(dirPath);
    }
    stores.clear();
  };

  return Object.freeze({
    acquire,
    getStore,
    stats,
    close,
  });
}
