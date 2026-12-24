/**
 * Outbound replies to Feishu/Lark.
 *
 * Re-exports the extracted reply payload builders and `deliverReply` service
 * from `./reply-delivery.mjs` so existing callers (`src/index.mjs`,
 * `src/reply-cli.mjs`, and tests) remain 100% backward compatible.
 */

export {
  MAX_MESSAGE_CHARS,
  CARD_PAYLOAD_BYTE_LIMIT,
  REPLY_FOLD_MIN_BYTES,
  MAX_REPLY_TITLE_LENGTH,
  REPLY_HEADER_TEMPLATES,
  FALLBACK_CARD_TITLE,
  UsageError,
  ReplyError,
  extractLeadingCardHeading,
  validateReplyTitle,
  validateHeaderTemplate,
  chunkText,
  buildTextContent,
  parseMarkdownSegments,
  buildCardContent,
  buildCardContentWithMeta,
  buildReplyPayloads,
  deliverReply,
} from './reply-delivery.mjs';
