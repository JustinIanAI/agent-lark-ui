/**
 * Zero-dependency surrogate-pair-safe markdown chunking helper shared by
 * template builders and the `pr-review` composer.
 */

// P1-4: chunking below this limit cannot produce valid non-blank blocks for
// any realistic text (CJK headers, newlines, surrogate pairs) — merge instead
// when the caller opts into the minimum-chunk-limit guard.
export const MIN_CHUNK_LIMIT = 16;

/**
 * Split `text` into chunks of at most `limit` UTF-16 code units without
 * splitting surrogate pairs, preferring newline boundaries in the second half
 * of each chunk, and guaranteeing non-empty forward progress.
 *
 * @param {string} text
 * @param {number} limit
 * @param {{ minLimit?: number }} [options]
 * @returns {string[]}
 */
export function chunkMarkdown(text, limit, { minLimit = 1 } = {}) {
  if (text.length <= limit) return [text];
  if (limit < minLimit) return [text];
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + limit, text.length);
    if (end < text.length) {
      const previous = text.charCodeAt(end - 1);
      const next = text.charCodeAt(end);
      if (
        previous >= 0xd800 &&
        previous <= 0xdbff &&
        next >= 0xdc00 &&
        next <= 0xdfff
      ) {
        end -= 1;
      }
      if (end <= start) end = start + 1;
      const newline = text.lastIndexOf('\n', end - 1);
      if (newline >= start + Math.floor(limit / 2)) {
        end = newline + 1;
      }
      // P1-4: never emit an empty chunk — if the newline snap-back collapses
      // the slice to nothing, fall back to forward progress with non-empty content.
      if (end <= start) end = start + 1;
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}
