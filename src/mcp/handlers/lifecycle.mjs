/**
 * MCP handlers for decision lifecycle, execution receipts, and status reads:
 *   - invalidate_decision_card
 *   - cancel_decision_card
 *   - mark_decision_applied
 *   - mark_decision_failed
 *   - get_decision_status
 */

import { loadConfig } from '../../config.mjs';
import {
  getDecisionStatus,
  updateDecisionExecution,
  updateDecisionLifecycle,
  validateDecisionExecutionInput,
} from '../../decision-delivery.mjs';
import { scrubConfiguredSecrets } from '../../secret-scrub.mjs';
import { invalidToolArguments } from '../validator.mjs';

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

export function createLifecycleHandlers(ctx) {
  const {
    env,
    configuredConfig,
    serverOptions,
    clock,
    resolveStorePath,
    hasChannel,
    resolveChannel,
    sanitizer: { rememberConfig, activeSecrets },
  } = ctx;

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
          message: scrubConfiguredSecrets(
            error?.message ?? 'decision store error',
            activeSecrets(),
          ).split('\n')[0],
        };
      }
    }

    const hasPreRegisteredChannel =
      typeof hasChannel === 'function' && hasChannel();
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
      if (!hasPreRegisteredChannel) {
        return {
          ok: false,
          code: 'CONFIG_ERROR',
          tool: toolName,
          request_id: requestId,
          message: scrubConfiguredSecrets(
            error?.message ?? 'configuration error',
            baseSecrets,
          ).split('\n')[0],
        };
      }
    }

    const secrets = activeSecrets();
    let channel;
    try {
      channel = await resolveChannel({ config, secrets });
    } catch (error) {
      return {
        ok: false,
        code: 'CHANNEL_INIT_ERROR',
        tool: toolName,
        request_id: requestId,
        message: scrubConfiguredSecrets(
          error?.message ?? 'channel initialization failed',
          secrets,
        ).split('\n')[0],
      };
    }

    try {
      const result = await updateDecisionLifecycle({
        channel,
        storePath,
        requestId,
        action,
        reason,
        dryRun: false,
        now: clock,
      });
      if (typeof result?.patch_error === 'string') {
        result.patch_error = scrubConfiguredSecrets(result.patch_error, secrets).split(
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
        message: scrubConfiguredSecrets(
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
          message: scrubConfiguredSecrets(
            error?.message ?? 'decision store error',
            activeSecrets(),
          ).split(/\r?\n/)[0],
        };
      }
    }

    const hasPreRegisteredChannel =
      typeof hasChannel === 'function' && hasChannel();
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
      if (!serverOptions.client && !hasPreRegisteredChannel) {
        return {
          ok: false,
          code: 'CONFIG_ERROR',
          tool: toolName,
          request_id: requestId,
          message: scrubConfiguredSecrets(
            error?.message ?? 'configuration error',
            baseSecrets,
          ).split(/\r?\n/)[0],
        };
      }
    }

    const secrets = activeSecrets();
    let channel;
    try {
      channel = await resolveChannel({ config, secrets });
    } catch (error) {
      return {
        ok: false,
        code: 'CHANNEL_INIT_ERROR',
        tool: toolName,
        request_id: requestId,
        message: scrubConfiguredSecrets(
          error?.message ?? 'channel initialization failed',
          secrets,
        ).split(/\r?\n/)[0],
      };
    }

    try {
      const result = await updateDecisionExecution({
        channel,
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
        result.patch_error = scrubConfiguredSecrets(result.patch_error, secrets).split(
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
        message: scrubConfiguredSecrets(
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
        message: scrubConfiguredSecrets(
          error?.message ?? 'decision store error',
          activeSecrets(),
        ).split(/\r?\n/)[0],
      };
    }
  };

  return {
    invalidate_decision_card: async (args) =>
      runLifecycleTool('invalidate_decision_card', 'invalidate', args),
    cancel_decision_card: async (args) =>
      runLifecycleTool('cancel_decision_card', 'cancel', args),
    mark_decision_applied: async (args) =>
      runExecutionTool('mark_decision_applied', 'apply', args),
    mark_decision_failed: async (args) =>
      runExecutionTool('mark_decision_failed', 'fail', args),
    get_decision_status: runStatusTool,
  };
}
