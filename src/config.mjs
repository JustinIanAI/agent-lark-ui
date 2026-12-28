/**
 * Configuration loading for agent-lark-ui.
 *
 * Stable public facade re-exporting the focused modules under `src/config/`.
 */

export {
  ConfigError,
  PACKAGE_ROOT,
  parseEnvFile,
  resolveConfigValues,
  resolveEnvFilePath,
} from './config/env-file.mjs';
export {
  DEFAULT_ACK_EMOJI,
  DEFAULT_DONE_EMOJI,
  DEFAULT_INBOUND_GC_MS,
  DEFAULT_INBOUND_SWEEP_CONCURRENCY,
  DEFAULT_OUTBOX_COMPACT_MS,
  DEFAULT_OUTBOX_CONCURRENCY,
  DEFAULT_OUTBOX_DRAIN_MS,
  DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS,
  defaultHitlStorePath,
  isValidChatId,
  loadConfig,
  parseAccessAndReactionConfig,
  parseCredentialsConfig,
  parseFeishuDomain,
  parseInboundInboxConfig,
  parseMediaConfig,
  parseMergeForwardConfig,
  parsePersistenceConfig,
  parseWebhookConfig,
  resolveAuditPath,
  resolveDefaultChatId,
  resolveFeishuDomain,
  resolveHitlStorePath,
  resolveOutboxPath,
  resolveReactionEmoji,
} from './config/load.mjs';
export { describeConfig, redactUrl } from './config/redact.mjs';
