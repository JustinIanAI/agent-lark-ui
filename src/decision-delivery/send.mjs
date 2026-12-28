/**
 * Outbound decision request delivery, post-write readback verification,
 * orphan-card recovery, and concurrent supersession patching for `agent_hitl_v1`.
 */

import { resolveHitlStorePath } from '../config.mjs';
import { decorateDecisionCard } from '../decision-pipeline.mjs';
import { renderInvalidatedDecisionCard } from '../hitl-card.mjs';
import { validateDecisionRequest } from '../hitl-protocol.mjs';
import { HitlRequestStore, VALID_DECISION_LIFECYCLE_STATUSES } from '../hitl-store.mjs';
import { headerTemplateForIntent } from '../im-capability.mjs';
import { scrubConfiguredSecrets as scrubSecrets } from '../secret-scrub.mjs';
import { patchDecisionCard, patchDecisionCardViaChannel } from './shared.mjs';

export const DEFAULT_SUPERSEDED_PATCH_CONCURRENCY = 4;

async function buildOrphanFailure({
  outboundRequest,
  messageId,
  chatId,
  channel,
  client,
  now,
  cardRenderOptions,
  secrets,
  code,
  message,
  reason,
}) {
  /** @type {{ ok: boolean; error?: string }} */
  let patchOutcome = { ok: false, error: 'Orphan patch failed.' };
  try {
    const lockedCard = renderInvalidatedDecisionCard(
      outboundRequest,
      {
        reason: '决策状态写入校验失败',
        superseded_by: null,
        at: now(),
      },
      cardRenderOptions,
    );
    patchOutcome = channel
      ? await patchDecisionCardViaChannel(channel, messageId, lockedCard)
      : await patchDecisionCard(client, messageId, lockedCard);
  } catch (error) {
    patchOutcome = {
      ok: false,
      error: error?.message ?? String(error),
    };
  }
  const failure = {
    ok: false,
    request_id: outboundRequest.request_id,
    message_id: messageId,
    chat_id: chatId,
    persisted: false,
    delivery: 'orphan',
    orphan_card_patched: patchOutcome.ok === true,
    error: { code, message },
  };
  if (reason !== undefined) failure.error.reason = reason;
  if (patchOutcome.ok !== true) {
    failure.orphan_patch_error = scrubSecrets(patchOutcome.error ?? 'Orphan patch failed.', secrets);
  }
  return failure;
}

async function patchSupersededCards({
  supersededEntries,
  supersededPatchConcurrency,
  channel,
  client,
  cardRenderOptions,
  secrets,
}) {
  const supersededRequestIds = [];
  const supersededPatchErrors = [];
  const patchTasks = [];
  for (const entry of supersededEntries ?? []) {
    supersededRequestIds.push(entry.request_id);
    if (!entry.message_id) continue;
    patchTasks.push(entry);
  }
  if (patchTasks.length === 0) {
    return { supersededRequestIds, supersededPatchErrors };
  }

  const parsedLimit = Number(supersededPatchConcurrency);
  const limit = Math.max(
    1,
    Math.min(
      patchTasks.length,
      Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.trunc(parsedLimit) : DEFAULT_SUPERSEDED_PATCH_CONCURRENCY,
    ),
  );
  /** @type {Array<{ request_id: string, message_id: string, error: string } | null>} */
  const patchErrorSlots = new Array(patchTasks.length).fill(null);
  let nextIndex = 0;

  async function runPatchWorker() {
    while (true) {
      const taskIndex = nextIndex;
      if (taskIndex >= patchTasks.length) return;
      nextIndex += 1;
      const entry = patchTasks[taskIndex];
      let patchOutcome;
      try {
        const supersededCard = renderInvalidatedDecisionCard(
          entry.request,
          {
            reason: entry.record.invalidated_reason,
            superseded_by: entry.record.superseded_by,
            at: entry.record.invalidated_at,
          },
          cardRenderOptions,
        );
        patchOutcome = channel
          ? await patchDecisionCardViaChannel(channel, entry.message_id, supersededCard)
          : await patchDecisionCard(client, entry.message_id, supersededCard);
      } catch (error) {
        patchOutcome = {
          ok: false,
          error: error?.message ?? String(error),
        };
      }
      if (!patchOutcome.ok) {
        patchErrorSlots[taskIndex] = {
          request_id: entry.request_id,
          message_id: entry.message_id,
          error: scrubSecrets(patchOutcome.error ?? 'patch failed', secrets),
        };
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runPatchWorker()));
  for (const slot of patchErrorSlots) {
    if (slot !== null) {
      supersededPatchErrors.push(slot);
    }
  }
  return { supersededRequestIds, supersededPatchErrors };
}

async function patchSelfSupersededCard({
  readbackRecord,
  outboundRequest,
  channel,
  client,
  cardRenderOptions,
  messageId,
  now,
}) {
  if (
    readbackRecord.status !== 'invalidated' ||
    typeof readbackRecord.superseded_by !== 'string' ||
    readbackRecord.superseded_by.trim() === ''
  ) {
    return;
  }
  try {
    const selfSupersededCard = renderInvalidatedDecisionCard(
      outboundRequest,
      {
        reason: readbackRecord.invalidated_reason ?? '对象版本已更新',
        superseded_by: readbackRecord.superseded_by,
        at: readbackRecord.invalidated_at ?? now(),
      },
      cardRenderOptions,
    );
    if (channel) {
      await patchDecisionCardViaChannel(channel, messageId, selfSupersededCard);
    } else {
      await patchDecisionCard(client, messageId, selfSupersededCard);
    }
  } catch {
    // Best-effort patch for a concurrently superseded card; never fail delivery.
  }
}

/**
 * @param {object} params
 * @param {any} [params.client] Legacy Feishu SDK client
 * @param {any} [params.channel] Optional ChannelAdapter (transport-only sendCard/patchCard + validators)
 * @param {any} params.request normalized DecisionRequest
 * @param {string} params.chatId
 * @param {string} [params.storePath]
 * @param {any} [params.card]
 * @param {() => string} [params.now]
 * @param {string[]} [params.secrets]
 * @param {any} [params.auditStore]
 * @param {any} [params.feedDedup]
 * @param {string | null} [params.feedChatId]
 * @param {string | null} [params.feedDedupKey]
 * @param {string} [params.feedPriority]
 * @param {string} [params.feedUrgency]
 * @param {string | null} [params.feedSubjectId]
 * @param {string | null} [params.feedEventType]
 * @param {string[] | null} [params.allowedApprovers]
 * @param {string} [params.intent]
 * @param {Record<string, string | undefined>} [params.env]
 * @param {string} [params.envFile]
 * @param {string} [params.packageRoot]
 * @param {string} [params.cwd]
 * @param {(path: string) => boolean} [params.existsSync]
 * @param {(path: string, encoding?: any) => any} [params.readFileSync]
 * @param {any} [params.readbackStore]
 * @param {any} [params.storeFactory]
 * @param {number} [params.supersededPatchConcurrency]
 */
export async function sendDecisionRequest({
  client = null,
  channel = null,
  request,
  chatId,
  storePath,
  card: prebuiltCard = null,
  now = () => new Date().toISOString(),
  secrets = [],
  auditStore = null,
  // v0.8.0 Slice 2 (REQ-RA-012): optional feed-dedup guard. When supplied,
  // decide() runs BEFORE the Feishu send: suppress/coalesce skips the send
  // and surfaces a FEED_SUPPRESSED/FEED_COALESCED warning on the result envelope.
  feedDedup = null,
  feedChatId = null,
  feedDedupKey = null,
  feedPriority = 'normal',
  feedUrgency = 'normal',
  feedSubjectId = null,
  feedEventType = null,
  // v0.8.0 Slice 2 (REQ-RA-011): orthogonal allowed_approvers attach —
  // validated with REQ-RA-008 rules and attached onto the request BEFORE
  // card rendering and persistence.
  allowedApprovers = null,
  // Wave 3.5: semantic header intent and canonical Store resolution inputs.
  intent,
  env,
  envFile,
  packageRoot,
  cwd,
  existsSync,
  readFileSync,
  // Programmatic test seams for Store persistence/readback.
  readbackStore = null,
  storeFactory = null,
  supersededPatchConcurrency = DEFAULT_SUPERSEDED_PATCH_CONCURRENCY,
}) {
  const channelValidateApproverId =
    typeof channel?.validateApproverId === 'function' ? channel.validateApproverId : undefined;
  const cardRenderOptions = channelValidateApproverId ? { validateApproverId: channelValidateApproverId } : undefined;

  // S2-T5: orthogonal allowed_approvers attach — validate then attach onto
  // the request object before card rendering and persistence.
  let outboundRequest = request;
  if (allowedApprovers !== null && allowedApprovers !== undefined) {
    const validation = validateDecisionRequest(
      {
        ...request,
        allowed_approvers: allowedApprovers,
      },
      cardRenderOptions,
    );
    if (!validation.ok) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ALLOWED_APPROVERS',
          message: validation.errors.map((e) => `${e.code}@${e.path}: ${e.message}`).join('; '),
        },
      };
    }
    outboundRequest = validation.request;
  }

  // Wave 3.5 (REQ-W35-011): validate intent in step 1, before feed-dedup,
  // Store resolution/preflight, render, send, persist, or readback.
  if (intent !== undefined) {
    try {
      headerTemplateForIntent(intent);
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INTENT',
          message: error?.message ?? 'intent must be one of success, info, warning, error.',
        },
      };
    }
  }

  // S2-T4: feed-dedup decision runs BEFORE the Feishu send.
  const feedDecision = feedDedup
    ? feedDedup.decide({
        chatId: feedChatId ?? chatId,
        dedupKey: feedDedupKey ?? outboundRequest.request_id,
        priority: feedPriority,
        urgency: feedUrgency,
        subjectId: feedSubjectId,
        eventType: feedEventType,
        at: now(),
      })
    : null;
  if (feedDecision && feedDecision.action !== 'send') {
    // REQ-RA-012: every suppress/coalesce emits exactly one `feed_suppressed`
    // audit event when an audit store is configured, then surfaces the
    // non-blocking warnings[] entry.
    if (auditStore && typeof auditStore.record === 'function') {
      try {
        auditStore.record({
          event: 'feed_suppressed',
          event_ts: now(),
          request_id: outboundRequest.request_id,
          subject_id: outboundRequest.subject_id ?? null,
          execution_id: null,
          created_at: request.created_at ?? null,
          resolved_at: null,
          reported_at: null,
          outcome: feedDecision.action,
          actor_open_id: null,
          kind: outboundRequest.kind ?? null,
          choice_id: null,
          data: {
            reason: feedDecision.reason,
            suppressed_count: feedDecision.suppressed_count ?? 0,
            next_allowed_at: feedDecision.next_allowed_at ?? null,
          },
        });
      } catch {
        /* audit is best-effort */
      }
    }
    return {
      ok: true,
      request_id: outboundRequest.request_id,
      warnings: [
        {
          code: feedDecision.action === 'suppress' ? 'FEED_SUPPRESSED' : 'FEED_COALESCED',
          reason: feedDecision.reason,
          suppressed_count: feedDecision.suppressed_count ?? 0,
          next_allowed_at: feedDecision.next_allowed_at ?? null,
        },
      ],
    };
  }

  // Wave 3.5 (REQ-W35-015): canonical Store path preflight runs strictly
  // AFTER feed-dedup and BEFORE render, send, persist, or readback.
  if (storePath !== undefined && storePath !== null && (typeof storePath !== 'string' || storePath.trim() === '')) {
    return {
      ok: false,
      error: {
        code: 'STORE_PATH_UNRESOLVED',
        message: 'HITL store path is blank or not a string.',
      },
    };
  }
  let resolvedStorePath;
  try {
    resolvedStorePath = resolveHitlStorePath({
      ...(typeof storePath === 'string' && storePath.trim() !== '' ? { explicitPath: storePath } : {}),
      env: env ?? process.env,
      envFile,
      packageRoot,
      cwd,
      ...(existsSync !== undefined ? { existsSync } : {}),
      ...(readFileSync !== undefined ? { readFileSync } : {}),
    });
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'STORE_PATH_UNRESOLVED',
        message: scrubSecrets(error?.message ?? 'Failed to resolve HITL store path.', secrets),
      },
    };
  }
  if (typeof resolvedStorePath !== 'string' || resolvedStorePath.trim() === '') {
    return {
      ok: false,
      error: {
        code: 'STORE_PATH_UNRESOLVED',
        message: 'HITL store path resolved to an empty value.',
      },
    };
  }

  // Preserve template/prebuilt Card 2.0 elements when attaching the
  // authorization badge; only raw requests without a prebuilt card render
  // through renderDecisionCard.
  const { card } = decorateDecisionCard({
    request: outboundRequest,
    card: prebuiltCard,
    isTemplate: prebuiltCard != null,
    allowedApprovers:
      allowedApprovers !== null && allowedApprovers !== undefined ? outboundRequest.allowed_approvers : null,
    intent,
    validateApproverId: channelValidateApproverId,
  });
  let messageId;
  if (channel) {
    if (typeof channel.sendCard !== 'function') {
      return {
        ok: false,
        error: {
          code: 'CHANNEL_SEND_UNAVAILABLE',
          message: 'Channel sendCard is unavailable.',
        },
      };
    }
    const response = await channel.sendCard({ chatId, card });
    if (!response || response.ok === false) {
      return {
        ok: false,
        error: {
          code: typeof response?.code === 'string' && response.code !== '' ? response.code : 'CHANNEL_API_ERROR',
          message: scrubSecrets(
            typeof response?.error === 'string' && response.error !== ''
              ? response.error
              : typeof response?.message === 'string' && response.message !== ''
                ? response.message
                : 'Channel rejected the card.',
            secrets,
          ),
        },
      };
    }
    messageId = response.message_id ?? response.data?.message_id;
    if (typeof messageId !== 'string' || messageId === '') {
      return {
        ok: false,
        error: {
          code: 'NO_MESSAGE_ID',
          message: 'Channel accepted the request but returned no message_id.',
        },
      };
    }
  } else {
    const response = await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'interactive',
        content: JSON.stringify(card),
      },
    });
    if (!response || (typeof response.code === 'number' && response.code !== 0)) {
      return {
        ok: false,
        error: {
          code: 'FEISHU_API_ERROR',
          message: `Feishu API rejected the card: code=${response?.code ?? 'unknown'} msg=${response?.msg ?? 'unknown'}`,
        },
      };
    }
    messageId = response?.data?.message_id;
    if (typeof messageId !== 'string' || messageId === '') {
      return {
        ok: false,
        error: {
          code: 'NO_MESSAGE_ID',
          message: 'Feishu accepted the request but returned no message_id.',
        },
      };
    }
  }

  const openStore = () => {
    if (typeof storeFactory === 'function') {
      return storeFactory({ filePath: resolvedStorePath, now });
    }
    if (storeFactory && typeof storeFactory === 'object') return storeFactory;
    return new HitlRequestStore({ filePath: resolvedStorePath, now });
  };

  const orphanFailure = (code, message, reason) =>
    buildOrphanFailure({
      outboundRequest,
      messageId,
      chatId,
      channel,
      client,
      now,
      cardRenderOptions,
      secrets,
      code,
      message,
      reason,
    });

  let store;
  let registered;
  try {
    store = openStore();
    registered = store.registerAndSupersede(
      outboundRequest,
      {
        message_id: messageId,
        chat_id: chatId,
        created_at: now(),
      },
      {
        now: now(),
        reason: '对象版本已更新',
      },
    );
  } catch (error) {
    const detail = error?.message ?? (typeof error === 'string' ? error : 'Failed to persist decision request');
    const message = scrubSecrets(detail, secrets);
    return orphanFailure('STORE_PERSIST_FAILED', message);
  }
  if (registered?.ok === false) {
    const reason =
      typeof registered.reason === 'string' && registered.reason.trim() !== '' ? registered.reason.trim() : undefined;
    const detail =
      typeof registered.error === 'string' && registered.error.trim() !== ''
        ? registered.error
        : typeof registered.message === 'string' && registered.message.trim() !== ''
          ? registered.message
          : reason
            ? `Store rejected decision registration (${reason}).`
            : 'Store rejected decision registration.';
    const message = scrubSecrets(detail, secrets);
    return orphanFailure('STORE_PERSIST_FAILED', message, reason);
  }

  // Wave 3.5 (REQ-W35-016): post-write readback directly from disk.
  // HitlRequestStore.get() performs a fresh disk read with no in-memory record
  // cache, so we reuse the store instance and verify both status and record
  // fields from a single readback instead of constructing a second cold store
  // and scanning twice.
  let readbackStatus;
  let readbackRecord;
  try {
    const rbStore = readbackStore ?? (store instanceof HitlRequestStore ? store : openStore());
    if (rbStore instanceof HitlRequestStore) {
      readbackRecord = rbStore.get(outboundRequest.request_id);
      readbackStatus = readbackRecord
        ? {
            found: true,
            status: readbackRecord.status,
            message_id: readbackRecord.message_id ?? null,
            chat_id: readbackRecord.chat_id ?? null,
          }
        : { found: false };
    } else {
      readbackStatus = rbStore.getStatus(outboundRequest.request_id);
      readbackRecord = rbStore.get(outboundRequest.request_id);
    }
  } catch (error) {
    const detail = scrubSecrets(error?.message ?? (typeof error === 'string' ? error : 'read failed'), secrets);
    return orphanFailure('STORE_READBACK_FAILED', `Store readback failed: ${detail}`, 'read_error');
  }
  let readbackReason = null;
  if (!readbackStatus || readbackStatus.found !== true || !readbackRecord) {
    readbackReason = 'missing_record';
  } else if (
    !VALID_DECISION_LIFECYCLE_STATUSES.has(readbackStatus.status) ||
    !VALID_DECISION_LIFECYCLE_STATUSES.has(readbackRecord.status) ||
    readbackStatus.status !== readbackRecord.status
  ) {
    readbackReason = 'status_mismatch';
  } else if (readbackStatus.message_id !== messageId || readbackRecord.message_id !== messageId) {
    readbackReason = 'message_id_mismatch';
  } else if (readbackStatus.chat_id !== chatId || readbackRecord.chat_id !== chatId) {
    readbackReason = 'chat_id_mismatch';
  } else if (
    readbackRecord.request_id !== outboundRequest.request_id ||
    readbackRecord.request?.request_id !== outboundRequest.request_id
  ) {
    readbackReason = 'request_id_mismatch';
  }
  if (readbackReason !== null) {
    return orphanFailure(
      'STORE_READBACK_FAILED',
      `Store readback verification failed (${readbackReason}).`,
      readbackReason,
    );
  }

  const hasSubject = Boolean(outboundRequest.subject_id && outboundRequest.subject_revision);
  let supersededRequestIds = [];
  let supersededPatchErrors = [];
  if (hasSubject) {
    const patched = await patchSupersededCards({
      supersededEntries: registered?.superseded,
      supersededPatchConcurrency,
      channel,
      client,
      cardRenderOptions,
      secrets,
    });
    supersededRequestIds = patched.supersededRequestIds;
    supersededPatchErrors = patched.supersededPatchErrors;
  }
  await patchSelfSupersededCard({
    readbackRecord,
    outboundRequest,
    channel,
    client,
    cardRenderOptions,
    messageId,
    now,
  });

  const result = {
    ok: true,
    request_id: outboundRequest.request_id,
    message_id: messageId,
    card_schema: '2.0',
  };
  if (hasSubject) {
    result.superseded_request_ids = supersededRequestIds;
    result.superseded_patch_errors = supersededPatchErrors;
  }
  // v0.8.0: record `decision_sent` when an audit store is configured.
  if (auditStore && typeof auditStore.record === 'function') {
    try {
      auditStore.record({
        event: 'decision_sent',
        event_ts: now(),
        request_id: outboundRequest.request_id,
        subject_id: outboundRequest.subject_id ?? null,
        execution_id: null,
        created_at: outboundRequest.created_at ?? null,
        resolved_at: null,
        reported_at: null,
        outcome: null,
        actor_open_id: null,
        kind: outboundRequest.kind ?? null,
        choice_id: null,
        data: {},
      });
    } catch {
      // audit is best-effort; never break the send
    }
  }
  return result;
}
