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
  return Array.isArray(argv) && argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v');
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

/** Run a CLI entry point with sole `--version`/`-v` handling and exit-code assignment. */
export async function runVersionedCli(mainFn, options = {}) {
  const argv = options.argv ?? process.argv.slice(2);
  const stdout = options.stdout ?? process.stdout;
  const setExitCode =
    options.setExitCode ??
    ((code) => {
      process.exitCode = code;
    });
  const readVersion = options.readVersion ?? readPackageVersion;

  let code;
  if (isSoleVersionFlag(argv)) {
    writeVersion(stdout, readVersion());
    code = 0;
  } else {
    code = await mainFn(argv);
  }
  setExitCode(code);
  return code;
}
