/**
 * MCP handler for `wait_for_decision` (local-only, credential-free polling).
 */

import {
  WAIT_FOR_DECISION_DEFAULT_POLL_INTERVAL_MS,
  WAIT_FOR_DECISION_DEFAULT_TIMEOUT_MS,
  WAIT_FOR_DECISION_MAX_POLL_INTERVAL_MS,
  WAIT_FOR_DECISION_MAX_TIMEOUT_MS,
  WAIT_FOR_DECISION_MIN_POLL_INTERVAL_MS,
  storeErrorPayload,
  tooManyWaitersPayload,
  waitForDecision,
} from '../../mcp-wait.mjs';
import { scrubConfiguredSecrets } from '../../secret-scrub.mjs';
import { McpPathContainmentError } from '../path-containment.mjs';
import { invalidToolArguments } from '../validator.mjs';
import { DEFAULT_MAX_RETAINED_STORES, createWaitBroker } from '../wait-broker.mjs';

export const DEFAULT_MAX_CONCURRENT_WAITERS = 128;

function resolveMaxRetainedStores(serverOptions) {
  if (Number.isInteger(serverOptions?.maxRetainedStores) && serverOptions.maxRetainedStores > 0) {
    return serverOptions.maxRetainedStores;
  }
  return DEFAULT_MAX_RETAINED_STORES;
}

function resolveMaxConcurrentWaiters(serverOptions, env) {
  if (Number.isInteger(serverOptions?.maxConcurrentWaiters) && serverOptions.maxConcurrentWaiters > 0) {
    return serverOptions.maxConcurrentWaiters;
  }
  const rawEnv = env?.AGENT_LARK_MCP_MAX_CONCURRENT_WAITERS;
  if (typeof rawEnv === 'string' && /^\d+$/.test(rawEnv.trim())) {
    const parsed = Number.parseInt(rawEnv.trim(), 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_MAX_CONCURRENT_WAITERS;
}

export function createWaitHandler(ctx) {
  const {
    env,
    serverOptions,
    resolveStorePath,
    sanitizer: { activeSecrets },
  } = ctx;

  const waitBroker =
    serverOptions?.waitBroker && typeof serverOptions.waitBroker.acquire === 'function'
      ? serverOptions.waitBroker
      : createWaitBroker({
          retainStores: true,
          maxRetainedStores: resolveMaxRetainedStores(serverOptions),
        });
  const maxConcurrentWaiters = resolveMaxConcurrentWaiters(serverOptions, env);
  let activeWaiters = 0;

  return async function runWaitTool(args, callContext = {}) {
    const timeoutMs = args.timeout_ms === undefined ? WAIT_FOR_DECISION_DEFAULT_TIMEOUT_MS : args.timeout_ms;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > WAIT_FOR_DECISION_MAX_TIMEOUT_MS) {
      return invalidToolArguments('wait_for_decision', [
        {
          path: 'arguments.timeout_ms',
          why: `must be an integer between 0 and ${WAIT_FOR_DECISION_MAX_TIMEOUT_MS}`,
        },
      ]);
    }
    const pollIntervalMs =
      args.poll_interval_ms === undefined ? WAIT_FOR_DECISION_DEFAULT_POLL_INTERVAL_MS : args.poll_interval_ms;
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
      if (error instanceof McpPathContainmentError) {
        return invalidToolArguments('wait_for_decision', [{ path: error.field, why: error.why }]);
      }
      const scrubbedMessage = scrubConfiguredSecrets(
        error?.message ?? 'decision store resolution failed',
        activeSecrets(),
      ).split(/\r?\n/)[0];
      return storeErrorPayload({
        requestId: args.request_id,
        error: new Error(scrubbedMessage),
        waitedMs: 0,
        pollCount: 0,
      });
    }
    if (activeWaiters >= maxConcurrentWaiters) {
      return tooManyWaitersPayload({
        requestId: args.request_id,
        maxConcurrentWaiters,
        activeWaiters,
      });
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

    activeWaiters += 1;
    try {
      return await waitForDecision({
        requestId: args.request_id,
        storePath,
        timeoutMs,
        pollIntervalMs,
        now: waitNow,
        waitBroker,
        ...(callContext?.signal ? { signal: callContext.signal } : {}),
        ...(waitSleep ? { sleep: waitSleep } : {}),
      });
    } finally {
      activeWaiters -= 1;
    }
  };
}
