/**
 * Stateless Card 2.0 primitives shared by `src/hitl-card.mjs` and
 * `src/table-card.mjs` to break the `hitl-protocol -> table-card -> hitl-card`
 * circular dependency.
 */

const IMAGE_KEY_RE = /^img_[A-Za-z0-9._-]+$/;

/**
 * Build a validated Card 2.0 `img` element.
 */
export function buildImageElement({
  img_key: imgKey,
  alt,
  mode = 'fit_horizontal',
  scale_type: scaleType = 'fit_horizontal',
  preview = true,
} = {}) {
  if (
    typeof imgKey !== 'string' ||
    !IMAGE_KEY_RE.test(imgKey) ||
    imgKey.includes('..') ||
    imgKey.length > 256
  ) {
    throw new RangeError(
      'buildImageElement requires a valid img_key starting with "img_" (allowed: [A-Za-z0-9._-], max 256 chars).',
    );
  }
  if (typeof mode !== 'string' || !/^[A-Za-z0-9_-]+$/.test(mode)) {
    throw new RangeError('buildImageElement requires a valid img mode string.');
  }
  if (
    typeof scaleType !== 'string' ||
    !/^[A-Za-z0-9_-]+$/.test(scaleType)
  ) {
    throw new RangeError(
      'buildImageElement requires a valid img scale_type string.',
    );
  }
  const altText =
    typeof alt === 'string' && alt.trim() !== '' ? alt.trim() : 'image';
  return {
    tag: 'img',
    img_key: imgKey,
    alt: { tag: 'plain_text', content: altText },
    mode,
    scale_type: scaleType,
    preview: preview !== false,
  };
}

/**
 * Count visual width units: ASCII printable code points (<= 0x7F) are 1 unit,
 * non-ASCII code points (CJK, fullwidth, emoji) are 2 units.
 */
export function measureVisualWidth(text) {
  let width = 0;
  for (const char of Array.from(String(text ?? ''))) {
    width += (char.codePointAt(0) ?? 0) <= 0x7f ? 1 : 2;
  }
  return width;
}
