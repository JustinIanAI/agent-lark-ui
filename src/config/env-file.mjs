/**
 * Zero-dependency `.env` discovery, parsing, and raw env/file lookup helpers
 * for `src/config/*`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Package root (`agent-lark-ui`). */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * Parse a dotenv-style file.
 *
 * Supports comments, blank lines, `export KEY=value`, single/double quotes,
 * inline comments for unquoted values, and CRLF line endings.
 *
 * @param {string} contents
 * @returns {Record<string, string>}
 */
export function parseEnvFile(contents) {
  /** @type {Record<string, string>} */
  const result = {};
  const lines = String(contents ?? '').split(/\r?\n/);

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice('export '.length).trim();

    const eq = line.indexOf('=');
    if (eq <= 0) continue;

    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = line.slice(eq + 1).trim();
    const quoted =
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")));

    if (quoted) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      }
    } else {
      // A comment starts at a `#` preceded by whitespace.
      const comment = value.search(/\s#/);
      if (comment !== -1) value = value.slice(0, comment).trim();
    }

    result[key] = value;
  }

  return result;
}

/**
 * Read a key's value straight from the env file text without trimming, so
 * strict validators can reject whitespace-padded values (e.g. " 2 ").
 * Inline comments and matching quotes follow parseEnvFile semantics.
 *
 * @param {string} contents
 * @param {string} targetKey
 * @returns {string | undefined}
 */
export function readRawEnvFileValue(contents, targetKey) {
  let found;
  for (const rawLine of String(contents ?? '').split(/\r?\n/)) {
    let line = rawLine.replace(/^\s+/, '');
    if (!line || line.trim() === '' || line.startsWith('#')) continue;
    if (line.startsWith('export ')) {
      line = line.slice('export '.length).replace(/^\s+/, '');
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    if (line.slice(0, eq).trim() !== targetKey) continue;
    let value = line.slice(eq + 1);
    const startTrimmed = value.replace(/^\s+/, '');
    const endTrimmed = startTrimmed.replace(/\s+$/, '');
    const quoted =
      endTrimmed.length >= 2 &&
      ((endTrimmed.startsWith('"') && endTrimmed.endsWith('"')) ||
        (endTrimmed.startsWith("'") && endTrimmed.endsWith("'")));
    if (quoted) {
      value = endTrimmed.slice(1, -1);
    } else {
      const comment = value.search(/\s#/);
      if (comment !== -1) value = value.slice(0, comment);
    }
    found = value;
  }
  return found;
}

/**
 * Resolve which env file to load.
 *
 * Unified priority:
 *   1. Explicit `--env-file` / `envFile` argument (must exist)
 *   2. `AGENT_ENV_FILE`
 *   3. `FEISHU_ENV_FILE`
 *   4. legacy `FEISHU_BRIDGE_ENV_FILE`
 *   5. `<cwd>/.env`
 *   6. legacy `<package>/.env`
 *
 * Empty/whitespace env-var candidates and candidates that do not exist on
 * disk are skipped; only an explicit path must exist.
 *
 * @returns {string|null} absolute path, or null when no optional file exists
 */
export function resolveEnvFilePath({
  explicitPath = undefined,
  env = process.env,
  packageRoot = PACKAGE_ROOT,
  cwd = process.cwd(),
  existsSync = fs.existsSync,
} = {}) {
  if (explicitPath !== undefined && explicitPath !== null && explicitPath !== '') {
    const resolved = path.resolve(String(explicitPath));
    if (!existsSync(resolved)) {
      throw new ConfigError(`Env file not found: ${resolved}`);
    }
    return resolved;
  }

  const candidates = [
    env.AGENT_ENV_FILE,
    env.FEISHU_ENV_FILE,
    env.FEISHU_BRIDGE_ENV_FILE,
    path.join(cwd ?? process.cwd(), '.env'),
    path.join(packageRoot, '.env'),
  ].filter((candidate) => typeof candidate === 'string' && candidate.trim() !== '');

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (existsSync(resolved)) return resolved;
  }

  return null;
}

/**
 * Resolve env-file variables without requiring credentials.
 *
 * The env file is resolved through the unified order; file values are then
 * overlaid with non-empty process environment values (process env wins).
 * Never writes anything and never requires credentials.
 *
 * @param {object} [options]
 * @returns {{ env_file: string|null, values: Record<string, string> }}
 */
export function resolveConfigValues({
  env = process.env,
  envFile = undefined,
  packageRoot = PACKAGE_ROOT,
  cwd = process.cwd(),
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const resolvedEnvFile = resolveEnvFilePath({
    explicitPath: envFile,
    env,
    packageRoot,
    cwd,
    existsSync,
  });
  let fileVars = {};
  if (resolvedEnvFile) {
    const contents = readFileSync(resolvedEnvFile, 'utf8');
    fileVars = parseEnvFile(contents ?? '');
  }
  const values = { ...fileVars };
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      values[key] = String(value);
    }
  }
  return { env_file: resolvedEnvFile, values };
}

/**
 * Create `raw(key)` and `getAny(keys)` lookup helpers layered over `env` and
 * parsed `.env` file variables (`env` wins over file vars).
 *
 * @param {Record<string, string | undefined>} env
 * @param {Record<string, string>} fileVars
 */
export function createConfigLookup(env, fileVars) {
  const raw = (key) => {
    const fromEnv = env[key];
    if (fromEnv !== undefined && String(fromEnv).trim() !== '') {
      return String(fromEnv);
    }
    return fileVars[key] ?? '';
  };

  const getAny = (keys) => {
    for (const key of keys) {
      const value = raw(key);
      if (String(value).trim() !== '') return String(value);
    }
    return '';
  };

  return { raw, getAny };
}
