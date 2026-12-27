'use strict';

// Network blocker preload for release-gate Node children.
// Activates only when GATE_NETWORK_LOG is a non-empty string.
(function networkBlock() {
  if (globalThis.__AGENT_LARK_NETWORK_BLOCK__) return;
  const logPath = process.env.GATE_NETWORK_LOG;
  if (typeof logPath !== 'string' || logPath.length === 0) return;
  globalThis.__AGENT_LARK_NETWORK_BLOCK__ = true;

  const fs = require('node:fs');
  const appendFileSync = fs.appendFileSync;
  const path = require('node:path');

  function writeEntry(entry) {
    try {
      appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
    } catch {
      try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
      } catch {}
    }
  }

  function patchFailed(api, error) {
    writeEntry({
      api: 'patch-failed',
      detail: `${api}: ${String(error?.message ? error.message : error)}`,
      ts: Date.now(),
    });
    process.on('exit', () => {
      writeEntry({ api: 'patch-failed', detail: `exit: ${api}`, ts: Date.now() });
    });
  }

  function blockedError(api) {
    /** @type {Error & { code?: string }} */
    const error = new Error(`network access blocked by release gate (${api})`);
    error.code = 'GATE_NETWORK_BLOCKED';
    return error;
  }

  function record(api) {
    writeEntry({ api, ts: Date.now() });
  }

  function wrap(target, key, api) {
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(target, key);
    } catch (error) {
      patchFailed(api, error);
      return;
    }
    if (!descriptor || typeof target[key] !== 'function') return;
    if (descriptor.writable === false && !descriptor.set) {
      patchFailed(api, new Error('non-writable property'));
      return;
    }
    try {
      const original = target[key];
      const wrapped = function gateNetworkBlocked() {
        record(api);
        throw blockedError(api);
      };
      wrapped.__gateWrapped = true;
      wrapped.__gateOriginal = original;
      Object.defineProperty(target, key, { ...descriptor, value: wrapped });
      if (target[key] !== wrapped) patchFailed(api, new Error('patch did not take effect'));
    } catch (error) {
      patchFailed(api, error);
    }
  }

  const consoleLike = require('node:net');
  for (const key of ['connect', 'createConnection']) wrap(consoleLike, key, `net.${key}`);
  try {
    const tls = require('node:tls');
    wrap(tls, 'connect', 'tls.connect');
  } catch (error) {
    patchFailed('tls', error);
  }
  try {
    const dns = require('node:dns');
    for (const key of [
      'lookup',
      'resolve',
      'resolve4',
      'resolve6',
      'resolveAny',
      'resolveCaa',
      'resolveCname',
      'resolveMx',
      'resolveNaptr',
      'resolveNs',
      'resolvePtr',
      'resolveSoa',
      'resolveSrv',
      'resolveTxt',
      'reverse',
    ]) {
      wrap(dns, key, `dns.${key}`);
    }
    if (dns.promises) {
      for (const key of Object.keys(dns.promises)) {
        if (typeof dns.promises[key] === 'function') wrap(dns.promises, key, `dns.promises.${key}`);
      }
    }
  } catch (error) {
    patchFailed('dns', error);
  }
  for (const modName of ['http', 'https']) {
    try {
      const mod = require(`node:${modName}`);
      wrap(mod, 'request', `${modName}.request`);
      wrap(mod, 'get', `${modName}.get`);
    } catch (error) {
      patchFailed(modName, error);
    }
  }
  try {
    if (typeof globalThis.fetch === 'function') {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch') || {
        writable: true,
        configurable: true,
        enumerable: false,
      };
      const wrappedFetch = function gateFetchBlocked() {
        record('fetch');
        const err = blockedError('fetch');
        return Promise.reject(err);
      };
      Object.defineProperty(globalThis, 'fetch', { ...descriptor, value: wrappedFetch });
    }
  } catch (error) {
    patchFailed('fetch', error);
  }
})();
