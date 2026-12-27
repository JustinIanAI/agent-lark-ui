/**
 * Core outbound reply payload construction and delivery for Feishu/Lark.
 *
 * Stable public facade re-exporting the focused modules under `src/reply/`
 * and `UsageError` from `src/internal/errors.mjs`.
 */

export { UsageError } from './internal/errors.mjs';
export {
  CARD_PAYLOAD_BYTE_LIMIT,
  REPLY_FOLD_MIN_BYTES,
  buildCardContent,
  buildCardContentWithMeta,
} from './reply/card-builder.mjs';
export { buildReplyPayloads, deliverReply, scrubSecrets } from './reply/delivery.mjs';
export { ReplyError } from './reply/errors.mjs';
export {
  FALLBACK_CARD_TITLE,
  MAX_MESSAGE_CHARS,
  MAX_REPLY_TITLE_LENGTH,
  REPLY_HEADER_TEMPLATES,
  buildTextContent,
  chunkText,
  extractLeadingCardHeading,
  parseMarkdownSegments,
  validateHeaderTemplate,
  validateReplyTitle,
} from './reply/markdown.mjs';
