/**
 * Feishu inbound message parsing.
 *
 * Converts `text` and `post` (rich text) payloads into clean plain text,
 * strips @mention placeholders, and produces an explicit placeholder for
 * message types the bridge cannot read.
 */

const UNSUPPORTED_PREFIX = '[unsupported Feishu message_type:';
const SAFE_IMAGE_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;

function safeJsonParse(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isValidImageKey(value) {
  return (
    typeof value === 'string' &&
    SAFE_IMAGE_KEY_RE.test(value) &&
    value !== '.' &&
    !value.includes('..')
  );
}

function imageEntry(imageKey, alt) {
  const entry = { imageKey };
  if (typeof alt === 'string' && alt.trim() !== '') {
    entry.alt = alt.trim();
  }
  return entry;
}

function renderPostNode(node, out) {
  if (!node || typeof node !== 'object') return out;

  switch (node.tag) {
    case 'text':
    case 'code_block':
      return out + (typeof node.text === 'string' ? node.text : '');
    case 'a':
      return out + (typeof node.text === 'string' ? node.text : node.href || '');
    case 'at':
      // Mention placeholders are stripped from the forwarded text.
      return out;
    case 'emotion':
      return out;
    case 'img':
      // Image nodes are collected separately from the plain text.
      return out;
    default:
      return out + (typeof node.text === 'string' ? node.text : '');
  }
}

function parsePostContent(raw) {
  const empty = { text: '', images: [] };
  let payload = safeJsonParse(raw);
  if (!payload || typeof payload !== 'object') return empty;

  // Some payloads are locale-wrapped: { zh_cn: { title, content } }.
  if (!Array.isArray(payload.content)) {
    const candidates = [
      payload.zh_cn,
      payload.en_us,
      payload.ja_jp,
      ...Object.values(payload),
    ];
    const localized = candidates.find(
      (candidate) => candidate && Array.isArray(candidate.content),
    );
    if (localized) payload = localized;
  }

  const lines = [];
  const images = [];
  const seenImageKeys = new Set();
  for (const paragraph of Array.isArray(payload.content) ? payload.content : []) {
    if (!Array.isArray(paragraph)) continue;
    const line = paragraph.reduce((out, node) => {
      if (node && typeof node === 'object' && node.tag === 'img') {
        if (isValidImageKey(node.image_key) && !seenImageKeys.has(node.image_key)) {
          seenImageKeys.add(node.image_key);
          images.push(imageEntry(node.image_key, node.alt));
        }
        return out;
      }
      return renderPostNode(node, out);
    }, '');
    lines.push(line.trim());
  }

  const title = typeof payload.title === 'string' ? payload.title.trim() : '';
  const body = lines.join('\n').trim();
  const text = title && body ? `${title}\n${body}` : title || body;
  return { text, images };
}

/**
 * Remove Feishu mention placeholders and whitespace artifacts.
 *
 * Handles both the `@_user_N` placeholders used in text messages and the
 * `<at ...>name</at>` form that can appear in some payloads.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripMentions(text) {
  return String(text ?? '')
    .replace(/@_user_\d+/g, ' ')
    .replace(/@_all\b/g, ' ')
    .replace(/<at\s+[^>]*>[\s\S]*?<\/at>/gi, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extract readable text from a Feishu `message` object.
 *
 * @param {object} message event.message
 * @returns {{messageType: string, text: string, supported: boolean, images: Array<{imageKey: string, alt?: string}>}}
 */
export function extractMessageText(message) {
  const messageType =
    typeof message?.message_type === 'string' ? message.message_type : 'unknown';

  if (messageType === 'text') {
    const payload = safeJsonParse(message?.content);
    const raw = payload && typeof payload.text === 'string' ? payload.text : '';
    return {
      messageType,
      text: stripMentions(raw),
      supported: true,
      images: [],
    };
  }

  if (messageType === 'image') {
    const payload = safeJsonParse(message?.content);
    const imageKey = payload?.image_key;
    if (!isValidImageKey(imageKey)) {
      return {
        messageType,
        text: `${UNSUPPORTED_PREFIX} ${messageType}]`,
        supported: false,
        images: [],
      };
    }
    return {
      messageType,
      text: '',
      supported: true,
      images: [imageEntry(imageKey)],
    };
  }

  if (messageType === 'post') {
    const { text, images } = parsePostContent(message?.content);
    return {
      messageType,
      text: stripMentions(text),
      supported: true,
      images,
    };
  }

  return {
    messageType,
    text: `${UNSUPPORTED_PREFIX} ${messageType}]`,
    supported: false,
    images: [],
  };
}

/**
 * Best-effort mention detection for group chats.
 *
 * Feishu only pushes group messages to a bot when the bot is mentioned
 * (unless the app has been granted the all-group-messages permission), so a
 * non-empty `mentions` array is the supported signal. `@_all` is also
 * accepted because it addresses every member including the bot.
 *
 * @param {object} message event.message
 * @returns {boolean}
 */
export function hasBotMention(message) {
  if (Array.isArray(message?.mentions) && message.mentions.length > 0) {
    return true;
  }
  const content = typeof message?.content === 'string' ? message.content : '';
  return /@_all\b/.test(content);
}
