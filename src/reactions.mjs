/**
 * Best-effort Feishu message reaction lifecycle helpers.
 *
 * The inbound bridge adds a working reaction (`OnIt` by default) as soon as a
 * message is accepted; outbound CLIs replace that working reaction with a
 * completion reaction (`DONE` by default) after replying to the same message.
 *
 * Every helper here is intentionally defensive: reactions are cosmetic, so
 * `completeMessageReaction()` never throws and never fails outbound delivery.
 * It also only removes reactions owned by the bot app
 * (`operator_type === 'app'`) and never deletes human reactions.
 */

function reactionApi(client) {
  return client?.im?.messageReaction ?? null;
}

function errorMessage(error) {
  return String(error?.message ?? error ?? 'unknown error');
}

function hasCodeFailure(response) {
  return Boolean(response && typeof response.code === 'number' && response.code !== 0);
}

/**
 * Add an emoji reaction to a message.
 *
 * @param {object} client Feishu SDK client
 * @param {string} messageId
 * @param {string} emojiType
 */
export async function addMessageReaction(client, messageId, emojiType) {
  const api = reactionApi(client);
  if (typeof api?.create !== 'function') {
    throw new Error('Feishu messageReaction.create is not available.');
  }
  const response = await api.create({
    path: { message_id: messageId },
    data: { reaction_type: { emoji_type: emojiType } },
  });
  if (hasCodeFailure(response)) {
    throw new Error(
      `reaction create API returned code ${response.code}: ${response.msg ?? 'unknown error'}`,
    );
  }
  return response;
}

/**
 * Remove one reaction (by reaction_id) from a message.
 *
 * @param {object} client Feishu SDK client
 * @param {string} messageId
 * @param {string} reactionId
 */
export async function removeMessageReaction(client, messageId, reactionId) {
  const api = reactionApi(client);
  if (typeof api?.delete !== 'function') {
    throw new Error('Feishu messageReaction.delete is not available.');
  }
  const response = await api.delete({
    path: { message_id: messageId, reaction_id: reactionId },
  });
  if (hasCodeFailure(response)) {
    throw new Error(
      `reaction delete API returned code ${response.code}: ${response.msg ?? 'unknown error'}`,
    );
  }
  return response;
}

/**
 * List reactions of one emoji type on a message. Returns a defensive array
 * even when the API response omits `items`.
 *
 * @param {object} client Feishu SDK client
 * @param {string} messageId
 * @param {string} emojiType
 * @returns {Promise<object[]>}
 */
export async function listMessageReactions(client, messageId, emojiType) {
  const api = reactionApi(client);
  if (typeof api?.list !== 'function') {
    throw new Error('Feishu messageReaction.list is not available.');
  }
  const response = await api.list({
    path: { message_id: messageId },
    params: { reaction_type: emojiType, page_size: 50 },
  });
  if (hasCodeFailure(response)) {
    throw new Error(
      `reaction list API returned code ${response.code}: ${response.msg ?? 'unknown error'}`,
    );
  }
  const items = response?.data?.items;
  return Array.isArray(items) ? items : [];
}

/**
 * Replace the bot's working reaction with a completion reaction.
 *
 * Best-effort only: every step is independently guarded, API failures are
 * collected in `errors` and logged as warnings, and this function never throws.
 * Only reactions whose `operator.operator_type === 'app'` are removed.
 *
 * @param {object} client Feishu SDK client
 * @param {object} params
 * @param {string} params.messageId
 * @param {string} [params.workingEmoji]
 * @param {string} [params.doneEmoji]
 * @param {{warn?: Function}} [params.logger]
 * @returns {Promise<{ok: boolean, removed: number, added: number, errors: object[]}>}
 */
export async function completeMessageReaction(
  client,
  { messageId, workingEmoji = '', doneEmoji = '', logger } = {},
) {
  const errors = [];
  let removed = 0;
  let added = 0;
  const warn = (message, meta) => {
    if (logger && typeof logger.warn === 'function') logger.warn(message, meta);
  };

  if (typeof messageId !== 'string' || messageId === '') {
    errors.push({
      step: 'validate',
      error: 'messageId is required',
    });
    return { ok: false, removed, added, errors };
  }

  const api = reactionApi(client);

  if (workingEmoji) {
    let items = null;
    if (typeof api?.list !== 'function') {
      errors.push({
        step: 'list',
        message_id: messageId,
        emoji: workingEmoji,
        error: 'Feishu messageReaction.list is not available.',
      });
    } else {
      try {
        items = await listMessageReactions(client, messageId, workingEmoji);
      } catch (error) {
        errors.push({
          step: 'list',
          message_id: messageId,
          emoji: workingEmoji,
          error: errorMessage(error),
        });
        warn('Failed to list Feishu message reactions (non-fatal)', {
          error,
          message_id: messageId,
          emoji: workingEmoji,
        });
      }
    }

    if (Array.isArray(items)) {
      for (const item of items) {
        // Never delete human reactions; only the bot's own working icon.
        if (item?.operator?.operator_type !== 'app') continue;
        const reactionId = item?.reaction_id;
        if (typeof reactionId !== 'string' || reactionId === '') continue;
        if (typeof api?.delete !== 'function') {
          errors.push({
            step: 'remove',
            message_id: messageId,
            reaction_id: reactionId,
            error: 'Feishu messageReaction.delete is not available.',
          });
          continue;
        }
        try {
          await removeMessageReaction(client, messageId, reactionId);
          removed += 1;
        } catch (error) {
          errors.push({
            step: 'remove',
            message_id: messageId,
            reaction_id: reactionId,
            error: errorMessage(error),
          });
          warn('Failed to remove Feishu working reaction (non-fatal)', {
            error,
            message_id: messageId,
            reaction_id: reactionId,
          });
        }
      }
    }
  }

  if (doneEmoji) {
    if (typeof api?.create !== 'function') {
      errors.push({
        step: 'add',
        message_id: messageId,
        emoji: doneEmoji,
        error: 'Feishu messageReaction.create is not available.',
      });
    } else {
      try {
        await addMessageReaction(client, messageId, doneEmoji);
        added += 1;
      } catch (error) {
        errors.push({
          step: 'add',
          message_id: messageId,
          emoji: doneEmoji,
          error: errorMessage(error),
        });
        warn('Failed to add Feishu completion reaction (non-fatal)', {
          error,
          message_id: messageId,
          emoji: doneEmoji,
        });
      }
    }
  }

  return { ok: errors.length === 0, removed, added, errors };
}
