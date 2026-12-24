/**
 * Shared bin-level metadata helpers (version reporting).
 *
 * The package version is always read from `package.json` at invocation time so
 * release bumps never require editing literal constants.
 */

import { readPackageVersion } from './pkg-meta.mjs';

export { readPackageVersion };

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
