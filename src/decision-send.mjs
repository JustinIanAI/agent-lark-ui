#!/usr/bin/env node
/**
 * Send one `agent_hitl_v1` DecisionRequest as a Feishu/Lark Card 2.0 message.
 *
 *   node bin/agent-lark-send.mjs --chat-id oc_xxx --request decision.json
 *   node bin/agent-lark-send.mjs --request decision.json --dry-run --json
 *
 * The delivered request is persisted into HitlRequestStore so the
 * `card.action.trigger` callback can match it by request_id. Pass `--store`
 * to keep previews out of production state.
 */

import fs from 'node:fs';
import path from 'node:path';

import { BLOCKS_SCHEMA } from './blocks.mjs';
import { PACKAGE_ROOT, loadConfig } from './config.mjs';
import {
  renderCancelledDecisionCard,
  renderDecisionCard,
  renderInvalidatedDecisionCard,
} from './hitl-card.mjs';
import { assertValidDecisionRequest } from './hitl-protocol.mjs';
import { HitlRequestStore } from './hitl-store.mjs';
import { createLogger } from './logger.mjs';
import { createFeishuClient, loadSdk } from './sdk.mjs';
import { getTemplate, listTemplates } from './templates/index.mjs';

export const DEFAULT_STORE_PATH = path.join(
  PACKAGE_ROOT,
  '.runtime',
  'hitl-requests.json',
);

export const DECISION_SEND_USAGE = `Usage: agent-lark-send.mjs --request <path|-> [options]

Required:
  --request <path|->       DecisionRequest JSON file, or "-" for stdin
                           (not required with --schema, --blocks-schema,
                            --invalidate or --cancel)

Send target:
  --chat-id <oc_...>       Feishu chat to send the card to (required unless --dry-run)

Lifecycle options:
  --invalidate <request_id> Lock a pending decision as invalidated and patch its card
  --cancel <request_id>     Lock a pending decision as cancelled and patch its card
  --reason <text>           Optional reason recorded with --invalidate / --cancel

Template options:
  --template <name>        Compile input JSON with a registered template (e.g. pr-review)
  --schema                 With --template: print the template's self-describing
                           JSON Schema + minimal example JSON and exit 0
  --blocks-schema          Print the safe semantic blocks catalog JSON Schema
                           and exit 0

Options:
  --store <path>           HitlRequestStore file (default .runtime/hitl-requests.json)
  --env-file <path>        Override the agent-lark-ui .env file
  --dry-run                Print the Card 2.0 JSON without calling Feishu
  --json                   Machine-readable result
  -h, --help               Show this help

Examples:
  node bin/agent-lark-send.mjs --chat-id oc_xxx --request /tmp/decision.json --json
  node bin/agent-lark-send.mjs --request /tmp/decision.json --dry-run --json
  node bin/agent-lark-send.mjs --template pr-review --schema
  node bin/agent-lark-send.mjs --blocks-schema
  node bin/agent-lark-send.mjs --template pr-review --request examples/pr-review-request.json --dry-run --json
  node bin/agent-lark-send.mjs --invalidate req_old --reason "superseded" --store .runtime/hitl-requests.json --json
  node bin/agent-lark-send.mjs --cancel req_old --dry-run --json`;

const VALUE_FLAGS = new Set([
  '--request',
  '--chat-id',
  '--store',
  '--env-file',
  '--template',
  '--invalidate',
  '--cancel',
  '--reason',
]);
const BOOLEAN_FLAGS = new Set([
  '--dry-run',
  '--json',
  '--help',
  '-h',
  '--schema',
  '--blocks-schema',
]);
const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{3,}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

export function parseDecisionSendArgs(argv = []) {
  const options = {
    request: undefined,
    chatId: undefined,
    store: DEFAULT_STORE_PATH,
    envFile: undefined,
    template: undefined,
    dryRun: false,
    json: false,
    help: false,
    schema: false,
    blocksSchema: false,
    invalidate: undefined,
    cancel: undefined,
    reason: undefined,
  };
  const args = [...argv];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (typeof token !== 'string' || token === '') {
      throw new UsageError('Unexpected empty argument.');
    }
    if (BOOLEAN_FLAGS.has(token)) {
      if (token === '--dry-run') options.dryRun = true;
      else if (token === '--json') options.json = true;
      else if (token === '--schema') options.schema = true;
      else if (token === '--blocks-schema') options.blocksSchema = true;
      else options.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new UsageError(`Unexpected argument: ${token}`);
    }
    const equals = token.indexOf('=');
    const flag = equals === -1 ? token : token.slice(0, equals);
    let value = equals === -1 ? undefined : token.slice(equals + 1);
    if (BOOLEAN_FLAGS.has(flag)) {
      throw new UsageError(`Option ${flag} does not take a value.`);
    }
    if (!VALUE_FLAGS.has(flag)) {
      throw new UsageError(`Unknown option: ${flag}`);
    }
    if (value === undefined) {
      index += 1;
      value = args[index];
      if (value === undefined || value.startsWith('--')) {
        throw new UsageError(`Missing value for ${flag}.`);
      }
    }
    if (value === '') throw new UsageError(`Empty value for ${flag}.`);

    switch (flag) {
      case '--request':
        options.request = value;
        break;
      case '--chat-id':
        options.chatId = value;
        break;
      case '--store':
        options.store = value;
        break;
      case '--env-file':
        options.envFile = value;
        break;
      case '--template':
        options.template = value;
        break;
      case '--invalidate':
        options.invalidate = value;
        break;
      case '--cancel':
        options.cancel = value;
        break;
      case '--reason':
        options.reason = value;
        break;
      default:
        throw new UsageError(`Unknown option: ${flag}`);
    }
  }

  if (options.help) return options;
  if (options.blocksSchema) return options;
  if (options.schema) {
    if (!options.template) {
      throw new UsageError('--schema requires --template <name>.');
    }
    return options;
  }
  if (options.invalidate !== undefined && options.cancel !== undefined) {
    throw new UsageError('--invalidate and --cancel are mutually exclusive.');
  }
  const lifecycleId = options.invalidate ?? options.cancel;
  if (lifecycleId !== undefined) {
    if (
      options.request !== undefined ||
      options.template !== undefined ||
      options.chatId !== undefined
    ) {
      throw new UsageError(
        '--invalidate/--cancel cannot be combined with --request, --template or --chat-id.',
      );
    }
    if (!REQUEST_ID_RE.test(lifecycleId)) {
      throw new UsageError(
        'request_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric.',
      );
    }
    if (options.reason !== undefined) {
      if (
        options.reason.trim() === '' ||
        options.reason.length > 500 ||
        CONTROL_CHAR_RE.test(options.reason)
      ) {
        throw new UsageError(
          '--reason must be a non-blank string of at most 500 characters without control characters.',
        );
      }
    }
    return options;
  }
  if (options.reason !== undefined) {
    throw new UsageError('--reason requires --invalidate or --cancel.');
  }
  if (!options.request) throw new UsageError('--request <path|-> is required.');
  if (!options.dryRun) {
    if (!options.chatId) throw new UsageError('--chat-id <oc_...> is required to send.');
    if (!CHAT_ID_RE.test(options.chatId)) {
      throw new UsageError('--chat-id must start with "oc_".');
    }
  }
  return options;
}

async function readRequestFile(file, stdin) {
  if (file === '-') {
    if (typeof stdin?.setEncoding === 'function') stdin.setEncoding('utf8');
    if (!stdin || typeof stdin[Symbol.asyncIterator] !== 'function') {
      throw new Error('stdin is not available for --request -.');
    }
    const chunks = [];
    for await (const chunk of stdin) chunks.push(String(chunk));
    return chunks.join('');
  }
  return fs.readFileSync(path.resolve(file), 'utf8');
}

async function readJsonRequest(options, io) {
  let raw;
  try {
    raw = await readRequestFile(options.request, io.stdin ?? process.stdin);
  } catch (error) {
    throw new UsageError(
      error?.code === 'ENOENT'
        ? `Request file not found: ${options.request}`
        : `Cannot read request: ${error?.message ?? error}`,
    );
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new UsageError(`Request file is not valid JSON: ${error?.message ?? error}`);
  }
}

function normalizeOrThrow(parsed) {
  try {
    return assertValidDecisionRequest(parsed);
  } catch (error) {
    const detail = Array.isArray(error?.errors)
      ? error.errors.map((entry) => `${entry.code}@${entry.path}`).join(', ')
      : error?.message ?? String(error);
    throw new UsageError(`Invalid DecisionRequest: ${detail}`);
  }
}

function scrubSecrets(message, secrets) {
  let text = String(message);
  const list = Array.isArray(secrets) ? secrets : [secrets];
  const variants = new Set();
  for (const secret of list) {
    if (typeof secret !== 'string' || secret.length === 0) continue;
    variants.add(secret);
    try {
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) variants.add(encoded);
    } catch {
      // Ignore malformed lone surrogates; the raw secret is still scrubbed.
    }
  }
  for (const secret of [...variants].sort(
    (left, right) => right.length - left.length,
  )) {
    text = text.split(secret).join('[REDACTED]');
  }
  return text;
}

async function patchDecisionCard(client, messageId, card) {
  if (
    !client ||
    !messageId ||
    typeof client.im?.message?.patch !== 'function'
  ) {
    return { ok: false, error: 'Feishu message.patch is unavailable.' };
  }
  try {
    const response = await client.im.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    });
    if (!response || (typeof response.code === 'number' && response.code !== 0)) {
      return {
        ok: false,
        error: `Feishu API rejected the card patch: code=${response?.code ?? 'unknown'} msg=${response?.msg ?? 'unknown'}`,
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

function lifecycleCode(reason) {
  switch (reason) {
    case 'not_found':
      return 'NOT_FOUND';
    case 'already_resolved':
      return 'ALREADY_RESOLVED';
    case 'processing':
      return 'PROCESSING';
    case 'resolved':
      return 'ALREADY_RESOLVED';
    default:
      return String(reason ?? 'FAILED').toUpperCase();
  }
}

/**
 * Invalidate or cancel one stored decision and best-effort patch its Feishu
 * card in place. Never overwrites a resolved decision.
 *
 * @param {object} params
 */
export async function updateDecisionLifecycle({
  client = null,
  storePath,
  requestId,
  action,
  reason,
  dryRun = false,
  now = () => new Date().toISOString(),
}) {
  if (action !== 'invalidate' && action !== 'cancel') {
    throw new UsageError('action must be "invalidate" or "cancel".');
  }
  if (reason !== undefined) {
    if (
      typeof reason !== 'string' ||
      reason.trim() === '' ||
      reason.length > 500 ||
      CONTROL_CHAR_RE.test(reason)
    ) {
      throw new UsageError(
        'reason must be a non-blank string of at most 500 characters without C0/C1 control characters.',
      );
    }
  }
  const store = new HitlRequestStore({ filePath: storePath, now });
  const current = store.get(requestId);
  if (!current) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      action,
      request_id: requestId,
      message: `Decision request not found: ${requestId}`,
    };
  }
  const targetStatus = action === 'cancel' ? 'cancelled' : 'invalidated';
  const renderLocked = (record, info = {}) =>
    action === 'cancel'
      ? renderCancelledDecisionCard(record.request, info)
      : renderInvalidatedDecisionCard(record.request, info);

  if (dryRun) {
    if (current.status === 'resolved') {
      return {
        ok: false,
        code: 'ALREADY_RESOLVED',
        action,
        request_id: requestId,
        status: current.status,
        message: 'Resolved decisions cannot be invalidated or cancelled.',
      };
    }
    if (current.status === targetStatus) {
      return {
        ok: true,
        dry_run: true,
        already: true,
        action,
        request_id: requestId,
        status: targetStatus,
        message_id: current.message_id ?? null,
        card: renderLocked(current, {
          reason:
            action === 'cancel'
              ? current.cancelled_reason ?? reason
              : current.invalidated_reason ?? reason,
          superseded_by: current.superseded_by ?? null,
          at:
            action === 'cancel'
              ? current.cancelled_at ?? now()
              : current.invalidated_at ?? now(),
        }),
      };
    }
    if (
      current.status === 'processing' &&
      !store.isProcessingStale(current, now())
    ) {
      return {
        ok: false,
        code: 'PROCESSING',
        action,
        request_id: requestId,
        status: current.status,
        message: 'Decision is actively processing; retry after the lease expires.',
      };
    }
    if (current.status !== 'pending' && current.status !== 'processing') {
      return {
        ok: false,
        code: lifecycleCode(current.status),
        action,
        request_id: requestId,
        status: current.status,
        message: `Decision is already ${current.status}.`,
      };
    }
    const at = now();
    return {
      ok: true,
      dry_run: true,
      action,
      request_id: requestId,
      status: targetStatus,
      message_id: current.message_id ?? null,
      card: renderLocked(current, { reason, at }),
    };
  }

  const at = now();
  const updated =
    action === 'cancel'
      ? store.cancel(requestId, { reason, now: at })
      : store.invalidate(requestId, { reason, now: at });
  if (!updated.ok) {
    return {
      ok: false,
      code: lifecycleCode(updated.reason),
      action,
      request_id: requestId,
      status: updated.record?.status ?? null,
      message: `Unable to ${action} ${requestId}: ${updated.reason}`,
    };
  }
  const record = updated.record;
  const card = renderLocked(record, {
    reason:
      action === 'cancel' ? record.cancelled_reason : record.invalidated_reason,
    superseded_by: record.superseded_by ?? null,
    at: action === 'cancel' ? record.cancelled_at : record.invalidated_at,
  });
  let patched = false;
  let patchError = null;
  if (client && record.message_id) {
    const result = await patchDecisionCard(client, record.message_id, card);
    patched = result.ok;
    if (!result.ok) patchError = result.error;
  }
  const outcome = {
    ok: true,
    action,
    request_id: requestId,
    status: record.status,
    message_id: record.message_id ?? null,
    patched,
  };
  if (patchError !== null) outcome.patch_error = patchError;
  return outcome;
}

/**
 * @param {object} params
 * @param {object} params.client Feishu SDK client
 * @param {object} params.request normalized DecisionRequest
 * @param {string} params.chatId
 * @param {string} params.storePath
 * @param {() => string} [params.now]
 */
export async function sendDecisionRequest({
  client,
  request,
  chatId,
  storePath,
  card: prebuiltCard = null,
  now = () => new Date().toISOString(),
  secrets = [],
}) {
  const card = prebuiltCard ?? renderDecisionCard(request);
  const response = await client.im.message.create({
    params: { receive_id_type: 'chat_id' },
    data: {
      receive_id: chatId,
      msg_type: 'interactive',
      content: JSON.stringify(card),
    },
  });
  if (!response || (typeof response.code === 'number' && response.code !== 0)) {
    return {
      ok: false,
      error: {
        code: 'FEISHU_API_ERROR',
        message: `Feishu API rejected the card: code=${response?.code ?? 'unknown'} msg=${response?.msg ?? 'unknown'}`,
      },
    };
  }
  const messageId = response?.data?.message_id;
  if (typeof messageId !== 'string' || messageId === '') {
    return {
      ok: false,
      error: {
        code: 'NO_MESSAGE_ID',
        message: 'Feishu accepted the request but returned no message_id.',
      },
    };
  }
  let registered;
  try {
    const store = new HitlRequestStore({ filePath: storePath, now });
    registered = store.registerAndSupersede(
      request,
      {
        message_id: messageId,
        chat_id: chatId,
        created_at: now(),
      },
      {
        now: now(),
        reason: '对象版本已更新',
      },
    );
  } catch (error) {
    const detail =
      error?.message ??
      (typeof error === 'string' ? error : 'Failed to persist decision request');
    const message = scrubSecrets(detail, secrets);
    return {
      ok: false,
      request_id: request.request_id,
      message_id: messageId,
      chat_id: chatId,
      persisted: false,
      error: {
        code: 'STORE_PERSIST_FAILED',
        message,
      },
    };
  }
  const hasSubject = Boolean(request.subject_id && request.subject_revision);
  const supersededRequestIds = [];
  const supersededPatchErrors = [];
  if (hasSubject) {
    for (const entry of registered.superseded ?? []) {
      supersededRequestIds.push(entry.request_id);
      if (!entry.message_id) continue;
      const supersededCard = renderInvalidatedDecisionCard(entry.request, {
        reason: entry.record.invalidated_reason,
        superseded_by: entry.record.superseded_by,
        at: entry.record.invalidated_at,
      });
      const patchOutcome = await patchDecisionCard(
        client,
        entry.message_id,
        supersededCard,
      );
      if (!patchOutcome.ok) {
        supersededPatchErrors.push({
          request_id: entry.request_id,
          message_id: entry.message_id,
          error: scrubSecrets(patchOutcome.error ?? 'patch failed', secrets),
        });
      }
    }
  }
  const result = {
    ok: true,
    request_id: request.request_id,
    message_id: messageId,
    card_schema: '2.0',
  };
  if (hasSubject) {
    result.superseded_request_ids = supersededRequestIds;
    result.superseded_patch_errors = supersededPatchErrors;
  }
  return result;
}

/**
 * CLI entry point. Returns the process exit code.
 *
 * @param {string[]} argv
 * @param {object} [io] injectable streams/sdk/client/clock for tests
 */
function unknownTemplateResult(template) {
  return {
    ok: false,
    code: 'UNKNOWN_TEMPLATE',
    template,
    available_templates: listTemplates(),
  };
}

function compileThrowResult(template, error) {
  const firstLine = (value, fallback) => {
    const text =
      typeof value === 'string' && value.trim() !== '' ? value : fallback;
    return text.split('\n')[0];
  };
  const entries =
    Array.isArray(error?.errors) && error.errors.length > 0
      ? error.errors.map((entry) => ({
          field: typeof entry?.path === 'string' ? entry.path : '$',
          code:
            typeof entry?.code === 'string' && entry.code.length > 0
              ? entry.code
              : 'COMPILE_ERROR',
          why: firstLine(entry?.message, 'template compilation failed'),
          hint: 'Fix template input or template output to satisfy the safe semantic blocks contract.',
        }))
      : [
          {
            field: '$',
            code: 'TEMPLATE_COMPILE_ERROR',
            why: firstLine(error?.message, 'template compilation failed'),
            hint: 'Fix template input or template output to satisfy the safe semantic blocks contract.',
          },
        ];
  return {
    ok: false,
    code: 'TEMPLATE_COMPILE_ERROR',
    template,
    missing: [],
    errors: entries,
  };
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const stderrWrite = (line) => stderr.write(`${line}\n`);

  let options;
  try {
    options = parseDecisionSendArgs(argv);
  } catch (error) {
    stderrWrite(`agent-lark-send: ${error.message}`);
    if (error instanceof UsageError) stderrWrite('Run with --help for usage.');
    return 2;
  }
  if (options.help) {
    stdout.write(`${DECISION_SEND_USAGE}\n`);
    return 0;
  }

  if (options.invalidate !== undefined || options.cancel !== undefined) {
    const action = options.cancel !== undefined ? 'cancel' : 'invalidate';
    const requestId =
      action === 'cancel' ? options.cancel : options.invalidate;
    const storePath = path.resolve(options.store);
    const now = io.now ?? (() => new Date().toISOString());
    if (options.dryRun) {
      let preview;
      try {
        preview = await updateDecisionLifecycle({
          client: null,
          storePath,
          requestId,
          action,
          reason: options.reason,
          dryRun: true,
          now,
        });
      } catch (error) {
        stderrWrite(`agent-lark-send: ${error?.message ?? error}`);
        return 2;
      }
      if (options.json) stdout.write(`${JSON.stringify(preview)}\n`);
      else if (preview.ok) {
        stdout.write(
          `agent-lark-send: [dry-run] ${action} ${requestId} -> ${preview.status}\n`,
        );
        stdout.write(`${JSON.stringify(preview.card, null, 2)}\n`);
      } else {
        if (options.json) stdout.write(`${JSON.stringify(preview)}\n`);
        stderrWrite(`agent-lark-send: ${preview.message ?? preview.code}`);
      }
      return preview.ok ? 0 : 1;
    }

    let client = io.client ?? null;
    const secrets = [];
    if (typeof io.env?.FEISHU_APP_SECRET === 'string') {
      secrets.push(io.env.FEISHU_APP_SECRET);
    }
    if (typeof io.env?.LARK_APP_SECRET === 'string') {
      secrets.push(io.env.LARK_APP_SECRET);
    }
    let initError = null;
    if (!client) {
      try {
        const config = loadConfig({
          env: io.env ?? process.env,
          envFile: options.envFile,
          requireWebhook: false,
        });
        if (config.appSecret) secrets.push(config.appSecret);
        const sdk = io.sdk ?? (await loadSdk());
        client = createFeishuClient(sdk, config);
      } catch (error) {
        initError = scrubSecrets(error?.message ?? error, secrets);
      }
    }
    let result;
    try {
      result = await updateDecisionLifecycle({
        client,
        storePath,
        requestId,
        action,
        reason: options.reason,
        dryRun: false,
        now,
      });
    } catch (error) {
      stderrWrite(`agent-lark-send: ${scrubSecrets(error?.message ?? error, secrets)}`);
      return 1;
    }
    if (initError !== null && result.ok) {
      result.patched = false;
      if (!result.patch_error) {
        result.patch_error = `Feishu client unavailable: ${initError}`;
      }
    }
    if (typeof result.patch_error === 'string') {
      result.patch_error = scrubSecrets(result.patch_error, secrets);
    }
    if (!result.ok) {
      stderrWrite(
        `agent-lark-send: ${scrubSecrets(result.message ?? `${action} failed: ${result.code}`, secrets)}`,
      );
      if (options.json) stdout.write(`${JSON.stringify(result)}\n`);
      return 1;
    }
    if (options.json) stdout.write(`${JSON.stringify(result)}\n`);
    else {
      stdout.write(
        `Decision ${result.request_id} ${result.status} (message_id: ${result.message_id ?? 'none'}, patched: ${result.patched})\n`,
      );
    }
    return 0;
  }

  if (options.blocksSchema) {
    stdout.write(`${JSON.stringify(BLOCKS_SCHEMA, null, 2)}\n`);
    return 0;
  }

  if (options.schema) {
    const template = getTemplate(options.template);
    if (!template) {
      stdout.write(`${JSON.stringify(unknownTemplateResult(options.template))}\n`);
      return 2;
    }
    if (typeof template.getSchema !== 'function') {
      stderrWrite(
        `agent-lark-send: template "${options.template}" does not provide getSchema().`,
      );
      return 2;
    }
    try {
      stdout.write(`${JSON.stringify(template.getSchema(), null, 2)}\n`);
      return 0;
    } catch (error) {
      const failure = compileThrowResult(options.template, error);
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        `agent-lark-send: template "${options.template}" schema generation failed (${failure.code}).`,
      );
      return 2;
    }
  }

  let selectedTemplate = null;
  if (options.template !== undefined) {
    selectedTemplate = getTemplate(options.template);
    if (!selectedTemplate) {
      stdout.write(`${JSON.stringify(unknownTemplateResult(options.template))}\n`);
      return 2;
    }
  }

  let parsed;
  try {
    parsed = await readJsonRequest(options, io);
  } catch (error) {
    stderrWrite(`agent-lark-send: ${error.message}`);
    return 2;
  }

  let request;
  let compiled = null;
  if (options.template !== undefined) {
    const template = selectedTemplate;
    try {
      compiled = template.compile(parsed);
    } catch (error) {
      const failure = compileThrowResult(options.template, error);
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
      );
      return 2;
    }
    if (!compiled || typeof compiled !== 'object' || Array.isArray(compiled)) {
      const failure = {
        ok: false,
        code: 'TEMPLATE_COMPILE_ERROR',
        template: options.template,
        missing: [],
        errors: [
          {
            field: '$',
            code: 'INVALID_TEMPLATE_RESULT',
            why: 'template compile() must return a result object',
            hint: 'Return { ok: true, request, card, blocks } or a structured { ok: false, code, template, missing } object.',
          },
        ],
      };
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
      );
      return 2;
    }
    if (compiled.ok === false) {
      stdout.write(`${JSON.stringify(compiled)}\n`);
      stderrWrite(
        `agent-lark-send: template "${options.template}" validation failed (${compiled?.code ?? 'INVALID_TEMPLATE_INPUT'}).`,
      );
      return 2;
    }
    if (compiled.ok !== true) {
      const failure = {
        ok: false,
        code: 'TEMPLATE_COMPILE_ERROR',
        template: options.template,
        missing: [],
        errors: [
          {
            field: '$',
            code: 'INVALID_TEMPLATE_RESULT',
            why: 'template compile() result must include ok: true or ok: false',
            hint: 'Return { ok: true, request, card, blocks } or a structured { ok: false, code, template, missing } object.',
          },
        ],
      };
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
      );
      return 2;
    }
    if (!compiled.request || !compiled.card) {
      const failure = {
        ok: false,
        code: 'TEMPLATE_COMPILE_ERROR',
        template: options.template,
        missing: [],
        errors: [
          {
            field: '$',
            code: 'INVALID_TEMPLATE_RESULT',
            why: 'template did not return a request and card',
            hint: 'Successful template compiles must include request and card objects.',
          },
        ],
      };
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
      );
      return 2;
    }
    request = compiled.request;
  } else {
    try {
      request = normalizeOrThrow(parsed);
    } catch (error) {
      stderrWrite(`agent-lark-send: ${error.message}`);
      return 2;
    }
  }

  const card = compiled?.card ?? renderDecisionCard(request);
  if (options.dryRun) {
    const result = {
      ok: true,
      dry_run: true,
      request_id: request.request_id,
      card_schema: '2.0',
    };
    if (compiled) {
      result.template = options.template;
      result.blocks = compiled.blocks;
    }
    result.card = card;
    if (options.json) stdout.write(`${JSON.stringify(result)}\n`);
    else {
      stdout.write(
        `agent-lark-send: [dry-run] ${request.request_id} -> ${request.kind} Card 2.0\n`,
      );
      stdout.write(`${JSON.stringify(card, null, 2)}\n`);
    }
    return 0;
  }

  let config;
  try {
    config = loadConfig({
      env: io.env ?? process.env,
      envFile: options.envFile,
      requireWebhook: false,
    });
  } catch (error) {
    stderrWrite(`agent-lark-send: ${error.message}`);
    return 2;
  }

  const logger = createLogger({
    level: config.logLevel,
    secrets: [config.appSecret],
    sink: {
      debug: stderrWrite,
      info: stderrWrite,
      warn: stderrWrite,
      error: stderrWrite,
    },
  });

  try {
    const now = io.now ?? (() => new Date().toISOString());
    const sdk = io.sdk ?? (await loadSdk());
    const client = io.client ?? createFeishuClient(sdk, config);
    const result = await sendDecisionRequest({
      client,
      request,
      chatId: options.chatId,
      storePath: path.resolve(options.store),
      card: compiled?.card ?? null,
      now,
      secrets: [config.appSecret],
    });

    if (!result.ok) {
      stderrWrite(
        `agent-lark-send: ${scrubSecrets(result.error?.message ?? 'send failed', [config.appSecret])}`,
      );
      if (options.json && result.persisted === false) {
        stdout.write(`${JSON.stringify(result)}\n`);
      }
      return 1;
    }

    logger.info('Sent agent_hitl_v1 decision card', {
      request_id: result.request_id,
      message_id: result.message_id,
      chat_id: options.chatId,
      store: path.resolve(options.store),
    });
    if (options.json) stdout.write(`${JSON.stringify(result)}\n`);
    else {
      stdout.write(
        `Sent decision card ${result.request_id} to ${options.chatId} (message_id: ${result.message_id}, card_schema: 2.0)\n`,
      );
    }
    return 0;
  } catch (error) {
    stderrWrite(
      `agent-lark-send: ${scrubSecrets(error?.message ?? error, [config.appSecret])}`,
    );
    return 1;
  }
}
