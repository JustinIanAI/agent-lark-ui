/**
 * Shared MCP handler configuration resolution helper.
 */

import { loadConfig } from '../../config.mjs';

/**
 * Resolve configuration for a live MCP handler call, honoring pre-configured
 * config, pre-registered channels, and optional injected client fallback.
 *
 * @param {object} ctx MCP handler context
 * @param {{ allowInjectedClient?: boolean }} [options]
 * @returns {{ ok: boolean, config?: any, error?: any, baseSecrets?: string[] }}
 */
export function resolveHandlerConfig(ctx, { allowInjectedClient = false } = {}) {
  const {
    env,
    configuredConfig,
    serverOptions,
    hasChannel,
    sanitizer: { rememberConfig, activeSecrets },
  } = /** @type {any} */ (ctx);

  const hasPreRegisteredChannel = typeof hasChannel === 'function' && hasChannel();
  const hasInjectedClient = allowInjectedClient && Boolean(serverOptions?.client);
  const baseSecrets = activeSecrets();

  try {
    const config =
      configuredConfig ??
      loadConfig({
        env,
        envFile: serverOptions?.envFile,
        requireWebhook: false,
      });
    rememberConfig(config);
    return { ok: true, config };
  } catch (error) {
    if (hasInjectedClient || hasPreRegisteredChannel) {
      return { ok: true, config: null };
    }
    return { ok: false, error, baseSecrets };
  }
}
