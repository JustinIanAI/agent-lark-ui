/**
 * Shared bin-level metadata helpers (version reporting).
 *
 * The package version is always read from `package.json` at invocation time so
 * release bumps never require editing literal constants.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PACKAGE_ROOT } from './config.mjs';

/**
 * Read `package.json#version` from disk.
 *
 * @param {object} [options]
 * @param {string} [options.packageRoot] defaults to this package's root
 * @returns {string}
 */
export function readPackageVersion({ packageRoot = PACKAGE_ROOT } = {}) {
  const root = packageRoot ?? PACKAGE_ROOT;
  const packagePath = path.resolve(root, 'package.json');
  const parsed = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
  if (typeof parsed?.version !== 'string' || parsed.version === '') {
    throw new Error(`package.json at ${packagePath} has no version string.`);
  }
  return parsed.version;
}

/**
 * True only when the version flag is the sole argument.
 *
 * @param {string[]} argv
 * @returns {boolean}
 */
export function isSoleVersionFlag(argv) {
  return (
    Array.isArray(argv) &&
    argv.length === 1 &&
    (argv[0] === '--version' || argv[0] === '-v')
  );
}

/**
 * Write the version string plus a trailing newline.
 *
 * @param {{ write: (chunk: string) => unknown }} stdout
 * @param {string} version
 */
export function writeVersion(stdout, version) {
  stdout.write(`${version}\n`);
}
