/**
 * Thin MCP adapter for `send_decision_card`.
 *
 * Owns MCP argument validation, dry-run preview envelopes, and MCP error
 * mapping while delegating outbound compilation, card decoration, `feed_dedup`
 * context building, and inbound ACK lifecycle to `src/decision-pipeline.mjs`.
 */

import path from 'node:path';

import {
  isValidChatId,
  loadConfig,
  resolveDefaultChatId,
} from '../../config.mjs';
import {
  buildFeedDedupContext,
  compileDecisionPayload,
  decorateDecisionCard,
  finalizeInboundAck,
  resanitizeCompiledPayloadIfNeeded,
  runInboundAckPreflight,
} from '../../decision-pipeline.mjs';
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
import {
  sanitizeDeepValue,
  scrubFilesystemPaths,
} from '../sanitize.mjs';
import { LAYOUT_HINTS } from '../schemas.mjs';
import { invalidToolArguments, isPlainObject } from '../validator.mjs';

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const ALLOWED_APPROVER_RE = /^ou_[A-Za-z0-9_-]{6,64}$/;

const FEED_DEDUP_KEYS = Object.freeze([
  'file_path',
  'dedup_key',
  'cooldown_ms',
  'burst_window_ms',
  'burst_cap_per_window',
]);

function hasOwnInput(args) {
  return Object.prototype.hasOwnProperty.call(args, 'input');
}

function compileFailure(template, error) {
  const firstLine = (value, fallback) => {
    const text =
      typeof value === 'string' && value.trim() !== '' ? value : fallback;
    return text.split('\n')[0];
  };
  const entries =
    Array.isArray(error?.errors) && error.errors.length > 0
      ? error.errors.map((entry) => ({
          field: typeof entry?.path === 'string' ? entry.path : '$',
          code:
            typeof entry?.code === 'string' && entry.code.length > 0
              ? entry.code
              : 'COMPILE_ERROR',
          why: firstLine(entry?.message, 'template compilation failed'),
          hint: 'Fix template input or template output to satisfy the safe semantic blocks contract.',
        }))
      : [
          {
            field: '$',
            code: 'TEMPLATE_COMPILE_ERROR',
            why: firstLine(error?.message, 'template compilation failed'),
            hint: 'Fix template input or template output to satisfy the safe semantic blocks contract.',
          },
        ];
  return {
    ok: false,
    code: 'TEMPLATE_COMPILE_ERROR',
    template,
    missing: [],
    errors: entries,
  };
}

function validateAckArguments(args) {
  const rawAckMessageId = args.ack_message_id;
  const rawAckLeaseId = args.ack_lease_id;
  if (rawAckLeaseId !== undefined && rawAckMessageId === undefined) {
    return {
      error: invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.ack_lease_id',
          why: 'is allowed only together with ack_message_id',
        },
      ]),
    };
  }
  if (rawAckMessageId === undefined) {
    return { ackMessageId: undefined, ackLeaseId: undefined };
  }
  if (args.dry_run === true) {
    return {
      error: invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.ack_message_id',
          why: 'is not allowed with dry_run: true',
        },
      ]),
    };
  }
  if (
    typeof rawAckMessageId !== 'string' ||
    rawAckMessageId.length < 1 ||
    rawAckMessageId.length > 256 ||
    rawAckMessageId.trim() === '' ||
    CONTROL_CHAR_RE.test(rawAckMessageId)
  ) {
    return {
      error: invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.ack_message_id',
          why: 'must be a non-blank message id of at most 256 characters without control characters',
        },
      ]),
    };
  }
  if (
    rawAckLeaseId !== undefined &&
    (typeof rawAckLeaseId !== 'string' ||
      rawAckLeaseId.length < 1 ||
      rawAckLeaseId.length > 128 ||
      rawAckLeaseId.trim() === '' ||
      CONTROL_CHAR_RE.test(rawAckLeaseId))
  ) {
    return {
      error: invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.ack_lease_id',
          why: 'must be a non-blank lease id of at most 128 characters without control characters',
        },
      ]),
    };
  }
  return { ackMessageId: rawAckMessageId, ackLeaseId: rawAckLeaseId };
}

function validateAllowedApproversArg(rawAllowedApprovers) {
  if (rawAllowedApprovers === undefined || rawAllowedApprovers === null) {
    return null;
  }
  if (!Array.isArray(rawAllowedApprovers)) {
    return invalidToolArguments('send_decision_card', [
      {
        path: 'arguments.allowed_approvers',
        why: 'must be an array of open_ids',
      },
    ]);
  }
  if (rawAllowedApprovers.length === 0) {
    return invalidToolArguments('send_decision_card', [
      {
        path: 'arguments.allowed_approvers',
        why: 'must be a non-empty array',
      },
    ]);
  }
  if (rawAllowedApprovers.length > 32) {
    return invalidToolArguments('send_decision_card', [
      {
        path: 'arguments.allowed_approvers',
        why: 'supports at most 32 open_ids',
      },
    ]);
  }
  for (const entry of rawAllowedApprovers) {
    if (
      typeof entry !== 'string' ||
      !ALLOWED_APPROVER_RE.test(entry.trim()) ||
      entry.trim() === ''
    ) {
      return invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.allowed_approvers',
          why: 'entries must match ^ou_[A-Za-z0-9_-]{6,64}$',
        },
      ]);
    }
  }
  return null;
}

function resolveFeedDedupOptions(args, cwd, allowedRoot) {
  if (
    !Object.prototype.hasOwnProperty.call(args, 'feed_dedup') ||
    args.feed_dedup === undefined
  ) {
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
  if (!Object.prototype.hasOwnProperty.call(raw, 'file_path')) {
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
        why: contained.why,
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
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < min ||
      value > max
    ) {
      errors.push({
        path: `arguments.feed_dedup.${key}`,
        why: `must be an integer between ${min} and ${max}`,
      });
    }
  };
  checkIntegerInRange('cooldown_ms', 0, 86400000);
  checkIntegerInRange('burst_window_ms', 0, 604800000);
  checkIntegerInRange('burst_cap_per_window', 1, 1000);
  const cooldownMs =
    raw.cooldown_ms === undefined ? DEFAULT_COOLDOWN_MS : raw.cooldown_ms;
  const burstWindowMs =
    raw.burst_window_ms === undefined
      ? DEFAULT_BURST_WINDOW_MS
      : raw.burst_window_ms;
  const burstCapPerWindow =
    raw.burst_cap_per_window === undefined
      ? DEFAULT_BURST_CAP_PER_WINDOW
      : raw.burst_cap_per_window;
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
    hasChannel,
    resolveChannel,
    sanitizer: {
      rememberConfig,
      activeSecrets,
      scrubInboxErrorText,
      safeTemplateName,
      sanitizeTemplateOutward,
      sanitizeTemplateErrorEnvelope,
    },
  } = ctx;

  const pipelineHooks = serverOptions.pipelineHooks;

  const sanitizeReactionOutcome = (outcome) => {
    if (!outcome || typeof outcome !== 'object') {
      return { ok: false, removed: 0, added: 0, errors: [] };
    }
    try {
      return sanitizeDeepValue(
        {
          ok: outcome.ok === true,
          removed: Number.isFinite(outcome.removed) ? outcome.removed : 0,
          added: Number.isFinite(outcome.added) ? outcome.added : 0,
          errors: Array.isArray(outcome.errors) ? outcome.errors : [],
        },
        activeSecrets(),
        { diagnostic: true },
      );
    } catch {
      return { ok: false, removed: 0, added: 0, errors: [] };
    }
  };

  const silentReactionLogger = {
    warn(message, meta) {
      if (
        !serverOptions.logger ||
        typeof serverOptions.logger.warn !== 'function'
      ) {
        return;
      }
      try {
        const secretsForLog = activeSecrets();
        const safeMessage = sanitizeDeepValue(
          String(message ?? ''),
          secretsForLog,
          { singleLine: true, omitStack: true, diagnostic: true },
        );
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

  const resolveLiveChatId = (argChatId) => {
    let chatId =
      typeof argChatId === 'string' && argChatId !== '' ? argChatId : '';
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
      if (isValidChatId(defaultChatId)) chatId = defaultChatId;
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
            typeof entry === 'string' && entry.length > 0
              ? [entry, path.resolve(entry)]
              : [],
          ),
        ),
      ].sort((a, b) => b.length - a.length);
      for (const candidate of candidates) {
        message = message.split(candidate).join('[REDACTED_PATH]');
      }
      message = message.replace(
        /\[REDACTED_PATH\](?:[\\/][^\s"'`<>|,;:()[\]{}]*)+/g,
        '[REDACTED_PATH]',
      );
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
    const feedDedupOptions = feedValidation.enabled
      ? feedValidation.options
      : null;

    // Validate caller-supplied `store_path` up front before any compile,
    // config load, channel init, or filesystem side effect.
    const prevalidatedStorePath =
      args.store_path !== undefined ? resolveStorePath(args.store_path) : null;

    const templateName = args.template;
    const payload = hasOwnInput(args) ? args.input : args.request;

    const intent = args.intent;
    if (
      intent !== undefined &&
      (typeof intent !== 'string' || !INTENT_KINDS.includes(intent))
    ) {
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
      (typeof composerAdapterName !== 'string' ||
        composerAdapterName.length === 0 ||
        composerAdapterName.length > 64)
    ) {
      return invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.composer_adapter_name',
          why: 'must be a 1-64 character adapter name',
        },
      ]);
    }

    const rawAllowedApprovers = args.allowed_approvers;
    const approversError = validateAllowedApproversArg(rawAllowedApprovers);
    if (approversError) return approversError;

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
    });
    if (!compileResult.ok) {
      if (compileResult.kind === 'compile_threw') {
        return sanitizeTemplateErrorEnvelope(
          compileFailure(safeName, compileResult.error),
          compileSecrets,
        );
      }
      if (compileResult.kind === 'sanitize_bounds_error') {
        return sanitizeTemplateErrorEnvelope(
          {
            ok: false,
            code: 'TEMPLATE_COMPILE_ERROR',
            template: safeName,
            missing: [],
            errors: [
              {
                field: '$',
                code: 'SANITIZED_BOUNDS_ERROR',
                why: sanitizeTemplateDiagnostic(
                  compileResult.error instanceof Error
                    ? compileResult.error.message
                    : 'template result sanitization failed',
                  compileSecrets,
                ),
                hint: 'Fix template output so it stays within sanitizable bounds.',
              },
            ],
          },
          compileSecrets,
        );
      }
      if (compileResult.kind === 'template_validation_error') {
        return sanitizeTemplateErrorEnvelope(
          compileResult.result,
          compileSecrets,
        );
      }
      if (compileResult.kind === 'invalid_template_result') {
        return sanitizeTemplateErrorEnvelope(
          {
            ok: false,
            code: 'TEMPLATE_COMPILE_ERROR',
            template: safeName,
            missing: [],
            errors: [
              {
                field: '$',
                code: 'INVALID_TEMPLATE_RESULT',
                why: compileResult.message,
                hint: compileResult.hint,
              },
            ],
          },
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
            typeof entry.path === 'string' && entry.path.startsWith('$.')
              ? entry.path.slice(2)
              : entry.path;
          return {
            field,
            code: entry.code,
            why: entry.message,
            hint: 'Fix the agent_hitl_v1 DecisionRequest field.',
          };
        }),
      };
    }

    const decorated = decorateDecisionCard({
      request: compileResult.request,
      card: compileResult.card,
      isTemplate: compileResult.isTemplate,
      allowedApprovers: rawAllowedApprovers,
      intent,
      hooks: pipelineHooks,
    });
    const compiled = {
      ...compileResult,
      request: decorated.request,
      card: decorated.card,
    };

    const templateField = templateName ?? null;
    if (args.dry_run === true) {
      const preview = {
        ok: true,
        dry_run: true,
        template: templateField,
        request_id: compiled.request.request_id,
        card_schema: '2.0',
        request: compiled.request,
        card: compiled.card,
      };
      if (compiled.blocks !== undefined) preview.blocks = compiled.blocks;
      if (Array.isArray(compiled.warnings) && compiled.warnings.length > 0) {
        preview.warnings = compiled.warnings;
      }
      try {
        return sanitizeTemplateOutward(preview, activeSecrets());
      } catch {
        return failClosedInternal(
          'sanitized template preview violates outward payload bounds',
        );
      }
    }

    const chatId = resolveLiveChatId(args.chat_id);
    if (!isValidChatId(chatId)) {
      return invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.chat_id',
          why: 'must be a Feishu chat id (oc_...) when dry_run is false (or set FEISHU_CHAT_ID/LARK_CHAT_ID)',
        },
      ]);
    }
    const hasPreRegisteredChannel =
      typeof hasChannel === 'function' && hasChannel();

    const baseSecrets = activeSecrets();
    let config = null;
    try {
      config =
        configuredConfig ??
        loadConfig({
          env,
          envFile: serverOptions.envFile,
          requireWebhook: false,
        });
      rememberConfig(config);
    } catch (error) {
      if (!hasPreRegisteredChannel) {
        return {
          ok: false,
          code: 'CONFIG_ERROR',
          template:
            templateField === null
              ? null
              : safeTemplateName(templateField, baseSecrets),
          message: sanitizeTemplateDiagnostic(
            error?.message ?? 'configuration error',
            baseSecrets,
          ),
        };
      }
    }

    const secrets = activeSecrets();
    const scrubFeedDedupFailure = makeFeedDedupScrubber(
      feedDedupOptions,
      secrets,
    );

    const resanitized = resanitizeCompiledPayloadIfNeeded({
      request: compiled.request,
      card: compiled.card,
      blocks: compiled.blocks,
      isTemplate: compiled.isTemplate,
      sanitizeRaw: true,
      previousSecrets: compileSecrets,
      nextSecrets: secrets,
      hooks: pipelineHooks,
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

    let channel;
    try {
      channel = await resolveChannel({ config, secrets });
    } catch (error) {
      return {
        ok: false,
        code: 'CHANNEL_INIT_ERROR',
        template:
          templateField === null
            ? null
            : safeTemplateName(templateField, secrets),
        message: sanitizeTemplateDiagnostic(
          error?.message ?? 'channel initialization failed',
          secrets,
        ),
        ...(ackMessageId !== undefined
          ? { ack: { ok: false, skipped: true, reason: 'send_failed' } }
          : {}),
      };
    }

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
            why: scrubFeedDedupFailure(
              error?.message,
              'invalid feed_dedup options',
            ),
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

    try {
      const result = await channel.sendDecisionCard({
        request: outboundRequest,
        chatId,
        storePath,
        card: outboundCard,
        now: serverOptions.now,
        ...(intent !== undefined ? { intent } : {}),
        ...feedContext,
      });
      if (!result || result.ok !== true) {
        const apiError = result?.error ?? {};
        const code =
          typeof apiError.code === 'string' && apiError.code.length > 0
            ? apiError.code
            : 'SEND_FAILED';
        const failure = {
          ok: false,
          code,
          template:
            templateField === null
              ? null
              : safeTemplateName(templateField, secrets),
          request_id:
            typeof result?.request_id === 'string'
              ? result.request_id
              : outboundRequest.request_id,
          message: scrubFeedDedupFailure(
            apiError.message,
            'Feishu send failed',
          ),
        };
        if (result?.persisted === false) {
          failure.persisted = false;
          if (typeof result.message_id === 'string') {
            failure.message_id = result.message_id;
          }
          if (typeof result.chat_id === 'string') {
            failure.chat_id = result.chat_id;
          }
          if (typeof result.orphan_card_patched === 'boolean') {
            failure.orphan_card_patched = result.orphan_card_patched;
          }
          if (
            typeof result.orphan_patch_error === 'string' &&
            result.orphan_patch_error !== ''
          ) {
            failure.orphan_patch_error = scrubFeedDedupFailure(
              result.orphan_patch_error,
              'orphan patch failed',
            );
          }
        }
        if (ackMessageId !== undefined) {
          failure.ack = { ok: false, skipped: true, reason: 'send_failed' };
        }
        return failure;
      }

      const feedWarning = Array.isArray(result.warnings)
        ? result.warnings.find(
            (entry) =>
              entry &&
              (entry.code === 'FEED_SUPPRESSED' ||
                entry.code === 'FEED_COALESCED'),
          )
        : undefined;
      if (feedWarning) {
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
        if (
          Array.isArray(compiled.warnings) &&
          compiled.warnings.length > 0
        ) {
          warningPayload.warnings = [
            ...compiled.warnings,
            ...warningPayload.warnings,
          ];
        }
        if (ackMessageId !== undefined) {
          warningPayload.ack = {
            ok: false,
            skipped: true,
            reason: 'feed_suppressed',
          };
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
      const compiledWarnings = Array.isArray(compiled.warnings)
        ? compiled.warnings
        : [];
      const transportWarnings = Array.isArray(result.warnings)
        ? result.warnings
        : [];
      if (compiledWarnings.length > 0 || transportWarnings.length > 0) {
        responsePayload.warnings = [...compiledWarnings, ...transportWarnings];
      }
      if (result.superseded_request_ids !== undefined) {
        responsePayload.superseded_request_ids = result.superseded_request_ids;
      }
      if (result.superseded_patch_errors !== undefined) {
        responsePayload.superseded_patch_errors =
          result.superseded_patch_errors;
      }

      if (ackMessageId !== undefined) {
        const finalized = await finalizeInboundAck({
          ackInbox,
          ackMessageId,
          ackLeaseId,
          inboxNow,
          channel,
          config,
          logger: silentReactionLogger,
          skipReaction: false,
          sanitizeReaction: sanitizeReactionOutcome,
        });
        responsePayload.ack = finalized.ack;
        if (finalized.warning) {
          responsePayload.warnings = [
            ...(Array.isArray(responsePayload.warnings)
              ? responsePayload.warnings
              : []),
            finalized.warning,
          ];
        }
        responsePayload.reaction = finalized.reaction;
      }
      return responsePayload;
    } catch (error) {
      return {
        ok: false,
        code: 'SEND_FAILED',
        template:
          templateField === null
            ? null
            : safeTemplateName(templateField, secrets),
        request_id: outboundRequest.request_id,
        message: scrubFeedDedupFailure(
          error?.message,
          'Feishu send failed',
        ),
        ...(ackMessageId !== undefined
          ? { ack: { ok: false, skipped: true, reason: 'send_failed' } }
          : {}),
      };
    }
  };
}
