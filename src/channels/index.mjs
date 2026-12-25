/**
 * Channel adapter contract and registry.
 *
 * `agent-lark-ui` exposes one channel-agnostic interface for outbound card
 * delivery, card patching, replies and reaction lifecycle updates. Feishu/Lark
 * is the first implementation (`createFeishuChannel`); the named slots in
 * `./contract.mjs` reserve extension points for future WeCom / DingTalk
 * adapters.
 */

export {
  CHANNEL_INTERFACE_VERSION,
  CHANNEL_OPTIONAL_METHODS,
  CHANNEL_REQUIRED_FEATURES,
  CHANNEL_REQUIRED_METHODS,
  CHANNEL_SLOTS,
  ChannelAdapterError,
  assertChannelAdapter,
  createChannelRegistry,
  defineChannelAdapter,
  listChannelSlots,
} from './contract.mjs';

export { createFeishuChannel } from './feishu.mjs';
