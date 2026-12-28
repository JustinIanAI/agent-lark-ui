/**
 * Package-internal shared default constants.
 *
 * Zero-dependency leaf module with no `src/` imports so `src/config.mjs` can
 * read shared defaults without importing `src/adapters/webhook.mjs`,
 * `src/media.mjs`, or `src/sdk.mjs`.
 */

/** Default max retry attempts for transient webhook failures. */
export const DEFAULT_WEBHOOK_MAX_RETRIES = 2;

/** Supported outbound webhook payload formats. */
export const WEBHOOK_FORMATS = Object.freeze(['generic', 'orca-inbound']);

/** Default per-stream timeout (ms) for inbound media downloads. */
export const DEFAULT_MEDIA_STREAM_TIMEOUT_MS = 30_000;

/** Default per-request HTTP timeout (ms) applied to Feishu/Lark SDK clients. */
export const DEFAULT_FEISHU_API_TIMEOUT_MS = 15_000;

/** Default retention window (ms) for archived outbox tombstones (7 days). */
export const DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS = 7 * 86_400_000;
