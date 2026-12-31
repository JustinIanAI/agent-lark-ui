/**
 * Zero-dependency CommonMark fenced code block scanner primitives.
 *
 * Package-internal `internal` layer module: zero relative imports, zero bare
 * package imports. Shared by `src/markdown-normalize.mjs` (`leaf`) and
 * `src/reply/markdown.mjs` (`card-rendering`).
 */

/**
 * Match a CommonMark fenced code block opening line (0-3 leading spaces
 * followed by 3+ backticks or 3+ tildes). Per CommonMark, backtick fence
 * info strings cannot contain backtick characters.
 *
 * @param {string} line
 * @returns {{ char: string, length: number } | null}
 */
export function matchOpeningFence(line) {
  const source = typeof line === 'string' && line.endsWith('\r') ? line.slice(0, -1) : line;
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(source);
  if (!match) return null;
  const fence = match[2];
  const info = match[3];
  if (fence[0] === '`' && info.includes('`')) return null;
  return { char: fence[0], length: fence.length };
}

/**
 * Return true if `line` closes `fence` per CommonMark (0-3 leading spaces,
 * same fence character, at least as many characters as the opening fence,
 * followed only by optional spaces/tabs).
 *
 * @param {string} line
 * @param {{ char: string, length: number }} fence
 * @returns {boolean}
 */
export function isClosingFence(line, fence) {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
  if (!match) return false;
  const candidate = match[1];
  return candidate[0] === fence.char && candidate.length >= fence.length;
}
