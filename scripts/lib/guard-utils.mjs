/**
 * Shared zero-dependency helper utilities for repository guard scripts.
 * Imports only Node built-in modules (`node:fs` and `node:path`).
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * Filter out lines inside Markdown backtick (```) or tilde (~~~) code fences,
 * returning each retained line paired with its original 0-based line index.
 *
 * @param {string[]} lines
 * @returns {Array<{ index: number, line: string }>}
 */
export function filterLinesOutsideCodeFences(lines) {
  const result = [];
  let fence = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      if (
        fenceMatch &&
        fenceMatch[1][0] === fence[0] &&
        fenceMatch[1].length >= fence.length &&
        line.trim() === fenceMatch[1].trim()
      ) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      continue;
    }
    result.push({ index, line });
  }
  return result;
}

/**
 * Recursively list non-directory entries under `dir` in sorted order using
 * `fs.lstatSync` (without following symlinked directories).
 *
 * @param {string} dir
 * @param {{ base?: string, prefix?: string, posix?: boolean }} [options]
 * @returns {string[]}
 */
export function listFilesRecursive(dir, { base = dir, prefix = '', posix = false } = {}) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const st = fs.lstatSync(full);
    if (st.isDirectory()) {
      out.push(...listFilesRecursive(full, { base, prefix, posix }));
    } else {
      let rel = path.relative(base, full);
      if (posix) {
        rel = rel.split(path.sep).join('/');
        if (prefix) rel = `${prefix}/${rel}`;
      } else if (prefix) {
        rel = path.join(prefix, rel);
      }
      out.push(rel);
    }
  }
  return out;
}
