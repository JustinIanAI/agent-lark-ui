/**
 * Channel adapter contract and registry.
 *
 * `agent-lark-ui` exposes one channel-agnostic interface for outbound card
 * delivery, card patching, replies and reaction lifecycle updates. Feishu/Lark
 * is the first implementation (`createFeishuChannel`); the named slots below
 * reserve extension points for future WeCom / DingTalk adapters.
 */

export const CHANNEL_INTERFACE_VERSION = '1.0';

export const CHANNEL_SLOTS = Object.freeze({
  feishu: Object.freeze({
    id: 'feishu',
    display_name: 'Feishu/Lark',
    implemented: true,
  }),
  wecom: Object.freeze({
    id: 'wecom',
    display_name: 'WeCom',
    implemented: false,
  }),
  dingtalk: Object.freeze({
    id: 'dingtalk',
    display_name: 'DingTalk',
    implemented: false,
  }),
});

export const CHANNEL_REQUIRED_METHODS = Object.freeze([
  'sendCard',
  'patchCard',
  'reply',
  'addReaction',
  'removeReaction',
  'completeReaction',
]);

export const CHANNEL_REQUIRED_FEATURES = Object.freeze([
  'send_card',
  'patch_card',
  'reply',
  'reactions',
  'decision_cards',
  'images',
  'tables',
  'forms',
]);

export class ChannelAdapterError extends Error {
  constructor(message, { code } = {}) {
    super(message);
    this.name = 'ChannelAdapterError';
    if (code !== undefined) this.code = code;
  }
}

function isPlainObject(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function fail(message) {
  throw new ChannelAdapterError(message);
}

const canonicalAdapters = new WeakSet();

function freezeMethod(fn) {
  return Object.freeze(function (...args) {
    return fn.apply(this, args);
  });
}

function cloneFrozenValue(value, seen = new WeakMap()) {
  if (typeof value === 'function') return freezeMethod(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const cloned = [];
    seen.set(value, cloned);
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) continue;
      cloned[index] = cloneFrozenValue(value[index], seen);
    }
    return Object.freeze(cloned);
  }
  if (isPlainObject(value)) {
    const cloned = {};
    seen.set(value, cloned);
    for (const key of Object.keys(value)) {
      if (
        key === '__proto__' ||
        key === 'constructor' ||
        key === 'prototype'
      ) {
        continue;
      }
      Object.defineProperty(cloned, key, {
        value: cloneFrozenValue(value[key], seen),
        enumerable: true,
        configurable: false,
        writable: false,
      });
    }
    return Object.freeze(cloned);
  }
  return value;
}

function normalizeCapabilities(id, capabilities) {
  if (!isPlainObject(capabilities)) {
    fail(`Channel "${id}" capabilities must be a plain object.`);
  }
  if (capabilities.channel !== id) {
    fail(`Channel "${id}" capabilities.channel must equal its id.`);
  }
  if (
    typeof capabilities.display_name !== 'string' ||
    capabilities.display_name.trim() === ''
  ) {
    fail(`Channel "${id}" capabilities.display_name must be a non-empty string.`);
  }
  if (
    typeof capabilities.interface_version !== 'string' ||
    capabilities.interface_version.trim() === ''
  ) {
    fail(
      `Channel "${id}" capabilities.interface_version must be a non-empty string.`,
    );
  }
  if (
    typeof capabilities.card_schema !== 'string' ||
    capabilities.card_schema.trim() === ''
  ) {
    fail(`Channel "${id}" capabilities.card_schema must be a non-empty string.`);
  }
  const protocols = capabilities.protocols;
  if (!Array.isArray(protocols) || protocols.length === 0) {
    fail(
      `Channel "${id}" capabilities.protocols must be a non-empty string array.`,
    );
  }
  const normalizedProtocols = [];
  for (let index = 0; index < protocols.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(protocols, index)) {
      fail(
        `Channel "${id}" capabilities.protocols must not contain sparse holes.`,
      );
    }
    const protocol = protocols[index];
    if (typeof protocol !== 'string' || protocol.trim() === '') {
      fail(
        `Channel "${id}" capabilities.protocols must contain non-empty strings only.`,
      );
    }
    normalizedProtocols.push(protocol);
  }
  if (!isPlainObject(capabilities.features)) {
    fail(`Channel "${id}" capabilities.features must be a plain object.`);
  }
  for (const feature of CHANNEL_REQUIRED_FEATURES) {
    if (typeof capabilities.features[feature] !== 'boolean') {
      fail(
        `Channel "${id}" capabilities.features.${feature} must be a boolean.`,
      );
    }
  }
  for (const [key, value] of Object.entries(capabilities.features)) {
    if (typeof value !== 'boolean') {
      fail(
        `Channel "${id}" capabilities.features.${key} must be a boolean.`,
      );
    }
  }

  const features = {};
  for (const key of Object.keys(capabilities.features).sort()) {
    features[key] = capabilities.features[key];
  }
  return cloneFrozenValue({
    channel: capabilities.channel,
    display_name: capabilities.display_name,
    interface_version: capabilities.interface_version,
    card_schema: capabilities.card_schema,
    protocols: normalizedProtocols,
    features,
  });
}

export function defineChannelAdapter(definition) {
  if (!isPlainObject(definition)) {
    fail('Channel adapter definition must be a plain object.');
  }
  const { id } = definition;
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(id)) {
    fail('Channel adapter id must be a lowercase slug.');
  }
  for (const method of CHANNEL_REQUIRED_METHODS) {
    if (typeof definition[method] !== 'function') {
      fail(`Channel "${id}" must implement ${method}().`);
    }
  }
  const capabilities = normalizeCapabilities(id, definition.capabilities);
  const normalized = {};
  for (const key of Object.keys(definition)) {
    if (key === 'id' || key === 'capabilities') continue;
    if (
      key === '__proto__' ||
      key === 'constructor' ||
      key === 'prototype'
    ) {
      continue;
    }
    const value = definition[key];
    const safeValue = CHANNEL_REQUIRED_METHODS.includes(key)
      ? freezeMethod(value)
      : cloneFrozenValue(value);
    Object.defineProperty(normalized, key, {
      value: safeValue,
      enumerable: true,
      configurable: false,
      writable: false,
    });
  }
  Object.defineProperty(normalized, 'id', {
    value: id,
    enumerable: true,
    configurable: false,
    writable: false,
  });
  Object.defineProperty(normalized, 'capabilities', {
    value: capabilities,
    enumerable: true,
    configurable: false,
    writable: false,
  });
  const frozen = Object.freeze(normalized);
  canonicalAdapters.add(frozen);
  return frozen;
}

export function assertChannelAdapter(adapter) {
  if (!isPlainObject(adapter)) {
    fail('Channel adapter must be a plain object.');
  }
  if (canonicalAdapters.has(adapter)) return adapter;
  return defineChannelAdapter(adapter);
}

export function listChannelSlots() {
  return Object.values(CHANNEL_SLOTS).map((slot) => ({ ...slot }));
}

export function createChannelRegistry(initialAdapters = []) {
  if (!Array.isArray(initialAdapters)) {
    fail('Channel registry initial adapters must be an array.');
  }
  const adapters = new Map();

  const register = freezeMethod((adapter) => {
    // Always normalize through a defensive deep clone so a shallow-frozen
    // attacker cannot smuggle mutable protocols or method properties into the
    // registry. Canonical adapters from defineChannelAdapter() are already
    // deeply cloned, method-wrapped and frozen, so they can be stored as-is.
    const normalized = canonicalAdapters.has(adapter)
      ? adapter
      : defineChannelAdapter(adapter);
    if (adapters.has(normalized.id)) {
      fail(`Channel "${normalized.id}" is already registered.`);
    }
    adapters.set(normalized.id, normalized);
    return normalized;
  });

  for (const adapter of initialAdapters) register(adapter);

  return Object.freeze({
    register,
    has: freezeMethod((id) => {
      return typeof id === 'string' && adapters.has(id);
    }),
    get: freezeMethod((id) => {
      if (typeof id !== 'string') return null;
      return adapters.get(id) ?? null;
    }),
    list: freezeMethod(() => {
      return [...adapters.keys()].sort();
    }),
    capabilities: freezeMethod((id) => {
      if (id === undefined) {
        return Object.freeze(
          Object.fromEntries(
            [...adapters.entries()]
              .sort(([left], [right]) => left.localeCompare(right))
              .map(([key, adapter]) => [key, adapter.capabilities]),
          ),
        );
      }
      if (typeof id !== 'string') return null;
      return adapters.get(id)?.capabilities ?? null;
    }),
  });
}

export { createFeishuChannel } from './feishu.mjs';
