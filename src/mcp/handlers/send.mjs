/**
 * MCP handler for `send_decision_card` (template compilation, raw requests,
 * dry-run preview, allowed_approvers badge, intent override, and feed dedup).
 */

import path from 'node:path';

import { validateBlocks } from '../../blocks.mjs';
import { createFeishuChannel } from '../../channels/feishu.mjs';
import {
  DEFAULT_ACK_EMOJI,
  DEFAULT_DONE_EMOJI,
  isValidChatId,
  loadConfig,
  resolveDefaultChatId,
} from '../../config.mjs';
import {
  createFeedDedup,
  DEFAULT_BURST_CAP_PER_WINDOW,
  DEFAULT_BURST_WINDOW_MS,
  DEFAULT_COOLDOWN_MS,
} from '../../feed-dedup.mjs';
import {
  attachAuthorizationBadgeToCard,
  renderDecisionCard,
} from '../../hitl-card.mjs';
import { validateDecisionRequest } from '../../hitl-protocol.mjs';
import { INTENT_KINDS, headerTemplateForIntent } from '../../im-capability.mjs';
import { commitInboundAck, waitForAckablePreflight } from '../../inbound-ack.mjs';
import { createConfiguredInbox } from '../../inbox-consumer.mjs';
import { completeMessageReaction } from '../../reactions.mjs';
import { createFeishuClient, loadSdk } from '../../sdk.mjs';
import { scrubConfiguredSecrets } from '../../secret-scrub.mjs';
import {
  PR_REVIEW_TEMPLATE,
  compilePrReviewInputAsync,
} from '../../templates/pr-review.mjs';
import {
  sanitizeTemplateDiagnostic,
  sanitizeTemplatePayload,
} from '../../templates/sanitize.mjs';
import { getRegisteredComposerAdapter } from '../../ui-composer.mjs';
import {
  sanitizeDeepValue,
  scrubFilesystemPaths,
} from '../sanitize.mjs';
import { LAYOUT_HINTS } from '../schemas.mjs';
import { invalidToolArguments, isPlainObject } from '../validator.mjs';

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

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

function applyIntentToCard(card, intent) {
  if (intent === undefined) return card;
  const mapped = headerTemplateForIntent(intent);
  return {
    ...card,
    header: {
      ...(card && typeof card.header === 'object' && card.header !== null
        ? card.header
        : {}),
      template: mapped,
    },
  };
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

function checkTemplateDecisionRequest(request) {
  if (isPlainObject(request) && request.protocol === 'agent_hitl_v1') {
    const legacy = { ...request };
    delete legacy.protocol;
    return validateDecisionRequest(legacy);
  }
  return validateDecisionRequest(request);
}

function isValidTemplateCard(card) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return false;
  if (card.schema !== '2.0') return false;
  const titleContent = card.header?.title?.content;
  if (typeof titleContent === 'string' && titleContent.length > 200) {
    return false;
  }
  return true;
}

export function createSendHandler(ctx) {
  const {
    env,
    configuredConfig,
    serverOptions,
    currentCatalog,
    clock,
    inboxNow,
    resolveStorePath,
    sanitizer: {
      rememberConfig,
      activeSecrets,
      scrubInboxErrorText,
      safeTemplateName,
      sanitizeTemplateOutward,
      sanitizeTemplateErrorEnvelope,
    },
  } = ctx;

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
          {
            singleLine: true,
            omitStack: true,
            diagnostic: true,
          },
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

  const resolveFeedDedupOptions = (args) => {
    if (
      !Object.prototype.hasOwnProperty.call(args, 'feed_dedup') ||
      args.feed_dedup === undefined
    ) {
      return { enabled: false, errors: [], options: null };
    }
    const errors = [];
    const raw = args.feed_dedup;
    if (!isPlainObject(raw)) {
      errors.push({
        path: 'arguments.feed_dedup',
        why: 'must be an object',
      });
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
    } else if (typeof raw.file_path !== 'string') {
      errors.push({
        path: 'arguments.feed_dedup.file_path',
        why: 'must be a non-empty string of at most 4096 characters without control characters',
      });
    } else if (
      raw.file_path.trim() === '' ||
      raw.file_path.length > 4096 ||
      CONTROL_CHAR_RE.test(raw.file_path)
    ) {
      errors.push({
        path: 'arguments.feed_dedup.file_path',
        why: 'must be a non-empty string of at most 4096 characters without control characters',
      });
    } else {
      resolvedFilePath = path.resolve(
        serverOptions.cwd ?? process.cwd(),
        raw.file_path,
      );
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
  };

  return async function sendDecisionCard(args) {
    // v1.1.0 Layer ② (REQ-V11-010 / AC-26): validate the additive optional ACK
    // fields before any fs/network access. Schema maxLengths are enforced by
    // the generic validator; trimmed/non-control and combination rules live
    // here so the closed schema stays free of an om_ regex.
    let ackMessageId;
    let ackLeaseId;
    {
      const rawAckMessageId = args.ack_message_id;
      const rawAckLeaseId = args.ack_lease_id;
      if (rawAckLeaseId !== undefined && rawAckMessageId === undefined) {
        return invalidToolArguments('send_decision_card', [
          {
            path: 'arguments.ack_lease_id',
            why: 'is allowed only together with ack_message_id',
          },
        ]);
      }
      if (rawAckMessageId !== undefined) {
        if (args.dry_run === true) {
          return invalidToolArguments('send_decision_card', [
            {
              path: 'arguments.ack_message_id',
              why: 'is not allowed with dry_run: true',
            },
          ]);
        }
        if (
          typeof rawAckMessageId !== 'string' ||
          rawAckMessageId.length < 1 ||
          rawAckMessageId.length > 256 ||
          rawAckMessageId.trim() === '' ||
          CONTROL_CHAR_RE.test(rawAckMessageId)
        ) {
          return invalidToolArguments('send_decision_card', [
            {
              path: 'arguments.ack_message_id',
              why: 'must be a non-blank message id of at most 256 characters without control characters',
            },
          ]);
        }
        if (
          rawAckLeaseId !== undefined &&
          (typeof rawAckLeaseId !== 'string' ||
            rawAckLeaseId.length < 1 ||
            rawAckLeaseId.length > 128 ||
            rawAckLeaseId.trim() === '' ||
            CONTROL_CHAR_RE.test(rawAckLeaseId))
        ) {
          return invalidToolArguments('send_decision_card', [
            {
              path: 'arguments.ack_lease_id',
              why: 'must be a non-blank lease id of at most 128 characters without control characters',
            },
          ]);
        }
        ackMessageId = rawAckMessageId;
        ackLeaseId = rawAckLeaseId;
      }
    }
    const feedValidation = resolveFeedDedupOptions(args);
    if (feedValidation.errors.length > 0) {
      return invalidToolArguments('send_decision_card', feedValidation.errors);
    }
    const feedDedupOptions = feedValidation.enabled
      ? feedValidation.options
      : null;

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
    if (
      rawAllowedApprovers !== undefined &&
      rawAllowedApprovers !== null
    ) {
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
          !/^ou_[A-Za-z0-9_-]{6,64}$/.test(entry.trim()) ||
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
    }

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

    let compiled;
    if (templateName !== undefined) {
      const secrets = activeSecrets();
      const safeName = safeTemplateName(templateName, secrets);
      const catalog = currentCatalog();
      const template = catalog.getTemplate(templateName);
      if (!template) {
        return sanitizeTemplateOutward(
          {
            ok: false,
            code: 'UNKNOWN_TEMPLATE',
            template: safeName,
            available_templates: catalog.listTemplates(),
          },
          secrets,
        );
      }
      let rawCompiled;
      try {
        if (template.name === PR_REVIEW_TEMPLATE && resolvedAdapter !== null) {
          rawCompiled = await compilePrReviewInputAsync(payload, {
            secrets,
            layoutHint,
            adapter: resolvedAdapter,
          });
        } else {
          rawCompiled = template.compile(payload, {
            secrets,
            layoutHint,
            adapter: resolvedAdapter,
          });
        }
      } catch (error) {
        return sanitizeTemplateErrorEnvelope(
          compileFailure(safeName, error),
          secrets,
        );
      }
      try {
        compiled = sanitizeTemplateOutward(rawCompiled, secrets);
      } catch (error) {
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
                  error instanceof Error
                    ? error.message
                    : 'template result sanitization failed',
                  secrets,
                ),
                hint: 'Fix template output so it stays within sanitizable bounds.',
              },
            ],
          },
          secrets,
        );
      }
      if (
        !compiled ||
        typeof compiled !== 'object' ||
        Array.isArray(compiled)
      ) {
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
                why: 'template compile() must return a result object',
                hint: 'Return { ok: true, request, card, blocks } or a structured { ok: false, code, template, missing } object.',
              },
            ],
          },
          secrets,
        );
      }
      if (compiled.ok === false) {
        return sanitizeTemplateErrorEnvelope(compiled, secrets);
      }
      if (compiled.ok !== true || !compiled.request || !compiled.card) {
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
                why: 'template compile() did not return request and card',
                hint: 'Successful template compiles must include request and card objects.',
              },
            ],
          },
          secrets,
        );
      }
      const requestCheck = checkTemplateDecisionRequest(compiled.request);
      if (!requestCheck.ok) {
        return failClosedInternal(
          'sanitized template request violates agent_hitl_v1 bounds',
        );
      }
      if (compiled.blocks !== undefined) {
        const blocksCheck = validateBlocks(compiled.blocks);
        if (!blocksCheck.ok) {
          return failClosedInternal(
            'sanitized template blocks violate safe semantic blocks bounds',
          );
        }
      }
      if (!isValidTemplateCard(compiled.card)) {
        return failClosedInternal(
          'sanitized template card violates Card 2.0 bounds',
        );
      }
    } else {
      const validated = validateDecisionRequest(payload);
      if (!validated.ok) {
        return {
          ok: false,
          code: 'INVALID_DECISION_REQUEST',
          template: null,
          missing: [],
          errors: validated.errors.map((entry) => {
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
      compiled = {
        ok: true,
        request: validated.request,
        card: renderDecisionCard(validated.request),
      };
    }

    const templateField = templateName ?? null;
    if (
      rawAllowedApprovers !== undefined &&
      rawAllowedApprovers !== null &&
      compiled.request
    ) {
      const normalizedApprovers = [
        ...new Set(rawAllowedApprovers.map((entry) => entry.trim())),
      ];
      const updatedRequest = {
        ...compiled.request,
        allowed_approvers: normalizedApprovers,
      };
      // Preserve template-compiled Card 2.0 elements when attaching the
      // authorization badge; only raw requests re-render via renderDecisionCard.
      const updatedCard =
        templateName !== undefined
          ? attachAuthorizationBadgeToCard(compiled.card)
          : renderDecisionCard(
              updatedRequest,
              intent === undefined ? {} : { intent },
            );
      compiled = {
        ...compiled,
        request: updatedRequest,
        card: updatedCard,
      };
    }
    if (intent !== undefined) {
      compiled = {
        ...compiled,
        card: applyIntentToCard(compiled.card, intent),
      };
    }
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

    let chatId =
      typeof args.chat_id === 'string' && args.chat_id !== '' ? args.chat_id : '';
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
    if (!isValidChatId(chatId)) {
      return invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.chat_id',
          why: 'must be a Feishu chat id (oc_...) when dry_run is false (or set FEISHU_CHAT_ID/LARK_CHAT_ID)',
        },
      ]);
    }
    const baseSecrets = activeSecrets();
    let config;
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

    const secrets = activeSecrets();
    const scrubFeedDedupFailure = (value, fallback) => {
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

    let outboundRequest;
    let outboundCard;
    let outboundBlocks;
    try {
      outboundRequest = sanitizeTemplatePayload(compiled.request, secrets);
      outboundCard = sanitizeTemplatePayload(compiled.card, secrets);
      if (compiled.blocks !== undefined) {
        outboundBlocks = sanitizeTemplatePayload(compiled.blocks, secrets);
      }
    } catch {
      return failClosedInternal(
        'sanitized template payload violates outward bounds',
      );
    }
    if (!checkTemplateDecisionRequest(outboundRequest).ok) {
      return failClosedInternal(
        'sanitized template request violates agent_hitl_v1 bounds',
      );
    }
    if (
      outboundBlocks !== undefined &&
      !validateBlocks(outboundBlocks).ok
    ) {
      return failClosedInternal(
        'sanitized template blocks violate safe semantic blocks bounds',
      );
    }
    if (!isValidTemplateCard(outboundCard)) {
      return failClosedInternal(
        'sanitized template card violates Card 2.0 bounds',
      );
    }
    // v1.1.0 Layer ② (REQ-V11-010 / AC-26): read-only, fail-closed preflight
    // after config + card validation and BEFORE any SDK/client/channel call,
    // Feishu send, store write, or inbox mutation. `ensure:false` maps to the
    // baseline inbox `ensureDir:false`; `inboxNow` is a dedicated epoch-ms
    // clock (never the ISO `now` used by the store).
    let ackInbox = null;
    if (ackMessageId !== undefined) {
      try {
        ackInbox = createConfiguredInbox(config, {
          now: inboxNow,
          scrubber: (text) => scrubConfiguredSecrets(text, activeSecrets()),
          ensure: false,
        });
      } catch (error) {
        const code =
          typeof error?.code === 'string' && error.code.startsWith('INBOX_')
            ? error.code
            : 'INBOX_NOT_CONFIGURED';
        return {
          ok: false,
          code,
          tool: 'send_decision_card',
          message: scrubInboxErrorText(
            error?.message ??
              'INBOX_NOT_CONFIGURED: AGENT_LARK_INBOUND_INBOX_DIR is not configured.',
          ),
        };
      }
      const ackSleep =
        typeof serverOptions.sleep === 'function'
          ? serverOptions.sleep
          : typeof serverOptions.waitSleep === 'function'
            ? serverOptions.waitSleep
            : undefined;
      const preflight = await waitForAckablePreflight({
        inbox: ackInbox,
        messageId: ackMessageId,
        ...(ackLeaseId !== undefined ? { leaseId: ackLeaseId } : {}),
        now: inboxNow,
        ...(ackSleep !== undefined ? { sleep: ackSleep } : {}),
      });
      if (!preflight.ok) {
        return {
          ok: false,
          code:
            typeof preflight.code === 'string'
              ? preflight.code
              : 'INBOX_ERROR',
          tool: 'send_decision_card',
          message: scrubInboxErrorText(
            preflight.message ?? 'Inbound ACK preflight failed.',
          ),
        };
      }
      if (preflight.action === 'none') {
        return {
          ok: true,
          idempotent: true,
          skipped: true,
          reason: 'already_acked',
          tool: 'send_decision_card',
          ack: {
            ok: true,
            message_id: ackMessageId,
            status: 'already_acked',
          },
        };
      }
    }
    let channel;
    let client;
    try {
      const sdk = serverOptions.sdk ?? (await loadSdk());
      client = serverOptions.client ?? createFeishuClient(sdk, config);
      channel = createFeishuChannel({ client, secrets });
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

    const storePath = resolveStorePath(args.store_path);
    if (rawAllowedApprovers !== undefined && rawAllowedApprovers !== null) {
      outboundRequest = {
        ...outboundRequest,
        allowed_approvers: [
          ...new Set(rawAllowedApprovers.map((entry) => entry.trim())),
        ],
      };
      try {
        const badgedCard =
          templateName !== undefined
            ? attachAuthorizationBadgeToCard(outboundCard)
            : renderDecisionCard(
                outboundRequest,
                intent === undefined ? {} : { intent },
              );
        outboundCard = sanitizeTemplatePayload(badgedCard, secrets);
      } catch {
        return {
          ...failClosedInternal(
            're-rendered card after allowed_approvers attach violates Card 2.0 bounds',
          ),
          ...(ackMessageId !== undefined
            ? { ack: { ok: false, skipped: true, reason: 'send_failed' } }
            : {}),
        };
      }
      if (!isValidTemplateCard(outboundCard)) {
        return {
          ...failClosedInternal(
            're-rendered card after allowed_approvers attach violates Card 2.0 bounds',
          ),
          ...(ackMessageId !== undefined
            ? { ack: { ok: false, skipped: true, reason: 'send_failed' } }
            : {}),
        };
      }
    }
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
      feedContext = {
        feedDedup,
        feedChatId: chatId,
        feedDedupKey:
          feedDedupOptions.providedDedupKey ??
          `mcp:${outboundRequest.subject_id ?? 'none'}:${outboundRequest.request_id}:${outboundRequest.kind ?? 'decision'}`,
        feedPriority:
          outboundRequest.kind === 'approval' ? 'approval' : 'normal',
        feedUrgency: outboundRequest.urgency ?? 'normal',
        feedSubjectId: outboundRequest.subject_id ?? null,
        feedEventType:
          outboundRequest.kind === 'approval' ? 'approval' : null,
      };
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
        const outcome = commitInboundAck({
          inbox: ackInbox,
          messageId: ackMessageId,
          ...(ackLeaseId !== undefined ? { leaseId: ackLeaseId } : {}),
          now: inboxNow,
        });
        if (outcome.ok) {
          responsePayload.ack = {
            ok: true,
            message_id: ackMessageId,
            status: outcome.status,
          };
        } else {
          const ackCode =
            typeof outcome.code === 'string' ? outcome.code : 'INBOX_ACK_FAILED';
          responsePayload.ack = {
            ok: false,
            message_id: ackMessageId,
            code: ackCode,
          };
          const ackWarning = {
            code: 'INBOUND_ACK_FAILED',
            message_id: ackMessageId,
            ack_code: ackCode,
          };
          responsePayload.warnings = [
            ...(Array.isArray(responsePayload.warnings)
              ? responsePayload.warnings
              : []),
            ackWarning,
          ];
        }
        let reactionOutcome;
        try {
          reactionOutcome = await completeMessageReaction(client, {
            messageId: ackMessageId,
            workingEmoji: config.ackEmoji ?? DEFAULT_ACK_EMOJI,
            doneEmoji: config.doneEmoji ?? DEFAULT_DONE_EMOJI,
            logger: silentReactionLogger,
          });
        } catch (error) {
          reactionOutcome = {
            ok: false,
            removed: 0,
            added: 0,
            errors: [
              {
                step: 'unexpected',
                error: error?.message ?? String(error ?? 'reaction failed'),
              },
            ],
          };
        }
        responsePayload.reaction = sanitizeReactionOutcome(reactionOutcome);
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
