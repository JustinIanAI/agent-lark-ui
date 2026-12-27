/**
 * Outbound reply delivery transport, feed-dedup, audit logging, and
 * env-backed `buildReplyPayloads` wrapper.
 */

import { headerTemplateForIntent } from '../im-capability.mjs';
import { scrubConfiguredSecrets } from '../secret-scrub.mjs';
import { buildPureReplyPayloads } from './card-builder.mjs';
import { resolveEnvDefaultTitle } from './env-title.mjs';
import { ReplyError } from './errors.mjs';
import { needsFallbackDefaultTitle } from './markdown.mjs';

/**
 * Build outbound reply payloads, resolving `AGENT_LARK_DEFAULT_TITLE` from
 * `env` / `envFile` only when `defaultTitle` was not injected and card header
 * fallback actually requires it.
 *
 * @param {Record<string, any>} params
 * @returns {Array<{ msg_type: string; content: string }> & { warnings?: any[] }}
 */
export function buildReplyPayloads({
  text,
  format = 'text',
  title,
  headerTemplate,
  intent,
  noHeader = false,
  strict = false,
  defaultTitle = undefined,
  env = process.env,
  envFile,
  packageRoot,
  maxChars = undefined,
}) {
  let effectiveDefaultTitle = defaultTitle;
  if (
    format === 'card' &&
    effectiveDefaultTitle === undefined &&
    needsFallbackDefaultTitle(text, { title, noHeader, strict })
  ) {
    effectiveDefaultTitle = resolveEnvDefaultTitle(env, { envFile, packageRoot });
  }
  return buildPureReplyPayloads({
    text,
    format,
    title,
    headerTemplate,
    intent,
    noHeader,
    strict,
    defaultTitle: effectiveDefaultTitle,
    maxChars,
  });
}

export function scrubSecrets(message, secrets) {
  return scrubConfiguredSecrets(message, secrets);
}

async function sendChunk(client, target, msgType, content) {
  if (target.type === 'message') {
    return client.im.message.reply({
      path: { message_id: target.id },
      data: { msg_type: msgType, content },
    });
  }
  return client.im.message.create({
    params: { receive_id_type: 'chat_id' },
    data: { receive_id: target.id, msg_type: msgType, content },
  });
}

/**
 * Send a reply, chunking oversized text.
 *
 * @param {object} params
 * @param {any} params.client Feishu SDK client
 * @param {{type: string, id: string}} params.target
 * @param {string} params.text
 * @param {string} [params.format]
 * @param {string} [params.title] Card 2.0 header title (card format only)
 * @param {string} [params.headerTemplate] Card 2.0 header color (card only)
 * @param {string} [params.intent]
 * @param {boolean} [params.noHeader]
 * @param {boolean} [params.strict]
 * @param {string} [params.defaultTitle]
 * @param {Record<string, string | undefined>} [params.env]
 * @param {string} [params.envFile]
 * @param {string} [params.packageRoot]
 * @param {number} [params.maxChars]
 * @param {any} [params.logger]
 * @param {string[]} [params.secrets]
 * @param {() => number} [params.now]
 * @param {any} [params.feedDedup]
 * @param {string | null} [params.chatId]
 * @param {string | null} [params.dedupKey]
 * @param {string} [params.priority]
 * @param {string} [params.urgency]
 * @param {string | null} [params.eventType]
 * @param {string | null} [params.subjectId]
 * @param {any} [params.auditLog]
 * @param {string | null} [params.auditPath]
 */
export async function deliverReply({
  client,
  target,
  text,
  format = 'text',
  title,
  headerTemplate,
  intent,
  noHeader = false,
  strict = false,
  defaultTitle = undefined,
  env = process.env,
  envFile,
  packageRoot,
  maxChars = undefined,
  logger,
  secrets = [],
  now,
  feedDedup = null,
  chatId = null,
  dedupKey = null,
  priority = 'normal',
  urgency = 'normal',
  eventType = null,
  subjectId = null,
  auditLog = null,
  auditPath = null,
}) {
  if (intent !== undefined) {
    headerTemplateForIntent(intent);
  }
  if (!client?.im?.message?.reply || !client?.im?.message?.create) {
    throw new ReplyError('Feishu SDK client is not available.');
  }
  if (!target || !['message', 'chat'].includes(target.type) || !target.id) {
    throw new ReplyError('Invalid reply target.');
  }
  if (format !== 'text' && format !== 'card') {
    throw new ReplyError('Invalid reply format.');
  }

  const feedDecision = feedDedup
    ? feedDedup.decide({
        chatId: chatId ?? target.id,
        dedupKey: dedupKey ?? text,
        priority,
        urgency,
        subjectId,
        eventType,
        ...(now !== undefined ? { at: now() } : {}),
      })
    : null;
  if (feedDecision && feedDecision.action !== 'send') {
    if (auditLog && typeof auditLog.record === 'function') {
      try {
        auditLog.record({
          event: 'feed_suppressed',
          event_ts: now !== undefined ? now() : new Date().toISOString(),
          request_id: null,
          subject_id: subjectId ?? null,
          execution_id: null,
          created_at: null,
          resolved_at: null,
          reported_at: null,
          outcome: feedDecision.action,
          actor_open_id: null,
          kind: null,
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
    } else if (auditPath) {
      try {
        const { createAuditLog } = await import('../audit-metrics.mjs');
        const audit = createAuditLog({ filePath: auditPath });
        audit.record({
          event: 'feed_suppressed',
          event_ts: new Date().toISOString(),
          request_id: null,
          subject_id: subjectId ?? null,
          execution_id: null,
          created_at: null,
          resolved_at: null,
          reported_at: null,
          outcome: feedDecision.action,
          actor_open_id: null,
          kind: null,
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
      target: { type: target.type, id: target.id },
      format,
      chunks: 0,
      message_ids: [],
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

  const payloads = buildReplyPayloads({
    text,
    format,
    title,
    headerTemplate,
    intent,
    noHeader,
    strict,
    defaultTitle,
    env,
    envFile,
    packageRoot,
    maxChars,
  });
  const messageIds = [];

  for (let index = 0; index < payloads.length; index += 1) {
    const { msg_type: msgType, content } = payloads[index];
    let response;
    try {
      response = await sendChunk(client, target, msgType, content);
    } catch (error) {
      throw new ReplyError(
        scrubSecrets(`Failed to send chunk ${index + 1}/${payloads.length}: ${error?.message ?? error}`, secrets),
        { cause: error, delivered: index, messageIds },
      );
    }

    if (!response || (typeof response.code === 'number' && response.code !== 0)) {
      const code = response?.code ?? 'unknown';
      const msg = scrubSecrets(response?.msg ?? 'unknown error', secrets);
      throw new ReplyError(`Feishu API rejected chunk ${index + 1}/${payloads.length}: code=${code} msg=${msg}`, {
        delivered: index,
        messageIds,
      });
    }

    const messageId = response?.data?.message_id;
    if (typeof messageId === 'string' && messageId) messageIds.push(messageId);

    logger?.debug?.('Sent Feishu reply chunk', {
      chunk: index + 1,
      total: payloads.length,
      message_id: messageId ?? null,
    });
  }

  const result = {
    ok: true,
    target: { type: target.type, id: target.id },
    format,
    chunks: payloads.length,
    message_ids: messageIds,
    warnings: payloads.warnings ?? [],
  };
  if (format === 'card') result.card_schema = '2.0';
  return result;
}
