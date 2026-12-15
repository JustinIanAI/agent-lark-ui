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
 * Create a domestic-Feishu client (`open.feishu.cn`).
 *
 * @param {object} sdk imported SDK module
 * @param {{appId: string, appSecret: string, logLevel?: string}} config
 */
export function createFeishuClient(sdk, config) {
  return new sdk.Client({
    appId: config.appId,
    appSecret: config.appSecret,
    domain: sdk.Domain.Feishu,
    loggerLevel: toSdkLoggerLevel(sdk, config.logLevel),
  });
}
