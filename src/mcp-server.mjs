/**
 * Lightweight zero-dependency local stdio MCP server for `agent-lark-ui`.
 *
 * Transport: newline-delimited JSON-RPC 2.0 over stdin/stdout. Supported
 * methods: initialize, notifications/initialized, ping, tools/list, tools/call.
 *
 * Tools:
 *   - list_decision_templates
 *   - get_decision_template_schema
 *   - get_ui_blocks_schema
 *   - send_decision_card
 *   - invalidate_decision_card
 *   - cancel_decision_card
 */

import path from 'node:path';

import { BLOCKS_SCHEMA, validateBlocks } from './blocks.mjs';
import { createFeishuChannel } from './channels/feishu.mjs';
import { getRegisteredComposerAdapter } from './ui-composer.mjs';
import {
  isValidChatId,
  loadConfig,
  resolveAuditPath,
  resolveDefaultChatId,
  resolveHitlStorePath,
  resolveOutboxPath,
} from './config.mjs';
import {
  getDecisionStatus,
  updateDecisionExecution,
  updateDecisionLifecycle,
  validateDecisionExecutionInput,
} from './decision-send.mjs';
import {
  attachAuthorizationBadgeToCard,
  renderDecisionCard,
} from './hitl-card.mjs';
import { INTENT_KINDS, headerTemplateForIntent } from './im-capability.mjs';
import {
  createFeedDedup,
  DEFAULT_BURST_CAP_PER_WINDOW,
  DEFAULT_BURST_WINDOW_MS,
  DEFAULT_COOLDOWN_MS,
} from './feed-dedup.mjs';
import { validateDecisionRequest } from './hitl-protocol.mjs';
import {
  computeDecisionMetrics,
  createAuditLog,
  reconcileFromStore,
} from './audit-metrics.mjs';
import {
  redactSensitiveText,
  scrubConfiguredSecrets,
} from './hitl-store.mjs';
import { createFeishuClient, loadSdk } from './sdk.mjs';
import {
  WAIT_FOR_DECISION_DEFAULT_POLL_INTERVAL_MS,
  WAIT_FOR_DECISION_DEFAULT_TIMEOUT_MS,
  WAIT_FOR_DECISION_MAX_POLL_INTERVAL_MS,
  WAIT_FOR_DECISION_MAX_TIMEOUT_MS,
  WAIT_FOR_DECISION_MIN_POLL_INTERVAL_MS,
  waitForDecision,
} from './mcp-wait.mjs';
import { loadExternalTemplates } from './templates/external-loader.mjs';
import { InboundInboxError } from './inbound-inbox.mjs';
import {
  createConfiguredInbox,
  peekInboundQueue,
  claimInboundQueue,
  ackInboundQueue,
} from './inbox-consumer.mjs';
import { createTemplateCatalog } from './templates/index.mjs';
import {
  PR_REVIEW_TEMPLATE,
  compilePrReviewInputAsync,
} from './templates/pr-review.mjs';
import {
  ACK_INBOUND_MESSAGES_SCHEMA,
  CLAIM_INBOUND_BATCH_SCHEMA,
  LAYOUT_HINTS,
  MCP_TOOLS,
  PEEK_INBOUND_INBOX_SCHEMA,
  WAIT_FOR_DECISION_SCHEMA,
} from './mcp/schemas.mjs';
import {
  invalidToolArguments,
  isPlainObject,
  validateSchema,
} from './mcp/validator.mjs';
import {
  sanitizeTemplateDiagnostic,
  sanitizeTemplatePayload,
} from './templates/sanitize.mjs';

const LOADER_ERROR_STRING_KEYS = Object.freeze([
  'code',
  'source',
  'basename',
  'field',
  'detail_code',
  'why',
  'hint',
]);

function sanitizeLoaderErrorEntries(errors, secrets) {
  const sanitized = [];
  if (Array.isArray(errors)) {
    for (const entry of errors) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const copy = {};
      for (const key of LOADER_ERROR_STRING_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(entry, key)) continue;
        const value = entry[key];
        if (value === null && key === 'basename') {
          copy.basename = null;
        } else if (typeof value === 'string') {
          copy[key] = sanitizeTemplateDiagnostic(value, secrets);
        }
      }
      if (Object.keys(copy).length > 0) sanitized.push(copy);
    }
  }
  if (sanitized.length === 0) {
    sanitized.push({
      code: 'TEMPLATE_IO_ERROR',
      source: 'file',
      basename: null,
      why: 'external template load failed',
      hint: 'Check the configured external template file or directory.',
    });
  }
  return sanitized;
}

/**
 * Thrown by createMcpServer when configured external template sources fail to
 * load. The error carries only scrubbed structured loader diagnostics.
 */
export class ExternalTemplateLoadError extends Error {
  constructor(loaded, secrets = []) {
    const causeCode =
      loaded &&
      typeof loaded === 'object' &&
      typeof loaded.code === 'string' &&
      loaded.code.length > 0
        ? loaded.code
        : 'TEMPLATE_IO_ERROR';
    super(`external template load failed (${causeCode})`);
    this.name = 'ExternalTemplateLoadError';
    this.code = 'EXTERNAL_TEMPLATE_LOAD_ERROR';
    this.cause_code = causeCode;
    this.errors = sanitizeLoaderErrorEntries(loaded?.errors, secrets);
  }
}

export const MCP_SERVER_NAME = 'agent-lark-ui';
export const MCP_SERVER_VERSION = '1.0.0';
export const MAX_MCP_LINE_BYTES = 1024 * 1024;
export {
  ACK_INBOUND_MESSAGES_SCHEMA,
  CLAIM_INBOUND_BATCH_SCHEMA,
  MCP_TOOLS,
  PEEK_INBOUND_INBOX_SCHEMA,
  WAIT_FOR_DECISION_SCHEMA,
};

function normalizeSecrets(values) {
  return [...new Set(
    values.filter((value) => typeof value === 'string' && value.length > 0),
  )].sort((left, right) => right.length - left.length);
}

function collectInboxPathForms(env, config) {
  const values = [];
  const add = (value) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed === '') return;
    const pathLike =
      path.isAbsolute(trimmed) ||
      trimmed.includes('/') ||
      trimmed.includes('\\');
    if (pathLike) values.push(trimmed);
    try {
      const resolved = path.resolve(trimmed);
      if (resolved && resolved !== '.') values.push(resolved);
    } catch {
      // Unresolvable paths cannot be used as scrubbing forms.
    }
  };
  add(config?.inboundInboxDir);
  if (isPlainObject(env)) {
    try {
      add(env.AGENT_LARK_INBOUND_INBOX_DIR);
    } catch {
      // Inaccessible env entries cannot be used as scrubbing forms.
    }
  }
  return values;
}

function collectSecrets(env, config, extra = []) {
  const values = [
    config?.appSecret,
    config?.appId,
    config?.webhookUrl,
    ...collectInboxPathForms(env, config),
  ];
  const envKeys = [
    'LARK_APP_SECRET',
    'FEISHU_APP_SECRET',
    'LARK_APP_ID',
    'FEISHU_APP_ID',
    'AGENT_WEBHOOK_URL',
  ];
  if (isPlainObject(env)) {
    for (const key of envKeys) {
      try {
        values.push(env[key]);
      } catch {
        // Inaccessible env entries cannot be used as scrubbing secrets.
      }
    }
  }
  if (Array.isArray(extra)) values.push(...extra);
  else values.push(extra);
  return normalizeSecrets(values);
}

function scrubText(value, secrets) {
  return scrubConfiguredSecrets(value, secrets);
}

const FILESYSTEM_PATH_LEAK_RE =
  /(^|[\s"'(=:[{])(?:[A-Za-z]:[\\/]|\/)(?:[^\s"'`<>|,;:()[\]{}]+)/g;

function scrubFilesystemPaths(value) {
  return String(value).replace(FILESYSTEM_PATH_LEAK_RE, '$1[REDACTED_PATH]');
}

function sanitizeDeepValue(
  value,
  secrets,
  { singleLine = false, omitStack = false, diagnostic = false } = {},
  seen = new WeakMap(),
) {
  if (typeof value === 'string') {
    if (diagnostic) return sanitizeTemplateDiagnostic(value, secrets);
    const scrubbed = scrubText(value, secrets);
    return singleLine ? scrubbed.split(/\r?\n/)[0] : scrubbed;
  }
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (value instanceof Error) {
    return {
      name: value.name || 'Error',
      message: diagnostic
        ? sanitizeTemplateDiagnostic(value.message ?? 'error', secrets)
        : singleLine
          ? scrubText(value.message ?? 'error', secrets).split(/\r?\n/)[0]
          : scrubText(value.message ?? 'error', secrets),
    };
  }
  if (Array.isArray(value)) {
    const cloned = [];
    seen.set(value, cloned);
    for (const item of value) {
      cloned.push(sanitizeDeepValue(item, secrets, { singleLine, omitStack, diagnostic }, seen));
    }
    return cloned;
  }
  if (isPlainObject(value)) {
    const cloned = {};
    seen.set(value, cloned);
    for (const [key, item] of Object.entries(value)) {
      const safeKey = String(key);
      if (omitStack && (safeKey === 'stack' || safeKey === 'cause')) continue;
      const scrubbedKey = singleLine
        ? scrubText(safeKey, secrets).split(/\r?\n/)[0]
        : scrubText(safeKey, secrets);
      Object.defineProperty(cloned, scrubbedKey, {
        value: sanitizeDeepValue(item, secrets, { singleLine, omitStack, diagnostic }, seen),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return cloned;
  }
  return value;
}

function lineTooLargeError() {
  return rpcError(null, -32600, 'Invalid Request: message line is too large', {
    code: 'LINE_TOO_LARGE',
    max_bytes: MAX_MCP_LINE_BYTES,
  });
}

function rpcError(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function toolResult(payload, isError) {
  const text = JSON.stringify(payload);
  return {
    content: [{ type: 'text', text }],
    structuredContent: payload,
    isError: isError === undefined ? payload?.ok === false : Boolean(isError),
  };
}

function compileFailure(template, error) {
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

/**
 * Create an MCP server bound to injectable options. `handleLine(line)` parses
 * one JSON-RPC line and returns a response object (or null for notifications).
 */
export function createMcpServer(options = {}) {
  const serverOptions = isPlainObject(options) ? options : {};
  const env = serverOptions.env ?? process.env;
  const configuredConfig = isPlainObject(serverOptions.config)
    ? serverOptions.config
    : null;
  const discoveredSecrets = new Set(
    collectSecrets(env, configuredConfig, serverOptions.secrets),
  );
  const rememberConfig = (config) => {
    for (const secret of collectSecrets(
      env,
      config,
      serverOptions.secrets,
    )) {
      discoveredSecrets.add(secret);
    }
  };
  const activeSecrets = () =>
    normalizeSecrets([
      ...discoveredSecrets,
      ...collectSecrets(env, configuredConfig, serverOptions.secrets),
    ]);
  const sanitizeToolPayload = (payload, isError) =>
    sanitizeDeepValue(
      payload,
      activeSecrets(),
      isError
        ? { singleLine: true, omitStack: true, diagnostic: true }
        : {},
    );
  const sanitizeRpcError = (error) =>
    sanitizeDeepValue(error, activeSecrets(), {
      singleLine: true,
      omitStack: true,
      diagnostic: true,
    });
  const scrubInboxErrorText = (value) =>
    scrubFilesystemPaths(scrubText(value, activeSecrets())).split(/\r?\n/)[0];
  const loadedExternal = loadExternalTemplates({
    file: serverOptions.templateFile,
    dir: serverOptions.templatesDir,
    env,
    secrets: activeSecrets(),
  });
  if (!loadedExternal || loadedExternal.ok !== true) {
    throw new ExternalTemplateLoadError(loadedExternal, activeSecrets());
  }
  let currentCatalog;
  if (loadedExternal.templates.length > 0) {
    const catalog = createTemplateCatalog({ external: loadedExternal.templates });
    currentCatalog = () => catalog;
  } else {
    // Unconfigured servers use the base registry view, picking up programmatic
    // custom templates registered after construction (Slice 1 compatibility).
    currentCatalog = () => createTemplateCatalog();
  }
  const clock =
    typeof serverOptions.now === 'function'
      ? serverOptions.now
      : () => new Date().toISOString();
  // Shared HITL store resolution: tool argument > programmatic storePath >
  // configured config > AGENT_HITL_STORE / FEISHU_HITL_STORE (env or envFile)
  // > <packageRoot>/.runtime/hitl-requests.json.
  const resolveStorePath = (toolStorePath) => {
    const baseCwd = serverOptions.cwd ?? process.cwd();
    if (typeof toolStorePath === 'string' && toolStorePath.trim() !== '') {
      return path.resolve(baseCwd, toolStorePath);
    }
    if (
      typeof serverOptions.storePath === 'string' &&
      serverOptions.storePath.trim() !== ''
    ) {
      return path.resolve(baseCwd, serverOptions.storePath);
    }
    if (
      configuredConfig &&
      typeof configuredConfig.hitlStorePath === 'string' &&
      configuredConfig.hitlStorePath.trim() !== ''
    ) {
      return path.resolve(baseCwd, configuredConfig.hitlStorePath);
    }
    return resolveHitlStorePath({
      env: serverOptions.env ?? process.env,
      envFile: serverOptions.envFile,
      packageRoot: serverOptions.packageRoot,
      cwd: serverOptions.cwd,
      existsSync: serverOptions.existsSync,
      readFileSync: serverOptions.readFileSync,
    });
  };
  const applyIntentToCard = (card, intent) => {
    if (intent === undefined) return card;
    const mapped = headerTemplateForIntent(intent);
    return {
      ...card,
      header: {
        ...(card && typeof card.header === 'object' && card.header !== null
          ? card.header
          : {}),
        template: mapped,
      },
    };
  };
  const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

  const inboxNow = () => {
    if (typeof serverOptions.inboxNow !== 'function') return Date.now();
    try {
      const value = serverOptions.inboxNow();
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (value instanceof Date) {
        const ms = value.getTime();
        if (Number.isFinite(ms)) return ms;
      }
    } catch {
      // Fall back to wall clock for unusable injected clocks.
    }
    return Date.now();
  };

  const openInboxForTool = (tool, ensure = false) => {
    let config;
    try {
      config =
        configuredConfig ??
        loadConfig({
          env,
          envFile: serverOptions.envFile,
          cwd: serverOptions.cwd,
          packageRoot: serverOptions.packageRoot,
          existsSync: serverOptions.existsSync,
          readFileSync: serverOptions.readFileSync,
          requireWebhook: false,
          requireCredentials: false,
        });
      rememberConfig(config);
    } catch (error) {
      return {
        ok: false,
        payload: {
          ok: false,
          code: 'CONFIG_ERROR',
          tool,
          message: scrubInboxErrorText(error?.message ?? 'configuration error'),
        },
      };
    }
    try {
      const inbox = createConfiguredInbox(config, {
        now: inboxNow,
        scrubber: (text) => scrubText(text, activeSecrets()),
        ensure,
      });
      return { ok: true, inbox };
    } catch (error) {
      if (error?.code === 'INBOX_NOT_CONFIGURED') {
        return {
          ok: false,
          payload: {
            ok: false,
            code: 'INBOX_NOT_CONFIGURED',
            tool,
            message: scrubInboxErrorText(
              error.message ??
                'INBOX_NOT_CONFIGURED: AGENT_LARK_INBOUND_INBOX_DIR is not set.',
            ),
          },
        };
      }
      return {
        ok: false,
        payload: {
          ok: false,
          code: error?.code ?? 'INBOX_ERROR',
          tool,
          message: scrubInboxErrorText(error?.message ?? 'inbox error'),
        },
      };
    }
  };

  const mapInboxToolError = (tool, error) => {
    if (
      error instanceof InboundInboxError ||
      (typeof error?.code === 'string' && error.code.startsWith('INBOX_'))
    ) {
      return {
        ok: false,
        code: error.code,
        tool,
        message: scrubInboxErrorText(error.message ?? 'inbox error'),
      };
    }
    return {
      ok: false,
      code: 'INBOX_ERROR',
      tool,
      message: scrubInboxErrorText(error?.message ?? 'inbox error'),
    };
  };

  const safeTemplateName = (name, secrets = activeSecrets()) =>
    sanitizeTemplateDiagnostic(
      typeof name === 'string' ? name : String(name ?? ''),
      secrets,
      128,
    );

  const sanitizeTemplateOutward = (payload, secrets = activeSecrets()) =>
    sanitizeTemplatePayload(payload, secrets);

  const sanitizeTemplateErrorEnvelope = (result, secrets = activeSecrets()) => {
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      return result;
    }
    const next = { ...result };
    if (typeof next.template === 'string') {
      next.template = safeTemplateName(next.template, secrets);
    }
    if (typeof next.message === 'string') {
      next.message = sanitizeTemplateDiagnostic(next.message, secrets);
    }
    if (Array.isArray(next.missing)) {
      next.missing = next.missing.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          return entry;
        }
        const copy = { ...entry };
        for (const key of ['field', 'why', 'hint']) {
          if (typeof copy[key] === 'string') {
            copy[key] = sanitizeTemplateDiagnostic(copy[key], secrets);
          }
        }
        return copy;
      });
    }
    if (Array.isArray(next.errors)) {
      next.errors = next.errors.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          return entry;
        }
        const copy = { ...entry };
        for (const key of ['field', 'code', 'why', 'hint', 'message']) {
          if (typeof copy[key] === 'string') {
            copy[key] = sanitizeTemplateDiagnostic(copy[key], secrets);
          }
        }
        return copy;
      });
    }
    try {
      return sanitizeTemplatePayload(next, secrets);
    } catch {
      return {
        ok: false,
        code: 'TEMPLATE_COMPILE_ERROR',
        template: typeof next.template === 'string' ? next.template : null,
        missing: [],
        errors: [
          {
            field: '$',
            code: 'SANITIZED_BOUNDS_ERROR',
            why: 'template error payload failed sanitization bounds',
            hint: 'Return diagnostics within the template sanitization bounds.',
          },
        ],
      };
    }
  };


  const checkTemplateDecisionRequest = (request) => {
    if (
      isPlainObject(request) &&
      request.protocol === 'agent_hitl_v1'
    ) {
      const legacy = { ...request };
      delete legacy.protocol;
      return validateDecisionRequest(legacy);
    }
    return validateDecisionRequest(request);
  };

  const isValidTemplateCard = (card) => {
    if (!card || typeof card !== 'object' || Array.isArray(card)) return false;
    if (card.schema !== '2.0') return false;
    const titleContent = card.header?.title?.content;
    if (
      typeof titleContent === 'string' &&
      titleContent.length > 200
    ) {
      return false;
    }
    return true;
  };

  const failClosedInternal = (message) => ({
    ok: false,
    code: 'INTERNAL_ERROR',
    tool: 'send_decision_card',
    message: sanitizeTemplateDiagnostic(message, activeSecrets()),
  });

  const listTemplatesPayload = () => {
    const secrets = activeSecrets();
    const catalog = currentCatalog();
    const payload = {
      ok: true,
      templates: catalog.listTemplateDescriptors({ secrets }),
    };
    return sanitizeTemplateOutward(payload, secrets);
  };

  const getTemplateSchema = (args) => {
    const name = args.template;
    const secrets = activeSecrets();
    const catalog = currentCatalog();
    const template = catalog.getTemplate(name);
    if (!template) {
      return sanitizeTemplateOutward(
        {
          ok: false,
          code: 'UNKNOWN_TEMPLATE',
          template: safeTemplateName(name, secrets),
          available_templates: catalog.listTemplates(),
        },
        secrets,
      );
    }
    if (typeof template.getSchema !== 'function') {
      return {
        ok: false,
        code: 'TEMPLATE_SCHEMA_UNAVAILABLE',
        template: safeTemplateName(name, secrets),
      };
    }
    try {
      const schema = template.getSchema({ secrets });
      if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        return {
          ok: false,
          code: 'TEMPLATE_SCHEMA_UNAVAILABLE',
          template: safeTemplateName(name, secrets),
        };
      }
      return sanitizeTemplateOutward({ ok: true, ...schema }, secrets);
    } catch (error) {
      return sanitizeTemplateOutward(
        {
          ok: false,
          code: 'TEMPLATE_SCHEMA_ERROR',
          template: safeTemplateName(name, secrets),
          message: sanitizeTemplateDiagnostic(
            error?.message ?? 'template schema generation failed',
            secrets,
          ),
        },
        secrets,
      );
    }
  };

  const getBlocksSchema = () => {
    const secrets = activeSecrets();
    return sanitizeTemplateOutward(
      {
        ok: true,
        blocks_schema: BLOCKS_SCHEMA,
      },
      secrets,
    );
  };

  const FEED_DEDUP_KEYS = Object.freeze([
    'file_path',
    'dedup_key',
    'cooldown_ms',
    'burst_window_ms',
    'burst_cap_per_window',
  ]);
  const resolveFeedDedupOptions = (args) => {
    if (
      !Object.prototype.hasOwnProperty.call(args, 'feed_dedup') ||
      args.feed_dedup === undefined
    ) {
      return { enabled: false, errors: [], options: null };
    }
    const errors = [];
    const raw = args.feed_dedup;
    if (!isPlainObject(raw)) {
      errors.push({
        path: 'arguments.feed_dedup',
        why: 'must be an object',
      });
      return { enabled: true, errors, options: null };
    }
    for (const key of Object.keys(raw)) {
      if (!FEED_DEDUP_KEYS.includes(key)) {
        errors.push({
          path: `arguments.feed_dedup.${key}`,
          why: 'is not allowed',
        });
      }
    }
    let resolvedFilePath = null;
    if (!Object.prototype.hasOwnProperty.call(raw, 'file_path')) {
      errors.push({
        path: 'arguments.feed_dedup.file_path',
        why: 'is required',
      });
    } else if (typeof raw.file_path !== 'string') {
      errors.push({
        path: 'arguments.feed_dedup.file_path',
        why: 'must be a non-empty string of at most 4096 characters without control characters',
      });
    } else if (
      raw.file_path.trim() === '' ||
      raw.file_path.length > 4096 ||
      CONTROL_CHAR_RE.test(raw.file_path)
    ) {
      errors.push({
        path: 'arguments.feed_dedup.file_path',
        why: 'must be a non-empty string of at most 4096 characters without control characters',
      });
    } else {
      resolvedFilePath = path.resolve(
        serverOptions.cwd ?? process.cwd(),
        raw.file_path,
      );
    }
    let providedDedupKey = null;
    if (raw.dedup_key !== undefined) {
      if (
        typeof raw.dedup_key !== 'string' ||
        raw.dedup_key.trim() === '' ||
        raw.dedup_key.length > 256 ||
        CONTROL_CHAR_RE.test(raw.dedup_key)
      ) {
        errors.push({
          path: 'arguments.feed_dedup.dedup_key',
          why: 'must be a non-empty string of at most 256 characters without control characters',
        });
      } else {
        providedDedupKey = raw.dedup_key.trim();
      }
    }
    const checkIntegerInRange = (key, min, max) => {
      const value = raw[key];
      if (value === undefined) return;
      if (
        typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < min ||
        value > max
      ) {
        errors.push({
          path: `arguments.feed_dedup.${key}`,
          why: `must be an integer between ${min} and ${max}`,
        });
      }
    };
    checkIntegerInRange('cooldown_ms', 0, 86400000);
    checkIntegerInRange('burst_window_ms', 0, 604800000);
    checkIntegerInRange('burst_cap_per_window', 1, 1000);
    const cooldownMs =
      raw.cooldown_ms === undefined ? DEFAULT_COOLDOWN_MS : raw.cooldown_ms;
    const burstWindowMs =
      raw.burst_window_ms === undefined
        ? DEFAULT_BURST_WINDOW_MS
        : raw.burst_window_ms;
    const burstCapPerWindow =
      raw.burst_cap_per_window === undefined
        ? DEFAULT_BURST_CAP_PER_WINDOW
        : raw.burst_cap_per_window;
    if (
      typeof cooldownMs === 'number' &&
      Number.isInteger(cooldownMs) &&
      typeof burstWindowMs === 'number' &&
      Number.isInteger(burstWindowMs) &&
      burstWindowMs < cooldownMs
    ) {
      errors.push({
        path: 'arguments.feed_dedup.burst_window_ms',
        why: 'must be greater than or equal to cooldown_ms',
      });
    }
    if (args.dry_run === true) {
      errors.push({
        path: 'arguments.feed_dedup',
        why: 'is not allowed with dry_run: true',
      });
    }
    if (errors.length > 0) {
      return { enabled: true, errors, options: null };
    }
    return {
      enabled: true,
      errors: [],
      options: {
        filePath: resolvedFilePath,
        providedDedupKey,
        cooldownMs,
        burstWindowMs,
        burstCapPerWindow,
      },
    };
  };

  const sendDecisionCard = async (args) => {
    const feedValidation = resolveFeedDedupOptions(args);
    if (feedValidation.errors.length > 0) {
      return invalidToolArguments('send_decision_card', feedValidation.errors);
    }
    const feedDedupOptions = feedValidation.enabled
      ? feedValidation.options
      : null;
    // P2-1 (Codex Round 2): scrub known feed paths literally (longest first)
    // before the token-based generic scrubber, so paths containing spaces or
    // parentheses cannot leave directory/file tail fragments behind.
    const scrubFeedDedupFailure = (value, fallback) => {
      let message = String(value ?? fallback);
      if (feedDedupOptions !== null) {
        const rawPaths = [
          `${feedDedupOptions.filePath}.d`,
          feedDedupOptions.filePath,
          path.dirname(feedDedupOptions.filePath),
          serverOptions.cwd ?? process.cwd(),
        ];
        const candidates = [
          ...new Set(
            rawPaths.flatMap((entry) =>
              typeof entry === 'string' && entry.length > 0
                ? [entry, path.resolve(entry)]
                : [],
            ),
          ),
        ].sort((a, b) => b.length - a.length);
        for (const candidate of candidates) {
          message = message.split(candidate).join('[REDACTED_PATH]');
        }
        // Known path replacements can leave a nested suffix (for example a
        // revision filename under `<filePath>.d`); drop any path tail so only
        // the `[REDACTED_PATH]` marker remains.
        message = message.replace(
          /\[REDACTED_PATH\](?:[\\/][^\s"'`<>|,;:()[\]{}]*)+/g,
          '[REDACTED_PATH]',
        );
      }
      return scrubFilesystemPaths(sanitizeTemplateDiagnostic(message, secrets));
    };
    const templateName = args.template;
    const payload = hasOwnInput(args) ? args.input : args.request;

    // Slice 2 (REQ-CU-012): composer surface — layout_hint flows into the
    // template compile context; composer_adapter_name resolves against the
    // programmatic adapter registry (wire carries the NAME only).
    const intent = args.intent;
    if (intent !== undefined && (typeof intent !== 'string' || !INTENT_KINDS.includes(intent))) {
      return invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.intent',
          why: 'must be one of success, info, warning, error',
        },
      ]);
    }
    const layoutHint = args.layout_hint;
    if (layoutHint !== undefined && !LAYOUT_HINTS.includes(layoutHint)) {
      return invalidToolArguments('send_decision_card', [
        { path: 'arguments.layout_hint', why: 'must be one of compact, executive, detailed' },
      ]);
    }
    const composerAdapterName = args.composer_adapter_name;
    if (
      composerAdapterName !== undefined &&
      (typeof composerAdapterName !== 'string' ||
        composerAdapterName.length === 0 ||
        composerAdapterName.length > 64)
    ) {
      return invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.composer_adapter_name',
          why: 'must be a 1-64 character adapter name',
        },
      ]);
    }

    // v0.8.0 Slice 2 (REQ-RA-011): orthogonal allowed_approvers attach —
    // validated with REQ-RA-008 rules and attached onto the compiled request
    // BEFORE rendering/persistence (template branch) and before the raw
    // branch validation result is used.
    const rawAllowedApprovers = args.allowed_approvers;
    if (
      rawAllowedApprovers !== undefined &&
      rawAllowedApprovers !== null
    ) {
      if (!Array.isArray(rawAllowedApprovers)) {
        return invalidToolArguments('send_decision_card', [
          { path: 'arguments.allowed_approvers', why: 'must be an array of open_ids' },
        ]);
      }
      if (rawAllowedApprovers.length === 0) {
        return invalidToolArguments('send_decision_card', [
          { path: 'arguments.allowed_approvers', why: 'must be a non-empty array' },
        ]);
      }
      if (rawAllowedApprovers.length > 32) {
        return invalidToolArguments('send_decision_card', [
          { path: 'arguments.allowed_approvers', why: 'supports at most 32 open_ids' },
        ]);
      }
      for (const entry of rawAllowedApprovers) {
        if (
          typeof entry !== 'string' ||
          !/^ou_[A-Za-z0-9_-]{6,64}$/.test(entry.trim()) ||
          entry.trim() === ''
        ) {
          return invalidToolArguments('send_decision_card', [
            {
              path: 'arguments.allowed_approvers',
              why: 'entries must match ^ou_[A-Za-z0-9_-]{6,64}$',
            },
          ]);
        }
      }
    }

    // Slice 2 (REQ-CU-012): resolve composer_adapter_name against the
    // programmatic registry BEFORE compilation — an unknown name fails
    // closed with UNKNOWN_COMPOSER_ADAPTER instead of silently degrading
    // to the core path.
    let resolvedAdapter = null;
    if (composerAdapterName !== undefined) {
      resolvedAdapter = getRegisteredComposerAdapter(composerAdapterName);
      if (resolvedAdapter === null) {
        return {
          ok: false,
          code: 'UNKNOWN_COMPOSER_ADAPTER',
          message: `composer adapter "${String(composerAdapterName)}" is not registered`,
          hint: 'Register the adapter programmatically at startup (registerComposerAdapter) or omit composer_adapter_name to use the deterministic core composer.',
        };
      }
    }

    let compiled;
    if (templateName !== undefined) {
      const secrets = activeSecrets();
      const safeName = safeTemplateName(templateName, secrets);
      const catalog = currentCatalog();
      const template = catalog.getTemplate(templateName);
      if (!template) {
        return sanitizeTemplateOutward(
          {
            ok: false,
            code: 'UNKNOWN_TEMPLATE',
            template: safeName,
            available_templates: catalog.listTemplates(),
          },
          secrets,
        );
      }
      let rawCompiled;
      try {
        // P1-2: the pr-review template exposes an explicit async entry that
        // awaits composeDecisionSurface so a registered ComposerAdapter
        // actually runs (timeout race + lossless fallback). Other templates
        // keep the synchronous registry contract.
        if (template.name === PR_REVIEW_TEMPLATE && resolvedAdapter !== null) {
          rawCompiled = await compilePrReviewInputAsync(payload, {
            secrets,
            layoutHint,
            adapter: resolvedAdapter,
          });
        } else {
          rawCompiled = template.compile(payload, {
            secrets,
            layoutHint,
            adapter: resolvedAdapter,
          });
        }
      } catch (error) {
        return sanitizeTemplateErrorEnvelope(
          compileFailure(safeName, error),
          secrets,
        );
      }
      try {
        compiled = sanitizeTemplateOutward(rawCompiled, secrets);
      } catch (error) {
        return sanitizeTemplateErrorEnvelope(
          {
            ok: false,
            code: 'TEMPLATE_COMPILE_ERROR',
            template: safeName,
            missing: [],
            errors: [
              {
                field: '$',
                code: 'SANITIZED_BOUNDS_ERROR',
                why: sanitizeTemplateDiagnostic(
                  error instanceof Error
                    ? error.message
                    : 'template result sanitization failed',
                  secrets,
                ),
                hint: 'Fix template output so it stays within sanitizable bounds.',
              },
            ],
          },
          secrets,
        );
      }
      if (
        !compiled ||
        typeof compiled !== 'object' ||
        Array.isArray(compiled)
      ) {
        return sanitizeTemplateErrorEnvelope(
          {
            ok: false,
            code: 'TEMPLATE_COMPILE_ERROR',
            template: safeName,
            missing: [],
            errors: [
              {
                field: '$',
                code: 'INVALID_TEMPLATE_RESULT',
                why: 'template compile() must return a result object',
                hint: 'Return { ok: true, request, card, blocks } or a structured { ok: false, code, template, missing } object.',
              },
            ],
          },
          secrets,
        );
      }
      if (compiled.ok === false) {
        return sanitizeTemplateErrorEnvelope(compiled, secrets);
      }
      if (
        compiled.ok !== true ||
        !compiled.request ||
        !compiled.card
      ) {
        return sanitizeTemplateErrorEnvelope(
          {
            ok: false,
            code: 'TEMPLATE_COMPILE_ERROR',
            template: safeName,
            missing: [],
            errors: [
              {
                field: '$',
                code: 'INVALID_TEMPLATE_RESULT',
                why: 'template compile() did not return request and card',
                hint: 'Successful template compiles must include request and card objects.',
              },
            ],
          },
          secrets,
        );
      }
      const requestCheck = checkTemplateDecisionRequest(compiled.request);
      if (!requestCheck.ok) {
        return failClosedInternal(
          'sanitized template request violates agent_hitl_v1 bounds',
        );
      }
      if (compiled.blocks !== undefined) {
        const blocksCheck = validateBlocks(compiled.blocks);
        if (!blocksCheck.ok) {
          return failClosedInternal(
            'sanitized template blocks violate safe semantic blocks bounds',
          );
        }
      }
      if (!isValidTemplateCard(compiled.card)) {
        return failClosedInternal(
          'sanitized template card violates Card 2.0 bounds',
        );
      }
    } else {
      const validated = validateDecisionRequest(payload);
      if (!validated.ok) {
        return {
          ok: false,
          code: 'INVALID_DECISION_REQUEST',
          template: null,
          missing: [],
          errors: validated.errors.map((entry) => {
            const field =
              typeof entry.path === 'string' && entry.path.startsWith('$.')
                ? entry.path.slice(2)
                : entry.path;
            return {
              field,
              code: entry.code,
              why: entry.message,
              hint: 'Fix the agent_hitl_v1 DecisionRequest field.',
            };
          }),
        };
      }
      compiled = {
        ok: true,
        request: validated.request,
        card: renderDecisionCard(validated.request),
      };
    }

    const templateField = templateName ?? null;
    // v0.8.0 Slice 2 (REQ-RA-011): attach the orthogonal allowlist onto the
    // compiled request BEFORE the dry-run preview so previews carry it too.
    // Reassign (never mutate): compiled objects are frozen envelopes.
    if (
      rawAllowedApprovers !== undefined &&
      rawAllowedApprovers !== null &&
      compiled.request
    ) {
      const normalizedApprovers = [
        ...new Set(rawAllowedApprovers.map((entry) => entry.trim())),
      ];
      const updatedRequest = {
        ...compiled.request,
        allowed_approvers: normalizedApprovers,
      };
      // Preserve template-compiled Card 2.0 elements when attaching the
      // authorization badge; only raw requests re-render via renderDecisionCard.
      const updatedCard =
        templateName !== undefined
          ? attachAuthorizationBadgeToCard(compiled.card)
          : renderDecisionCard(
              updatedRequest,
              intent === undefined ? {} : { intent },
            );
      compiled = {
        ...compiled,
        request: updatedRequest,
        card: updatedCard,
      };
    }
    if (intent !== undefined) {
      compiled = {
        ...compiled,
        card: applyIntentToCard(compiled.card, intent),
      };
    }
    if (args.dry_run === true) {
      const preview = {
        ok: true,
        dry_run: true,
        template: templateField,
        request_id: compiled.request.request_id,
        card_schema: '2.0',
        request: compiled.request,
        card: compiled.card,
      };
      if (compiled.blocks !== undefined) preview.blocks = compiled.blocks;
      // P1-1: an explicit adapter fallback warning must reach the MCP caller —
      // the wire carries the structured warning, never a silent core run.
      if (Array.isArray(compiled.warnings) && compiled.warnings.length > 0) {
        preview.warnings = compiled.warnings;
      }
      try {
        return sanitizeTemplateOutward(preview, activeSecrets());
      } catch {
        return failClosedInternal(
          'sanitized template preview violates outward payload bounds',
        );
      }
    }

    let chatId =
      typeof args.chat_id === 'string' && args.chat_id !== '' ? args.chat_id : '';
    if (chatId === '') {
      let defaultChatId = '';
      if (
        configuredConfig &&
        typeof configuredConfig.defaultChatId === 'string' &&
        configuredConfig.defaultChatId.trim() !== ''
      ) {
        defaultChatId = configuredConfig.defaultChatId.trim();
      } else {
        try {
          defaultChatId = resolveDefaultChatId({
            env,
            envFile: serverOptions.envFile,
            cwd: serverOptions.cwd,
            packageRoot: serverOptions.packageRoot,
            existsSync: serverOptions.existsSync,
            readFileSync: serverOptions.readFileSync,
          }).chat_id;
        } catch {
          defaultChatId = '';
        }
      }
      if (isValidChatId(defaultChatId)) chatId = defaultChatId;
    }
    if (!isValidChatId(chatId)) {
      return invalidToolArguments('send_decision_card', [
        {
          path: 'arguments.chat_id',
          why: 'must be a Feishu chat id (oc_...) when dry_run is false (or set FEISHU_CHAT_ID/LARK_CHAT_ID)',
        },
      ]);
    }
    const baseSecrets = activeSecrets();
    let config;
    try {
      config =
        configuredConfig ??
        loadConfig({
          env,
          envFile: serverOptions.envFile,
          requireWebhook: false,
        });
      rememberConfig(config);
    } catch (error) {
      return {
        ok: false,
        code: 'CONFIG_ERROR',
        template:
          templateField === null
            ? null
            : safeTemplateName(templateField, baseSecrets),
        message: sanitizeTemplateDiagnostic(
          error?.message ?? 'configuration error',
          baseSecrets,
        ),
      };
    }

    const secrets = activeSecrets();
    let outboundRequest;
    let outboundCard;
    let outboundBlocks;
    try {
      outboundRequest = sanitizeTemplatePayload(compiled.request, secrets);
      outboundCard = sanitizeTemplatePayload(compiled.card, secrets);
      if (compiled.blocks !== undefined) {
        outboundBlocks = sanitizeTemplatePayload(compiled.blocks, secrets);
      }
    } catch {
      return failClosedInternal(
        'sanitized template payload violates outward bounds',
      );
    }
    if (!checkTemplateDecisionRequest(outboundRequest).ok) {
      return failClosedInternal(
        'sanitized template request violates agent_hitl_v1 bounds',
      );
    }
    if (
      outboundBlocks !== undefined &&
      !validateBlocks(outboundBlocks).ok
    ) {
      return failClosedInternal(
        'sanitized template blocks violate safe semantic blocks bounds',
      );
    }
    if (!isValidTemplateCard(outboundCard)) {
      return failClosedInternal(
        'sanitized template card violates Card 2.0 bounds',
      );
    }
    let channel;
    try {
      const sdk = serverOptions.sdk ?? (await loadSdk());
      const client =
        serverOptions.client ?? createFeishuClient(sdk, config);
      channel = createFeishuChannel({ client, secrets });
    } catch (error) {
      return {
        ok: false,
        code: 'CHANNEL_INIT_ERROR',
        template:
          templateField === null
            ? null
            : safeTemplateName(templateField, secrets),
        message: sanitizeTemplateDiagnostic(
          error?.message ?? 'channel initialization failed',
          secrets,
        ),
      };
    }

    const storePath = resolveStorePath(args.store_path);
    // REQ-RA-011: attach the orthogonal allowlist onto the compiled request
    // (deduped, trimmed) before the channel send — the channel persists the
    // request it is handed, so the attached field lands in HitlRequestStore.
    // BLOCK-3 (Codex R1): re-render the Card 2.0 from the updated request so
    // the sent card ALWAYS displays the 🔒 indicator (never reuse the
    // pre-attach compiled.card).
    if (rawAllowedApprovers !== undefined && rawAllowedApprovers !== null) {
      outboundRequest = {
        ...outboundRequest,
        allowed_approvers: [...new Set(rawAllowedApprovers.map((entry) => entry.trim()))],
      };
      try {
        const badgedCard =
          templateName !== undefined
            ? attachAuthorizationBadgeToCard(outboundCard)
            : renderDecisionCard(
                outboundRequest,
                intent === undefined ? {} : { intent },
              );
        outboundCard = sanitizeTemplatePayload(badgedCard, secrets);
      } catch {
        return failClosedInternal(
          're-rendered card after allowed_approvers attach violates Card 2.0 bounds',
        );
      }
      if (!isValidTemplateCard(outboundCard)) {
        return failClosedInternal(
          're-rendered card after allowed_approvers attach violates Card 2.0 bounds',
        );
      }
    }
    let feedContext = {};
    if (feedDedupOptions !== null) {
      let feedDedup;
      try {
        feedDedup = createFeedDedup({
          filePath: feedDedupOptions.filePath,
          now: clock,
          cooldownMs: feedDedupOptions.cooldownMs,
          burstWindowMs: feedDedupOptions.burstWindowMs,
          burstCapPerWindow: feedDedupOptions.burstCapPerWindow,
        });
      } catch (error) {
        return invalidToolArguments('send_decision_card', [
          {
            path: 'arguments.feed_dedup',
            why: scrubFeedDedupFailure(
              error?.message,
              'invalid feed_dedup options',
            ),
          },
        ]);
      }
      feedContext = {
        feedDedup,
        feedChatId: chatId,
        feedDedupKey:
          feedDedupOptions.providedDedupKey ??
          `mcp:${outboundRequest.subject_id ?? 'none'}:${outboundRequest.request_id}:${outboundRequest.kind ?? 'decision'}`,
        feedPriority:
          outboundRequest.kind === 'approval' ? 'approval' : 'normal',
        feedUrgency: outboundRequest.urgency ?? 'normal',
        feedSubjectId: outboundRequest.subject_id ?? null,
        feedEventType:
          outboundRequest.kind === 'approval' ? 'approval' : null,
      };
    }
    try {
      const result = await channel.sendDecisionCard({
        request: outboundRequest,
        chatId,
        storePath,
        card: outboundCard,
        now: serverOptions.now,
        ...(intent !== undefined ? { intent } : {}),
        ...feedContext,
      });
      if (!result || result.ok !== true) {
        const apiError = result?.error ?? {};
        const code =
          typeof apiError.code === 'string' && apiError.code.length > 0
            ? apiError.code
            : 'SEND_FAILED';
        const failure = {
          ok: false,
          code,
          template:
            templateField === null
              ? null
              : safeTemplateName(templateField, secrets),
          request_id:
            typeof result?.request_id === 'string'
              ? result.request_id
              : outboundRequest.request_id,
          message: scrubFeedDedupFailure(
            apiError.message,
            'Feishu send failed',
          ),
        };
        if (result?.persisted === false) {
          failure.persisted = false;
          if (typeof result.message_id === 'string') {
            failure.message_id = result.message_id;
          }
          if (typeof result.chat_id === 'string') {
            failure.chat_id = result.chat_id;
          }
          if (typeof result.orphan_card_patched === 'boolean') {
            failure.orphan_card_patched = result.orphan_card_patched;
          }
          if (typeof result.orphan_patch_error === 'string' && result.orphan_patch_error !== '') {
            failure.orphan_patch_error = scrubFeedDedupFailure(
              result.orphan_patch_error,
              'orphan patch failed',
            );
          }
        }
        return failure;
      }
      const feedWarning = Array.isArray(result.warnings)
        ? result.warnings.find(
            (entry) =>
              entry &&
              (entry.code === 'FEED_SUPPRESSED' ||
                entry.code === 'FEED_COALESCED'),
          )
        : undefined;
      if (feedWarning) {
        const payload = {
          ok: true,
          dry_run: false,
          template: templateField,
          request_id: result.request_id ?? outboundRequest.request_id,
          card_schema: '2.0',
          warnings: [
            {
              code: feedWarning.code,
              reason: feedWarning.reason,
              suppressed_count: feedWarning.suppressed_count ?? 0,
              next_allowed_at: feedWarning.next_allowed_at ?? null,
            },
          ],
        };
        if (
          Array.isArray(compiled.warnings) &&
          compiled.warnings.length > 0
        ) {
          payload.warnings = [...compiled.warnings, ...payload.warnings];
        }
        return payload;
      }
      const payload = {
        ok: true,
        dry_run: false,
        template: templateField,
        request_id: result.request_id ?? outboundRequest.request_id,
        message_id: result.message_id,
        card_schema: '2.0',
      };
      // P2-3c: an explicit adapter fallback warning must reach the LIVE send
      // response too — not only the dry-run preview. Merge compiled warnings
      // before any transport warnings.
      const compiledWarnings = Array.isArray(compiled.warnings)
        ? compiled.warnings
        : [];
      const transportWarnings = Array.isArray(result.warnings)
        ? result.warnings
        : [];
      if (compiledWarnings.length > 0 || transportWarnings.length > 0) {
        payload.warnings = [...compiledWarnings, ...transportWarnings];
      }
      if (result.superseded_request_ids !== undefined) {
        payload.superseded_request_ids = result.superseded_request_ids;
      }
      if (result.superseded_patch_errors !== undefined) {
        payload.superseded_patch_errors = result.superseded_patch_errors;
      }
      return payload;
    } catch (error) {
      return {
        ok: false,
        code: 'SEND_FAILED',
        template:
          templateField === null
            ? null
            : safeTemplateName(templateField, secrets),
        request_id: outboundRequest.request_id,
        message: scrubFeedDedupFailure(
          error?.message,
          'Feishu send failed',
        ),
      };
    }
  };

  const runLifecycleTool = async (toolName, action, args) => {
    const requestId = args.request_id;
    const reason = args.reason;
    if (reason !== undefined) {
      if (
        typeof reason !== 'string' ||
        reason.trim() === '' ||
        reason.length > 500 ||
        CONTROL_CHAR_RE.test(reason)
      ) {
        return invalidToolArguments(toolName, [
          {
            path: 'arguments.reason',
            why: 'must be a non-blank string of at most 500 characters without control characters',
          },
        ]);
      }
    }
    const storePath = resolveStorePath(args.store_path);
    if (args.dry_run === true) {
      try {
        const preview = await updateDecisionLifecycle({
          client: null,
          storePath,
          requestId,
          action,
          reason,
          dryRun: true,
          now: clock,
        });
        return { tool: toolName, ...preview };
      } catch (error) {
        return {
          ok: false,
          code: 'STORE_ERROR',
          tool: toolName,
          request_id: requestId,
          message: scrubText(
            error?.message ?? 'decision store error',
            activeSecrets(),
          ).split('\n')[0],
        };
      }
    }

    const baseSecrets = activeSecrets();
    let config;
    try {
      config =
        configuredConfig ??
        loadConfig({
          env,
          envFile: serverOptions.envFile,
          requireWebhook: false,
        });
      rememberConfig(config);
    } catch (error) {
      return {
        ok: false,
        code: 'CONFIG_ERROR',
        tool: toolName,
        request_id: requestId,
        message: scrubText(
          error?.message ?? 'configuration error',
          baseSecrets,
        ).split('\n')[0],
      };
    }

    const secrets = activeSecrets();
    let client;
    try {
      const sdk = serverOptions.sdk ?? (await loadSdk());
      client = serverOptions.client ?? createFeishuClient(sdk, config);
    } catch (error) {
      return {
        ok: false,
        code: 'CHANNEL_INIT_ERROR',
        tool: toolName,
        request_id: requestId,
        message: scrubText(
          error?.message ?? 'channel initialization failed',
          secrets,
        ).split('\n')[0],
      };
    }

    try {
      const result = await updateDecisionLifecycle({
        client,
        storePath,
        requestId,
        action,
        reason,
        dryRun: false,
        now: clock,
      });
      if (typeof result?.patch_error === 'string') {
        result.patch_error = scrubText(result.patch_error, secrets).split(
          '\n',
        )[0];
      }
      return { tool: toolName, ...result };
    } catch (error) {
      return {
        ok: false,
        code: 'LIFECYCLE_FAILED',
        tool: toolName,
        request_id: requestId,
        message: scrubText(
          error?.message ?? 'decision lifecycle update failed',
          secrets,
        ).split('\n')[0],
      };
    }
  };

  const runExecutionTool = async (toolName, action, args) => {
    const requestId = args.request_id;
    const validation = validateDecisionExecutionInput(
      {
        summary: args.summary,
        executionId: args.execution_id,
        reportedBy: args.reported_by,
      },
      activeSecrets(),
    );
    if (!validation.ok) {
      const field = validation.error.startsWith('summary')
        ? 'summary'
        : validation.error.startsWith('reported_by')
          ? 'reported_by'
          : 'execution_id';
      return {
        ...invalidToolArguments(toolName, [
          { path: `arguments.${field}`, why: validation.error },
        ]),
        request_id: requestId,
        message: validation.error,
      };
    }
    const storePath = resolveStorePath(args.store_path);
    if (args.dry_run === true) {
      try {
        const preview = await updateDecisionExecution({
          client: null,
          storePath,
          requestId,
          action,
          summary: args.summary,
          executionId: args.execution_id,
          reportedBy: args.reported_by,
          dryRun: true,
          now: clock,
          secrets: activeSecrets(),
        });
        return { tool: toolName, ...preview };
      } catch (error) {
        return {
          ok: false,
          code: 'STORE_ERROR',
          tool: toolName,
          request_id: requestId,
          message: scrubText(
            error?.message ?? 'decision store error',
            activeSecrets(),
          ).split(/\r?\n/)[0],
        };
      }
    }

    const baseSecrets = activeSecrets();
    let config = null;
    try {
      config =
        configuredConfig ??
        loadConfig({
          env,
          envFile: serverOptions.envFile,
          requireWebhook: false,
        });
      rememberConfig(config);
    } catch (error) {
      if (!serverOptions.client) {
        return {
          ok: false,
          code: 'CONFIG_ERROR',
          tool: toolName,
          request_id: requestId,
          message: scrubText(
            error?.message ?? 'configuration error',
            baseSecrets,
          ).split(/\r?\n/)[0],
        };
      }
    }

    const secrets = activeSecrets();
    let client;
    try {
      const sdk = serverOptions.sdk ?? (await loadSdk());
      client = serverOptions.client ?? createFeishuClient(sdk, config);
    } catch (error) {
      return {
        ok: false,
        code: 'CHANNEL_INIT_ERROR',
        tool: toolName,
        request_id: requestId,
        message: scrubText(
          error?.message ?? 'channel initialization failed',
          secrets,
        ).split(/\r?\n/)[0],
      };
    }

    try {
      const result = await updateDecisionExecution({
        client,
        storePath,
        requestId,
        action,
        summary: args.summary,
        executionId: args.execution_id,
        reportedBy: args.reported_by,
        dryRun: false,
        now: clock,
        secrets,
      });
      if (typeof result?.patch_error === 'string') {
        result.patch_error = scrubText(result.patch_error, secrets).split(
          /\r?\n/,
        )[0];
      }
      return { tool: toolName, ...result };
    } catch (error) {
      return {
        ok: false,
        code: 'STORE_ERROR',
        tool: toolName,
        request_id: requestId,
        message: scrubText(
          error?.message ?? 'decision execution update failed',
          secrets,
        ).split(/\r?\n/)[0],
      };
    }
  };

  const runStatusTool = async (args) => {
    const requestId = args.request_id;
    const storePath = resolveStorePath(args.store_path);
    try {
      const result = getDecisionStatus({ storePath, requestId, now: clock });
      return { tool: 'get_decision_status', ...result };
    } catch (error) {
      return {
        ok: false,
        code: 'STORE_ERROR',
        tool: 'get_decision_status',
        request_id: requestId,
        message: scrubText(
          error?.message ?? 'decision store error',
          activeSecrets(),
        ).split(/\r?\n/)[0],
      };
    }
  };

  const runMetricsTool = async (args) => {
    // BLOCK-6 (Codex R1): validate ALL arguments FIRST — an invalid
    // `{ since: 'bad-time', reconcile: true }` must fail with
    // INVALID_TOOL_ARGUMENTS and ZERO disk writes (no audit load, no
    // reconcile pass, no store open).
    const sinceRaw =
      typeof args.since === 'string' && args.since !== '' ? args.since : null;
    const sinceMs = sinceRaw === null ? null : Date.parse(sinceRaw);
    if (
      sinceRaw !== null &&
      (sinceMs === null || !Number.isFinite(sinceMs))
    ) {
      return invalidToolArguments('get_decision_metrics', [
        {
          path: 'arguments.since',
          why: 'must be a parseable ISO timestamp',
        },
      ]);
    }
    if (args.reconcile !== undefined && typeof args.reconcile !== 'boolean') {
      return invalidToolArguments('get_decision_metrics', [
        {
          path: 'arguments.reconcile',
          why: 'must be a boolean',
        },
      ]);
    }
    // Resolve the audit and outbox paths credential-free: explicit env >
    // configured config > .env / --env-file (supporting FEISHU_* aliases).
    const storePath = resolveStorePath(args.store_path);
    const configResolverOpts = {
      env,
      envFile: serverOptions.envFile,
      cwd: serverOptions.cwd,
      packageRoot: serverOptions.packageRoot,
      existsSync: serverOptions.existsSync,
      readFileSync: serverOptions.readFileSync,
    };
    const env_ = env ?? {};
    const resolveOptionalPath = (envKeys, configValue, resolver) => {
      for (const key of envKeys) {
        if (typeof env_[key] === 'string' && env_[key].trim() !== '') {
          return path.resolve(serverOptions.cwd ?? process.cwd(), env_[key].trim());
        }
      }
      if (typeof configValue === 'string' && configValue.trim() !== '') {
        return path.resolve(serverOptions.cwd ?? process.cwd(), configValue.trim());
      }
      try {
        return resolver(configResolverOpts);
      } catch {
        return null;
      }
    };
    const auditPath = resolveOptionalPath(
      ['AGENT_LARK_AUDIT_PATH', 'FEISHU_AUDIT_PATH'],
      configuredConfig?.auditPath,
      resolveAuditPath,
    );
    const secrets = activeSecrets();
    const scrubber = (text) => scrubText(text, secrets);
    let auditLog = null;
    try {
      auditLog = auditPath
        ? createAuditLog({
            filePath: auditPath,
            scrubber,
            now: clock,
          })
        : null;
    } catch {
      return {
        ok: false,
        code: 'AUDIT_ERROR',
        tool: 'get_decision_metrics',
        message: 'audit log unavailable',
      };
    }
    try {
      let events = [];
      let corruptLinesSkipped = 0;
      if (auditLog) {
        const stats = auditLog.readEventsWithStats();
        events = stats.events;
        corruptLinesSkipped = stats.corrupt_lines_skipped;
      }
      if (args.reconcile === true && auditLog) {
        const { HitlRequestStore } = await import('./hitl-store.mjs');
        const hitlStore = new HitlRequestStore({
          filePath: storePath,
          now: clock,
        });
        const { backfilled } = reconcileFromStore({
          store: hitlStore,
          auditLog,
          now: clock,
        });
        const stats = auditLog.readEventsWithStats();
        events = stats.events;
        corruptLinesSkipped = stats.corrupt_lines_skipped;
      }
      if (sinceMs !== null) {
        events = events.filter(
          (event) =>
            event &&
            typeof event === 'object' &&
            typeof event.event_ts === 'string' &&
            Date.parse(event.event_ts) >= sinceMs,
        );
      }
      // BLOCK-6 (Codex R1): read REAL outbox counts via a pure read-only
      // store (readOnly: true — zero writes) when AGENT_OUTBOX_PATH /
      // FEISHU_OUTBOX_PATH / config.outboxPath is configured, and pass them
      // into computeDecisionMetrics.
      let outboxStatus = null;
      const outboxPath = resolveOptionalPath(
        ['AGENT_OUTBOX_PATH', 'FEISHU_OUTBOX_PATH'],
        configuredConfig?.outboxPath,
        resolveOutboxPath,
      );
      if (outboxPath) {
        try {
          const { createOutboxStore } = await import('./outbox-store.mjs');
          const store = createOutboxStore({
            filePath: outboxPath,
            readOnly: true,
          });
          outboxStatus = store.status();
        } catch { /* outbox unavailable — metrics proceed without it */ }
      }
      const metrics = computeDecisionMetrics({
        events,
        outboxStatus,
        corruptLinesSkipped,
      });
      return { tool: 'get_decision_metrics', ...metrics };
    } catch (error) {
      return {
        ok: false,
        code: 'STORE_ERROR',
        tool: 'get_decision_metrics',
        message: scrubText(
          error?.message ?? 'decision metrics failed',
          secrets,
        ).split(/\r?\n/)[0],
      };
    }
  };

  const runWaitTool = async (args) => {
    const timeoutMs =
      args.timeout_ms === undefined
        ? WAIT_FOR_DECISION_DEFAULT_TIMEOUT_MS
        : args.timeout_ms;
    if (
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 0 ||
      timeoutMs > WAIT_FOR_DECISION_MAX_TIMEOUT_MS
    ) {
      return invalidToolArguments('wait_for_decision', [
        {
          path: 'arguments.timeout_ms',
          why: `must be an integer between 0 and ${WAIT_FOR_DECISION_MAX_TIMEOUT_MS}`,
        },
      ]);
    }
    const pollIntervalMs =
      args.poll_interval_ms === undefined
        ? WAIT_FOR_DECISION_DEFAULT_POLL_INTERVAL_MS
        : args.poll_interval_ms;
    if (
      !Number.isInteger(pollIntervalMs) ||
      pollIntervalMs < WAIT_FOR_DECISION_MIN_POLL_INTERVAL_MS ||
      pollIntervalMs > WAIT_FOR_DECISION_MAX_POLL_INTERVAL_MS
    ) {
      return invalidToolArguments('wait_for_decision', [
        {
          path: 'arguments.poll_interval_ms',
          why: `must be an integer between ${WAIT_FOR_DECISION_MIN_POLL_INTERVAL_MS} and ${WAIT_FOR_DECISION_MAX_POLL_INTERVAL_MS}`,
        },
      ]);
    }
    let storePath;
    try {
      storePath = resolveStorePath(args.store_path);
    } catch (error) {
      return {
        ok: false,
        code: 'STORE_ERROR',
        tool: 'wait_for_decision',
        found: false,
        request_id: args.request_id,
        timed_out: false,
        message: scrubText(
          error?.message ?? 'decision store resolution failed',
          activeSecrets(),
        ).split(/\r?\n/)[0],
      };
    }
    const rawClock =
      typeof serverOptions.waitNow === 'function'
        ? serverOptions.waitNow
        : typeof serverOptions.now === 'function'
          ? serverOptions.now
          : null;
    const waitNow = () => {
      if (!rawClock) return Date.now();
      try {
        const value = rawClock();
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (value instanceof Date) {
          const ms = value.getTime();
          if (Number.isFinite(ms)) return ms;
        }
      } catch {
        // Fall back to the wall clock for unusable injected clocks.
      }
      return Date.now();
    };
    const waitSleep =
      typeof serverOptions.waitSleep === 'function'
        ? serverOptions.waitSleep
        : typeof serverOptions.sleep === 'function'
          ? serverOptions.sleep
          : undefined;
    return waitForDecision({
      requestId: args.request_id,
      storePath,
      timeoutMs,
      pollIntervalMs,
      now: waitNow,
      ...(waitSleep ? { sleep: waitSleep } : {}),
    });
  };

  const runPeekInboundTool = async (args) => {
    const tool = 'peek_inbound_inbox';
    if (
      args.limit !== undefined &&
      (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 500)
    ) {
      return invalidToolArguments(tool, [
        { path: 'arguments.limit', why: 'must be an integer between 1 and 500' },
      ]);
    }
    const opened = openInboxForTool(tool, false);
    if (!opened.ok) return opened.payload;
    try {
      const result = peekInboundQueue({
        inbox: opened.inbox,
        chatId: args.chat_id,
        limit: args.limit ?? 50,
      });
      return {
        ok: true,
        configured: true,
        mode: 'peek',
        batches: result.batches,
        total_batches: result.total_batches,
        truncated: result.truncated,
      };
    } catch (error) {
      return mapInboxToolError(tool, error);
    }
  };

  const runClaimInboundTool = async (args) => {
    const tool = 'claim_inbound_batch';
    if (
      args.limit !== undefined &&
      (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50)
    ) {
      return invalidToolArguments(tool, [
        { path: 'arguments.limit', why: 'must be an integer between 1 and 50' },
      ]);
    }
    const opened = openInboxForTool(tool, false);
    if (!opened.ok) return opened.payload;
    try {
      const result = claimInboundQueue({
        inbox: opened.inbox,
        chatId: args.chat_id,
        limit: args.limit ?? 1,
        at: inboxNow(),
      });
      return {
        ok: true,
        configured: true,
        mode: 'claim',
        batches: result.batches,
        claimed_count: result.claimed_count,
      };
    } catch (error) {
      return mapInboxToolError(tool, error);
    }
  };

  const runAckInboundTool = async (args) => {
    const tool = 'ack_inbound_messages';
    const errors = [];
    const messageIds = [];
    const seen = new Set();
    if (!Array.isArray(args.message_ids) || args.message_ids.length < 1 || args.message_ids.length > 500) {
      errors.push({ path: 'arguments.message_ids', why: 'must contain 1..500 message ids' });
    } else {
      for (let index = 0; index < args.message_ids.length; index += 1) {
        const id = args.message_ids[index];
        if (
          typeof id !== 'string' ||
          id.length < 1 ||
          id.length > 256 ||
          id.trim() === '' ||
          CONTROL_CHAR_RE.test(id)
        ) {
          errors.push({ path: `arguments.message_ids[${index}]`, why: 'must be a non-blank message id without control characters' });
          continue;
        }
        if (!seen.has(id)) {
          seen.add(id);
          messageIds.push(id);
        }
      }
    }
    if (args.lease_id !== undefined) {
      if (
        typeof args.lease_id !== 'string' ||
        args.lease_id.length < 1 ||
        args.lease_id.length > 128 ||
        args.lease_id.trim() === '' ||
        CONTROL_CHAR_RE.test(args.lease_id)
      ) {
        errors.push({ path: 'arguments.lease_id', why: 'must be a non-blank lease id of at most 128 characters without control characters' });
      }
    }
    if (errors.length > 0) return invalidToolArguments(tool, errors);
    const opened = openInboxForTool(tool, false);
    if (!opened.ok) return opened.payload;
    try {
      const envelope = ackInboundQueue({
        inbox: opened.inbox,
        messageIds,
        leaseId: args.lease_id,
        at: inboxNow(),
      });
      return { ...envelope, mode: 'ack', configured: true };
    } catch (error) {
      return mapInboxToolError(tool, error);
    }
  };

  const toolHandlers = {
    list_decision_templates: async () => listTemplatesPayload(),
    get_decision_template_schema: async (args) => getTemplateSchema(args),
    get_ui_blocks_schema: async () => getBlocksSchema(),
    send_decision_card: async (args) => sendDecisionCard(args),
    invalidate_decision_card: async (args) =>
      runLifecycleTool('invalidate_decision_card', 'invalidate', args),
    cancel_decision_card: async (args) =>
      runLifecycleTool('cancel_decision_card', 'cancel', args),
    mark_decision_applied: async (args) =>
      runExecutionTool('mark_decision_applied', 'apply', args),
    mark_decision_failed: async (args) =>
      runExecutionTool('mark_decision_failed', 'fail', args),
    get_decision_status: async (args) => runStatusTool(args),
    get_decision_metrics: async (args) => runMetricsTool(args),
    wait_for_decision: async (args) => runWaitTool(args),
    peek_inbound_inbox: async (args) => runPeekInboundTool(args),
    claim_inbound_batch: async (args) => runClaimInboundTool(args),
    ack_inbound_messages: async (args) => runAckInboundTool(args),
  };

  const rawHandleMessage = async (message) => {
    if (!isPlainObject(message)) {
      return rpcError(null, -32600, 'Invalid Request');
    }
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
    const id = hasId ? message.id : undefined;
    if (
      hasId &&
      !(
        typeof id === 'string' ||
        typeof id === 'number' ||
        id === null
      )
    ) {
      return rpcError(null, -32600, 'Invalid Request');
    }
    if (
      message.jsonrpc !== '2.0' ||
      typeof message.method !== 'string' ||
      message.method === ''
    ) {
      return rpcError(hasId ? id : null, -32600, 'Invalid Request');
    }

    const { method, params } = message;
    if (method === 'notifications/initialized') {
      if (params !== undefined && !isPlainObject(params)) {
        return rpcError(hasId ? id : null, -32602, 'Invalid params');
      }
      return hasId ? { jsonrpc: '2.0', id, result: {} } : null;
    }
    if (!hasId) {
      // JSON-RPC notifications never receive a response.
      return null;
    }
    if (method === 'initialize') {
      if (params !== undefined && !isPlainObject(params)) {
        return rpcError(id, -32602, 'Invalid params');
      }
      const protocolVersion =
        typeof params?.protocolVersion === 'string' &&
        params.protocolVersion.trim() !== ''
          ? params.protocolVersion
          : '2024-11-05';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: MCP_SERVER_NAME,
            version: MCP_SERVER_VERSION,
          },
          instructions:
            'Call list_decision_templates/get_decision_template_schema/get_ui_blocks_schema before send_decision_card. Use built-in templates pr-review (PR Review), contract-change (Gate 1), tech-decision (architecture), execution-blocked (unblock plan), info-request (information gathering), resource-coordination (resource allocation), risk-authorization (production risk), release-approval (gate + rollback), or an external template; dry_run:true for credential-free previews, and retry with the return of MISSING_REQUIRED_EVIDENCE. Default allow_input is false. Use invalidate_decision_card / cancel_decision_card to lock superseded or withdrawn pending decisions. A resolved decision is not execution success: use mark_decision_applied / mark_decision_failed to record the applied/failed execution receipt (idempotent with execution_id, dry_run:true previews without credentials), and get_decision_status for pure-read status. Use wait_for_decision to await local resolution after send_decision_card when running with local HITL (agent-lark-bridge --local-hitl): it polls the shared local store without network or credentials; keep timeout_ms short and re-call if needed. Use peek_inbound_inbox / claim_inbound_batch / ack_inbound_messages for local durable inbox drain (Doorbell + Pull/Ack); Webhook is a doorbell only and gateway idempotency keys do not rotate.',
        },
      };
    }
    if (method === 'ping') {
      if (params !== undefined && !isPlainObject(params)) {
        return rpcError(id, -32602, 'Invalid params');
      }
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      if (params !== undefined && !isPlainObject(params)) {
        return rpcError(id, -32602, 'Invalid params');
      }
      return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    }
    if (method === 'tools/call') {
      if (!isPlainObject(params) || typeof params.name !== 'string') {
        return rpcError(id, -32602, 'Invalid params');
      }
      const tool = MCP_TOOLS.find((entry) => entry.name === params.name);
      if (!tool) {
        return rpcError(id, -32602, `Unknown tool: ${params.name}`, {
          code: 'UNKNOWN_TOOL',
          available_tools: MCP_TOOLS.map((entry) => entry.name),
        });
      }
      const args =
        params.arguments === undefined ? {} : params.arguments;
      if (!isPlainObject(args)) {
        return rpcError(id, -32602, 'Invalid params: arguments must be an object');
      }
      let schemaArgs = args;
      if (
        tool.name === 'mark_decision_applied' ||
        tool.name === 'mark_decision_failed'
      ) {
        const scrubForSchema = (value) =>
          typeof value === 'string'
            ? redactSensitiveText(scrubText(value, activeSecrets()))
            : value;
        const summary = scrubForSchema(args.summary);
        const reportedBy = scrubForSchema(args.reported_by);
        if (summary !== args.summary || reportedBy !== args.reported_by) {
          schemaArgs = { ...args };
          if (Object.prototype.hasOwnProperty.call(args, 'summary')) {
            schemaArgs.summary = summary;
          }
          if (Object.prototype.hasOwnProperty.call(args, 'reported_by')) {
            schemaArgs.reported_by = reportedBy;
          }
        }
      }
      const argErrors = validateSchema(tool.inputSchema, schemaArgs, 'arguments', []);
      if (argErrors.length > 0) {
        const invalid = invalidToolArguments(tool.name, argErrors);
        if (
          tool.name === 'mark_decision_applied' ||
          tool.name === 'mark_decision_failed' ||
          tool.name === 'get_decision_status'
        ) {
          if (typeof args.request_id === 'string') {
            invalid.request_id = args.request_id;
          }
          invalid.message = 'Invalid tool arguments.';
        }
        return {
          jsonrpc: '2.0',
          id,
          result: toolResult(
            sanitizeToolPayload(invalid, true),
            true,
          ),
        };
      }
      let payload;
      try {
        payload = await toolHandlers[tool.name](args);
      } catch (error) {
        payload = {
          ok: false,
          code: 'INTERNAL_ERROR',
          tool: tool.name,
          message: scrubText(
            error?.message ?? 'internal error',
            activeSecrets(),
          ).split('\n')[0],
        };
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        payload = {
          ok: false,
          code: 'INTERNAL_ERROR',
          tool: tool.name,
          message: 'tool returned an invalid result',
        };
      }
      const isError = payload?.ok === false;
      const safePayload = sanitizeToolPayload(payload, isError);
      return {
        jsonrpc: '2.0',
        id,
        result: toolResult(safePayload, isError),
      };
    }
    return rpcError(id, -32601, 'Method not found');
  };

  const handleMessage = async (message) => {
    try {
      const response = await rawHandleMessage(message);
      if (!response || typeof response !== 'object') return response;
      if (response.error && typeof response.error === 'object') {
        return { ...response, error: sanitizeRpcError(response.error) };
      }
      return response;
    } catch (error) {
      const hasValidId =
        isPlainObject(message) &&
        Object.prototype.hasOwnProperty.call(message, 'id') &&
        (typeof message.id === 'string' ||
          typeof message.id === 'number' ||
          message.id === null);
      return {
        jsonrpc: '2.0',
        id: hasValidId ? message.id : null,
        error: sanitizeRpcError({
          code: -32603,
          message: `Internal error: ${scrubText(
            error?.message ?? 'unexpected failure',
            activeSecrets(),
          ).split(/\r?\n/)[0]}`,
        }),
      };
    }
  };

  const handleLine = async (line) => {
    const text = typeof line === 'string' ? line : String(line);
    if (Buffer.byteLength(text, 'utf8') > MAX_MCP_LINE_BYTES) {
      return lineTooLargeError();
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return rpcError(null, -32700, 'Parse error');
    }
    return handleMessage(parsed);
  };

  return Object.freeze({
    handleMessage,
    handleLine,
    tools: MCP_TOOLS,
    serverInfo: Object.freeze({
      name: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
    }),
  });
}

function hasOwnInput(args) {
  return Object.prototype.hasOwnProperty.call(args, 'input');
}

/**
 * Run the lightweight MCP server over newline-delimited stdio.
 * Handles partial chunks, CRLF, malformed JSON lines and a final EOF line.
 */
export async function runMcpStdio(options = {}) {
  const {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    ...serverOptions
  } = options;
  let server;
  try {
    server = createMcpServer(serverOptions);
  } catch (error) {
    const env = serverOptions.env ?? process.env;
    const configuredConfig = isPlainObject(serverOptions.config)
      ? serverOptions.config
      : null;
    const secrets = normalizeSecrets(
      collectSecrets(env, configuredConfig, serverOptions.secrets),
    );
    const rawMessage =
      error instanceof ExternalTemplateLoadError
        ? error.message
        : error instanceof Error
          ? error.message
          : 'startup failed';
    const line = sanitizeTemplateDiagnostic(
      `agent-lark-mcp: ${rawMessage}`,
      secrets,
    );
    if (stderr && typeof stderr.write === 'function') {
      try {
        stderr.write(`${line}\n`);
      } catch {
        // stderr write failure must not alter the non-zero startup result.
      }
    }
    return 1;
  }
  if (!stdin || typeof stdin[Symbol.asyncIterator] !== 'function') {
    return 1;
  }

  let parts = [];
  let bufferedBytes = 0;
  let discarding = false;
  const writeResponse = (response) => {
    if (response === null || response === undefined) return;
    stdout.write(`${JSON.stringify(response)}\n`);
  };
  const resetLine = () => {
    parts = [];
    bufferedBytes = 0;
  };
  const processCompleteLine = async (lineBytes) => {
    let line = lineBytes.toString('utf8');
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.trim() === '') return;
    writeResponse(await server.handleLine(line));
  };

  try {
    for await (const chunk of stdin) {
      const buffer =
        typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : Buffer.isBuffer(chunk)
            ? chunk
            : Buffer.from(chunk);
      let offset = 0;
      while (offset < buffer.length) {
        const newlineIndex = buffer.indexOf(0x0a, offset);
        const segmentEnd = newlineIndex === -1 ? buffer.length : newlineIndex;
        const segment = buffer.subarray(offset, segmentEnd);
        if (!discarding) {
          if (bufferedBytes + segment.length > MAX_MCP_LINE_BYTES) {
            // Discard the oversized frame immediately instead of retaining an
            // unbounded line; keep consuming until its newline terminator.
            discarding = true;
            resetLine();
          } else if (segment.length > 0) {
            // Copy the bounded segment so a small pending line never pins a
            // much larger incoming chunk buffer in memory.
            parts.push(Buffer.from(segment));
            bufferedBytes += segment.length;
          }
        }
        if (newlineIndex === -1) break;
        if (discarding) {
          writeResponse(lineTooLargeError());
          discarding = false;
          resetLine();
        } else {
          const lineBytes =
            parts.length === 1
              ? parts[0]
              : Buffer.concat(parts, bufferedBytes);
          resetLine();
          await processCompleteLine(lineBytes);
        }
        offset = newlineIndex + 1;
      }
    }
    if (discarding) {
      writeResponse(lineTooLargeError());
    } else if (bufferedBytes > 0 || parts.length > 0) {
      const lineBytes =
        parts.length === 1 ? parts[0] : Buffer.concat(parts, bufferedBytes);
      resetLine();
      await processCompleteLine(lineBytes);
    }
    return 0;
  } catch {
    return 1;
  }
}
