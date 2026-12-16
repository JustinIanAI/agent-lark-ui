/**
 * Best-effort Feishu message reaction lifecycle helpers.
 *
 * The inbound bridge adds a working reaction (`OnIt` by default) as soon as a
 * message is accepted; outbound CLIs replace that working reaction with a
 * completion reaction (`DONE` by default) after replying to the same message.
 *
 * Every helper here is intentionally defensive: reactions are cosmetic, so
 * `completeMessageReaction()` never throws or rejects and never fails outbound
 * delivery, even if the injected logger throws. It only removes reactions
 * owned by the bot app (`operator_type === 'app'`) and never deletes human
 * reactions.
 */

/** Upper bound on reaction-list pages fetched per completion transition. */
export const MAX_REACTION_LIST_PAGES = 50;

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
 * List all reactions of one emoji type on a message, following
 * `has_more` / `page_token` pagination. Returns a defensive array even when a
 * page omits `items`. Loop guards stop on a missing/repeated `page_token` or
 * after `MAX_REACTION_LIST_PAGES` pages.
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
  const items = [];
  const seenPageTokens = new Set();
  let pageToken;

  for (let page = 0; page < MAX_REACTION_LIST_PAGES; page += 1) {
    const params = { reaction_type: emojiType, page_size: 50 };
    if (pageToken) params.page_token = pageToken;
    const response = await api.list({
      path: { message_id: messageId },
      params,
    });
    if (hasCodeFailure(response)) {
      throw new Error(
        `reaction list API returned code ${response.code}: ${response.msg ?? 'unknown error'}`,
      );
    }
    const pageItems = response?.data?.items;
    if (Array.isArray(pageItems)) items.push(...pageItems);

    const data = response?.data;
    if (!data || !data.has_more) break;
    const nextToken = typeof data.page_token === 'string' ? data.page_token : '';
    if (!nextToken || nextToken === pageToken || seenPageTokens.has(nextToken)) {
      break;
    }
    seenPageTokens.add(nextToken);
    pageToken = nextToken;
  }

  return items;
}

function collectAppReactionIds(items) {
  const ids = [];
  const seen = new Set();
  for (const item of items) {
    // Never touch human reactions; only the bot's own working icon.
    if (item?.operator?.operator_type !== 'app') continue;
    const reactionId = item?.reaction_id;
    if (typeof reactionId !== 'string' || reactionId === '') continue;
    if (seen.has(reactionId)) continue;
    seen.add(reactionId);
    ids.push(reactionId);
  }
  return ids;
}

/**
 * Replace the bot's working reaction with a completion reaction.
 *
 * Best-effort only: every step is independently guarded, API and logger
 * failures are collected in `errors` and never reject, and only reactions
 * whose `operator.operator_type === 'app'` are removed.
 *
 * When `workingEmoji === doneEmoji`, one existing app reaction is kept (only
 * duplicate app reactions are removed) and a new reaction is added only when
 * none exists, so a failing `create` can never drop the existing icon.
 *
 * @param {object} client Feishu SDK client
 * @param {object} [options]
 * @param {string} [options.messageId]
 * @param {string} [options.workingEmoji]
 * @param {string} [options.doneEmoji]
 * @param {{warn?: Function}} [options.logger]
 * @returns {Promise<{ok: boolean, removed: number, added: number, errors: object[]}>}
 */
export async function completeMessageReaction(client, options = {}) {
  const errors = [];
  let removed = 0;
  let added = 0;

  try {
    const { messageId, workingEmoji = '', doneEmoji = '', logger } = options ?? {};
    const safeWarn = (message, meta) => {
      try {
        if (logger && typeof logger.warn === 'function') logger.warn(message, meta);
      } catch {
        // A broken logger must never break the never-throw contract.
      }
    };

    if (typeof messageId !== 'string' || messageId === '') {
      errors.push({
        step: 'validate',
        error: 'messageId is required',
      });
      return { ok: false, removed, added, errors };
    }

    const api = reactionApi(client);

    const removeReaction = async (reactionId) => {
      if (typeof api?.delete !== 'function') {
        errors.push({
          step: 'remove',
          message_id: messageId,
          reaction_id: reactionId,
          error: 'Feishu messageReaction.delete is not available.',
        });
        return;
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
        safeWarn('Failed to remove Feishu working reaction (non-fatal)', {
          error,
          message_id: messageId,
          reaction_id: reactionId,
        });
      }
    };

    const addDone = async () => {
      if (typeof api?.create !== 'function') {
        errors.push({
          step: 'add',
          message_id: messageId,
          emoji: doneEmoji,
          error: 'Feishu messageReaction.create is not available.',
        });
        return;
      }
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
        safeWarn('Failed to add Feishu completion reaction (non-fatal)', {
          error,
          message_id: messageId,
          emoji: doneEmoji,
        });
      }
    };

    const sameEmoji = workingEmoji !== '' && workingEmoji === doneEmoji;

    // Collect all app-owned reaction IDs across every page before deleting.
    let appWorkingReactionIds = [];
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
          safeWarn('Failed to list Feishu message reactions (non-fatal)', {
            error,
            message_id: messageId,
            emoji: workingEmoji,
          });
        }
      }
      if (Array.isArray(items)) {
        appWorkingReactionIds = collectAppReactionIds(items);
      }
    }

    if (sameEmoji) {
      // Keep one existing app reaction; remove only duplicates. Only add when
      // no app reaction of this emoji exists, so create failures cannot lose it.
      for (const reactionId of appWorkingReactionIds.slice(1)) {
        await removeReaction(reactionId);
      }
      if (appWorkingReactionIds.length === 0) await addDone();
    } else {
      for (const reactionId of appWorkingReactionIds) {
        await removeReaction(reactionId);
      }
      if (doneEmoji) await addDone();
    }
  } catch (error) {
    // Absolute last-resort guard: completeMessageReaction must never reject.
    errors.push({
      step: 'unexpected',
      error: errorMessage(error),
    });
  }

  return { ok: errors.length === 0, removed, added, errors };
}
