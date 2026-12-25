/**
 * MCP handler for `wait_for_decision` (local-only, credential-free polling).
 */

import {
  WAIT_FOR_DECISION_DEFAULT_POLL_INTERVAL_MS,
  WAIT_FOR_DECISION_DEFAULT_TIMEOUT_MS,
  WAIT_FOR_DECISION_MAX_POLL_INTERVAL_MS,
  WAIT_FOR_DECISION_MAX_TIMEOUT_MS,
  WAIT_FOR_DECISION_MIN_POLL_INTERVAL_MS,
  getDecisionWaitCoordinator,
  storeErrorPayload,
  waitForDecision,
} from '../../mcp-wait.mjs';
import { scrubConfiguredSecrets } from '../../secret-scrub.mjs';
import { McpPathContainmentError } from '../path-containment.mjs';
import { invalidToolArguments } from '../validator.mjs';

export function createWaitHandler(ctx) {
  const {
    serverOptions,
    resolveStorePath,
    sanitizer: { activeSecrets },
  } = ctx;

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
    const waitLoadStatus =
      typeof serverOptions.waitLoadStatus === 'function'
        ? serverOptions.waitLoadStatus
        : typeof serverOptions.loadStatus === 'function'
          ? serverOptions.loadStatus
          : undefined;
    const waitSleep =
      typeof serverOptions.waitSleep === 'function'
        ? serverOptions.waitSleep
        : typeof serverOptions.sleep === 'function'
          ? serverOptions.sleep
          : undefined;
    const waitCoordinator =
      waitLoadStatus || waitSleep
        ? serverOptions.waitCoordinator
        : (serverOptions.waitCoordinator ?? getDecisionWaitCoordinator(storePath));
    return waitForDecision({
      requestId: args.request_id,
      storePath,
      timeoutMs,
      pollIntervalMs,
      now: waitNow,
      ...(callContext?.signal ? { signal: callContext.signal } : {}),
      ...(waitLoadStatus ? { loadStatus: waitLoadStatus } : {}),
      ...(waitSleep ? { sleep: waitSleep } : {}),
      ...(waitCoordinator ? { coordinator: waitCoordinator } : {}),
    });
  };
}
