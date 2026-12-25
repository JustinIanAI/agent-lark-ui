/**
 * Package-internal shared path containment primitives.
 *
 * Not part of the public API surface (do not re-export from `src/index.mjs`
 * or `package.json`). Stateless leaf module importing only `node:path`.
 */

import path from 'node:path';

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
export const PATH_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Returns true if `value` is a string containing C0, DEL, or C1 control
 * characters.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function hasPathControl(value) {
  return typeof value === 'string' && PATH_CONTROL_RE.test(value);
}

/**
 * Returns true if `rawPath` contains no `..` path traversal segments across
 * both POSIX and Windows separators.
 *
 * @param {string} rawPath
 * @returns {boolean}
 */
export function rejectTraversal(rawPath) {
  const segments = rawPath.split(/[\\/]+/);
  return !segments.some((segment) => segment === '..');
}

/**
 * Returns the strict relative path from `root` to `candidate` when `candidate`
 * is strictly contained inside `root` (non-empty, non-escaping, non-absolute),
 * or `null` otherwise.
 *
 * @param {string} root
 * @param {string} candidate
 * @returns {string | null}
 */
export function containedRelative(root, candidate) {
  let rel;
  try {
    rel = path.relative(root, candidate);
  } catch {
    return null;
  }
  if (
    typeof rel !== 'string' ||
    rel.length === 0 ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return null;
  }
  return rel;
}
