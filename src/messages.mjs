/**
 * Feishu inbound message parsing.
 *
 * Converts `text` and `post` (rich text) payloads into clean plain text,
 * strips @mention placeholders, and produces an explicit placeholder for
 * message types the bridge cannot read.
 */

const UNSUPPORTED_PREFIX = '[unsupported Feishu message_type:';

function safeJsonParse(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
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
    default:
      return out + (typeof node.text === 'string' ? node.text : '');
  }
}

function parsePostContent(raw) {
  let payload = safeJsonParse(raw);
  if (!payload || typeof payload !== 'object') return '';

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
  for (const paragraph of Array.isArray(payload.content) ? payload.content : []) {
    if (!Array.isArray(paragraph)) continue;
    const line = paragraph.reduce(
      (out, node) => renderPostNode(node, out),
      '',
    );
    lines.push(line);
  }

  const title = typeof payload.title === 'string' ? payload.title.trim() : '';
  const body = lines.join('\n').trim();
  if (title && body) return `${title}\n${body}`;
  return title || body;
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
 * @returns {{messageType: string, text: string, supported: boolean}}
 */
export function extractMessageText(message) {
  const messageType =
    typeof message?.message_type === 'string' ? message.message_type : 'unknown';

  if (messageType === 'text') {
    const payload = safeJsonParse(message?.content);
    const raw = payload && typeof payload.text === 'string' ? payload.text : '';
    return { messageType, text: stripMentions(raw), supported: true };
  }

  if (messageType === 'post') {
    return {
      messageType,
      text: stripMentions(parsePostContent(message?.content)),
      supported: true,
    };
  }

  return {
    messageType,
    text: `${UNSUPPORTED_PREFIX} ${messageType}]`,
    supported: false,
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
