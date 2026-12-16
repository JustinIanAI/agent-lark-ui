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
 * Enumerate reactions with an explicit completeness flag.
 *
 * Returns `{ items, complete, reason?, error? }`. API/transport failures throw
 * (matching the public `listMessageReactions()` contract); a syntactically
 * successful response that cannot be paginated to the last page is reported
 * as `complete: false` with a `reason` and a human-readable `error` so callers
 * never mistake a truncated listing for a confirmed complete result.
 *
 * @param {object} client Feishu SDK client
 * @param {string} messageId
 * @param {string} emojiType
 * @returns {Promise<{items: object[], complete: boolean, reason?: string, error?: string}>}
 */
async function enumerateMessageReactions(client, messageId, emojiType) {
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
    if (!data || !data.has_more) return { items, complete: true };
    const nextToken = typeof data.page_token === 'string' ? data.page_token : '';
    if (!nextToken) {
      return {
        items,
        complete: false,
        reason: 'missing_page_token',
        error: 'reaction list returned has_more=true without a page_token; pagination truncated',
      };
    }
    if (nextToken === pageToken || seenPageTokens.has(nextToken)) {
      return {
        items,
        complete: false,
        reason: 'repeated_page_token',
        error: 'reaction list returned a repeated page_token; pagination stalled',
      };
    }
    seenPageTokens.add(nextToken);
    pageToken = nextToken;
  }

  return {
    items,
    complete: false,
    reason: 'page_cap_reached',
    error: `reaction list reached MAX_REACTION_LIST_PAGES (${MAX_REACTION_LIST_PAGES}); pagination truncated`,
  };
}

/**
 * List reactions of one emoji type on a message. Returns a defensive array
 * even when the response omits `items` or pagination is truncated; callers
 * that must distinguish a complete listing from a truncated one should use
 * `completeMessageReaction()`, which records an error for truncation.
 *
 * @param {object} client Feishu SDK client
 * @param {string} messageId
 * @param {string} emojiType
 * @returns {Promise<object[]>}
 */
export async function listMessageReactions(client, messageId, emojiType) {
  const result = await enumerateMessageReactions(client, messageId, emojiType);
  return result.items;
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
 * none exists, so a failing `create` can never drop the existing icon. If the
 * paginated reaction listing fails or is incomplete (missing/repeated
 * `page_token` or page-cap truncation), a `list` error is recorded and the
 * same-emoji branch performs no delete and no add.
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
    // `listComplete` stays false on any failure/truncation so an incomplete
    // listing is never mistaken for "confirmed zero app reactions".
    let appWorkingReactionIds = [];
    let listComplete = false;
    if (workingEmoji) {
      if (typeof api?.list !== 'function') {
        errors.push({
          step: 'list',
          message_id: messageId,
          emoji: workingEmoji,
          reason: 'list_unavailable',
          error: 'Feishu messageReaction.list is not available.',
        });
      } else {
        try {
          const listed = await enumerateMessageReactions(
            client,
            messageId,
            workingEmoji,
          );
          const listedItems = Array.isArray(listed?.items) ? listed.items : [];
          appWorkingReactionIds = collectAppReactionIds(listedItems);
          if (listed?.complete === true) {
            listComplete = true;
          } else {
            const reason = listed?.reason ?? 'incomplete';
            const detail = listed?.error ?? 'reaction list pagination incomplete';
            errors.push({
              step: 'list',
              message_id: messageId,
              emoji: workingEmoji,
              reason,
              error: detail,
            });
            safeWarn('Failed to list complete Feishu message reactions (non-fatal)', {
              message_id: messageId,
              emoji: workingEmoji,
              reason,
              error: detail,
            });
          }
        } catch (error) {
          errors.push({
            step: 'list',
            message_id: messageId,
            emoji: workingEmoji,
            reason: 'list_failed',
            error: errorMessage(error),
          });
          safeWarn('Failed to list Feishu message reactions (non-fatal)', {
            error,
            message_id: messageId,
            emoji: workingEmoji,
          });
        }
      }
    }

    if (sameEmoji) {
      // Keep one existing app reaction; remove only duplicates. Only mutate
      // when the enumeration is complete: a truncated/failed listing must not
      // be treated as "confirmed zero existing reactions".
      if (listComplete) {
        for (const reactionId of appWorkingReactionIds.slice(1)) {
          await removeReaction(reactionId);
        }
        if (appWorkingReactionIds.length === 0) await addDone();
      }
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
