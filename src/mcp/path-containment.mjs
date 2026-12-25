/**
 * Shared root-containment guard for caller-supplied MCP file paths
 * (`store_path` and `feed_dedup.file_path`).
 *
 * Reuses the traversal and canonical-root containment contract from
 * `src/templates/external-loader.mjs` using only built-in `node:fs` and
 * `node:path` APIs. Validation failures carry generic, path-free reasons so
 * host filesystem paths and configured secrets are never leaked.
 */

import fs from 'node:fs';
import path from 'node:path';

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const PATH_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Typed validation error thrown when a caller-supplied MCP path violates
 * runtime root containment.
 */
export class McpPathContainmentError extends Error {
  constructor(field, why) {
    super(why);
    this.name = 'McpPathContainmentError';
    this.code = 'INVALID_TOOL_ARGUMENTS';
    this.field = field;
    this.why = why;
  }
}

export function rejectTraversal(rawPath) {
  const segments = rawPath.split(/[\\/]+/);
  return !segments.some((segment) => segment === '..');
}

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

/**
 * Canonicalize the trusted runtime root without creating any directories.
 * If the root itself does not exist yet, canonicalizes its deepest existing
 * ancestor and re-appends the non-existent suffix. Rejects if the root itself
 * exists as a symbolic link or non-directory.
 */
function canonicalizeAllowedRoot(resolvedRoot) {
  let current = resolvedRoot;
  const missingSegments = [];
  while (true) {
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        const parent = path.dirname(current);
        if (parent === current) {
          return { ok: false, why: 'must resolve within the allowed runtime directory' };
        }
        missingSegments.unshift(path.basename(current));
        current = parent;
        continue;
      }
      return { ok: false, why: 'must resolve within the allowed runtime directory' };
    }
    if (missingSegments.length === 0) {
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return { ok: false, why: 'must resolve within the allowed runtime directory' };
      }
    } else if (!stat.isDirectory()) {
      return { ok: false, why: 'must resolve within the allowed runtime directory' };
    }
    let realExisting;
    try {
      realExisting = fs.realpathSync(current);
    } catch {
      return { ok: false, why: 'must resolve within the allowed runtime directory' };
    }
    return {
      ok: true,
      canonicalRoot: missingSegments.length === 0 ? realExisting : path.join(realExisting, ...missingSegments),
    };
  }
}

/**
 * Validate and resolve a caller-supplied file path against an explicit
 * runtime root. Performs zero filesystem writes.
 *
 * @param {unknown} rawPath
 * @param {{ allowedRoot?: string, baseCwd?: string, maxLength?: number }} [options]
 * @returns {{ ok: true, path: string } | { ok: false, why: string }}
 */
export function resolveContainedRuntimePath(
  rawPath,
  { allowedRoot = undefined, baseCwd = process.cwd(), maxLength = 1024 } = {},
) {
  if (
    typeof rawPath !== 'string' ||
    rawPath.trim() === '' ||
    rawPath.length > maxLength ||
    PATH_CONTROL_RE.test(rawPath)
  ) {
    return {
      ok: false,
      why: `must be a non-empty string of at most ${maxLength} characters without control characters`,
    };
  }
  if (!rejectTraversal(rawPath)) {
    return {
      ok: false,
      why: 'must not contain path traversal segments',
    };
  }
  if (/[\\/]$/.test(rawPath)) {
    return {
      ok: false,
      why: 'must reference a regular file path',
    };
  }
  if (typeof allowedRoot !== 'string' || allowedRoot.trim() === '') {
    return {
      ok: false,
      why: 'must resolve within the allowed runtime directory',
    };
  }

  const resolvedRoot = path.resolve(allowedRoot);
  const rootCanonical = canonicalizeAllowedRoot(resolvedRoot);
  if (!rootCanonical.ok) return { ok: false, why: rootCanonical.why };
  const { canonicalRoot } = rootCanonical;

  let candidate;
  try {
    if (path.isAbsolute(rawPath)) {
      candidate = path.resolve(rawPath);
    } else {
      const resolvedBaseCwd = path.resolve(baseCwd);
      const cwdCandidate = path.resolve(resolvedBaseCwd, rawPath);
      if (resolvedBaseCwd !== resolvedRoot && containedRelative(resolvedRoot, cwdCandidate) !== null) {
        candidate = cwdCandidate;
      } else {
        candidate = path.resolve(resolvedRoot, rawPath);
      }
    }
  } catch {
    return {
      ok: false,
      why: 'must resolve within the allowed runtime directory',
    };
  }

  let rel = containedRelative(resolvedRoot, candidate);
  if (rel === null) {
    rel = containedRelative(canonicalRoot, candidate);
  }
  if (rel === null) {
    return {
      ok: false,
      why: 'must resolve within the allowed runtime directory',
    };
  }

  const leaf = path.basename(candidate);
  if (leaf.length === 0 || leaf === '.' || leaf === '..') {
    return {
      ok: false,
      why: 'must reference a regular file path',
    };
  }

  const segments = rel.split(path.sep).filter(Boolean);
  if (segments.length === 0) {
    return {
      ok: false,
      why: 'must resolve within the allowed runtime directory',
    };
  }

  let current = canonicalRoot;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment === '.' || segment === '..') {
      return {
        ok: false,
        why: 'must not contain path traversal segments',
      };
    }
    current = path.join(current, segment);
    const isLeaf = i === segments.length - 1;
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      const code = error?.code;
      if (code === 'ENOENT') {
        break;
      }
      if (code === 'ELOOP') {
        return {
          ok: false,
          why: 'must not traverse or reference symbolic links',
        };
      }
      if (code === 'ENOTDIR') {
        return {
          ok: false,
          why: 'must reference a regular file path',
        };
      }
      return {
        ok: false,
        why: 'must resolve within the allowed runtime directory',
      };
    }
    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        why: 'must not traverse or reference symbolic links',
      };
    }
    if (!isLeaf) {
      if (!stat.isDirectory()) {
        return {
          ok: false,
          why: 'must reference a regular file path',
        };
      }
    } else if (!stat.isFile()) {
      return {
        ok: false,
        why: 'must reference a regular file path',
      };
    }
    let realCurrent;
    try {
      realCurrent = fs.realpathSync(current);
    } catch {
      return {
        ok: false,
        why: 'must not traverse or reference symbolic links',
      };
    }
    if (containedRelative(canonicalRoot, realCurrent) === null) {
      return {
        ok: false,
        why: 'must resolve within the allowed runtime directory',
      };
    }
  }

  const canonicalTarget = path.join(canonicalRoot, ...segments);
  if (containedRelative(canonicalRoot, canonicalTarget) === null) {
    return {
      ok: false,
      why: 'must resolve within the allowed runtime directory',
    };
  }

  // Also reject a symlinked companion CAS state directory (`<file>.d`).
  try {
    const stateDirStat = fs.lstatSync(`${canonicalTarget}.d`);
    if (stateDirStat.isSymbolicLink()) {
      return {
        ok: false,
        why: 'must not traverse or reference symbolic links',
      };
    }
  } catch (error) {
    if (error?.code === 'ELOOP') {
      return {
        ok: false,
        why: 'must not traverse or reference symbolic links',
      };
    }
    // ENOENT and non-symlink access errors are handled by the store itself.
  }

  return { ok: true, path: canonicalTarget };
}
