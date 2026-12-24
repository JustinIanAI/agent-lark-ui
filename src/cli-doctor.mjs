/**
 * `agent-lark-ui doctor`: presence-only, read-only diagnostics.
 *
 * Never echoes credential values, secrets, chat ids or webhook URLs/tokens.
 * Never writes files or creates directories.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  ConfigError,
  isValidChatId,
  loadConfig,
  resolveConfigValues,
  resolveHitlStorePath,
} from './config.mjs';
import { readPackageVersion } from './cli-meta.mjs';
import { createFeishuClient, loadSdk } from './sdk.mjs';
import { scrubConfiguredSecrets } from './security/redact.mjs';

const USAGE = [
  'Usage: agent-lark-ui doctor [--env-file <path>] [--json] [--live] [--help|-h]',
  '',
  'Diagnose configuration, permissions and credentials without printing values.',
  '',
  'Options:',
  '  --env-file <path>   Explicit env file to load (must exist)',
  '  --json              Print one compact JSON object',
  '  --live              Run a read-only tenant access token probe',
  '  --help, -h          Print this help and exit',
  '',
].join('\n');

function usageError(stderr, message) {
  stderr.write(`agent-lark-ui doctor: ${message}\nRun with --help for usage.\n`);
  return 2;
}

function parseDoctorArgs(argv) {
  const options = { envFile: undefined, json: false, live: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--live') {
      options.live = true;
    } else if (arg === '--env-file') {
      if (options.envFile !== undefined) {
        return { error: 'duplicate --env-file' };
      }
      const value = argv[index + 1];
      if (value === undefined || value === '' || value.startsWith('--')) {
        return { error: '--env-file requires a value' };
      }
      options.envFile = value;
      index += 1;
    } else if (arg.startsWith('--env-file=')) {
      if (options.envFile !== undefined) {
        return { error: 'duplicate --env-file' };
      }
      const value = arg.slice('--env-file='.length);
      if (value === '') return { error: '--env-file requires a value' };
      options.envFile = value;
    } else if (arg.startsWith('-')) {
      return { error: `unknown option: ${arg}` };
    } else {
      return { error: `unexpected argument: ${arg}` };
    }
  }
  return { options };
}

function firstNonEmpty(values, keys) {
  for (const key of keys) {
    const value = String(values[key] ?? '').trim();
    if (value !== '') return { key, value };
  }
  return { key: null, value: '' };
}

function isValidWebhookUrl(raw) {
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.hostname !== ''
    );
  } catch {
    return false;
  }
}

function webhookExtraSecrets(raw) {
  const extras = [];
  if (!raw) return extras;
  try {
    const parsed = new URL(raw);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const tail = segments.at(-1);
    if (tail && tail.length >= 6) extras.push(tail);
    if (parsed.search) extras.push(parsed.search.slice(1));
  } catch {
    // Invalid URL: the raw string is still scrubbed.
  }
  return extras;
}

function nearestExistingAncestor(target, existsSync) {
  let current = path.resolve(target);
  for (;;) {
    if (existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

function sanitizeText(text, secrets) {
  const scrubbed = scrubConfiguredSecrets(String(text), secrets);
  // Collapse control characters and keep single-line details bounded.
  const oneLine = scrubbed.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return oneLine.length > 300 ? `${oneLine.slice(0, 297)}...` : oneLine;
}

function withTimeout(promise, ms) {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`token probe timed out after ${ms}ms`));
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function safeErrorDetail(error) {
  const code = error?.code !== undefined ? String(error.code) : '';
  const message = error?.message ? String(error.message) : String(error);
  const parts = [];
  if (code !== '') parts.push(`code=${code}`);
  parts.push(message);
  // Keep only the first line; never include stack traces.
  return parts.join(' ').split(/\r?\n/)[0];
}

/**
 * Run the doctor command.
 *
 * @param {string[]} [argv]
 * @param {object} [io] injectable streams, env, cwd, homeDir, nodeVersion,
 *   packageRoot, fs helpers, sdk/client and probe timeout
 * @returns {Promise<number>} exit code (0 ok, 1 any fail, 2 usage/config)
 */
export async function runDoctor(argv = [], io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;

  const parsed = parseDoctorArgs(argv);
  if (parsed.error) return usageError(stderr, parsed.error);
  const { envFile: explicitEnvFile, json: asJson, live, help } = parsed.options;
  if (help) {
    stdout.write(USAGE);
    return 0;
  }

  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const packageRoot = io.packageRoot;
  const existsSync = io.existsSync ?? fs.existsSync;
  const readFileSync = io.readFileSync ?? fs.readFileSync;
  const accessSync = io.accessSync ?? fs.accessSync;
  const nodeVersion = io.nodeVersion ?? process.version;

  let envFile;
  let values;
  let storePath;
  try {
    const resolved = resolveConfigValues({
      env,
      envFile: explicitEnvFile,
      packageRoot,
      cwd,
      existsSync,
      readFileSync,
    });
    envFile = resolved.env_file;
    values = resolved.values;
    storePath = resolveHitlStorePath({
      env,
      envFile: explicitEnvFile,
      packageRoot,
      cwd,
      existsSync,
      readFileSync,
    });
  } catch (error) {
    if (error instanceof ConfigError) {
      stderr.write(`agent-lark-ui doctor: ${error.message}\n`);
      return 2;
    }
    throw error;
  }

  const checks = [];
  const addCheck = (name, status, detail, hint) => {
    const entry = { name, status, detail };
    if (typeof hint === 'string' && hint !== '') entry.hint = hint;
    checks.push(entry);
  };

  // 1. node_version
  const versionMatch = /^v?(\d+)/.exec(String(nodeVersion));
  const nodeMajor = versionMatch ? Number(versionMatch[1]) : NaN;
  if (Number.isFinite(nodeMajor) && nodeMajor >= 22) {
    addCheck('node_version', 'ok', String(nodeVersion));
  } else {
    addCheck(
      'node_version',
      'fail',
      String(nodeVersion),
      'Upgrade to Node.js 22 or newer.',
    );
  }

  // 2. package_version
  const version = readPackageVersion(
    packageRoot !== undefined ? { packageRoot } : undefined,
  );
  addCheck('package_version', 'ok', version);

  // 3. env_file
  if (envFile) {
    addCheck('env_file', 'ok', envFile);
  } else {
    addCheck(
      'env_file',
      'warn',
      'no env file found; using process environment only',
      'Run agent-lark-ui init or pass --env-file <path>.',
    );
  }

  // 4. app_id
  const appId = firstNonEmpty(values, ['LARK_APP_ID', 'FEISHU_APP_ID']);
  if (appId.value !== '') {
    addCheck('app_id', 'ok', `${appId.key} present`);
  } else {
    addCheck(
      'app_id',
      'fail',
      'missing',
      'Set LARK_APP_ID or FEISHU_APP_ID, or run agent-lark-ui init.',
    );
  }

  // 5. app_secret
  const appSecret = firstNonEmpty(values, ['LARK_APP_SECRET', 'FEISHU_APP_SECRET']);
  if (appSecret.value !== '') {
    addCheck('app_secret', 'ok', 'present');
  } else {
    addCheck(
      'app_secret',
      'fail',
      'missing',
      'Set LARK_APP_SECRET or FEISHU_APP_SECRET, or run agent-lark-ui init.',
    );
  }

  // 6. chat_id_default
  const chatDefault = firstNonEmpty(values, ['FEISHU_CHAT_ID', 'LARK_CHAT_ID']);
  if (chatDefault.value === '') {
    addCheck(
      'chat_id_default',
      'warn',
      'not configured',
      'Set FEISHU_CHAT_ID or LARK_CHAT_ID, or pass --chat-id explicitly.',
    );
  } else if (isValidChatId(chatDefault.value)) {
    addCheck('chat_id_default', 'ok', `${chatDefault.key} configured (valid chat id)`);
  } else {
    addCheck(
      'chat_id_default',
      'fail',
      `${chatDefault.key} is not a valid chat id (expected oc_...)`,
      `Set ${chatDefault.key} to a Feishu chat id starting with oc_.`,
    );
  }

  // 7. hitl_store
  const storeConfig = firstNonEmpty(values, ['AGENT_HITL_STORE', 'FEISHU_HITL_STORE']);
  if (storeConfig.value !== '') {
    addCheck('hitl_store', 'ok', `${storeConfig.key} set; resolved to ${storePath}`);
  } else {
    addCheck(
      'hitl_store',
      'warn',
      `default ${storePath}`,
      'Set AGENT_HITL_STORE to share one request store across bridge, CLI and MCP.',
    );
  }

  // 8. store_writable
  const storeParent = path.dirname(storePath);
  const ancestor = nearestExistingAncestor(storeParent, existsSync);
  let writable = false;
  try {
    accessSync(ancestor, fs.constants.W_OK);
    writable = true;
  } catch {
    writable = false;
  }
  if (writable) {
    addCheck(
      'store_writable',
      'ok',
      ancestor === storeParent
        ? `writable: ${storeParent}`
        : `nearest existing ancestor writable: ${ancestor}`,
    );
  } else {
    addCheck(
      'store_writable',
      'fail',
      `not writable: ${ancestor}`,
      'Adjust permissions on the store directory or set AGENT_HITL_STORE to a writable path.',
    );
  }

  // 9. webhook_url
  const rawWebhook = String(values.AGENT_WEBHOOK_URL ?? '').trim();
  if (rawWebhook === '') {
    addCheck(
      'webhook_url',
      'warn',
      'not configured',
      'Required by agent-lark-bridge; outbound CLIs do not need it.',
    );
  } else if (isValidWebhookUrl(rawWebhook)) {
    addCheck('webhook_url', 'ok', 'configured (valid URL)');
  } else {
    addCheck(
      'webhook_url',
      'fail',
      'set but invalid (expected absolute http:// or https:// URL)',
      'Set AGENT_WEBHOOK_URL to a valid absolute http(s) URL.',
    );
  }

  // Collect secrets to scrub from every emitted string.
  const secrets = [
    appId.value,
    appSecret.value,
    chatDefault.value,
    rawWebhook,
    ...webhookExtraSecrets(rawWebhook),
  ];

  // 10. token_probe (only with --live)
  if (live) {
    if (appId.value === '' || appSecret.value === '') {
      addCheck(
        'token_probe',
        'skip',
        'missing app credentials',
        'Set LARK_APP_ID and LARK_APP_SECRET (or FEISHU_* variants) to run the live probe.',
      );
    } else {
      let config;
      try {
        const loader = io.loadConfig ?? loadConfig;
        config = loader({
          env,
          envFile,
          requireWebhook: false,
          packageRoot,
          cwd,
          existsSync,
          readFileSync,
        });
      } catch (error) {
        const message =
          error instanceof ConfigError
            ? error.message
            : safeErrorDetail(error);
        addCheck(
          'token_probe',
          'skip',
          `configuration incomplete: ${sanitizeText(message, secrets)}`,
          'Fix the configuration checks above, then re-run with --live.',
        );
        config = null;
      }
      if (config) {
        try {
          let client = io.client;
          if (!client) {
            const sdk =
              io.sdk ??
              (await (io.loadSdk ?? loadSdk)());
            client = (io.createFeishuClient ?? createFeishuClient)(sdk, config);
          }
          const timeoutMs =
            io.timeoutMs !== undefined ? io.timeoutMs : 15_000;
          const response = await withTimeout(
            Promise.resolve(
              client.auth.tenantAccessToken.internal.create({
                data: { app_id: config.appId, app_secret: config.appSecret },
              }),
            ),
            timeoutMs,
          );
          const token =
            typeof response?.data?.tenant_access_token === 'string'
              ? response.data.tenant_access_token
              : '';
          if (token !== '') secrets.push(token);
          const code = response?.code;
          if (typeof code === 'number' && code !== 0) {
            const msg =
              typeof response?.msg === 'string' && response.msg !== ''
                ? response.msg
                : 'unknown error';
            addCheck(
              'token_probe',
              'fail',
              sanitizeText(`code=${code} msg=${msg}`, secrets),
              'Check LARK_APP_ID/LARK_APP_SECRET and app permissions.',
            );
          } else if (token !== '') {
            const expire = Number(response?.data?.expire);
            const detail = Number.isFinite(expire)
              ? `tenant access token issued; expire=${expire}`
              : 'tenant access token issued';
            addCheck('token_probe', 'ok', sanitizeText(detail, secrets));
          } else {
            addCheck(
              'token_probe',
              'fail',
              'token API returned no tenant access token',
              'Check LARK_APP_ID/LARK_APP_SECRET and app permissions.',
            );
          }
        } catch (error) {
          addCheck(
            'token_probe',
            'fail',
            sanitizeText(safeErrorDetail(error), secrets),
            'Check LARK_APP_ID/LARK_APP_SECRET, app permissions and network access.',
          );
        }
      }
    }
  }

  // Final sanitization pass over every emitted string.
  const safeChecks = checks.map((check) => {
    const copy = {
      name: check.name,
      status: check.status,
      detail: sanitizeText(check.detail, secrets),
    };
    if (check.hint !== undefined) copy.hint = sanitizeText(check.hint, secrets);
    return copy;
  });
  const safeEnvFile = envFile ? sanitizeText(envFile, secrets) : null;
  const safeStorePath = sanitizeText(storePath, secrets);
  const ok = !safeChecks.some((check) => check.status === 'fail');

  if (asJson) {
    const payload = {
      ok,
      version: sanitizeText(version, secrets),
      env_file: safeEnvFile,
      store_path: safeStorePath,
      checks: safeChecks,
    };
    stdout.write(`${JSON.stringify(payload)}\n`);
  } else {
    stdout.write(`agent-lark-ui doctor (version ${sanitizeText(version, secrets)})\n`);
    stdout.write(`env_file: ${safeEnvFile ?? '(none)'}\n`);
    stdout.write(`store_path: ${safeStorePath}\n`);
    for (const check of safeChecks) {
      stdout.write(`${check.status} ${check.name}: ${check.detail}\n`);
      if (check.hint !== undefined) stdout.write(`  hint: ${check.hint}\n`);
    }
  }
  return ok ? 0 : 1;
}
