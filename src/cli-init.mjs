/**
 * `agent-lark-ui init`: safe interactive/flag env-file creation.
 *
 * Creates `0600` env files with atomic same-directory temp+rename writes,
 * never overwrites an existing target without `--force`, and never echoes
 * secret values.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';

import { scrubConfiguredSecrets } from './security/redact.mjs';

const USAGE = [
  'Usage: agent-lark-ui init [--env-file <path>]',
  '                         [--app-id <id>] [--app-secret <secret>]',
  '                         [--chat-id <oc_...>] [--webhook-url <url>]',
  '                         [--force] [--dry-run] [--json] [--help|-h]',
  '',
  'Create an agent-lark-ui env file with 0600 permissions.',
  '',
  'Options:',
  '  --env-file <path>     Target env file (default: $XDG_CONFIG_HOME/agent-lark-ui/.env)',
  '  --app-id <id>         Lark app id (LARK_APP_ID)',
  '  --app-secret <secret> Lark app secret (LARK_APP_SECRET); never echoed',
  '  --chat-id <oc_...>    Optional default chat id (FEISHU_CHAT_ID)',
  '  --webhook-url <url>   Optional webhook URL (AGENT_WEBHOOK_URL)',
  '  --force               Overwrite an existing target atomically',
  '  --dry-run             Validate and preview without writing',
  '  --json                Print one compact JSON object',
  '  --help, -h            Print this help and exit',
  '',
].join('\n');

const ID_PATTERN = /^[A-Za-z0-9._-]{1,256}$/;
const CHAT_ID_PATTERN = /^oc_[A-Za-z0-9_-]{3,}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const WHITESPACE_CONTROL_PATTERN = /[\s\u0000-\u001f\u007f]/;

const VALUE_FLAGS = new Map([
  ['--env-file', 'envFile'],
  ['--app-id', 'appId'],
  ['--app-secret', 'appSecret'],
  ['--chat-id', 'chatId'],
  ['--webhook-url', 'webhookUrl'],
]);

function parseInitArgs(argv) {
  const options = {
    envFile: undefined,
    appId: undefined,
    appSecret: undefined,
    chatId: undefined,
    webhookUrl: undefined,
    force: false,
    dryRun: false,
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--force') {
      options.force = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }

    let flag = null;
    let value;
    if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      flag = arg.slice(0, eq);
      value = arg.slice(eq + 1);
      if (!VALUE_FLAGS.has(flag)) return { error: `unknown option: ${flag}` };
      if (value === '') return { error: `${flag} requires a value` };
    } else if (VALUE_FLAGS.has(arg)) {
      flag = arg;
      value = argv[index + 1];
      if (value === undefined || value === '' || value.startsWith('--')) {
        return { error: `${flag} requires a value` };
      }
      index += 1;
    } else if (arg.startsWith('-')) {
      return { error: `unknown option: ${arg}` };
    } else {
      return { error: `unexpected argument: ${arg}` };
    }

    const key = VALUE_FLAGS.get(flag);
    if (options[key] !== undefined) {
      return { error: `duplicate ${flag}` };
    }
    options[key] = value;
  }
  return { options };
}

function defaultTarget({ env, cwd, homeDir }) {
  const xdg = String(env.XDG_CONFIG_HOME ?? '').trim();
  const base = xdg !== '' ? xdg : path.join(homeDir, '.config');
  return path.resolve(cwd, path.join(base, 'agent-lark-ui', '.env'));
}

function isInteractive(io) {
  if (io.isTTY !== undefined) return Boolean(io.isTTY);
  if (typeof io.prompt === 'function') return true;
  return Boolean((io.stdin ?? process.stdin).isTTY);
}

function defaultPrompt({ label, secret }, io) {
  const input = io.stdin ?? process.stdin;
  const output = io.stdout ?? process.stdout;
  return new Promise((resolve, reject) => {
    const rl = createInterface({
      input,
      output,
      terminal: Boolean(output.isTTY),
    });
    if (secret) {
      output.write(`${label}: `);
      // Suppress echoed characters for hidden secret input.
      /** @type {any} */ (rl)._writeToOutput = function writeToOutput() {};
    }
    rl.on('error', (error) => {
      rl.close();
      reject(error);
    });
    rl.question(secret ? '' : `${label}: `, (answer) => {
      rl.close();
      if (secret) output.write('\n');
      resolve(answer);
    });
  });
}

function validateAppId(raw) {
  if (CONTROL_PATTERN.test(raw)) {
    return 'must not contain control characters';
  }
  const value = raw.trim();
  if (!ID_PATTERN.test(value)) {
    return 'must be 1-256 characters matching [A-Za-z0-9._-]';
  }
  return null;
}

function validateAppSecret(raw) {
  if (CONTROL_PATTERN.test(raw)) {
    return 'must not contain control characters';
  }
  const value = raw.trim();
  if (!ID_PATTERN.test(value)) {
    return 'must be 1-256 characters matching [A-Za-z0-9._-]';
  }
  return null;
}

function validateChatId(raw) {
  if (CONTROL_PATTERN.test(raw)) {
    return 'must not contain control characters';
  }
  const value = raw.trim();
  if (!CHAT_ID_PATTERN.test(value)) {
    return 'must be a Feishu chat id starting with oc_ (letters, digits, underscore or hyphen)';
  }
  return null;
}

function validateWebhookUrl(raw) {
  if (WHITESPACE_CONTROL_PATTERN.test(raw)) {
    return 'must not contain whitespace or control characters';
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return 'must be an absolute http:// or https:// URL';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return 'must use http:// or https://';
  }
  if (parsed.hostname === '') {
    return 'must be an absolute http:// or https:// URL';
  }
  return null;
}

function buildContent({ appId, appSecret, chatId, webhookUrl }) {
  const lines = [
    '# agent-lark-ui environment (generated by agent-lark-ui init)',
    `LARK_APP_ID=${appId}`,
    `LARK_APP_SECRET=${appSecret}`,
  ];
  const keys = ['LARK_APP_ID', 'LARK_APP_SECRET'];
  if (chatId !== undefined) {
    lines.push(`FEISHU_CHAT_ID=${chatId}`);
    keys.push('FEISHU_CHAT_ID');
  }
  if (webhookUrl !== undefined) {
    lines.push(`AGENT_WEBHOOK_URL=${webhookUrl}`);
    keys.push('AGENT_WEBHOOK_URL');
  }
  return { content: `${lines.join('\n')}\n`, keys };
}

function writeAtomic(target, content) {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      fs.chmodSync(tmp, 0o600);
    }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, target);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // temp file may not exist
    }
    throw error;
  }
}

function oneLine(text) {
  return (
    String(text)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .trim()
      .slice(0, 300)
  );
}

/**
 * Run the init command.
 *
 * @param {string[]} [argv]
 * @param {object} [io] injectable streams/env/cwd/homeDir/isTTY/prompt
 * @returns {Promise<number>} exit code
 */
export async function runInit(argv = [], io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;

  const parsed = parseInitArgs(argv);
  if (parsed.error) {
    stderr.write(`agent-lark-ui init: ${parsed.error}\nRun with --help for usage.\n`);
    return 2;
  }
  const options = parsed.options;
  if (options.help) {
    stdout.write(USAGE);
    return 0;
  }

  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const homeDir = io.homeDir ?? (String(env.HOME ?? '').trim() || os.homedir());
  const existsSync = io.existsSync ?? fs.existsSync;

  const target =
    options.envFile !== undefined ? path.resolve(cwd, options.envFile) : defaultTarget({ env, cwd, homeDir });
  const targetExists = Boolean(existsSync(target));

  const emitUsageError = (message, keyNames = []) => {
    stderr.write(`agent-lark-ui init: ${message}\n`);
    if (options.json) {
      const payload = { ok: false, code: 'USAGE_ERROR', message };
      if (keyNames.length > 0) payload.keys = keyNames;
      stdout.write(`${JSON.stringify(payload)}\n`);
    }
    return 2;
  };

  // Step 1: existing target without --force refuses before anything else.
  if (targetExists && !options.force) {
    if (options.json) {
      stdout.write(`${JSON.stringify({ ok: false, code: 'ENV_FILE_EXISTS', env_file: target })}\n`);
    } else {
      stderr.write(`agent-lark-ui init: env file already exists: ${target} (use --force to overwrite)\n`);
    }
    return 1;
  }

  // Step 2: gather values (flags or interactive prompts).
  const interactive = isInteractive(io);
  const ask = async ({ key, label, secret }) => {
    const prompter = io.prompt ?? defaultPrompt;
    const answer = await prompter({ key, label, secret }, io);
    return typeof answer === 'string' ? answer : '';
  };

  const raw = {
    appId: options.appId,
    appSecret: options.appSecret,
    chatId: options.chatId,
    webhookUrl: options.webhookUrl,
  };

  const missing = [];
  if (raw.appId === undefined) {
    if (interactive) {
      raw.appId = await ask({ key: 'LARK_APP_ID', label: 'Lark app id', secret: false });
    }
    if (raw.appId === undefined || raw.appId === '') missing.push('--app-id');
  }
  if (raw.appSecret === undefined) {
    if (interactive) {
      raw.appSecret = await ask({
        key: 'LARK_APP_SECRET',
        label: 'Lark app secret',
        secret: true,
      });
    }
    if (raw.appSecret === undefined || raw.appSecret === '') {
      missing.push('--app-secret');
    }
  }
  if (missing.length > 0) {
    return emitUsageError(
      `missing required value(s): ${missing.join(', ')} (pass flags or run in an interactive terminal)`,
      missing,
    );
  }

  // Step 3: validate every supplied value before any write.
  const appIdError = validateAppId(raw.appId);
  if (appIdError) {
    return emitUsageError(`invalid --app-id (LARK_APP_ID): ${appIdError}`, ['LARK_APP_ID']);
  }
  const appSecretError = validateAppSecret(raw.appSecret);
  if (appSecretError) {
    return emitUsageError(`invalid --app-secret (LARK_APP_SECRET): ${appSecretError}`, ['LARK_APP_SECRET']);
  }
  if (raw.chatId !== undefined) {
    const chatError = validateChatId(raw.chatId);
    if (chatError) {
      return emitUsageError(`invalid --chat-id (FEISHU_CHAT_ID): ${chatError}`, ['FEISHU_CHAT_ID']);
    }
  }
  if (raw.webhookUrl !== undefined) {
    const webhookError = validateWebhookUrl(raw.webhookUrl);
    if (webhookError) {
      return emitUsageError(`invalid --webhook-url (AGENT_WEBHOOK_URL): ${webhookError}`, ['AGENT_WEBHOOK_URL']);
    }
  }

  const appId = raw.appId.trim();
  const appSecret = raw.appSecret.trim();
  const chatId = raw.chatId !== undefined ? raw.chatId.trim() : undefined;
  const webhookUrl = raw.webhookUrl;

  // Step 4/5: build content and handle dry-run.
  const { content, keys } = buildContent({ appId, appSecret, chatId, webhookUrl });
  const overwritten = targetExists;

  if (options.dryRun) {
    if (options.json) {
      stdout.write(
        `${JSON.stringify({
          ok: true,
          dry_run: true,
          env_file: target,
          created: false,
          overwritten,
          keys,
        })}\n`,
      );
    } else {
      stdout.write(`Dry run: would ${overwritten ? 'overwrite' : 'create'} ${target} (mode 0600).\n`);
      for (const key of keys) stdout.write(`  ${key}=(provided)\n`);
    }
    return 0;
  }

  // Step 6: atomic write.
  try {
    writeAtomic(target, content);
  } catch (error) {
    const message = oneLine(scrubConfiguredSecrets(error?.message ?? String(error), [appSecret]));
    stderr.write(`agent-lark-ui init: failed to write env file ${target}: ${message}\n`);
    if (options.json) {
      stdout.write(`${JSON.stringify({ ok: false, code: 'IO_ERROR', message })}\n`);
    }
    return 1;
  }

  // Step 7: output (never values).
  if (options.json) {
    stdout.write(
      `${JSON.stringify({
        ok: true,
        env_file: target,
        created: !overwritten,
        overwritten,
        keys,
      })}\n`,
    );
  } else {
    stdout.write(`${overwritten ? 'Overwrote' : 'Created'} ${target} (mode 0600).\n`);
  }
  return 0;
}
