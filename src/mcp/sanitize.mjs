/**
 * Secret collection, filesystem path scrubbing, and payload sanitization
 * helpers for the local MCP server.
 */

import path from 'node:path';

import { scrubConfiguredSecrets } from '../security/redact.mjs';
import {
  sanitizeTemplateDiagnostic,
  sanitizeTemplatePayload,
} from '../templates/sanitize.mjs';
import { isPlainObject } from './validator.mjs';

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

export function normalizeSecrets(values) {
  return [...new Set(
    values.filter((value) => typeof value === 'string' && value.length > 0),
  )].sort((left, right) => right.length - left.length);
}

export function collectInboxPathForms(env, config) {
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

export function collectSecrets(env, config, extra = []) {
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

export function scrubText(value, secrets) {
  return scrubConfiguredSecrets(value, secrets);
}

const FILESYSTEM_PATH_LEAK_RE =
  /(^|[\s"'(=:[{])(?:[A-Za-z]:[\\/]|\/)(?:[^\s"'`<>|,;:()[\]{}]+)/g;

export function scrubFilesystemPaths(value) {
  return String(value).replace(FILESYSTEM_PATH_LEAK_RE, '$1[REDACTED_PATH]');
}

export function sanitizeDeepValue(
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
      cloned.push(
        sanitizeDeepValue(
          item,
          secrets,
          { singleLine, omitStack, diagnostic },
          seen,
        ),
      );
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
        value: sanitizeDeepValue(
          item,
          secrets,
          { singleLine, omitStack, diagnostic },
          seen,
        ),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return cloned;
  }
  return value;
}

export function createSanitizer({ env, configuredConfig, extraSecrets }) {
  const discoveredSecrets = new Set(
    collectSecrets(env, configuredConfig, extraSecrets),
  );

  const rememberConfig = (config) => {
    for (const secret of collectSecrets(env, config, extraSecrets)) {
      discoveredSecrets.add(secret);
    }
  };

  const activeSecrets = () =>
    normalizeSecrets([
      ...discoveredSecrets,
      ...collectSecrets(env, configuredConfig, extraSecrets),
    ]);

  const sanitizeToolPayload = (payload, isError) =>
    sanitizeDeepValue(
      payload,
      activeSecrets(),
      isError ? { singleLine: true, omitStack: true, diagnostic: true } : {},
    );

  const sanitizeRpcError = (error) =>
    sanitizeDeepValue(error, activeSecrets(), {
      singleLine: true,
      omitStack: true,
      diagnostic: true,
    });

  const scrubInboxErrorText = (value) =>
    scrubFilesystemPaths(scrubText(value, activeSecrets())).split(/\r?\n/)[0];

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

  return {
    rememberConfig,
    activeSecrets,
    sanitizeToolPayload,
    sanitizeRpcError,
    scrubInboxErrorText,
    safeTemplateName,
    sanitizeTemplateOutward,
    sanitizeTemplateErrorEnvelope,
  };
}
