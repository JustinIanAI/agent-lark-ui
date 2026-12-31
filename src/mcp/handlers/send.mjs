/**
 * Thin MCP adapter for `send_decision_card`.
 *
 * Owns MCP argument validation, dry-run preview envelopes, and MCP error
 * mapping while delegating outbound compilation, card decoration, `feed_dedup`
 * context building, and inbound ACK lifecycle to `src/decision-pipeline.mjs`.
 */

import path from 'node:path';

import { isValidChatId, resolveDefaultChatId } from '../../config.mjs';
import {
  buildFeedDedupContext,
  compileDecisionPayload,
  decorateDecisionCard,
  mergeDecisionWarnings,
  resanitizeCompiledPayloadIfNeeded,
  runInboundAckPreflight,
} from '../../decision-pipeline.mjs';
import {
  CONTROL_CHAR_RE,
  LAYOUT_HINTS,
  buildCompileFailureEnvelope,
  buildSanitizedCompileFailureEnvelope,
  executeLiveDecisionSend,
  sanitizeReactionOutcome as sanitizeReactionOutcomeShared,
  validateAckPair,
  validateAllowedApproversList,
} from '../../decision-send-service.mjs';
import {
  createFeedDedup,
  DEFAULT_BURST_CAP_PER_WINDOW,
  DEFAULT_BURST_WINDOW_MS,
  DEFAULT_COOLDOWN_MS,
} from '../../feed-dedup.mjs';
import { INTENT_KINDS } from '../../im-capability.mjs';
import { scrubConfiguredSecrets } from '../../secret-scrub.mjs';
import { sanitizeTemplateDiagnostic } from '../../templates/sanitize.mjs';
import { getRegisteredComposerAdapter } from '../../ui-composer.mjs';
import { resolveContainedRuntimePath } from '../path-containment.mjs';
import { sanitizeDeepValue, scrubFilesystemPaths } from '../sanitize.mjs';
import { invalidToolArguments, isPlainObject } from '../validator.mjs';
import { resolveHandlerConfig } from './config.mjs';

const FEED_DEDUP_KEYS = Object.freeze([
  'file_path',
  'dedup_key',
  'cooldown_ms',
  'burst_window_ms',
  'burst_cap_per_window',
]);

function hasOwnInput(args) {
  return Object.hasOwn(args, 'input');
}

function validateAckArguments(args) {
  const result = validateAckPair({
    ackMessageId: args.ack_message_id,
    ackLeaseId: args.ack_lease_id,
    dryRun: args.dry_run === true,
  });
  if (!result.ok) {
    return {
      error: invalidToolArguments('send_decision_card', [
        {
          path: `arguments.${result.field}`,
          why: result.why,
        },
      ]),
    };
  }
  return { ackMessageId: result.ackMessageId, ackLeaseId: result.ackLeaseId };
}

function validateAllowedApproversArg(rawAllowedApprovers, options = {}) {
  const result = validateAllowedApproversList(rawAllowedApprovers, options);
  if (result.ok) return null;
  return invalidToolArguments('send_decision_card', [
    {
      path: 'arguments.allowed_approvers',
      why: result.why,
    },
  ]);
}

function resolveFeedDedupOptions(args, cwd, allowedRoot) {
  if (!Object.hasOwn(args, 'feed_dedup') || args.feed_dedup === undefined) {
    return { enabled: false, errors: [], options: null };
  }
  const errors = [];
  const raw = args.feed_dedup;
  if (!isPlainObject(raw)) {
    errors.push({ path: 'arguments.feed_dedup', why: 'must be an object' });
    return { enabled: true, errors, options: null };
  }
  for (const key of Object.keys(raw)) {
    if (!FEED_DEDUP_KEYS.includes(key)) {
      errors.push({
        path: `arguments.feed_dedup.${key}`,
        why: 'is not allowed',
      });
    }
  }
  let resolvedFilePath = null;
  if (!Object.hasOwn(raw, 'file_path')) {
    errors.push({
      path: 'arguments.feed_dedup.file_path',
      why: 'is required',
    });
  } else {
    const contained = resolveContainedRuntimePath(raw.file_path, {
      allowedRoot,
      baseCwd: cwd,
      maxLength: 4096,
    });
    if (!contained.ok) {
      errors.push({
        path: 'arguments.feed_dedup.file_path',
        why: /** @type {any} */ (contained).why,
      });
    } else {
      resolvedFilePath = contained.path;
    }
  }
  let providedDedupKey = null;
  if (raw.dedup_key !== undefined) {
    if (
      typeof raw.dedup_key !== 'string' ||
      raw.dedup_key.trim() === '' ||
      raw.dedup_key.length > 256 ||
      CONTROL_CHAR_RE.test(raw.dedup_key)
    ) {
      errors.push({
        path: 'arguments.feed_dedup.dedup_key',
        why: 'must be a non-empty string of at most 256 characters without control characters',
      });
    } else {
      providedDedupKey = raw.dedup_key.trim();
    }
  }
  const checkIntegerInRange = (key, min, max) => {
    const value = raw[key];
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      errors.push({
        path: `arguments.feed_dedup.${key}`,
        why: `must be an integer between ${min} and ${max}`,
      });
    }
  };
  checkIntegerInRange('cooldown_ms', 0, 86400000);
  checkIntegerInRange('burst_window_ms', 0, 604800000);
  checkIntegerInRange('burst_cap_per_window', 1, 1000);
  const cooldownMs = raw.cooldown_ms === undefined ? DEFAULT_COOLDOWN_MS : raw.cooldown_ms;
  const burstWindowMs = raw.burst_window_ms === undefined ? DEFAULT_BURST_WINDOW_MS : raw.burst_window_ms;
  const burstCapPerWindow =
    raw.burst_cap_per_window === undefined ? DEFAULT_BURST_CAP_PER_WINDOW : raw.burst_cap_per_window;
  if (
    typeof cooldownMs === 'number' &&
    Number.isInteger(cooldownMs) &&
    typeof burstWindowMs === 'number' &&
    Number.isInteger(burstWindowMs) &&
    burstWindowMs < cooldownMs
  ) {
    errors.push({
      path: 'arguments.feed_dedup.burst_window_ms',
      why: 'must be greater than or equal to cooldown_ms',
    });
  }
  if (args.dry_run === true) {
    errors.push({
      path: 'arguments.feed_dedup',
      why: 'is not allowed with dry_run: true',
    });
  }
  if (errors.length > 0) {
    return { enabled: true, errors, options: null };
  }
  return {
    enabled: true,
    errors: [],
    options: {
      filePath: resolvedFilePath,
      providedDedupKey,
      cooldownMs,
      burstWindowMs,
      burstCapPerWindow,
    },
  };
}

export function createSendHandler(ctx) {
  const {
    env,
    configuredConfig,
    serverOptions,
    currentCatalog,
    clock,
    inboxNow,
    resolveAllowedRuntimeRoot,
    resolveStorePath,
    resolveAuditStore,
    peekChannel,
    resolveActiveChannelId,
    resolveChannel,
    sanitizer: {
      activeSecrets,
      scrubInboxErrorText,
      safeTemplateName,
      sanitizeTemplateOutward,
      sanitizeTemplateErrorEnvelope,
    },
  } = ctx;

  const pipelineHooks = serverOptions.pipelineHooks;

  const sanitizeReactionOutcome = (outcome) =>
    sanitizeReactionOutcomeShared(outcome, {
      secrets: activeSecrets(),
      sanitizeValue: (value, secrets) => sanitizeDeepValue(value, secrets, { diagnostic: true }),
    });

  const silentReactionLogger = {
    warn(message, meta) {
      if (!serverOptions.logger || typeof serverOptions.logger.warn !== 'function') {
        return;
      }
      try {
        const secretsForLog = activeSecrets();
        const safeMessage = sanitizeDeepValue(String(message ?? ''), secretsForLog, {
          singleLine: true,
          omitStack: true,
          diagnostic: true,
        });
        if (meta === undefined) {
          serverOptions.logger.warn(safeMessage);
          return;
        }
        const safeMeta = sanitizeDeepValue(meta, secretsForLog, {
          singleLine: true,
          omitStack: true,
          diagnostic: true,
        });
        serverOptions.logger.warn(safeMessage, safeMeta);
      } catch {
        // Reaction logging is best-effort and must never echo raw SDK errors.
      }
    },
  };

  const failClosedInternal = (message) => ({
    ok: false,
    code: 'INTERNAL_ERROR',
    tool: 'send_decision_card',
    message: sanitizeTemplateDiagnostic(message, activeSecrets()),
  });

  const resolveLiveChatId = (argChatId, validateChatId = isValidChatId) => {
    let chatId = typeof argChatId === 'string' && argChatId !== '' ? argChatId : '';
    if (chatId === '') {
      let defaultChatId = '';
      if (
        configuredConfig &&
        typeof configuredConfig.defaultChatId === 'string' &&
        configuredConfig.defaultChatId.trim() !== ''
      ) {
        defaultChatId = configuredConfig.defaultChatId.trim();
      } else {
        try {
          defaultChatId = resolveDefaultChatId({
            env,
            envFile: serverOptions.envFile,
            cwd: serverOptions.cwd,
            packageRoot: serverOptions.packageRoot,
            existsSync: serverOptions.existsSync,
            readFileSync: serverOptions.readFileSync,
          }).chat_id;
        } catch {
          defaultChatId = '';
        }
      }
      if (validateChatId(defaultChatId)) chatId = defaultChatId;
    }
    return chatId;
  };

  const makeFeedDedupScrubber = (feedDedupOptions, secrets) => (value, fallback) => {
    let message = String(value ?? fallback);
    if (feedDedupOptions !== null) {
      const rawPaths = [
        `${feedDedupOptions.filePath}.d`,
        feedDedupOptions.filePath,
        path.dirname(feedDedupOptions.filePath),
        serverOptions.cwd ?? process.cwd(),
      ];
      const candidates = [
        ...new Set(
          rawPaths.flatMap((entry) =>
            typeof entry === 'string' && entry.length > 0 ? [entry, path.resolve(entry)] : [],
          ),
        ),
      ].sort((a, b) => b.length - a.length);
      for (const candidate of candidates) {
        message = message.split(candidate).join('[REDACTED_PATH]');
      }
      message = message.replace(/\[REDACTED_PATH\](?:[\\/][^\s"'`<>|,;:()[\]{}]*)+/g, '[REDACTED_PATH]');
    }
    return scrubFilesystemPaths(sanitizeTemplateDiagnostic(message, secrets));
  };

  return async function sendDecisionCard(args) {
    const ackArgs = validateAckArguments(args);
    if (ackArgs.error) return ackArgs.error;
    const { ackMessageId, ackLeaseId } = ackArgs;

    const feedValidation = resolveFeedDedupOptions(
      args,
      serverOptions.cwd ?? process.cwd(),
      resolveAllowedRuntimeRoot(),
    );
    if (feedValidation.errors.length > 0) {
      return invalidToolArguments('send_decision_card', feedValidation.errors);
    }
    const feedDedupOptions = feedValidation.enabled ? feedValidation.options : null;

    // Validate caller-supplied `store_path` up front before any compile,
    // config load, channel init, or filesystem side effect.
    const prevalidatedStorePath = args.store_path !== undefined ? resolveStorePath(args.store_path) : null;

    const templateName = args.template;
    const payload = hasOwnInput(args) ? args.input : args.request;

    const intent = args.intent;
    if (intent !== undefined && (typeof intent !== 'string' || !INTENT_KINDS.includes(intent))) {
      return invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.intent',
          why: 'must be one of success, info, warning, error',
        },
      ]);
    }
    const layoutHint = args.layout_hint;
    if (layoutHint !== undefined && !LAYOUT_HINTS.includes(layoutHint)) {
      return invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.layout_hint',
          why: 'must be one of compact, executive, detailed',
        },
      ]);
    }
    const composerAdapterName = args.composer_adapter_name;
    if (
      composerAdapterName !== undefined &&
      (typeof composerAdapterName !== 'string' || composerAdapterName.length === 0 || composerAdapterName.length > 64)
    ) {
      return invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.composer_adapter_name',
          why: 'must be a 1-64 character adapter name',
        },
      ]);
    }

    const rawAllowedApprovers = args.allowed_approvers;
    const preRegisteredChannel = typeof peekChannel === 'function' ? peekChannel() : null;
    const activeChannelId = typeof resolveActiveChannelId === 'function' ? resolveActiveChannelId() : 'feishu';
    const preRegisteredApproverValidator =
      typeof preRegisteredChannel?.validateApproverId === 'function' ? preRegisteredChannel.validateApproverId : null;

    // Always enforce structural bounds (array, non-empty, <= 32, non-blank,
    // no control characters) before compilation. Dry-run previews stay offline
    // using any pre-registered channel validator (or Feishu default). Live
    // sends defer channel-specific format validation until after resolveChannel
    // unless no custom channel is registered and the active channel is default
    // Feishu.
    const preflightApproversError =
      args.dry_run === true
        ? validateAllowedApproversArg(rawAllowedApprovers, { validateApproverId: preRegisteredApproverValidator })
        : preRegisteredChannel === null && activeChannelId === 'feishu'
          ? validateAllowedApproversArg(rawAllowedApprovers)
          : validateAllowedApproversArg(rawAllowedApprovers, { structuralOnly: true });
    if (preflightApproversError) return preflightApproversError;

    let resolvedAdapter = null;
    if (composerAdapterName !== undefined) {
      resolvedAdapter = getRegisteredComposerAdapter(composerAdapterName);
      if (resolvedAdapter === null) {
        return {
          ok: false,
          code: 'UNKNOWN_COMPOSER_ADAPTER',
          message: `composer adapter "${String(composerAdapterName)}" is not registered`,
          hint: 'Register the adapter programmatically at startup (registerComposerAdapter) or omit composer_adapter_name to use the deterministic core composer.',
        };
      }
    }

    const compileSecrets = activeSecrets();
    let catalog = null;
    let template = null;
    let safeName = null;
    if (templateName !== undefined) {
      safeName = safeTemplateName(templateName, compileSecrets);
      catalog = currentCatalog();
      template = catalog.getTemplate(templateName);
      if (!template) {
        return sanitizeTemplateOutward(
          {
            ok: false,
            code: 'UNKNOWN_TEMPLATE',
            template: safeName,
            available_templates: catalog.listTemplates(),
          },
          compileSecrets,
        );
      }
    }

    const compileResult = await compileDecisionPayload({
      catalog,
      templateName: template ? templateName : null,
      template,
      payload,
      secrets: compileSecrets,
      layoutHint,
      adapter: resolvedAdapter,
      hooks: pipelineHooks,
      validateApproverId: preRegisteredApproverValidator,
    });
    if (!compileResult.ok) {
      if (compileResult.kind === 'compile_threw') {
        return sanitizeTemplateErrorEnvelope(
          buildCompileFailureEnvelope({
            template: safeName,
            error: compileResult.error,
            sanitizePayload: false,
          }),
          compileSecrets,
        );
      }
      if (compileResult.kind === 'sanitize_bounds_error') {
        return sanitizeTemplateErrorEnvelope(
          buildSanitizedCompileFailureEnvelope({
            template: safeName,
            code: 'SANITIZED_BOUNDS_ERROR',
            why: sanitizeTemplateDiagnostic(
              compileResult.error instanceof Error
                ? compileResult.error.message
                : 'template result sanitization failed',
              compileSecrets,
            ),
            hint: 'Fix template output so it stays within sanitizable bounds.',
            sanitizePayload: false,
          }),
          compileSecrets,
        );
      }
      if (compileResult.kind === 'template_validation_error') {
        return sanitizeTemplateErrorEnvelope(compileResult.result, compileSecrets);
      }
      if (compileResult.kind === 'invalid_template_result') {
        return sanitizeTemplateErrorEnvelope(
          buildSanitizedCompileFailureEnvelope({
            template: safeName,
            code: 'INVALID_TEMPLATE_RESULT',
            why: compileResult.message,
            hint: compileResult.hint,
            sanitizePayload: false,
          }),
          compileSecrets,
        );
      }
      if (compileResult.kind === 'payload_bounds_error') {
        return failClosedInternal(compileResult.message);
      }
      return {
        ok: false,
        code: 'INVALID_DECISION_REQUEST',
        template: null,
        missing: [],
        errors: compileResult.errors.map((entry) => {
          const field =
            typeof entry.path === 'string' && entry.path.startsWith('$.') ? entry.path.slice(2) : entry.path;
          return {
            field,
            code: entry.code,
            why: entry.message,
            hint: 'Fix the agent_hitl_v1 DecisionRequest field.',
          };
        }),
      };
    }

    const templateField = templateName ?? null;
    if (args.dry_run === true) {
      const decoratedDry = decorateDecisionCard({
        request: compileResult.request,
        card: compileResult.card,
        isTemplate: compileResult.isTemplate,
        allowedApprovers: rawAllowedApprovers,
        intent,
        hooks: pipelineHooks,
        validateApproverId: preRegisteredApproverValidator,
      });
      const dryWarnings = mergeDecisionWarnings(compileResult.warnings, decoratedDry.warnings);
      /** @type {any} */
      const compiledDry = {
        ...compileResult,
        request: decoratedDry.request,
        card: decoratedDry.card,
        ...(dryWarnings.length > 0 ? { warnings: dryWarnings } : {}),
      };
      const preview = {
        ok: true,
        dry_run: true,
        template: templateField,
        request_id: compiledDry.request.request_id,
        card_schema: '2.0',
        request: compiledDry.request,
        card: compiledDry.card,
      };
      if (compiledDry.blocks !== undefined) preview.blocks = compiledDry.blocks;
      if (Array.isArray(compiledDry.warnings) && compiledDry.warnings.length > 0) {
        preview.warnings = compiledDry.warnings;
      }
      try {
        return sanitizeTemplateOutward(preview, activeSecrets());
      } catch {
        return failClosedInternal('sanitized template preview violates outward payload bounds');
      }
    }

    // Reject completely missing chat_id (no explicit arg and no configured/env
    // default) before loading credentials, while deferring channel-specific
    // chat_id format validation until after resolveChannel.
    const rawLiveChatId = resolveLiveChatId(args.chat_id, (value) => typeof value === 'string' && value.trim() !== '');
    if (rawLiveChatId === '') {
      const why =
        activeChannelId && activeChannelId !== 'feishu'
          ? `must be a valid ${activeChannelId} chat id when dry_run is false`
          : 'must be a Feishu chat id (oc_...) when dry_run is false (or set FEISHU_CHAT_ID/LARK_CHAT_ID)';
      return invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.chat_id',
          why,
        },
      ]);
    }

    const resolvedConfig = resolveHandlerConfig(ctx);
    if (!resolvedConfig.ok) {
      return {
        ok: false,
        code: 'CONFIG_ERROR',
        template: templateField === null ? null : safeTemplateName(templateField, resolvedConfig.baseSecrets),
        message: sanitizeTemplateDiagnostic(
          resolvedConfig.error?.message ?? 'configuration error',
          resolvedConfig.baseSecrets,
        ),
      };
    }
    const { config } = resolvedConfig;

    const secrets = activeSecrets();
    const scrubFeedDedupFailure = makeFeedDedupScrubber(feedDedupOptions, secrets);

    // Resolve the active channel adapter BEFORE validating target chat_id and
    // allowed_approvers so non-Feishu adapters validate their own ID formats.
    let channel;
    try {
      channel = await resolveChannel({ config, secrets });
    } catch (error) {
      return {
        ok: false,
        code: 'CHANNEL_INIT_ERROR',
        template: templateField === null ? null : safeTemplateName(templateField, secrets),
        message: sanitizeTemplateDiagnostic(error?.message ?? 'channel initialization failed', secrets),
        ...(ackMessageId !== undefined ? { ack: { ok: false, skipped: true, reason: 'send_failed' } } : {}),
      };
    }

    const supportsDecisionCards =
      channel?.capabilities !== undefined
        ? channel.capabilities?.features?.decision_cards === true
        : typeof channel?.sendDecisionCard === 'function';
    if (!supportsDecisionCards) {
      return {
        ok: false,
        code: 'CHANNEL_UNSUPPORTED_FEATURE',
        tool: 'send_decision_card',
        template: templateField === null ? null : safeTemplateName(templateField, secrets),
        request_id: compileResult.request.request_id,
        message: sanitizeTemplateDiagnostic(
          `Channel "${channel?.id ?? 'unknown'}" does not support decision_cards.`,
          secrets,
        ),
        ...(ackMessageId !== undefined ? { ack: { ok: false, skipped: true, reason: 'send_failed' } } : {}),
      };
    }

    const validateChatId = typeof channel?.validateChatId === 'function' ? channel.validateChatId : isValidChatId;
    const validateApproverId = typeof channel?.validateApproverId === 'function' ? channel.validateApproverId : null;

    const chatId = resolveLiveChatId(args.chat_id, validateChatId);
    if (!validateChatId(chatId)) {
      const why =
        channel?.id && channel.id !== 'feishu'
          ? `must be a valid ${channel.id} chat id when dry_run is false`
          : 'must be a Feishu chat id (oc_...) when dry_run is false (or set FEISHU_CHAT_ID/LARK_CHAT_ID)';
      return invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.chat_id',
          why,
        },
      ]);
    }

    const liveApproversError = validateAllowedApproversArg(rawAllowedApprovers, { validateApproverId });
    if (liveApproversError) return liveApproversError;

    const decorated = decorateDecisionCard({
      request: compileResult.request,
      card: compileResult.card,
      isTemplate: compileResult.isTemplate,
      allowedApprovers: rawAllowedApprovers,
      intent,
      hooks: pipelineHooks,
      validateApproverId,
    });
    const decoratedWarnings = mergeDecisionWarnings(compileResult.warnings, decorated.warnings);
    /** @type {any} */
    const compiled = {
      ...compileResult,
      request: decorated.request,
      card: decorated.card,
      ...(decoratedWarnings.length > 0 ? { warnings: decoratedWarnings } : {}),
    };

    const resanitized = resanitizeCompiledPayloadIfNeeded({
      request: compiled.request,
      card: compiled.card,
      blocks: compiled.blocks,
      isTemplate: compiled.isTemplate,
      sanitizeRaw: true,
      previousSecrets: compileSecrets,
      nextSecrets: secrets,
      hooks: pipelineHooks,
      validateApproverId,
    });
    if (!resanitized.ok) {
      return failClosedInternal(resanitized.message);
    }
    const outboundRequest = resanitized.request;
    const outboundCard = resanitized.card;

    const ackSleep =
      typeof serverOptions.sleep === 'function'
        ? serverOptions.sleep
        : typeof serverOptions.waitSleep === 'function'
          ? serverOptions.waitSleep
          : undefined;
    const ackPreflight = await runInboundAckPreflight({
      config,
      ackMessageId,
      ackLeaseId,
      inboxNow,
      ackSleep,
      inboxScrubber: (text) => scrubConfiguredSecrets(text, activeSecrets()),
      scrubError: scrubInboxErrorText,
    });
    if (!ackPreflight.ok) {
      return {
        ok: false,
        code: ackPreflight.code,
        tool: 'send_decision_card',
        message: ackPreflight.message,
      };
    }
    if (ackPreflight.action === 'none') {
      return {
        ...ackPreflight.idempotentResult,
        tool: 'send_decision_card',
      };
    }
    const ackInbox = ackPreflight.inbox;

    const storePath = prevalidatedStorePath ?? resolveStorePath(args.store_path);
    let feedContext = {};
    if (feedDedupOptions !== null) {
      let feedDedup;
      try {
        feedDedup = createFeedDedup({
          filePath: feedDedupOptions.filePath,
          now: clock,
          cooldownMs: feedDedupOptions.cooldownMs,
          burstWindowMs: feedDedupOptions.burstWindowMs,
          burstCapPerWindow: feedDedupOptions.burstCapPerWindow,
        });
      } catch (error) {
        return invalidToolArguments('send_decision_card', [
          {
            path: 'arguments.feed_dedup',
            why: scrubFeedDedupFailure(error?.message, 'invalid feed_dedup options'),
          },
        ]);
      }
      feedContext = buildFeedDedupContext({
        surfacePrefix: 'mcp',
        feedDedup,
        chatId,
        request: outboundRequest,
        providedDedupKey: feedDedupOptions.providedDedupKey,
      });
    }

    const auditStore = typeof resolveAuditStore === 'function' ? resolveAuditStore({ config }) : null;

    try {
      const outcome = await executeLiveDecisionSend({
        channel,
        request: outboundRequest,
        card: outboundCard,
        chatId,
        storePath,
        now: serverOptions.now,
        intent,
        auditStore,
        feedContext,
        compiledWarnings: compiled.warnings,
        ackMessageId,
        ackLeaseId,
        ackInbox,
        inboxNow,
        config,
        logger: silentReactionLogger,
        skipReaction: false,
        sanitizeReaction: sanitizeReactionOutcome,
        secrets,
      });
      const result = outcome.result;
      if (!outcome.ok) {
        const apiError = result?.error ?? {};
        const code = typeof apiError.code === 'string' && apiError.code.length > 0 ? apiError.code : 'SEND_FAILED';
        const message = scrubFeedDedupFailure(apiError.message, 'Feishu send failed');
        const failure = {
          ok: false,
          code,
          template: templateField === null ? null : safeTemplateName(templateField, secrets),
          request_id: typeof result?.request_id === 'string' ? result.request_id : outboundRequest.request_id,
          message,
        };
        if (result?.persisted === false || result?.delivery === 'orphan') {
          failure.persisted = false;
          failure.delivery =
            typeof result?.delivery === 'string' && result.delivery !== '' ? result.delivery : 'orphan';
          if (typeof result.message_id === 'string') {
            failure.message_id = result.message_id;
          }
          if (typeof result.chat_id === 'string') {
            failure.chat_id = result.chat_id;
          }
          if (typeof result.orphan_card_patched === 'boolean') {
            failure.orphan_card_patched = result.orphan_card_patched;
          }
          if (typeof result.orphan_patch_error === 'string' && result.orphan_patch_error !== '') {
            failure.orphan_patch_error = scrubFeedDedupFailure(result.orphan_patch_error, 'orphan patch failed');
          }
          /** @type {{ code: string; message: string; reason?: string }} */
          const nestedError = { code, message };
          if (typeof apiError.reason === 'string' && apiError.reason !== '') {
            nestedError.reason = scrubFeedDedupFailure(apiError.reason, apiError.reason);
          }
          failure.error = nestedError;
        }
        if (outcome.ack !== undefined) {
          failure.ack = outcome.ack;
        }
        return failure;
      }

      if (outcome.suppressed && outcome.feedWarning) {
        const feedWarning = outcome.feedWarning;
        const warningPayload = {
          ok: true,
          dry_run: false,
          template: templateField,
          request_id: result.request_id ?? outboundRequest.request_id,
          card_schema: '2.0',
          warnings: [
            {
              code: feedWarning.code,
              reason: feedWarning.reason,
              suppressed_count: feedWarning.suppressed_count ?? 0,
              next_allowed_at: feedWarning.next_allowed_at ?? null,
            },
          ],
        };
        if (Array.isArray(compiled.warnings) && compiled.warnings.length > 0) {
          warningPayload.warnings = [...compiled.warnings, ...warningPayload.warnings];
        }
        if (outcome.ack !== undefined) {
          warningPayload.ack = outcome.ack;
        }
        return warningPayload;
      }

      const responsePayload = {
        ok: true,
        dry_run: false,
        template: templateField,
        request_id: result.request_id ?? outboundRequest.request_id,
        message_id: result.message_id,
        card_schema: '2.0',
      };
      if (outcome.warnings.length > 0) {
        responsePayload.warnings = outcome.warnings;
      }
      if (result.superseded_request_ids !== undefined) {
        responsePayload.superseded_request_ids = result.superseded_request_ids;
      }
      if (result.superseded_patch_errors !== undefined) {
        responsePayload.superseded_patch_errors = result.superseded_patch_errors;
      }
      if (outcome.ack !== undefined) {
        responsePayload.ack = outcome.ack;
      }
      if (outcome.reaction !== undefined) {
        responsePayload.reaction = outcome.reaction;
      }
      return responsePayload;
    } catch (error) {
      return {
        ok: false,
        code: 'SEND_FAILED',
        template: templateField === null ? null : safeTemplateName(templateField, secrets),
        request_id: outboundRequest.request_id,
        message: scrubFeedDedupFailure(error?.message, 'Feishu send failed'),
        ...(ackMessageId !== undefined ? { ack: { ok: false, skipped: true, reason: 'send_failed' } } : {}),
      };
    }
  };
}
