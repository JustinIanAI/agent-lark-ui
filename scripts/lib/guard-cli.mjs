/**
 * Shared zero-dependency CLI harness for repository guard scripts.
 * Imports only Node built-in modules (`node:fs` and `node:path`).
 */

import fs from 'node:fs';
import path from 'node:path';

export class UsageError extends Error {}

export function isEntrypoint(scriptPath, entry = process.argv[1]) {
  if (!entry) return false;
  try {
    return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(scriptPath);
  } catch {
    return path.resolve(entry) === scriptPath;
  }
}

export function parseGuardArgs(argv, { defaultRoot = undefined, booleanFlags = {}, valueFlags = {} } = {}) {
  const options = { root: defaultRoot, json: false, help: false };
  for (const spec of Object.values(booleanFlags)) {
    options[spec.key] = spec.defaultValue ?? false;
  }
  for (const spec of Object.values(valueFlags)) {
    options[spec.key] = spec.defaultValue;
  }

  const valueFlagEntries = Object.entries(valueFlags);

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--root') {
      const next = argv[index + 1];
      if (!next || next.startsWith('--')) {
        throw new UsageError('--root requires a directory argument');
      }
      options.root = next;
      index += 1;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (!value) {
        throw new UsageError('--root requires a directory argument');
      }
      options.root = value;
    } else if (Object.hasOwn(booleanFlags, arg)) {
      const spec = booleanFlags[arg];
      options[spec.key] = spec.value ?? true;
    } else if (Object.hasOwn(valueFlags, arg)) {
      const spec = valueFlags[arg];
      const next = argv[index + 1];
      if (!next || next.startsWith('--')) {
        throw new UsageError(spec.missingMessage ?? `${arg} requires a value`);
      }
      options[spec.key] = next;
      index += 1;
    } else {
      let matchedPrefix = false;
      for (const [flag, spec] of valueFlagEntries) {
        const prefix = `${flag}=`;
        if (arg.startsWith(prefix)) {
          const value = arg.slice(prefix.length);
          if (!value) {
            throw new UsageError(spec.missingMessage ?? `${flag} requires a value`);
          }
          options[spec.key] = value;
          matchedPrefix = true;
          break;
        }
      }
      if (!matchedPrefix) {
        throw new UsageError(`unknown argument: ${arg}`);
      }
    }
  }

  return options;
}

/**
 * @param {Record<string, any>} options
 */
export function executeGuardCli({
  name,
  defaultRoot,
  usage,
  run,
  formatHuman,
  booleanFlags = {},
  valueFlags = {},
  argv = process.argv.slice(2),
  stdout = process.stdout,
  stderr = process.stderr,
  setExitCode = (code) => {
    process.exitCode = code;
  },
}) {
  try {
    const options = parseGuardArgs(argv, { defaultRoot, booleanFlags, valueFlags });
    if (options.help) {
      stdout.write(usage);
      setExitCode(0);
      return 0;
    }
    const result = run(options);
    if (options.json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      stdout.write(formatHuman(result));
    }
    const code = result.ok ? 0 : 1;
    setExitCode(code);
    return code;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`${name}: ${message}\n`);
    setExitCode(2);
    return 2;
  }
}

export function runGuardCli({ scriptPath, entryPath = process.argv[1], ...config }) {
  if (!isEntrypoint(scriptPath, entryPath)) return false;
  executeGuardCli(config);
  return true;
}
