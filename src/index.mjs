/**
 * Public surface of agent-lark-ui.
 *
 * Includes the unified HITL decision protocol (`agent_hitl_v1`, plus the
 * legacy `orca_hitl_v1` callback alias): request validation, durable state,
 * Card 2.0 rendering, the fast-ACK callback handler, outbound CLIs, the
 * WebSocket bridge and pluggable webhook adapters.
 */

export {
  PROTOCOL_VERSION,
  LEGACY_PROTOCOL_VERSION,
  HITL_PROTOCOL,
  SUPPORTED_PROTOCOLS,
  DECISION_KINDS,
  URGENCIES,
  BUTTON_STYLES,
  DEFAULT_APPROVAL_OPTIONS,
  HitlProtocolError,
  validateDecisionRequest,
  assertValidDecisionRequest,
  normalizeDecisionRequest,
  buildActionValue,
  parseActionValue,
} from './hitl-protocol.mjs';

export {
  HitlRequestStore,
  HitlStoreError,
  STORE_VERSION,
  DEFAULT_PROCESSING_LEASE_MS,
  COMPACTED_STATUS,
  COMPACT_AFTER_RECORDS,
  COMPACT_MIN_AGE_MS,
  RESOLVED_COMPACT_MIN_AGE_MS,
  isDecisionResolved,
} from './hitl-store.mjs';

export {
  HORIZONTAL_BUTTON_MAX_COUNT,
  HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH,
  MOBILE_BUTTON_MAX_VISUAL_WIDTH,
  measureVisualWidth,
  resolveButtonLayoutMode,
  shouldStackButtonsVertically,
  buildImageElement,
  headerTemplateFor,
  formatClock,
  renderDecisionControls,
  renderDecisionCard,
  renderProcessingDecisionCard,
  renderResolvedDecisionCard,
  renderExpiredDecisionCard,
  renderInvalidatedDecisionCard,
  renderCancelledDecisionCard,
  renderAppliedDecisionCard,
  renderFailedDecisionCard,
} from './hitl-card.mjs';

export { createCardActionHandler } from './hitl-callback.mjs';

export {
  createOutboxStore,
  OutboxStoreError,
  OutboxStoreConflictError,
  OUTBOX_STORE_VERSION,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_LEASE_MS,
  OUTBOX_MAX_ENTRY_BYTES,
  OUTBOX_COMPACT_AFTER_MS,
  DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS,
} from './outbox-store.mjs';

export {
  createOutboxWorker,
  OutboxWorkerError,
} from './outbox-worker.mjs';

export {
  createOutboxDeliverer,
  createOutboxScheduler,
  DEFAULT_OUTBOX_DRAIN_MS,
  DEFAULT_OUTBOX_COMPACT_MS,
} from './outbox-runtime.mjs';

export {
  createFeedDedup,
  FeedDedupError,
  FEED_DEDUP_VERSION,
  FEED_CHAT_ID_MAX,
  FEED_DEDUP_KEY_MAX,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_BURST_WINDOW_MS,
  DEFAULT_BURST_CAP_PER_WINDOW,
  FEED_MAX_ENTRY_BYTES,
  FEED_COMPACT_AFTER_REVISIONS,
} from './feed-dedup.mjs';

export {
  createAuditLog,
  computeDecisionMetrics,
  reconcileFromStore,
  reconcileFromStoreAsync,
  AuditLogError,
  AUDIT_MAX_FILE_BYTES,
  AUDIT_SALT_FILE,
  AUDIT_EVENT_KINDS,
} from './audit-metrics.mjs';

export {
  BLOCK_TYPES,
  CALLOUT_TONES,
  MAX_BLOCK_DEPTH,
  MAX_BLOCKS,
  BLOCKS_SCHEMA,
  BlocksValidationError,
  validateBlocks,
  renderBlocksToElements,
} from './blocks.mjs';

export {
  aggregateReviewRounds,
  renderReviewRoundMatrix,
} from './review-blocks.mjs';

export {
  deriveContextHint,
  normalizeContextHint,
  normalizeDeliveryIntent,
  deriveContextHintFromRecord,
  DELIVERY_INTENTS,
  DEFAULT_DELIVERY_INTENT,
  STEER_TEXT_PREFIXES,
} from './context-hint.mjs';

export {
  L4_PIPELINE_FALLBACK_CODE,
  L4_FALLBACK_ELEMENT,
  L4_WARNING_WHITELIST,
  sanitizeL4Warning,
  sanitizeL4Warnings,
  renderL4Blocks,
  runL4Pipeline,
  renderRawL4Surface,
} from './l4-pipeline.mjs';

export {
  TEMPLATE_NAME_RE,
  BUILTIN_TEMPLATE_NAMES,
  TemplateRegistryError,
  registerTemplate,
  getTemplate,
  listTemplates,
  compileTemplate,
  compileTemplateAsync,
  createTemplateCatalog,
} from './templates/index.mjs';

export {
  loadExternalTemplates,
  AGENT_LARK_TEMPLATES_ENV,
  MAX_TEMPLATE_FILE_BYTES,
  MAX_TEMPLATE_JSON_DEPTH,
  MAX_TEMPLATE_DIR_ENTRIES,
  MAX_TEMPLATE_FILES,
  MAX_EXTERNAL_FIELDS,
  MAX_EXTERNAL_BLOCKS,
  MAX_EXTERNAL_LIST_ITEMS,
  MAX_EXTERNAL_TEMPLATE_STRING_CHARS,
  MAX_EXTERNAL_PLACEHOLDERS_PER_STRING,
  MAX_EXTERNAL_INPUT_CHARS,
  MAX_EXTERNAL_RENDERED_CHARS,
  MAX_DIAGNOSTIC_CHARS,
  FORBIDDEN_KEYS,
  RESERVED_FIELD_NAMES,
} from './templates/external-loader.mjs';

export {
  EXTERNAL_TEMPLATE_SCHEMA_VERSION,
  validateExternalTemplateDefinition,
  buildExternalTemplate,
} from './templates/external-template.mjs';

export { parseStrictJson } from './templates/strict-json.mjs';

export {
  PR_REVIEW_TEMPLATE,
  PR_REVIEW_SCHEMA_VERSION,
  PR_CI_STATES,
  PR_REVIEW_STATES,
  DEFAULT_PR_REVIEW_OPTIONS,
  PR_REVIEW_JSON_SCHEMA,
  PR_REVIEW_MINIMAL_EXAMPLE,
  TemplateValidationError,
  prReviewTemplate,
  validateTemplateInput,
  assertValidTemplateInput,
  compilePrReviewInput,
  getPrReviewSchema,
  getSchema,
  prReviewHeaderTemplate,
  detectLowSignalSummary,
} from './templates/pr-review.mjs';

export {
  CONTRACT_CHANGE_TEMPLATE,
  CONTRACT_CHANGE_SCHEMA_VERSION,
  DEFAULT_CONTRACT_CHANGE_OPTIONS,
  CONTRACT_CHANGE_JSON_SCHEMA,
  CONTRACT_CHANGE_MINIMAL_EXAMPLE,
  contractChangeTemplate,
  validateContractChangeInput,
  assertValidContractChangeInput,
  compileContractChangeInput,
  getContractChangeSchema,
} from './templates/contract-change.mjs';

export {
  TECH_DECISION_TEMPLATE,
  TECH_DECISION_SCHEMA_VERSION,
  DEFAULT_TECH_DECISION_OPTIONS,
  TECH_DECISION_JSON_SCHEMA,
  TECH_DECISION_MINIMAL_EXAMPLE,
  techDecisionTemplate,
  validateTechDecisionInput,
  assertValidTechDecisionInput,
  compileTechDecisionInput,
  getTechDecisionSchema,
} from './templates/tech-decision.mjs';

export {
  EXECUTION_BLOCKED_TEMPLATE,
  EXECUTION_BLOCKED_SCHEMA_VERSION,
  DEFAULT_EXECUTION_BLOCKED_OPTIONS,
  EXECUTION_BLOCKED_JSON_SCHEMA,
  EXECUTION_BLOCKED_MINIMAL_EXAMPLE,
  executionBlockedTemplate,
  validateExecutionBlockedInput,
  assertValidExecutionBlockedInput,
  compileExecutionBlockedInput,
  getExecutionBlockedSchema,
} from './templates/execution-blocked.mjs';

export {
  RISK_AUTHORIZATION_TEMPLATE,
  RISK_AUTHORIZATION_SCHEMA_VERSION,
  DEFAULT_RISK_AUTHORIZATION_OPTIONS,
  RISK_AUTHORIZATION_JSON_SCHEMA,
  RISK_AUTHORIZATION_MINIMAL_EXAMPLE,
  riskAuthorizationTemplate,
  validateRiskAuthorizationInput,
  assertValidRiskAuthorizationInput,
  compileRiskAuthorizationInput,
  getRiskAuthorizationSchema,
} from './templates/risk-authorization.mjs';

export {
  RELEASE_APPROVAL_TEMPLATE,
  RELEASE_APPROVAL_SCHEMA_VERSION,
  DEFAULT_RELEASE_APPROVAL_OPTIONS,
  RELEASE_APPROVAL_JSON_SCHEMA,
  RELEASE_APPROVAL_MINIMAL_EXAMPLE,
  releaseApprovalTemplate,
  validateReleaseApprovalInput,
  assertValidReleaseApprovalInput,
  compileReleaseApprovalInput,
  getReleaseApprovalSchema,
} from './templates/release-approval.mjs';

export {
  INFO_REQUEST_TEMPLATE,
  INFO_REQUEST_SCHEMA_VERSION,
  DEFAULT_INFO_REQUEST_OPTIONS,
  INFO_REQUEST_JSON_SCHEMA,
  INFO_REQUEST_MINIMAL_EXAMPLE,
  infoRequestTemplate,
  validateInfoRequestInput,
  assertValidInfoRequestInput,
  compileInfoRequestInput,
  getInfoRequestSchema,
} from './templates/info-request.mjs';

export {
  RESOURCE_COORDINATION_TEMPLATE,
  RESOURCE_COORDINATION_SCHEMA_VERSION,
  DEFAULT_RESOURCE_COORDINATION_OPTIONS,
  RESOURCE_COORDINATION_JSON_SCHEMA,
  RESOURCE_COORDINATION_MINIMAL_EXAMPLE,
  resourceCoordinationTemplate,
  validateResourceCoordinationInput,
  assertValidResourceCoordinationInput,
  compileResourceCoordinationInput,
  getResourceCoordinationSchema,
} from './templates/resource-coordination.mjs';
export {
  sendDecisionRequest,
  updateDecisionLifecycle,
  updateDecisionExecution,
  getDecisionStatus,
  DEFAULT_STORE_PATH,
} from './decision-send.mjs';

export {
  parseDecisionSendArgs,
  DECISION_SEND_USAGE,
} from './decision-send-cli.mjs';

export {
  deliverReply,
  chunkText,
  buildCardContent,
  buildCardContentWithMeta,
  buildTextContent,
  parseMarkdownSegments,
  extractLeadingCardHeading,
  REPLY_HEADER_TEMPLATES,
  MAX_MESSAGE_CHARS,
  MAX_REPLY_TITLE_LENGTH,
} from './reply.mjs';

export {
  parseReplyArgs,
  REPLY_USAGE,
} from './reply-cli.mjs';

export {
  ConfigError,
  DEFAULT_ACK_EMOJI,
  DEFAULT_DONE_EMOJI,
  loadConfig,
  parseEnvFile,
  resolveEnvFilePath,
  resolveConfigValues,
  resolveHitlStorePath,
  defaultHitlStorePath,
  resolveDefaultChatId,
  isValidChatId,
  resolveReactionEmoji,
  redactUrl,
  describeConfig,
  PACKAGE_ROOT,
} from './config.mjs';

export {
  MAX_REACTION_LIST_PAGES,
  addMessageReaction,
  removeMessageReaction,
  listMessageReactions,
  completeMessageReaction,
} from './reactions.mjs';

export {
  createIncomingHandler,
  startBridge,
  dedupeKeysForEvent,
} from './bridge.mjs';

export { resolveSdkDomain } from './sdk.mjs';
export { DedupeCache } from './dedupe.mjs';
export { createLogger, LOG_LEVELS, safeJson } from './logger.mjs';
export {
  ERROR_WHITELIST_FIELDS,
  isErrorLike,
  sanitizeError,
  sanitizeLogFields,
} from './error-redact.mjs';
export { extractMessageText, hasBotMention, stripMentions } from './messages.mjs';

export {
  DEFAULT_MEDIA_MAX_BYTES,
  MAX_UPLOAD_BYTES,
  DEFAULT_MEDIA_TTL_MS,
  DEFAULT_MEDIA_MAX_FILES,
  SUPPORTED_IMAGE_EXTENSIONS,
  MediaError,
  detectImageExtension,
  sanitizeMediaSegment,
  pruneMediaDir,
  downloadMessageImage,
  inspectImageFile,
  uploadImage,
} from './media.mjs';

export {
  ImageSendError,
  buildImageCard,
  sendImageMessage,
} from './image-send.mjs';

export {
  IMAGE_SEND_USAGE,
  parseImageSendArgs,
} from './image-send-cli.mjs';

export {
  NATIVE_TABLE_MAX_COLUMNS,
  NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH,
  TABLE_MODES,
  TABLE_DATA_TYPES,
  TABLE_ROW_HEIGHTS,
  DEFAULT_ROW_HEIGHT,
  DEFAULT_ROW_MAX_HEIGHT,
  ROW_MAX_HEIGHT_RE,
  resolveColumnWidths,
  resolveFreezeFirstColumn,
  TABLE_ALIGNMENTS,
  TABLE_OPTION_COLORS,
  TableSpecError,
  validateTableSpec,
  normalizeTableSpec,
  assertValidTableSpec,
  resolveTableLayoutMode,
  renderTableElements,
  renderTableCard,
} from './table-card.mjs';

export {
  TableSendError,
  sendTableCard,
} from './table-send.mjs';

export {
  TABLE_SEND_USAGE,
  UsageError,
  parseTableSendArgs,
} from './table-send-cli.mjs';

export {
  WEBHOOK_TIMEOUT_MS,
  WEBHOOK_RETRY_BASE_DELAY_MS,
  DEFAULT_WEBHOOK_MAX_RETRIES,
  MAX_WEBHOOK_MAX_RETRIES,
  WEBHOOK_FORMATS,
  WebhookError,
  buildIncomingMessagePayload,
  resolveWebhookAdapter,
  formatWebhookPayload,
  forwardWebhook,
} from './adapters/webhook.mjs';

export {
  formatOrcaInboundPayload,
  buildCardActionText,
  orcaInboundAdapter,
} from './adapters/orca-inbound.mjs';

export {
  CHANNEL_INTERFACE_VERSION,
  CHANNEL_OPTIONAL_METHODS,
  CHANNEL_SLOTS,
  CHANNEL_REQUIRED_METHODS,
  CHANNEL_REQUIRED_FEATURES,
  ChannelAdapterError,
  defineChannelAdapter,
  assertChannelAdapter,
  listChannelSlots,
  createChannelRegistry,
  createFeishuChannel,
} from './channels/index.mjs';

export {
  WAIT_FOR_DECISION_DEFAULT_TIMEOUT_MS,
  WAIT_FOR_DECISION_MAX_TIMEOUT_MS,
  WAIT_FOR_DECISION_DEFAULT_POLL_INTERVAL_MS,
  WAIT_FOR_DECISION_MIN_POLL_INTERVAL_MS,
  WAIT_FOR_DECISION_MAX_POLL_INTERVAL_MS,
  WAIT_TERMINAL_STATUSES,
  waitForDecision,
} from './mcp-wait.mjs';

export {
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  MAX_MCP_LINE_BYTES,
  MCP_TOOLS,
  ExternalTemplateLoadError,
  createMcpServer,
  runMcpStdio,
} from './mcp-server.mjs';

// Slice 2 (Round 3 P1-1): additive re-exports for the new compositional-UI
// runtime surface. Every existing export above stays byte-for-byte unchanged.
export {
  ImCapabilityProfile,
  createImCapabilityProfile,
  FEISHU_CARD_V2_PROFILE,
  OFFICIAL_CARD_HEADER_COLORS,
  INTENT_KINDS,
  tableCellExceedsProfile,
  headerTemplateForIntent,
  TABLE_WIDTH_STRATEGIES,
  TABLE_CELL_RICH_TEXT_MODES,
  DEFAULT_TABLE_PROFILE,
  resolveTableProfile,
} from './im-capability.mjs';

export {
  measureCardBudget,
  fitsCardBudget,
  degradeCardBudget,
} from './card-budget.mjs';

export {
  FULLWIDTH_PIPE_PSEUDO_TABLE_CODE,
  MALFORMED_TABLE_REASONS,
  detectFullwidthPipePseudoTables,
  normalizeMarkdownForCard,
} from './markdown-normalize.mjs';

export {
  LAYOUT_HINTS,
  COMPOSER_ADAPTER_MAX_NAME_LENGTH,
  COMPOSER_DEFAULT_TIMEOUT_MS,
  COMPOSER_MAX_TIMEOUT_MS,
  ComposerError,
  composeBlockSurface,
  composeBlockSurfaceSync,
  registerComposerAdapter,
  getRegisteredComposerAdapter,
  getHostRegisteredComposerAdapter,
} from './ui-composer.mjs';

export {
  composeDecisionSurface,
  composeDecisionSurfaceSync,
} from './templates/pr-review-composer.mjs';

export {
  createInboundInbox,
  ackInboundMessages,
  InboundInboxError,
  INBOUND_MAX_RECORD_BYTES,
  INBOUND_INBOX_VERSION,
  DEFAULT_MAX_REVISIONS_PER_RECORD,
  MAX_REVISIONS_PER_RECORD_LIMIT,
  PEEK_UNACKED_DEFAULT_LIMIT,
  PEEK_UNACKED_MAX_LIMIT,
  deriveBatchId,
  deriveBatchKey,
} from './inbound-inbox.mjs';

export {
  DEFAULT_ACK_DISPATCH_WAIT_MS,
  ACK_DISPATCH_POLL_MS,
  preflightInboundAck,
  commitInboundAck,
  waitForAckablePreflight,
  waitForDispatchedAck,
} from './inbound-ack.mjs';

export {
  RECALL_USAGE,
  validateOutboundMessageId,
  recallOutboundMessage,
  parseRecallArgs,
} from './recall.mjs';

export {
  INBOX_CONSUMER_JSON_LIMIT_DEFAULT,
  INBOX_CONSUMER_PEER_LIMIT_MAX,
  INBOX_CONSUMER_CLAIM_LIMIT_MAX,
  createConfiguredInbox,
  peekInboundQueue,
  claimInboundQueue,
  ackInboundQueue,
} from './inbox-consumer.mjs';
