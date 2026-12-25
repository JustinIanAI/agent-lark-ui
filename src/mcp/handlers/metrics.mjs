/**
 * MCP handler for `get_decision_metrics` (credential-free, read-only by default).
 */

import path from 'node:path';

import {
  computeDecisionMetrics,
  createAuditLog,
  reconcileFromStoreAsync,
} from '../../audit-metrics.mjs';
import { resolveAuditPath, resolveOutboxPath } from '../../config.mjs';
import { scrubConfiguredSecrets } from '../../secret-scrub.mjs';
import { invalidToolArguments } from '../validator.mjs';

export function createMetricsHandler(ctx) {
  const {
    env,
    configuredConfig,
    serverOptions,
    clock,
    resolveStorePath,
    sanitizer: { activeSecrets },
  } = ctx;

  return async function runMetricsTool(args) {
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
          return path.resolve(
            serverOptions.cwd ?? process.cwd(),
            env_[key].trim(),
          );
        }
      }
      if (typeof configValue === 'string' && configValue.trim() !== '') {
        return path.resolve(
          serverOptions.cwd ?? process.cwd(),
          configValue.trim(),
        );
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
    const scrubber = (text) => scrubConfiguredSecrets(text, secrets);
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
        const stats = await auditLog.readEventsWithStatsAsync();
        events = stats.events;
        corruptLinesSkipped = stats.corrupt_lines_skipped;
      }
      if (args.reconcile === true && auditLog) {
        const { HitlRequestStore } = await import('../../hitl-store.mjs');
        const hitlStore = new HitlRequestStore({
          filePath: storePath,
          now: clock,
        });
        const reconciled = await reconcileFromStoreAsync({
          store: hitlStore,
          auditLog,
          now: clock,
          existingEvents: events,
        });
        if (reconciled.events.length > 0) {
          events = [...events, ...reconciled.events];
        }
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
          const { createOutboxStore } = await import('../../outbox-store.mjs');
          const store = createOutboxStore({
            filePath: outboxPath,
            readOnly: true,
          });
          outboxStatus = store.status();
        } catch {
          // Outbox unavailable — metrics proceed without it.
        }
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
        message: scrubConfiguredSecrets(
          error?.message ?? 'decision metrics failed',
          secrets,
        ).split(/\r?\n/)[0],
      };
    }
  };
}
