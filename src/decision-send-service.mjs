/**
 * Shared decision-send validation, compile error envelopes, reaction
 * sanitization, and five-stage live delivery orchestration shared by both
 * CLI (`src/decision-send-cli.mjs`) and MCP (`src/mcp/handlers/send.mjs`).
 *
 * Keeps CLI stdout/stderr/exit codes and MCP JSON-RPC envelopes outside this
 * module, and never imports `src/sdk.mjs` or `src/channels/feishu.mjs` so
 * MCP handlers can depend on it without violating layering rules.
 */

import { sendDecisionRequest } from './decision-delivery.mjs';
import { finalizeInboundAck } from './decision-pipeline.mjs';
import { FEISHU_OPEN_ID_RE, isValidFeishuOpenId } from './internal/identifiers.mjs';
import {
  CONTROL_CHAR_RE,
  MAX_LEASE_ID_LENGTH,
  MAX_MESSAGE_ID_LENGTH,
  validateLeaseId,
  validateMessageId,
} from './internal/inbound-validation.mjs';
import { redactSensitiveText, scrubConfiguredSecrets } from './security/redact.mjs';
import { sanitizeTemplateDiagnostic, sanitizeTemplatePayload } from './templates/sanitize.mjs';

export { CONTROL_CHAR_RE };
export const ALLOWED_APPROVER_RE = FEISHU_OPEN_ID_RE;
export const MAX_ALLOWED_APPROVERS = 32;
export const ACK_MESSAGE_ID_MAX_CHARS = MAX_MESSAGE_ID_LENGTH;
export const ACK_LEASE_ID_MAX_CHARS = MAX_LEASE_ID_LENGTH;

/** Closed layout hint enum shared across CLI, MCP schemas, and composer. */
export const LAYOUT_HINTS = Object.freeze(['compact', 'executive', 'detailed']);

/**
 * Validate an `allowed_approvers` array (MCP / programmatic input).
 *
 * Returns `{ ok: true, value: string[] | null }` or `{ ok: false, reason, why, entry? }`.
 *
 * @param {unknown} rawAllowedApprovers
 * @param {{ validateApproverId?: ((approverId: string) => boolean) | null, structuralOnly?: boolean }} [options]
 * @returns {{ ok: boolean, value?: string[] | null, reason?: string, why?: string, entry?: string }}
 */
export function validateAllowedApproversList(
  rawAllowedApprovers,
  { validateApproverId = null, structuralOnly = false } = {},
) {
  if (rawAllowedApprovers === undefined || rawAllowedApprovers === null) {
    return { ok: true, value: null };
  }
  if (!Array.isArray(rawAllowedApprovers)) {
    return {
      ok: false,
      reason: 'not_array',
      why: 'must be an array of open_ids',
    };
  }
  if (rawAllowedApprovers.length === 0) {
    return {
      ok: false,
      reason: 'empty',
      why: 'must be a non-empty array',
    };
  }
  if (rawAllowedApprovers.length > MAX_ALLOWED_APPROVERS) {
    return {
      ok: false,
      reason: 'too_many',
      why: `supports at most ${MAX_ALLOWED_APPROVERS} open_ids`,
    };
  }
  const hasCustomValidator = typeof validateApproverId === 'function';
  const normalized = [];
  for (const entry of rawAllowedApprovers) {
    if (typeof entry !== 'string' || CONTROL_CHAR_RE.test(entry) || entry.trim() === '') {
      return {
        ok: false,
        reason: 'invalid_entry',
        why:
          hasCustomValidator || structuralOnly
            ? 'entries must be non-blank approver ids without control characters'
            : 'entries must match ^ou_[A-Za-z0-9_-]{6,64}$',
        ...(typeof entry === 'string' ? { entry: entry.trim() } : {}),
      };
    }
    const trimmed = entry.trim();
    if (!structuralOnly) {
      if (hasCustomValidator) {
        let valid = false;
        try {
          valid = validateApproverId(trimmed) === true;
        } catch {
          valid = false;
        }
        if (!valid) {
          return {
            ok: false,
            reason: 'invalid_entry',
            why: 'entries must be valid approver ids for the active channel',
            entry: trimmed,
          };
        }
      } else if (!isValidFeishuOpenId(trimmed)) {
        return {
          ok: false,
          reason: 'invalid_entry',
          why: 'entries must match ^ou_[A-Za-z0-9_-]{6,64}$',
          entry: trimmed,
        };
      }
    }
    normalized.push(trimmed);
  }
  return { ok: true, value: [...new Set(normalized)] };
}

/**
 * Parse and validate a comma-separated `--allowed-approvers` string (CLI).
 *
 * Rejects empty segments (e.g. `ou_a,,ou_b`), > 32 entries, and invalid open_id
 * shapes while preserving first-seen deduplicated order.
 *
 * @param {unknown} rawValue
 * @returns {{ ok: boolean, value?: string[], reason?: string, message?: string }}
 */
export function parseAllowedApprovers(rawValue) {
  const raw = typeof rawValue === 'string' ? rawValue : '';
  const parts = raw.split(',').map((entry) => entry.trim());
  if (parts.some((entry) => entry === '')) {
    return {
      ok: false,
      reason: 'empty_segment',
      message: '--allowed-approvers must be a non-empty comma-separated list of open_ids (no empty segments).',
    };
  }
  const check = validateAllowedApproversList(parts);
  if (!check.ok) {
    if (check.reason === 'empty') {
      return {
        ok: false,
        reason: 'empty',
        message: '--allowed-approvers must be a non-empty comma-separated list of open_ids.',
      };
    }
    if (check.reason === 'too_many') {
      return {
        ok: false,
        reason: 'too_many',
        message: `--allowed-approvers supports at most ${MAX_ALLOWED_APPROVERS} open_ids.`,
      };
    }
    return {
      ok: false,
      reason: 'invalid_entry',
      message: `--allowed-approvers entry "${check.entry ?? ''}" is not a valid open_id (ou_…, 6-64 chars).`,
    };
  }
  return { ok: true, value: check.value ?? [] };
}

/**
 * Validate a single inbound ACK message ID value.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidAckMessageId(value) {
  return validateMessageId(value);
}

/**
 * Validate a single inbound ACK lease ID value.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidAckLeaseId(value) {
  return validateLeaseId(value);
}

/**
 * Validate the `(ackMessageId, ackLeaseId, dryRun)` tuple used by MCP and CLI.
 *
 * @param {{ ackMessageId?: unknown, ackLeaseId?: unknown, dryRun?: boolean }} [params]
 * @returns {{ ok: boolean, ackMessageId?: string, ackLeaseId?: string, field?: 'ack_message_id' | 'ack_lease_id', why?: string }}
 */
export function validateAckPair({ ackMessageId, ackLeaseId, dryRun = false } = {}) {
  if (ackLeaseId !== undefined && ackMessageId === undefined) {
    return {
      ok: false,
      field: 'ack_lease_id',
      why: 'is allowed only together with ack_message_id',
    };
  }
  if (ackMessageId === undefined) {
    return { ok: true, ackMessageId: undefined, ackLeaseId: undefined };
  }
  if (dryRun === true) {
    return {
      ok: false,
      field: 'ack_message_id',
      why: 'is not allowed with dry_run: true',
    };
  }
  if (!isValidAckMessageId(ackMessageId)) {
    return {
      ok: false,
      field: 'ack_message_id',
      why: `must be a non-blank message id of at most ${ACK_MESSAGE_ID_MAX_CHARS} characters without control characters`,
    };
  }
  if (ackLeaseId !== undefined && !isValidAckLeaseId(ackLeaseId)) {
    return {
      ok: false,
      field: 'ack_lease_id',
      why: `must be a non-blank lease id of at most ${ACK_LEASE_ID_MAX_CHARS} characters without control characters`,
    };
  }
  return {
    ok: true,
    ackMessageId: /** @type {string} */ (ackMessageId),
    ackLeaseId: /** @type {string | undefined} */ (ackLeaseId),
  };
}

/**
 * Build a structured `UNKNOWN_TEMPLATE` error envelope.
 *
 * @param {{ template: unknown, secrets?: string[], available?: string[] }} params
 * @returns {any}
 */
export function buildUnknownTemplateEnvelope({ template, secrets = [], available = [] }) {
  const safeTemplate = sanitizeTemplateDiagnostic(template, secrets, 128);
  return sanitizeTemplatePayload(
    {
      ok: false,
      code: 'UNKNOWN_TEMPLATE',
      template: safeTemplate,
      available_templates: available,
    },
    secrets,
  );
}

/**
 * Build a structured `TEMPLATE_COMPILE_ERROR` envelope from a thrown error.
 *
 * When `sanitizePayload` is true (CLI), runs `sanitizeTemplateDiagnostic` and
 * `sanitizeTemplatePayload` directly; when false (MCP), builds the raw envelope
 * so the caller can apply its surface-specific envelope sanitizer.
 *
 * @param {{ template: unknown, error: any, secrets?: string[], sanitizePayload?: boolean }} params
 * @returns {any}
 */
export function buildCompileFailureEnvelope({ template, error, secrets = [], sanitizePayload = true }) {
  const formatLine = (value, fallback) => {
    const text = typeof value === 'string' && value.trim() !== '' ? value : fallback;
    return sanitizePayload ? sanitizeTemplateDiagnostic(text, secrets) : text.split('\n')[0];
  };
  const safeTemplate = sanitizePayload ? sanitizeTemplateDiagnostic(template, secrets, 128) : template;
  const entries =
    Array.isArray(error?.errors) && error.errors.length > 0
      ? error.errors.map((entry) => ({
          field:
            typeof entry?.path === 'string'
              ? sanitizePayload
                ? sanitizeTemplateDiagnostic(entry.path, secrets, 400)
                : entry.path
              : '$',
          code:
            typeof entry?.code === 'string' && entry.code.length > 0
              ? sanitizePayload
                ? sanitizeTemplateDiagnostic(entry.code, secrets, 128)
                : entry.code
              : 'COMPILE_ERROR',
          why: formatLine(entry?.message, 'template compilation failed'),
          hint: 'Fix template input or template output to satisfy the safe semantic blocks contract.',
        }))
      : [
          {
            field: '$',
            code: 'TEMPLATE_COMPILE_ERROR',
            why: formatLine(error?.message, 'template compilation failed'),
            hint: 'Fix template input or template output to satisfy the safe semantic blocks contract.',
          },
        ];
  const envelope = {
    ok: false,
    code: 'TEMPLATE_COMPILE_ERROR',
    template: safeTemplate,
    missing: [],
    errors: entries,
  };
  return sanitizePayload ? sanitizeTemplatePayload(envelope, secrets) : envelope;
}

/**
 * Build a structured `TEMPLATE_COMPILE_ERROR` envelope for bounds or invalid
 * template result failures.
 *
 * @param {{ template: unknown, secrets?: string[], code: string, why: string, hint?: string, sanitizePayload?: boolean }} params
 * @returns {any}
 */
export function buildSanitizedCompileFailureEnvelope({
  template,
  secrets = [],
  code,
  why,
  hint = 'Fix template input or output so the sanitized payload satisfies the safe semantic blocks and agent_hitl_v1 bounds.',
  sanitizePayload = true,
}) {
  const safeTemplate = sanitizePayload ? sanitizeTemplateDiagnostic(template, secrets, 128) : template;
  const envelope = {
    ok: false,
    code: 'TEMPLATE_COMPILE_ERROR',
    template: safeTemplate,
    missing: [],
    errors: [
      {
        field: '$',
        code: sanitizePayload ? sanitizeTemplateDiagnostic(code, secrets, 128) : code,
        why: sanitizePayload ? sanitizeTemplateDiagnostic(why, secrets) : why,
        hint,
      },
    ],
  };
  return sanitizePayload ? sanitizeTemplatePayload(envelope, secrets) : envelope;
}

/**
 * Canonical sanitizer for inbound-ACK reaction completion outcomes shared by
 * CLI and MCP.
 *
 * @param {any} outcome
 * @param {{ secrets?: string[], sanitizeValue?: (value: any, secrets: string[]) => any }} [options]
 * @returns {{ ok: boolean, removed: number, added: number, errors: any[] }}
 */
export function sanitizeReactionOutcome(outcome, { secrets = [], sanitizeValue = null } = {}) {
  if (!outcome || typeof outcome !== 'object') {
    return { ok: false, removed: 0, added: 0, errors: [] };
  }
  const normalized = {
    ok: outcome.ok === true,
    removed: Number.isFinite(outcome.removed) ? outcome.removed : 0,
    added: Number.isFinite(outcome.added) ? outcome.added : 0,
    errors: Array.isArray(outcome.errors) ? outcome.errors : [],
  };
  if (typeof sanitizeValue === 'function') {
    try {
      return sanitizeValue(normalized, secrets);
    } catch {
      return { ok: false, removed: 0, added: 0, errors: [] };
    }
  }
  const scrub = (value) => redactSensitiveText(scrubConfiguredSecrets(String(value ?? ''), secrets));
  return {
    ok: normalized.ok,
    removed: normalized.removed,
    added: normalized.added,
    errors: normalized.errors.map((entry) => {
      if (!entry || typeof entry !== 'object') {
        return { step: 'unexpected', error: scrub(entry) };
      }
      /** @type {Record<string, unknown>} */
      const copy = {};
      for (const [key, value] of Object.entries(entry)) {
        copy[key] = typeof value === 'string' ? scrub(value) : value;
      }
      return copy;
    }),
  };
}

/**
 * Five-stage live decision-card send pipeline shared by CLI and MCP:
 *   1. Deliver via `channel.sendDecisionCard(...)`
 *   2. Handle delivery/persistence failure (never ACK; attach `send_failed` skip)
 *   3. Merge compiled template warnings ahead of transport/feed warnings
 *   4. Detect feed-guard suppression/coalescing (never ACK; attach `feed_suppressed` skip)
 *   5. Commit post-send inbound ACK and complete working -> done reaction
 *
 * @param {object} params
 * @param {any} params.channel
 * @param {any} params.request
 * @param {any} [params.card]
 * @param {string} params.chatId
 * @param {string} params.storePath
 * @param {(() => string)|undefined} [params.now]
 * @param {string|undefined} [params.intent]
 * @param {any} [params.auditStore]
 * @param {any} [params.feedContext]
 * @param {any[]} [params.compiledWarnings]
 * @param {string|undefined} [params.ackMessageId]
 * @param {string|undefined} [params.ackLeaseId]
 * @param {any} [params.ackInbox]
 * @param {(() => number)|undefined} [params.inboxNow]
 * @param {any} [params.config]
 * @param {any} [params.logger]
 * @param {boolean} [params.skipReaction]
 * @param {(outcome: any) => any} [params.sanitizeReaction]
 * @param {string[]} [params.secrets]
 * @returns {Promise<{
 *   ok: boolean,
 *   suppressed: boolean,
 *   feedWarning: any,
 *   result: any,
 *   warnings: any[],
 *   ack?: any,
 *   reaction?: any,
 * }>}
 */
export async function executeLiveDecisionSend({
  channel,
  request,
  card = null,
  chatId,
  storePath,
  now,
  intent,
  auditStore,
  feedContext = {},
  compiledWarnings = [],
  ackMessageId,
  ackLeaseId,
  ackInbox,
  inboxNow,
  config,
  logger,
  skipReaction = false,
  sanitizeReaction,
  secrets = [],
}) {
  // Stage 0: verify channel supports decision cards (fail closed unless legacy sendDecisionCard-only double)
  const supportsDecisionCards =
    channel?.capabilities !== undefined
      ? channel.capabilities?.features?.decision_cards === true
      : typeof channel?.sendDecisionCard === 'function';
  if (!supportsDecisionCards) {
    const ack = ackMessageId !== undefined ? { ok: false, skipped: true, reason: 'send_failed' } : undefined;
    return {
      ok: false,
      suppressed: false,
      feedWarning: null,
      result: {
        ok: false,
        request_id: request?.request_id,
        error: {
          code: 'CHANNEL_UNSUPPORTED_FEATURE',
          message: `Channel "${channel?.id ?? 'unknown'}" does not support decision_cards.`,
        },
      },
      warnings: [],
      ...(ack !== undefined ? { ack } : {}),
    };
  }

  // Stage 1: deliver via optional custom override hook or transport-only sendDecisionRequest
  const deliveryParams = {
    request,
    chatId,
    storePath,
    card,
    ...(typeof now === 'function' ? { now } : {}),
    ...(intent !== undefined ? { intent } : {}),
    ...(auditStore !== undefined ? { auditStore } : {}),
    ...feedContext,
  };
  const result =
    typeof channel?.sendDecisionCard === 'function'
      ? await channel.sendDecisionCard(deliveryParams)
      : await sendDecisionRequest({
          channel,
          ...deliveryParams,
          ...(Array.isArray(secrets) && secrets.length > 0 ? { secrets } : {}),
        });

  // Stage 2: failure / orphan handling (never ACK or touch reactions)
  if (result?.ok !== true) {
    const ack = ackMessageId !== undefined ? { ok: false, skipped: true, reason: 'send_failed' } : undefined;
    return {
      ok: false,
      suppressed: false,
      feedWarning: null,
      result,
      warnings: [],
      ...(ack !== undefined ? { ack } : {}),
    };
  }

  // Stage 3: merge compiled template warnings ahead of transport/feed warnings
  const safeCompiledWarnings = Array.isArray(compiledWarnings) ? compiledWarnings : [];
  const transportWarnings = Array.isArray(result.warnings) ? result.warnings : [];
  const mergedWarnings = [...safeCompiledWarnings, ...transportWarnings];

  // Stage 4: feed-guard suppression/coalescing check (never ACK or react)
  const feedWarning =
    transportWarnings.find((entry) => entry && (entry.code === 'FEED_SUPPRESSED' || entry.code === 'FEED_COALESCED')) ??
    null;
  const suppressed = feedWarning !== null || typeof result.message_id !== 'string' || result.message_id === '';
  if (suppressed) {
    const ack = ackMessageId !== undefined ? { ok: false, skipped: true, reason: 'feed_suppressed' } : undefined;
    return {
      ok: true,
      suppressed: true,
      feedWarning,
      result,
      warnings: mergedWarnings,
      ...(ack !== undefined ? { ack } : {}),
    };
  }

  // Stage 5: post-send inbound ACK commit and reaction completion
  let ack;
  let reaction;
  const finalWarnings = [...mergedWarnings];
  if (ackMessageId !== undefined) {
    const finalized = await finalizeInboundAck({
      ackInbox,
      ackMessageId,
      ackLeaseId,
      inboxNow,
      channel,
      config,
      logger,
      skipReaction,
      sanitizeReaction,
    });
    ack = finalized.ack;
    if (finalized.warning) {
      finalWarnings.push(finalized.warning);
    }
    if (finalized.reaction !== undefined) {
      reaction = finalized.reaction;
    }
  }

  return {
    ok: true,
    suppressed: false,
    feedWarning: null,
    result,
    warnings: finalWarnings,
    ...(ack !== undefined ? { ack } : {}),
    ...(reaction !== undefined ? { reaction } : {}),
  };
}
