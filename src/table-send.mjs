/**
 * Outbound table delivery: render a three-tier adaptive `TableSpec` as a
 * Feishu/Lark Card 2.0 and send it to a chat (or reply to a message).
 */

import { MAX_UPLOAD_BYTES, MediaError, uploadImage } from './media.mjs';
import { scrubConfiguredSecrets } from './security/redact.mjs';
import { normalizeTableSpec, renderTableCard, resolveTableLayoutMode } from './table-card.mjs';

export class TableSendError extends Error {
  /**
   * @param {string} message
   * @param {{code?: string, cause?: unknown}} [options]
   */
  constructor(message, { code = 'TABLE_SEND_ERROR', cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'TableSendError';
    this.code = code;
  }
}

/**
 * Render and send one TableSpec as a Card 2.0 to a chat or as a reply.
 *
 * @param {object} [params]
 * @param {object} [params.client] Feishu SDK client
 * @param {{type: string, id: string}} [params.target]
 * @param {object} [params.table] TableSpec (raw or normalized)
 * @param {string} [params.title]
 * @param {string} [params.subtitle]
 * @param {string} [params.headerTemplate]
 * @param {string} [params.imagePath] uploaded for wide_fallback tables only
 * @param {number} [params.maxBytes]
 * @param {'message'|'avatar'} [params.imageType]
 * @param {object} [params.logger]
 * @param {string[]} [params.secrets]
 */
export async function sendTableCard({
  client = undefined,
  target = undefined,
  table = undefined,
  title = undefined,
  subtitle = undefined,
  headerTemplate = undefined,
  imagePath = undefined,
  maxBytes = MAX_UPLOAD_BYTES,
  imageType = 'message',
  logger = undefined,
  secrets = [],
} = {}) {
  if (
    !target ||
    !['chat', 'message'].includes(target.type) ||
    typeof target.id !== 'string' ||
    target.id === '' ||
    !target.id.startsWith(target.type === 'message' ? 'om_' : 'oc_')
  ) {
    throw new TableSendError('Invalid table send target.', {
      code: 'INVALID_TARGET',
    });
  }
  const sender = target.type === 'message' ? client?.im?.message?.reply : client?.im?.message?.create;
  if (typeof sender !== 'function') {
    throw new TableSendError('Feishu SDK client is not available.', {
      code: 'CLIENT_UNAVAILABLE',
    });
  }

  let spec;
  try {
    spec = normalizeTableSpec(table);
  } catch (error) {
    throw new TableSendError(`Invalid table spec: ${error?.message ?? error}`, { code: 'INVALID_TABLE', cause: error });
  }

  const layoutMode = resolveTableLayoutMode(spec);
  let uploaded;
  if (imagePath && layoutMode === 'wide_fallback') {
    if (typeof client?.im?.image?.create !== 'function') {
      throw new TableSendError('Feishu SDK client is not available.', {
        code: 'CLIENT_UNAVAILABLE',
      });
    }
    try {
      uploaded = await uploadImage({
        client,
        filePath: imagePath,
        imageType,
        maxBytes,
      });
    } catch (error) {
      const raw = scrubConfiguredSecrets(error?.message ?? String(error), secrets);
      const message = /^Failed to upload image/i.test(raw) ? raw : `Failed to upload image: ${raw}`;
      throw new TableSendError(message, {
        code: error instanceof MediaError ? error.code : 'UPLOAD_FAILED',
        cause: error,
      });
    }
    spec = {
      ...spec,
      wide_image: {
        img_key: uploaded.image_key,
        ...(spec.wide_image?.alt ? { alt: spec.wide_image.alt } : {}),
      },
    };
  }

  let card;
  try {
    card = renderTableCard(spec, {
      title,
      subtitle,
      header_template: headerTemplate,
    });
  } catch (error) {
    throw new TableSendError(`Cannot render table card: ${error?.message ?? error}`, {
      code: 'RENDER_FAILED',
      cause: error,
    });
  }
  const content = JSON.stringify(card);

  let response;
  try {
    if (target.type === 'message') {
      response = await client.im.message.reply({
        path: { message_id: target.id },
        data: { msg_type: 'interactive', content },
      });
    } else {
      response = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: target.id, msg_type: 'interactive', content },
      });
    }
  } catch (error) {
    throw new TableSendError(`Failed to send table card: ${scrubConfiguredSecrets(error?.message ?? error, secrets)}`, {
      code: 'SEND_FAILED',
      cause: error,
    });
  }

  if (!response || (typeof response.code === 'number' && response.code !== 0)) {
    const code = response?.code ?? 'unknown';
    const msg = scrubConfiguredSecrets(response?.msg ?? 'unknown error', secrets);
    throw new TableSendError(`Feishu API rejected the table card: code=${code} msg=${msg}`, {
      code: 'FEISHU_API_ERROR',
    });
  }

  const result = {
    ok: true,
    mode: layoutMode,
    target: { type: target.type, id: target.id },
    msg_type: 'interactive',
    card_schema: '2.0',
    message_id: response?.data?.message_id ?? null,
  };
  if (uploaded) {
    result.image_key = uploaded.image_key;
    result.bytes = uploaded.bytes;
    result.ext = uploaded.ext;
  } else if (imagePath) {
    result.image_ignored = true;
  }

  logger?.debug?.('Sent Feishu table card', {
    mode: layoutMode,
    target_type: target.type,
    target_id: target.id,
    message_id: result.message_id,
    image_key: result.image_key,
  });
  return result;
}
