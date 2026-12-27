/**
 * Environment and `.env` file resolution for `AGENT_LARK_DEFAULT_TITLE`.
 *
 * Isolated in the delivery layer so pure Card 2.0 rendering modules under
 * `src/reply/` never touch `node:fs` or `src/config.mjs`.
 */

import fs from 'node:fs';
import { parseEnvFile, resolveEnvFilePath } from '../config.mjs';

/**
 * Resolve the configured fallback default title with the exact same
 * single-authoritative-file semantics `loadConfig` uses: `resolveEnvFilePath`
 * selects ONE env file (`--env-file` > `AGENT_ENV_FILE` > `FEISHU_ENV_FILE` >
 * `FEISHU_BRIDGE_ENV_FILE` > `<cwd>/.env` > `<package-root>/.env`),
 * that file is read ONCE, and an omitted key falls straight through to the
 * built-in default — there is NEVER a fallthrough to lower-priority files.
 * Process environment values win over the selected file (empty process values
 * are ignored so they cannot mask the file). A missing explicit
 * `--env-file` or missing default `.env` behaves consistently without
 * throwing here (`loadConfig` reports those).
 *
 * @param {Record<string, string|undefined>} env
 * @param {{envFile?: string, packageRoot?: string}} [options]
 * @returns {string|undefined}
 */
export function resolveEnvDefaultTitle(env, { envFile = undefined, packageRoot = undefined } = {}) {
  const fromEnv = env?.AGENT_LARK_DEFAULT_TITLE;
  if (fromEnv !== undefined && String(fromEnv).trim() !== '') {
    return String(fromEnv);
  }
  let fileVars;
  try {
    const resolved = resolveEnvFilePath({
      explicitPath: envFile,
      env,
      packageRoot,
    });
    if (resolved === null) return undefined;
    fileVars = parseEnvFile(fs.readFileSync(resolved, 'utf8'));
  } catch {
    // A missing/unreadable file is reported by loadConfig; the
    // fallback-title lookup proceeds with the built-in default.
    return undefined;
  }
  const fromFile = fileVars.AGENT_LARK_DEFAULT_TITLE;
  if (fromFile !== undefined && String(fromFile).trim() !== '') {
    return String(fromFile);
  }
  return undefined;
}
