/**
 * Zero-dependency package root & cached `package.json#version` reader.
 *
 * Breaks the `adapters/webhook -> cli-meta -> config -> adapters/webhook`
 * cycle and eliminates synchronous disk reads on every `forwardWebhook()` call.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const VERSION_CACHE = new Map();

/**
 * Read `package.json#version` from disk with per-root in-memory caching.
 *
 * @param {object} [options]
 * @param {string} [options.packageRoot] defaults to this package's root
 * @returns {string}
 */
export function readPackageVersion({ packageRoot = PACKAGE_ROOT } = {}) {
  const root = packageRoot ?? PACKAGE_ROOT;
  const packagePath = path.resolve(root, 'package.json');
  const stat = fs.statSync(packagePath);
  const cached = VERSION_CACHE.get(packagePath);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.ino === stat.ino
  ) {
    return cached.version;
  }
  const parsed = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
  if (typeof parsed?.version !== 'string' || parsed.version === '') {
    throw new Error(`package.json at ${packagePath} has no version string.`);
  }
  VERSION_CACHE.set(packagePath, {
    version: parsed.version,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    ino: stat.ino,
  });
  return parsed.version;
}
