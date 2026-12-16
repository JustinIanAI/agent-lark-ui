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
  if (
    !Array.isArray(capabilities.protocols) ||
    capabilities.protocols.length === 0 ||
    capabilities.protocols.some(
      (protocol) => typeof protocol !== 'string' || protocol.trim() === '',
    )
  ) {
    fail(
      `Channel "${id}" capabilities.protocols must be a non-empty string array.`,
    );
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
  return Object.freeze({
    channel: capabilities.channel,
    display_name: capabilities.display_name,
    interface_version: capabilities.interface_version,
    card_schema: capabilities.card_schema,
    protocols: Object.freeze([...capabilities.protocols]),
    features: Object.freeze(features),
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
  return Object.freeze({
    ...definition,
    id,
    capabilities,
  });
}

export function assertChannelAdapter(adapter) {
  if (!isPlainObject(adapter)) {
    fail('Channel adapter must be a plain object.');
  }
  const normalized = defineChannelAdapter(adapter);
  return adapter;
}

export function listChannelSlots() {
  return Object.values(CHANNEL_SLOTS).map((slot) => ({ ...slot }));
}

export function createChannelRegistry(initialAdapters = []) {
  if (!Array.isArray(initialAdapters)) {
    fail('Channel registry initial adapters must be an array.');
  }
  const adapters = new Map();

  const register = (adapter) => {
    if (
      !isPlainObject(adapter) ||
      !Object.isFrozen(adapter) ||
      !Object.isFrozen(adapter.capabilities) ||
      !Object.isFrozen(adapter.capabilities.features)
    ) {
      const normalized = defineChannelAdapter(adapter);
      if (adapters.has(normalized.id)) {
        fail(`Channel "${normalized.id}" is already registered.`);
      }
      adapters.set(normalized.id, normalized);
      return normalized;
    }
    const validated = assertChannelAdapter(adapter);
    if (adapters.has(validated.id)) {
      fail(`Channel "${validated.id}" is already registered.`);
    }
    adapters.set(validated.id, validated);
    return validated;
  };

  for (const adapter of initialAdapters) register(adapter);

  return Object.freeze({
    register,
    has(id) {
      return typeof id === 'string' && adapters.has(id);
    },
    get(id) {
      if (typeof id !== 'string') return null;
      return adapters.get(id) ?? null;
    },
    list() {
      return [...adapters.keys()].sort();
    },
    capabilities(id) {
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
    },
  });
}

export { createFeishuChannel } from './feishu.mjs';
