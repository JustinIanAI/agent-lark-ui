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

/**
 * Create a Feishu/Lark client (default `open.feishu.cn`; `lark` selects the
 * international endpoint).
 *
 * @param {object} sdk imported SDK module
 * @param {{appId: string, appSecret: string, logLevel?: string, feishuDomain?: string}} config
 */
export function createFeishuClient(sdk, config) {
  return new sdk.Client({
    appId: config.appId,
    appSecret: config.appSecret,
    domain: resolveSdkDomain(sdk, config),
    loggerLevel: toSdkLoggerLevel(sdk, config.logLevel),
  });
}
