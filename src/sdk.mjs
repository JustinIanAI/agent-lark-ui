/**
 * Official Lark/Feishu SDK helpers.
 *
 * The SDK is loaded dynamically so config-only tests and `--help` do not need
 * the dependency installed, and so failures produce a clear message.
 */

export const SDK_PACKAGE = '@larksuiteoapi/node-sdk';

export async function loadSdk() {
  try {
    return await import(SDK_PACKAGE);
  } catch (error) {
    const wrapped = new Error(
      `Cannot load ${SDK_PACKAGE}. Run "npm install" first.`,
    );
    wrapped.cause = error;
    throw wrapped;
  }
}

/**
 * Map bridge log levels onto SDK logger levels.
 * @param {object} sdk imported SDK module
 * @param {string} level
 */
export function toSdkLoggerLevel(sdk, level) {
  const levels = sdk?.LoggerLevel ?? {};
  switch (level) {
    case 'debug':
      return levels.debug ?? 4;
    case 'warn':
      return levels.warn ?? 2;
    case 'error':
      return levels.error ?? 1;
    case 'silent':
      return levels.fatal ?? 0;
    case 'info':
    default:
      return levels.info ?? 3;
  }
}

/**
 * Map the configured `FEISHU_DOMAIN` value onto the SDK domain enum.
 *
 * Only an explicit `lark` configuration touches `sdk.Domain.Lark`; the
 * default (`feishu`/unset) keeps working with SDK fakes that only expose
 * `Domain.Feishu`.
 *
 * @param {object} sdk imported SDK module
 * @param {{feishuDomain?: string}} [config]
 */
export function resolveSdkDomain(sdk, config) {
  if (config?.feishuDomain === 'lark') {
    if (!sdk?.Domain || sdk.Domain.Lark === undefined) {
      throw new Error('SDK Domain.Lark is unavailable');
    }
    return sdk.Domain.Lark;
  }
  return sdk?.Domain?.Feishu;
}

/** Default per-request HTTP timeout (ms) applied to Feishu/Lark SDK clients. */
export const DEFAULT_FEISHU_API_TIMEOUT_MS = 15_000;

const HTTP_INSTANCE_NO_BODY_METHODS = ['get', 'delete', 'head', 'options'];
const HTTP_INSTANCE_BODY_METHODS = ['post', 'put', 'patch'];

function resolveApiTimeoutMs(value) {
  return Number.isSafeInteger(value) && value > 0
    ? value
    : DEFAULT_FEISHU_API_TIMEOUT_MS;
}

/**
 * Wrap a Feishu SDK `HttpInstance` (typically `sdk.defaultHttpInstance`) in a
 * thin adapter that merges a bounded `timeout` into every request without
 * mutating shared SDK defaults or adding automatic retries.
 *
 * @param {object|Function} baseHttpInstance
 * @param {number} [timeoutMs]
 * @returns {object}
 */
export function createTimeoutHttpInstance(
  baseHttpInstance,
  timeoutMs = DEFAULT_FEISHU_API_TIMEOUT_MS,
) {
  const effectiveTimeout = resolveApiTimeoutMs(timeoutMs);
  const withTimeout = (opts) => {
    if (opts && typeof opts === 'object') {
      return opts.timeout === undefined || opts.timeout === null || opts.timeout === 0
        ? { ...opts, timeout: effectiveTimeout }
        : opts;
    }
    return { timeout: effectiveTimeout };
  };

  const adapter = {};
  if (typeof baseHttpInstance?.request === 'function') {
    adapter.request = (opts) => baseHttpInstance.request(withTimeout(opts));
  }
  for (const method of HTTP_INSTANCE_NO_BODY_METHODS) {
    if (typeof baseHttpInstance?.[method] === 'function') {
      adapter[method] = (url, opts) =>
        baseHttpInstance[method](url, withTimeout(opts));
    }
  }
  for (const method of HTTP_INSTANCE_BODY_METHODS) {
    if (typeof baseHttpInstance?.[method] === 'function') {
      adapter[method] = (url, data, opts) =>
        baseHttpInstance[method](url, data, withTimeout(opts));
    }
  }
  return adapter;
}

/**
 * Create a Feishu/Lark client (default `open.feishu.cn`; `lark` selects the
 * international endpoint).
 *
 * @param {object} sdk imported SDK module
 * @param {{appId: string, appSecret: string, logLevel?: string, feishuDomain?: string, feishuApiTimeoutMs?: number}} config
 */
export function createFeishuClient(sdk, config) {
  const options = {
    appId: config.appId,
    appSecret: config.appSecret,
    domain: resolveSdkDomain(sdk, config),
    loggerLevel: toSdkLoggerLevel(sdk, config.logLevel),
  };
  const baseHttp = sdk?.defaultHttpInstance;
  if (
    baseHttp &&
    (typeof baseHttp === 'object' || typeof baseHttp === 'function') &&
    typeof baseHttp.request === 'function'
  ) {
    options.httpInstance = createTimeoutHttpInstance(
      baseHttp,
      config?.feishuApiTimeoutMs,
    );
  }
  return new sdk.Client(options);
}
