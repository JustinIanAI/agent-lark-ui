/**
 * Shared outbound decision-send domain pipeline for MCP and CLI surfaces.
 *
 * Owns the four core orchestration stages without CLI stdout/stderr/exit codes
 * or MCP JSON-RPC envelopes:
 *   1. Template & raw DecisionRequest compilation + payload bounds validation
 *   2. Card decoration (allowed_approvers authorization badge + header intent)
 *   3. feed_dedup context construction with surface-specific key prefixes
 *   4. Fail-closed inbound ACK preflight, post-send commit, and reaction completion
 */

import { validateBlocks } from './blocks.mjs';
import { DEFAULT_ACK_EMOJI, DEFAULT_DONE_EMOJI } from './config.mjs';
import { attachAuthorizationBadgeToCard, renderDecisionCard } from './hitl-card.mjs';
import { validateDecisionRequest } from './hitl-protocol.mjs';
import { headerTemplateForIntent } from './im-capability.mjs';
import { commitInboundAck, waitForAckablePreflight } from './inbound-ack.mjs';
import { createConfiguredInbox } from './inbox-consumer.mjs';
import { isPlainObject } from './internal/utils.mjs';
import { detectFullwidthPipePseudoTables } from './markdown-normalize.mjs';
import { completeMessageReaction } from './reactions.mjs';
import { compileTemplateAsync, getTemplate } from './templates/index.mjs';
import { isTemplatePayloadSanitized, sanitizeTemplatePayload } from './templates/sanitize.mjs';

/**
 * Apply an optional semantic intent header color override to a Card 2.0 object.
 *
 * @param {object} card
 * @param {string|undefined} intent
 * @returns {object}
 */
export function applyIntentToCard(card, intent) {
  if (intent === undefined) return card;
  const mapped = headerTemplateForIntent(intent);
  return {
    ...card,
    header: {
      ...(card && typeof card.header === 'object' && card.header !== null ? card.header : {}),
      template: mapped,
    },
  };
}

/**
 * Normalize an `allowed_approvers` list by trimming and deduplicating while
 * preserving first-seen order. Returns null when unset/empty.
 *
 * @param {string[]|null|undefined} rawAllowedApprovers
 * @returns {string[]|null}
 */
export function normalizeAllowedApproversList(rawAllowedApprovers) {
  if (!Array.isArray(rawAllowedApprovers) || rawAllowedApprovers.length === 0) {
    return null;
  }
  return [...new Set(rawAllowedApprovers.map((entry) => entry.trim()))];
}

/**
 * Validate a template-compiled DecisionRequest against `agent_hitl_v1` bounds,
 * stripping the legacy `protocol: 'agent_hitl_v1'` field on a shallow copy.
 *
 * @param {unknown} request
 * @param {{ validateApproverId?: ((approverId: string) => boolean) | null }} [options]
 * @returns {object}
 */
export function checkTemplateDecisionRequest(request, options = {}) {
  const validateOptions =
    typeof options?.validateApproverId === 'function' ? { validateApproverId: options.validateApproverId } : undefined;
  if (isPlainObject(request) && request.protocol === 'agent_hitl_v1') {
    const legacy = { ...request };
    delete legacy.protocol;
    return validateDecisionRequest(legacy, validateOptions);
  }
  return validateDecisionRequest(request, validateOptions);
}

/**
 * Validate minimal Card 2.0 structural bounds for a compiled template card.
 *
 * @param {any} card
 * @returns {boolean}
 */
export function isValidTemplateCard(card) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return false;
  if (card.schema !== '2.0') return false;
  const titleContent = card.header?.title?.content;
  if (typeof titleContent === 'string' && titleContent.length > 200) {
    return false;
  }
  return true;
}

/**
 * Validate compiled request, optional semantic blocks, and Card 2.0 payload.
 *
 * @param {object} [params]
 * @param {unknown} [params.request]
 * @param {unknown} [params.card]
 * @param {unknown} [params.blocks]
 * @param {any} [params.hooks]
 * @param {((approverId: string) => boolean) | null} [params.validateApproverId]
 * @returns {{ ok: true } | { ok: false, reason: string, message: string }}
 */
export function validateCompiledPayload({ request, card, blocks, hooks, validateApproverId = null } = {}) {
  hooks?.onValidatePayload?.();
  if (!checkTemplateDecisionRequest(request, { validateApproverId }).ok) {
    return {
      ok: false,
      reason: 'request_bounds',
      message: 'sanitized template request violates agent_hitl_v1 bounds',
    };
  }
  if (blocks !== undefined && !validateBlocks(blocks).ok) {
    return {
      ok: false,
      reason: 'blocks_bounds',
      message: 'sanitized template blocks violate safe semantic blocks bounds',
    };
  }
  if (!isValidTemplateCard(card)) {
    return {
      ok: false,
      reason: 'card_bounds',
      message: 'sanitized template card violates Card 2.0 bounds',
    };
  }
  return { ok: true };
}

/**
 * Compile either a template input or a raw DecisionRequest into a validated
 * `{ request, card, blocks?, warnings? }` payload.
 *
 * Delegates template compilation to `catalog.compileTemplateAsync` when a
 * catalog is injected (or the default registry `compileTemplateAsync` when
 * omitted), so MCP and CLI share identical async composition,
 * `capabilityProfile`, and `composerTimeoutMs` handling across all templates.
 *
 * @param {object} [params]
 * @param {any} [params.catalog]
 * @param {string|null|undefined} [params.templateName]
 * @param {any} [params.template]
 * @param {unknown} [params.payload]
 * @param {string[]} [params.secrets]
 * @param {string} [params.layoutHint]
 * @param {any} [params.capabilityProfile]
 * @param {number} [params.composerTimeoutMs]
 * @param {any} [params.adapter]
 * @param {any} [params.hooks]
 * @param {((approverId: string) => boolean) | null} [params.validateApproverId]
 * @returns {Promise<any>}
 */
export async function compileDecisionPayload({
  catalog = null,
  templateName = null,
  template = null,
  payload,
  secrets = [],
  layoutHint,
  capabilityProfile,
  composerTimeoutMs,
  adapter = null,
  hooks,
  validateApproverId = null,
} = {}) {
  const resolvedTemplateName =
    typeof templateName === 'string' && templateName.length > 0
      ? templateName
      : typeof template?.name === 'string' && template.name.length > 0
        ? template.name
        : null;

  if (resolvedTemplateName !== null || template) {
    let rawCompiled;
    try {
      const compileContext = {
        secrets,
        layoutHint,
        ...(capabilityProfile !== undefined ? { capabilityProfile } : {}),
        ...(composerTimeoutMs !== undefined ? { composerTimeoutMs } : {}),
        ...(adapter !== null && adapter !== undefined ? { adapter } : {}),
      };
      if (catalog && typeof catalog.compileTemplateAsync === 'function' && resolvedTemplateName !== null) {
        rawCompiled = await catalog.compileTemplateAsync(resolvedTemplateName, payload, compileContext);
      } else if (resolvedTemplateName !== null && (!template || getTemplate(resolvedTemplateName) !== null)) {
        rawCompiled = await compileTemplateAsync(resolvedTemplateName, payload, compileContext);
      } else {
        rawCompiled =
          typeof template.compileAsync === 'function'
            ? await template.compileAsync(payload, compileContext)
            : template.compile(payload, compileContext);
      }
    } catch (error) {
      return {
        ok: false,
        kind: 'compile_threw',
        error,
      };
    }

    let compiled;
    try {
      compiled = isTemplatePayloadSanitized(rawCompiled, secrets)
        ? rawCompiled
        : sanitizeTemplatePayload(rawCompiled, secrets);
    } catch (error) {
      return {
        ok: false,
        kind: 'sanitize_bounds_error',
        error,
      };
    }

    if (!compiled || typeof compiled !== 'object' || Array.isArray(compiled)) {
      return {
        ok: false,
        kind: 'invalid_template_result',
        message: 'template compile() must return a result object',
        hint: 'Return { ok: true, request, card, blocks } or a structured { ok: false, code, template, missing } object.',
      };
    }

    if (compiled.ok === false) {
      return {
        ok: false,
        kind: 'template_validation_error',
        result: compiled,
      };
    }

    if (compiled.ok !== true) {
      return {
        ok: false,
        kind: 'invalid_template_result',
        message: 'template compile() result must include ok: true or ok: false',
        hint: 'Return { ok: true, request, card, blocks } or a structured { ok: false, code, template, missing } object.',
      };
    }

    if (!compiled.request || !compiled.card) {
      return {
        ok: false,
        kind: 'invalid_template_result',
        message: 'template compile() did not return request and card',
        hint: 'Successful template compiles must include request and card objects.',
      };
    }

    const validation = validateCompiledPayload({
      request: compiled.request,
      card: compiled.card,
      blocks: compiled.blocks,
      hooks,
      validateApproverId,
    });
    if (validation.ok === false) {
      return {
        ok: false,
        kind: 'payload_bounds_error',
        reason: validation.reason,
        message: validation.message,
      };
    }

    return {
      ok: true,
      isTemplate: true,
      compiled,
      request: compiled.request,
      card: compiled.card,
      ...(compiled.blocks !== undefined ? { blocks: compiled.blocks } : {}),
      ...(Array.isArray(compiled.warnings) && compiled.warnings.length > 0 ? { warnings: compiled.warnings } : {}),
    };
  }

  const validated = validateDecisionRequest(
    payload,
    typeof validateApproverId === 'function' ? { validateApproverId } : undefined,
  );
  if (!validated.ok) {
    return {
      ok: false,
      kind: 'invalid_decision_request',
      errors: validated.errors,
    };
  }

  return {
    ok: true,
    isTemplate: false,
    compiled: null,
    request: validated.request,
    card: renderDecisionCard(
      validated.request,
      typeof validateApproverId === 'function' ? { validateApproverId } : undefined,
    ),
  };
}

const DECISION_PSEUDO_TABLE_SUGGESTION =
  'Pass tabular data through request.tables[] (TableSpec) so decision and receipt cards render a native Card 2.0 table; in Markdown replies use a standard GFM pipe table (ASCII "|" header, delimiter, and data rows; keep it narrow), and use grouped bullets for long prose.';

/**
 * Non-blocking warnings for hand-built fullwidth-pipe pseudo-tables embedded
 * in a decision request's markdown fields. Content is never rewritten; the
 * warning points callers at request.tables[] and standard GFM tables.
 *
 * @param {any} request
 * @returns {object[]}
 */
export function collectDecisionRequestTableWarnings(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return [];
  const warnings = [];
  for (const field of ['summary', 'detail_markdown']) {
    const value = request[field];
    if (typeof value !== 'string') continue;
    const warning = detectFullwidthPipePseudoTables(value, {
      field,
      suggestion: DECISION_PSEUDO_TABLE_SUGGESTION,
    });
    if (warning) warnings.push(warning);
  }
  return warnings;
}

/**
 * Merge template-compile warnings with decorated request-field warnings.
 * When decoration already reported a field-annotated warning for a code, the
 * unfielded compile-time duplicate for that same code is dropped so callers
 * see one authoritative warning instead of two; other compile warnings stay.
 *
 * @param {unknown} compiledWarnings
 * @param {unknown} decoratedWarnings
 * @returns {object[]}
 */
export function mergeDecisionWarnings(compiledWarnings, decoratedWarnings) {
  const compiled = Array.isArray(compiledWarnings) ? compiledWarnings : [];
  const decorated = Array.isArray(decoratedWarnings) ? decoratedWarnings : [];
  if (decorated.length === 0) return [...compiled];
  const decoratedCodes = new Set(
    decorated
      .map((warning) => (warning && typeof warning === 'object' ? warning.code : undefined))
      .filter((code) => typeof code === 'string'),
  );
  const remainingCompiled = compiled.filter(
    (warning) =>
      !(warning && typeof warning === 'object' && decoratedCodes.has(warning.code) && warning.field === undefined),
  );
  return [...remainingCompiled, ...decorated];
}

/**
 * Decorate a decision request and Card 2.0 payload once with optional
 * `allowed_approvers` and semantic `intent`.
 *
 * For template-compiled or prebuilt cards (`isTemplate === true` and a card is
 * provided), attaches the authorization indicator via
 * `attachAuthorizationBadgeToCard` so template Card 2.0 elements stay intact.
 * Uses `renderDecisionCard` only for raw requests.
 *
 * @param {object} [params]
 * @param {any} [params.request]
 * @param {any} [params.card]
 * @param {boolean} [params.isTemplate]
 * @param {string[]|null|undefined} [params.allowedApprovers]
 * @param {string|undefined} [params.intent]
 * @param {any} [params.hooks]
 * @param {((approverId: string) => boolean) | null} [params.validateApproverId]
 * @returns {{ request: any, card: any, warnings: object[] }}
 */
export function decorateDecisionCard({
  request,
  card = null,
  isTemplate = false,
  allowedApprovers = null,
  intent,
  hooks,
  validateApproverId = null,
} = {}) {
  const normalizedApprovers = normalizeAllowedApproversList(allowedApprovers);
  let decoratedRequest = request;
  let decoratedCard = card;
  let renderedWithIntent = false;
  const renderOpts = {
    ...(intent !== undefined ? { intent } : {}),
    ...(typeof validateApproverId === 'function' ? { validateApproverId } : {}),
  };

  if (normalizedApprovers !== null) {
    decoratedRequest = {
      ...request,
      allowed_approvers: normalizedApprovers,
    };
    if (isTemplate && decoratedCard != null) {
      hooks?.onAttachAuthorizationBadge?.();
      decoratedCard = attachAuthorizationBadgeToCard(decoratedCard);
    } else {
      decoratedCard = renderDecisionCard(decoratedRequest, renderOpts);
      renderedWithIntent = true;
    }
  } else if (decoratedCard == null) {
    decoratedCard = renderDecisionCard(decoratedRequest, renderOpts);
    renderedWithIntent = true;
  }

  if (intent !== undefined && !renderedWithIntent) {
    decoratedCard = applyIntentToCard(decoratedCard, intent);
  }

  return {
    request: decoratedRequest,
    card: decoratedCard,
    warnings: collectDecisionRequestTableWarnings(decoratedRequest),
  };
}

/**
 * Return true when `nextSecrets` contains at least one non-empty secret that
 * was not already present in `previousSecrets`.
 *
 * @param {string[]} [previousSecrets]
 * @param {string[]} [nextSecrets]
 * @returns {boolean}
 */
export function hasNewSecrets(previousSecrets = [], nextSecrets = []) {
  const prevSet = new Set(
    Array.isArray(previousSecrets) ? previousSecrets.filter((s) => typeof s === 'string' && s.length > 0) : [],
  );
  if (!Array.isArray(nextSecrets)) return false;
  for (const secret of nextSecrets) {
    if (typeof secret === 'string' && secret.length > 0 && !prevSet.has(secret)) {
      return true;
    }
  }
  return false;
}

/**
 * Re-sanitize and re-validate a compiled payload after `loadConfig` only when
 * needed:
 *   - For template payloads, skips work entirely unless new secrets entered the
 *     active secret set.
 *   - For raw payloads (which are not template-sanitized at compile time),
 *     sanitizes once when `sanitizeRaw` is true.
 *
 * @param {object} [params]
 * @param {any} [params.request]
 * @param {any} [params.card]
 * @param {unknown} [params.blocks]
 * @param {boolean} [params.isTemplate]
 * @param {boolean} [params.sanitizeRaw]
 * @param {string[]} [params.previousSecrets]
 * @param {string[]} [params.nextSecrets]
 * @param {any} [params.hooks]
 * @param {((approverId: string) => boolean) | null} [params.validateApproverId]
 * @returns {any}
 */
export function resanitizeCompiledPayloadIfNeeded({
  request,
  card,
  blocks,
  isTemplate = false,
  sanitizeRaw = false,
  previousSecrets = [],
  nextSecrets = [],
  hooks,
  validateApproverId = null,
} = {}) {
  const secretSetExpanded = hasNewSecrets(previousSecrets, nextSecrets);
  const requestNeedsSanitize = isTemplate
    ? secretSetExpanded || !isTemplatePayloadSanitized(request, nextSecrets)
    : sanitizeRaw;
  const cardNeedsSanitize =
    card !== null && card !== undefined
      ? isTemplate
        ? secretSetExpanded || !isTemplatePayloadSanitized(card, nextSecrets)
        : sanitizeRaw
      : false;
  const blocksNeedsSanitize =
    blocks !== undefined
      ? isTemplate
        ? secretSetExpanded || !isTemplatePayloadSanitized(blocks, nextSecrets)
        : sanitizeRaw
      : false;

  const shouldResanitize = requestNeedsSanitize || cardNeedsSanitize || blocksNeedsSanitize;

  if (!shouldResanitize) {
    return {
      ok: true,
      resanitized: false,
      request,
      card,
      ...(blocks !== undefined ? { blocks } : {}),
    };
  }

  let outboundRequest = request;
  let outboundCard = card;
  let outboundBlocks = blocks;
  try {
    if (requestNeedsSanitize) {
      outboundRequest = sanitizeTemplatePayload(request, nextSecrets);
    }
    if (cardNeedsSanitize) {
      outboundCard = sanitizeTemplatePayload(card, nextSecrets);
    }
    if (blocksNeedsSanitize) {
      outboundBlocks = sanitizeTemplatePayload(blocks, nextSecrets);
    }
  } catch (error) {
    return {
      ok: false,
      kind: 'sanitize_bounds_error',
      error,
      message: 'sanitized template payload violates outward bounds',
    };
  }

  const validation = validateCompiledPayload({
    request: outboundRequest,
    card: outboundCard,
    blocks: outboundBlocks,
    hooks,
    validateApproverId,
  });
  if (validation.ok === false) {
    return {
      ok: false,
      kind: 'payload_bounds_error',
      reason: validation.reason,
      message: validation.message,
    };
  }

  return {
    ok: true,
    resanitized: true,
    request: outboundRequest,
    card: outboundCard,
    ...(outboundBlocks !== undefined ? { blocks: outboundBlocks } : {}),
  };
}

/**
 * Build the canonical surface-prefixed default feed dedup key.
 *
 * @param {'mcp'|'cli'|string} surfacePrefix
 * @param {object} request
 * @returns {string}
 */
export function buildDefaultFeedDedupKey(surfacePrefix, request) {
  return `${surfacePrefix}:${request.subject_id ?? 'none'}:${request.request_id}:${request.kind ?? 'decision'}`;
}

/**
 * Build the `feed_dedup` context passed to `sendDecisionRequest` /
 * `channel.sendDecisionCard`. Both MCP and CLI populate `feedPriority`,
 * `feedUrgency`, `feedSubjectId`, and `feedEventType` while keeping their
 * surface key prefix (`mcp:` or `cli:`).
 *
 * @param {object} [params]
 * @param {'mcp'|'cli'|string} [params.surfacePrefix]
 * @param {any} [params.feedDedup]
 * @param {string} [params.chatId]
 * @param {any} [params.request]
 * @param {string|null} [params.providedDedupKey]
 * @returns {any}
 */
export function buildFeedDedupContext({ surfacePrefix, feedDedup, chatId, request, providedDedupKey = null } = {}) {
  if (!feedDedup) return {};
  return {
    feedDedup,
    feedChatId: chatId,
    feedDedupKey: providedDedupKey ?? buildDefaultFeedDedupKey(surfacePrefix, request),
    feedPriority: request.kind === 'approval' ? 'approval' : 'normal',
    feedUrgency: request.urgency ?? 'normal',
    feedSubjectId: request.subject_id ?? null,
    feedEventType: request.kind === 'approval' ? 'approval' : null,
  };
}

/**
 * Run read-only, fail-closed inbound ACK preflight before any Feishu call or
 * store mutation.
 *
 * @param {object} [params]
 * @param {any} [params.config]
 * @param {string|undefined} [params.ackMessageId]
 * @param {string|undefined} [params.ackLeaseId]
 * @param {() => number} [params.inboxNow]
 * @param {(ms: number) => Promise<void>} [params.ackSleep]
 * @param {(text: string) => string} [params.inboxScrubber]
 * @param {(text: string) => string} [params.scrubError]
 * @returns {Promise<any>}
 */
export async function runInboundAckPreflight({
  config,
  ackMessageId,
  ackLeaseId,
  inboxNow,
  ackSleep,
  inboxScrubber,
  scrubError,
} = {}) {
  if (ackMessageId === undefined) {
    return { enabled: false, ok: true, inbox: null };
  }

  let ackInbox = null;
  try {
    ackInbox = createConfiguredInbox(config, {
      now: inboxNow,
      scrubber: inboxScrubber,
      ensure: false,
    });
  } catch (error) {
    const code =
      typeof error?.code === 'string' && error.code.startsWith('INBOX_') ? error.code : 'INBOX_NOT_CONFIGURED';
    return {
      enabled: true,
      ok: false,
      code,
      message: scrubError(error?.message ?? 'INBOX_NOT_CONFIGURED: AGENT_LARK_INBOUND_INBOX_DIR is not configured.'),
      inbox: null,
    };
  }

  const preflight = await waitForAckablePreflight({
    inbox: ackInbox,
    messageId: ackMessageId,
    ...(ackLeaseId !== undefined ? { leaseId: ackLeaseId } : {}),
    now: inboxNow,
    ...(ackSleep !== undefined ? { sleep: ackSleep } : {}),
  });

  if (!preflight.ok) {
    return {
      enabled: true,
      ok: false,
      code: typeof preflight.code === 'string' ? preflight.code : 'INBOX_ERROR',
      message: scrubError(preflight.message ?? 'Inbound ACK preflight failed.'),
      inbox: ackInbox,
    };
  }

  if (preflight.action === 'none') {
    return {
      enabled: true,
      ok: true,
      action: 'none',
      idempotentResult: {
        ok: true,
        idempotent: true,
        skipped: true,
        reason: 'already_acked',
        ack: {
          ok: true,
          message_id: ackMessageId,
          status: 'already_acked',
        },
      },
      inbox: ackInbox,
    };
  }

  return {
    enabled: true,
    ok: true,
    action: preflight.action,
    inbox: ackInbox,
  };
}

/**
 * Commit the inbound ACK after a successful live delivery and store readback,
 * then complete the working -> done message reaction unless `skipReaction` is
 * set. Post-send ACK and reaction errors are surfaced cleanly without failing
 * the delivered card.
 *
 * @param {object} [params]
 * @param {any} [params.ackInbox]
 * @param {string} [params.ackMessageId]
 * @param {string|undefined} [params.ackLeaseId]
 * @param {() => number} [params.inboxNow]
 * @param {any} [params.client]
 * @param {any} [params.channel]
 * @param {any} [params.config]
 * @param {any} [params.logger]
 * @param {boolean} [params.skipReaction]
 * @param {(outcome: any) => any} [params.sanitizeReaction]
 * @returns {Promise<{ ack: any, warning: any, reaction?: any }>}
 */
export async function finalizeInboundAck({
  ackInbox,
  ackMessageId,
  ackLeaseId,
  inboxNow,
  client,
  channel,
  config,
  logger,
  skipReaction = false,
  sanitizeReaction,
} = {}) {
  const outcome = commitInboundAck({
    inbox: ackInbox,
    messageId: ackMessageId,
    ...(ackLeaseId !== undefined ? { leaseId: ackLeaseId } : {}),
    now: inboxNow,
  });

  let ack;
  let warning = null;
  if (outcome.ok) {
    ack = {
      ok: true,
      message_id: ackMessageId,
      status: outcome.status,
    };
  } else {
    const ackCode = typeof outcome.code === 'string' ? outcome.code : 'INBOX_ACK_FAILED';
    ack = {
      ok: false,
      message_id: ackMessageId,
      code: ackCode,
    };
    warning = {
      code: 'INBOUND_ACK_FAILED',
      message_id: ackMessageId,
      ack_code: ackCode,
    };
  }

  if (skipReaction) {
    return { ack, warning };
  }

  let reactionOutcome;
  try {
    const reactionOptions = {
      messageId: ackMessageId,
      workingEmoji: config?.ackEmoji ?? DEFAULT_ACK_EMOJI,
      doneEmoji: config?.doneEmoji ?? DEFAULT_DONE_EMOJI,
      logger,
    };
    reactionOutcome =
      channel && typeof channel.completeReaction === 'function'
        ? await channel.completeReaction(reactionOptions)
        : await completeMessageReaction(client, reactionOptions);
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

  const reaction = typeof sanitizeReaction === 'function' ? sanitizeReaction(reactionOutcome) : reactionOutcome;

  return { ack, warning, reaction };
}
