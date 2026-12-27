/**
 * Zero-dependency durable local inbound inbox for `agent-lark-ui`.
 *
 * Stable public compatibility facade re-exporting the focused modules under
 * `src/inbound-inbox/`.
 */

export { createInboundInbox } from './inbound-inbox/inbox.mjs';
export { ackInboundMessages } from './inbound-inbox/lifecycle.mjs';
export {
  DEFAULT_ACK_TIMEOUT_MS,
  DEFAULT_COALESCE_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_REVISIONS_PER_RECORD,
  DEFAULT_RETENTION_MS,
  INBOUND_INBOX_VERSION,
  INBOUND_MAX_RECORD_BYTES,
  InboundInboxError,
  MAX_REVISIONS_PER_RECORD_LIMIT,
  ORPHAN_TMP_MAX_AGE_MS,
  PEEK_UNACKED_DEFAULT_LIMIT,
  PEEK_UNACKED_MAX_LIMIT,
  deriveBatchId,
  deriveBatchKey,
  deriveTopicBatchId,
} from './inbound-inbox/policy.mjs';
