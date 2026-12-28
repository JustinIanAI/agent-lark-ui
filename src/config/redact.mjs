/**
 * Safe redaction and startup summary formatting helpers for `src/config/*`.
 */

import { DEFAULT_WEBHOOK_MAX_RETRIES } from '../internal/defaults.mjs';

/**
 * Redact a URL to `origin/...` so webhook path/token never lands in logs.
 *
 * @param {string} raw
 * @returns {string}
 */
export function redactUrl(raw) {
  try {
    const url = new URL(String(raw));
    return `${url.origin}/...`;
  } catch {
    return '[invalid-url]';
  }
}

/**
 * Safe startup summary. Never includes secrets or the full webhook URL.
 *
 * @param {any} config
 */
export function describeConfig(config) {
  return {
    app_id: config.appId,
    feishu_domain: config.feishuDomain ?? 'feishu',
    feishu_api_timeout_ms: config.feishuApiTimeoutMs ?? null,
    local_hitl: config.localHitl === true,
    env_file: config.envFile ?? '(none)',
    webhook: config.webhookDisplay || '(not configured)',
    webhook_format: config.webhookFormat ?? 'generic',
    webhook_max_retries: config.webhookMaxRetries ?? DEFAULT_WEBHOOK_MAX_RETRIES,
    allowed_open_ids: config.allowedOpenIds.length,
    allowed_chat_ids: config.allowedChatIds?.length ?? 0,
    group_require_mention: config.groupRequireMention,
    ack_emoji: config.ackEmoji || '(disabled)',
    done_emoji: config.doneEmoji || '(disabled)',
    log_level: config.logLevel,
    target_label: config.targetLabel ?? 'Agent',
    hitl_store: config.hitlStorePath ?? '(in-memory)',
    default_chat_id: config.defaultChatId ? '(configured)' : '(none)',
    media_enabled: config.mediaEnabled !== false,
    media_dir: config.mediaDir ?? '(none)',
    media_max_bytes: config.mediaMaxBytes ?? null,
    media_ttl_ms: config.mediaTtlMs ?? null,
    media_max_files: config.mediaMaxFiles ?? null,
    media_stream_timeout_ms: config.mediaStreamTimeoutMs ?? null,
    outbox_store: config.outboxPath ?? '(disabled)',
    outbox_drain_ms: config.outboxDrainMs ?? null,
    outbox_compact_ms: config.outboxCompactMs ?? null,
    outbox_concurrency: config.outboxConcurrency ?? null,
    outbox_tombstone_retention_ms: config.outboxTombstoneRetentionMs ?? null,
    audit_log: config.auditPath ?? '(disabled)',
    feed_dedup: config.feedDedupPath ?? '(disabled)',
    merge_forward_depth: config.mergeForwardMaxDepth ?? null,
    merge_forward_max_messages: config.mergeForwardMaxMessages ?? null,
    merge_forward_max_item_chars: config.mergeForwardMaxItemChars ?? null,
    merge_forward_max_total_chars: config.mergeForwardMaxTotalChars ?? null,
    merge_forward_timeout_ms: config.mergeForwardTimeoutMs ?? null,
    inbound_inbox_dir: config.inboundInboxDir ?? null,
    inbound_coalesce_ms: config.inboundCoalesceMs ?? null,
    inbound_ack_timeout_ms: config.inboundAckTimeoutMs ?? null,
    inbound_max_retries: config.inboundMaxRetries ?? null,
    inbound_sweep_ms: config.inboundSweepMs ?? null,
    inbound_retention_ms: config.inboundRetentionMs ?? null,
    inbound_gc_ms: config.inboundGcMs ?? null,
    inbound_sweep_bootstrap_ms: config.inboundSweepBootstrapMs ?? null,
    inbound_sweep_max_pages: config.inboundSweepMaxPages ?? null,
    inbound_sweep_concurrency: config.inboundSweepConcurrency ?? null,
    inbound_batch_by_root: config.inboundBatchByRoot === true,
    inbound_early_flush: config.inboundEarlyFlush === true,
    inbound_append_merge: config.inboundAppendMerge === true,
  };
}
