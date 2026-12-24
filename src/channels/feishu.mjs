/**
 * Feishu/Lark implementation of the channel adapter contract.
 *
 * This is a thin boundary over the existing Feishu operations: Card sending,
 * card patching, text/Card replies and the reaction lifecycle. It does not
 * change the legacy CLIs or bridge behavior; callers can adopt it incrementally
 * and future channels can implement the same interface in `./index.mjs`.
 */

import { isPlainObject } from '../internal/utils.mjs';
import { deliverReply } from '../reply.mjs';
import { sendDecisionRequest } from '../decision-send.mjs';
import {
  addMessageReaction,
  completeMessageReaction,
  removeMessageReaction,
} from '../reactions.mjs';
import {
  CHANNEL_INTERFACE_VERSION,
  ChannelAdapterError,
  defineChannelAdapter,
} from './contract.mjs';

function fail(message) {
  throw new ChannelAdapterError(message);
}

function normalizeSecrets(values) {
  return [
    ...new Set(
      values.filter(
        (value) => typeof value === 'string' && value.length > 0,
      ),
    ),
  ].sort((left, right) => right.length - left.length);
}

function scrubText(value, secrets) {
  let text = String(value);
  const variants = new Set();
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length === 0) continue;
    variants.add(secret);
    try {
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) variants.add(encoded);
    } catch {
      // Ignore malformed lone surrogates; the raw secret is still scrubbed.
    }
  }
  for (const secret of [...variants].sort(
    (left, right) => right.length - left.length,
  )) {
    text = text.split(secret).join('[REDACTED]');
  }
  return text;
}

function scrubValue(value, scrub, seen = new WeakMap()) {
  if (typeof value === 'string') return scrub(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (value instanceof Error) {
    const cloned = new Error(scrub(value.message ?? 'error'));
    cloned.name = value.name || 'Error';
    seen.set(value, cloned);
    return cloned;
  }
  if (Array.isArray(value)) {
    const cloned = [];
    seen.set(value, cloned);
    for (const item of value) cloned.push(scrubValue(item, scrub, seen));
    return cloned;
  }
  if (isPlainObject(value, { allowNullPrototype: true })) {
    const cloned = {};
    seen.set(value, cloned);
    for (const [key, item] of Object.entries(value)) {
      cloned[key] = scrubValue(item, scrub, seen);
    }
    return cloned;
  }
  return value;
}

function assertString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`Feishu channel ${label} must be a non-empty string.`);
  }
}

function assertOptionsObject(value, method) {
  if (!isPlainObject(value, { allowNullPrototype: true })) {
    fail(`Feishu channel ${method} options must be a plain object.`);
  }
}

function assertAllowedKeys(value, allowed, method) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail(`Feishu channel ${method} received unknown option "${key}".`);
    }
  }
}

/**
 * Create a Feishu/Lark channel adapter over an existing SDK client.
 *
 * @param {object} [options]
 * @param {object} [options.client] Feishu SDK client (`im.message.*`)
 * @param {string|string[]} [options.secrets] Values scrubbed from error text
 * @param {{appSecret?: string}} [options.config] Optional config for scrubbing
 */
export function createFeishuChannel({ client, secrets = [], config } = {}) {
  if (typeof client !== 'object' || client === null) {
    fail('Feishu channel requires an SDK client object.');
  }
  const secretList = normalizeSecrets([
    ...(Array.isArray(secrets) ? secrets : [secrets]),
    config?.appSecret,
    config?.webhookUrl,
  ]);

  const scrub = (value) => scrubText(value, secretList);
  const scrubDeep = (value) => scrubValue(value, scrub);
  const wrapLogger = (logger) => {
    if (
      !logger ||
      typeof logger !== 'object' ||
      typeof logger.warn !== 'function'
    ) {
      return logger;
    }
    return {
      warn(message, meta) {
        return logger.warn.call(logger, scrubDeep(message), scrubDeep(meta));
      },
    };
  };
  const wrapActionError = (action, error) => {
    const detail = error instanceof Error ? error.message : String(error);
    return new ChannelAdapterError(
      scrub(`Feishu ${action} failed: ${detail}`),
    );
  };
  const rejectResponse = (action, response) => {
    const code =
      response && typeof response.code === 'number' ? response.code : 'unknown';
    const message = scrub(response?.msg ?? 'unknown error');
    return new ChannelAdapterError(
      `Feishu ${action} API rejected request: code=${code} msg=${message}`,
    );
  };

  const sendCard = async (options) => {
    assertOptionsObject(options, 'sendCard');
    assertAllowedKeys(options, ['chatId', 'card'], 'sendCard');
    const { chatId, card } = options;
    assertString(chatId, 'sendCard chatId');
    if (!isPlainObject(card, { allowNullPrototype: true })) {
      fail('Feishu channel sendCard card must be a plain object.');
    }
    if (typeof client.im?.message?.create !== 'function') {
      fail('Feishu channel sendCard requires client.im.message.create().');
    }
    let response;
    try {
      response = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content: JSON.stringify(card),
        },
      });
    } catch (error) {
      throw wrapActionError('sendCard', error);
    }
    if (
      !response ||
      (typeof response.code === 'number' && response.code !== 0)
    ) {
      throw rejectResponse('sendCard', response);
    }
    const messageId = response?.data?.message_id;
    if (typeof messageId !== 'string' || messageId === '') {
      throw new ChannelAdapterError(
        'Feishu sendCard API accepted the request but returned no message_id.',
      );
    }
    return { ok: true, channel: 'feishu', message_id: messageId };
  };

  const patchCard = async (options) => {
    assertOptionsObject(options, 'patchCard');
    assertAllowedKeys(options, ['messageId', 'card'], 'patchCard');
    const { messageId, card } = options;
    assertString(messageId, 'patchCard messageId');
    if (!isPlainObject(card, { allowNullPrototype: true })) {
      fail('Feishu channel patchCard card must be a plain object.');
    }
    if (typeof client.im?.message?.patch !== 'function') {
      fail('Feishu channel patchCard requires client.im.message.patch().');
    }
    let response;
    try {
      response = await client.im.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      });
    } catch (error) {
      throw wrapActionError('patchCard', error);
    }
    if (
      !response ||
      (typeof response.code === 'number' && response.code !== 0)
    ) {
      throw rejectResponse('patchCard', response);
    }
    return { ok: true, channel: 'feishu', message_id: messageId };
  };

  const sendDecisionCard = async (options) => {
    assertOptionsObject(options, 'sendDecisionCard');
    assertAllowedKeys(
      options,
      [
        'request',
        'chatId',
        'storePath',
        'card',
        'now',
        'feedDedup',
        'feedChatId',
        'feedDedupKey',
        'feedPriority',
        'feedUrgency',
        'feedSubjectId',
        'feedEventType',
        'intent',
      ],
      'sendDecisionCard',
    );
    const {
      request,
      chatId,
      storePath,
      card,
      now,
      feedDedup,
      feedChatId,
      feedDedupKey,
      feedPriority,
      feedUrgency,
      feedSubjectId,
      feedEventType,
      intent,
    } = options;
    if (!isPlainObject(request, { allowNullPrototype: true })) {
      fail('Feishu channel sendDecisionCard request must be a plain object.');
    }
    assertString(chatId, 'sendDecisionCard chatId');
    assertString(storePath, 'sendDecisionCard storePath');
    if (card !== null && card !== undefined && !isPlainObject(card, { allowNullPrototype: true })) {
      fail('Feishu channel sendDecisionCard card must be a plain object.');
    }
    let result;
    try {
      result = await sendDecisionRequest({
        client,
        request,
        chatId,
        storePath,
        card: card ?? null,
        ...(typeof now === 'function' ? { now } : {}),
        ...(feedDedup !== undefined ? { feedDedup } : {}),
        ...(feedChatId !== undefined ? { feedChatId } : {}),
        ...(feedDedupKey !== undefined ? { feedDedupKey } : {}),
        ...(feedPriority !== undefined ? { feedPriority } : {}),
        ...(feedUrgency !== undefined ? { feedUrgency } : {}),
        ...(feedSubjectId !== undefined ? { feedSubjectId } : {}),
        ...(feedEventType !== undefined ? { feedEventType } : {}),
        ...(intent !== undefined ? { intent } : {}),
        secrets: secretList,
      });
    } catch (error) {
      throw wrapActionError('sendDecisionCard', error);
    }
    if (!result || typeof result !== 'object') {
      throw new ChannelAdapterError(
        'Feishu sendDecisionCard returned no result.',
      );
    }
    return scrubDeep(result);
  };

  const reply = async (options) => {
    assertOptionsObject(options, 'reply');
    assertAllowedKeys(
      options,
      [
        'target',
        'text',
        'format',
        'title',
        'headerTemplate',
        'intent',
        'maxChars',
        'logger',
      ],
      'reply',
    );
    const {
      target,
      text,
      format = 'text',
      title,
      headerTemplate,
      intent,
      maxChars,
      logger,
    } = options;
    try {
      const result = await deliverReply({
        client,
        target,
        text,
        format,
        title,
        headerTemplate,
        ...(intent !== undefined ? { intent } : {}),
        maxChars,
        logger,
        secrets: secretList,
      });
      return scrubDeep(result);
    } catch (error) {
      throw wrapActionError('reply', error);
    }
  };

  const addReaction = async (messageId, emojiType) => {
    assertString(messageId, 'addReaction messageId');
    assertString(emojiType, 'addReaction emojiType');
    try {
      return await addMessageReaction(client, messageId, emojiType);
    } catch (error) {
      throw wrapActionError('addReaction', error);
    }
  };

  const removeReaction = async (messageId, reactionId) => {
    assertString(messageId, 'removeReaction messageId');
    assertString(reactionId, 'removeReaction reactionId');
    try {
      return await removeMessageReaction(client, messageId, reactionId);
    } catch (error) {
      throw wrapActionError('removeReaction', error);
    }
  };

  const completeReaction = async (options = {}) => {
    if (!isPlainObject(options, { allowNullPrototype: true })) {
      fail('Feishu channel completeReaction options must be a plain object.');
    }
    const wrappedLogger = wrapLogger(options.logger);
    try {
      const result = await completeMessageReaction(client, {
        ...options,
        ...(wrappedLogger !== undefined
          ? { logger: wrappedLogger }
          : {}),
      });
      return scrubDeep(result);
    } catch (error) {
      throw wrapActionError('completeReaction', error);
    }
  };

  return defineChannelAdapter({
    id: 'feishu',
    capabilities: {
      channel: 'feishu',
      display_name: 'Feishu/Lark',
      interface_version: CHANNEL_INTERFACE_VERSION,
      card_schema: '2.0',
      protocols: ['agent_hitl_v1', 'orca_hitl_v1'],
      features: {
        send_card: true,
        patch_card: true,
        reply: true,
        reactions: true,
        decision_cards: true,
        images: true,
        tables: true,
        forms: true,
      },
    },
    sendCard,
    sendDecisionCard,
    patchCard,
    reply,
    addReaction,
    removeReaction,
    completeReaction,
  });
}
