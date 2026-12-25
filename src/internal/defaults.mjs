/**
 * Zero-dependency shared default constants for configuration, webhook
 * forwarding, media streaming, and Feishu SDK timeouts.
 *
 * Package-private internal leaf module (zero imports from `src/`).
 * Eliminates inverted imports from `src/config.mjs` into adapter/media/SDK
 * modules while allowing those modules to re-export the exact same constants.
 */

/** Default max retry count for transient webhook failures. */
export const DEFAULT_WEBHOOK_MAX_RETRIES = 2;

/** Supported outbound webhook payload formats. */
export const WEBHOOK_FORMATS = Object.freeze(['generic', 'orca-inbound']);

/** Default per-stream timeout (ms) for inbound media downloads. */
export const DEFAULT_MEDIA_STREAM_TIMEOUT_MS = 30_000;

/** Default per-request HTTP timeout (ms) applied to Feishu/Lark SDK clients. */
export const DEFAULT_FEISHU_API_TIMEOUT_MS = 15_000;
