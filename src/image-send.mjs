/**
 * Outbound image delivery: upload a local image to Feishu and send it either
 * as a standalone `msg_type: "image"` message or embedded in a Card 2.0 `img`
 * component with an optional header title and Markdown caption.
 */

import { buildImageElement } from './hitl-card.mjs';
import { MAX_UPLOAD_BYTES, MediaError, uploadImage } from './media.mjs';
import { scrubConfiguredSecrets } from './security/redact.mjs';

export class ImageSendError extends Error {
  /**
   * @param {string} message
   * @param {{code?: string, cause?: unknown}} [options]
   */
  constructor(message, { code = 'IMAGE_SEND_ERROR', cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ImageSendError';
    this.code = code;
  }
}

/**
 * Build a Card 2.0 message containing one `img` component and an optional
 * Markdown caption.
 *
 * @param {object} [params]
 * @param {string} [params.imageKey]
 * @param {string} [params.title]
 * @param {string} [params.caption]
 * @param {string} [params.alt]
 */
export function buildImageCard({ imageKey = undefined, title = undefined, caption = undefined, alt = undefined } = {}) {
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  const altText = typeof alt === 'string' && alt.trim() !== '' ? alt.trim() : cleanTitle || 'image';
  const img = buildImageElement({ img_key: imageKey, alt: altText });

  /** @type {Record<string, any>[]} */
  const elements = [img];
  if (typeof caption === 'string' && caption.trim() !== '') {
    elements.push({ tag: 'markdown', content: caption.trim() });
  }

  const card = {
    schema: '2.0',
    config: { width_mode: 'fill', update_multi: true },
    body: { elements },
  };
  if (cleanTitle !== '') {
    card.header = {
      title: { tag: 'plain_text', content: cleanTitle },
      template: 'blue',
    };
  }
  return card;
}

/**
 * Upload a local image and send it to a Feishu chat or as a reply.
 *
 * @param {object} [params]
 * @param {object} [params.client] Feishu SDK client
 * @param {{type: string, id: string}} [params.target]
 * @param {string} [params.imagePath]
 * @param {string} [params.mode]
 * @param {string} [params.title]
 * @param {string} [params.caption]
 * @param {string} [params.alt]
 * @param {number} [params.maxBytes]
 * @param {'message'|'avatar'} [params.imageType]
 * @param {object} [params.logger]
 * @param {string[]} [params.secrets]
 */
export async function sendImageMessage({
  client = undefined,
  target = undefined,
  imagePath = undefined,
  mode = 'image',
  title = undefined,
  caption = undefined,
  alt = undefined,
  maxBytes = MAX_UPLOAD_BYTES,
  imageType = 'message',
  logger = undefined,
  secrets = [],
} = {}) {
  if (!client?.im?.image?.create) {
    throw new ImageSendError('Feishu SDK client is not available.', {
      code: 'CLIENT_UNAVAILABLE',
    });
  }
  if (!target || !['chat', 'message'].includes(target.type) || typeof target.id !== 'string' || target.id === '') {
    throw new ImageSendError('Invalid image send target.', {
      code: 'INVALID_TARGET',
    });
  }
  const sender = target.type === 'message' ? client?.im?.message?.reply : client?.im?.message?.create;
  if (typeof sender !== 'function') {
    throw new ImageSendError('Feishu SDK client is not available.', {
      code: 'CLIENT_UNAVAILABLE',
    });
  }
  if (mode !== 'image' && mode !== 'card') {
    throw new ImageSendError('Invalid image send mode.', {
      code: 'INVALID_MODE',
    });
  }

  let uploaded;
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
    throw new ImageSendError(message, {
      code: error instanceof MediaError ? error.code : 'UPLOAD_FAILED',
      cause: error,
    });
  }

  let msgType;
  let content;
  let card;
  if (mode === 'card') {
    card = buildImageCard({
      imageKey: uploaded.image_key,
      title,
      caption,
      alt,
    });
    msgType = 'interactive';
    content = JSON.stringify(card);
  } else {
    msgType = 'image';
    content = JSON.stringify({ image_key: uploaded.image_key });
  }

  let response;
  try {
    if (target.type === 'message') {
      response = await client.im.message.reply({
        path: { message_id: target.id },
        data: { msg_type: msgType, content },
      });
    } else {
      response = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: target.id, msg_type: msgType, content },
      });
    }
  } catch (error) {
    throw new ImageSendError(
      `Failed to send image message: ${scrubConfiguredSecrets(error?.message ?? error, secrets)}`,
      { code: 'SEND_FAILED', cause: error },
    );
  }

  if (!response || (typeof response.code === 'number' && response.code !== 0)) {
    const code = response?.code ?? 'unknown';
    const msg = scrubConfiguredSecrets(response?.msg ?? 'unknown error', secrets);
    throw new ImageSendError(`Feishu API rejected the image message: code=${code} msg=${msg}`, {
      code: 'FEISHU_API_ERROR',
    });
  }

  const messageId = response?.data?.message_id ?? null;
  const result = {
    ok: true,
    mode,
    target: { type: target.type, id: target.id },
    image_key: uploaded.image_key,
    bytes: uploaded.bytes,
    ext: uploaded.ext,
    msg_type: msgType,
    message_id: messageId,
  };
  if (mode === 'card') result.card_schema = '2.0';

  logger?.debug?.('Sent Feishu image message', {
    mode,
    target_type: target.type,
    target_id: target.id,
    image_key: uploaded.image_key,
    message_id: messageId,
    ext: uploaded.ext,
    bytes: uploaded.bytes,
  });
  return result;
}
