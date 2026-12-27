/**
 * Runtime bootstrap helper for constructing a Feishu channel adapter on demand.
 *
 * Kept separate from `./feishu.mjs` so the pure Feishu channel adapter stays
 * decoupled from `../sdk.mjs` (enforced by layering-boundary tests), while CLI
 * modules avoid inline SDK loading and client construction.
 */

import { createFeishuClient, loadSdk } from '../sdk.mjs';
import { ChannelAdapterError } from './contract.mjs';
import { createFeishuChannel } from './feishu.mjs';

/**
 * Resolve a Feishu SDK client from either an already-constructed `client` or
 * `(config, sdk?)` by loading the official SDK on demand.
 *
 * @param {object} [options]
 * @param {any} [options.client]
 * @param {any} [options.sdk]
 * @param {any} [options.config]
 */
export async function resolveFeishuClient({ client = null, sdk = null, config = undefined } = {}) {
  if (client) return client;
  if (!config) {
    throw new ChannelAdapterError('Feishu client requires either an SDK client or a loaded config.');
  }
  const resolvedSdk = sdk ?? (await loadSdk());
  return createFeishuClient(resolvedSdk, config);
}

/**
 * Resolve a Feishu channel adapter from either an already-constructed SDK
 * `client` or `(config, sdk?)` by loading the official SDK on demand.
 *
 * @param {object} [options]
 * @param {any} [options.client]
 * @param {any} [options.sdk]
 * @param {any} [options.config]
 * @param {string|string[]} [options.secrets]
 */
export async function resolveFeishuChannel({ client = null, sdk = null, config = undefined, secrets = [] } = {}) {
  let resolvedClient = client;
  if (!resolvedClient) {
    if (!config) {
      throw new ChannelAdapterError('Feishu channel requires either an SDK client or a loaded config.');
    }
    resolvedClient = await resolveFeishuClient({ client, sdk, config });
  }
  return createFeishuChannel({ client: resolvedClient, secrets, config });
}
