/**
 * Focused CLI mode handlers for `agent-lark-send`.
 *
 * Each mode owns its own presentation/exit-code mapping while delegating
 * validation, five-stage live delivery, and Feishu channel construction to
 * `src/decision-send-service.mjs`, `src/decision-pipeline.mjs`, and
 * `src/channels/feishu-runtime.mjs` (no inline SDK client bootstrapping).
 */

import fs from 'node:fs';
import path from 'node:path';

import { computeDecisionMetrics, createAuditLog } from './audit-metrics.mjs';
import { BLOCKS_SCHEMA } from './blocks.mjs';
import { resolveFeishuChannel } from './channels/feishu-runtime.mjs';
import { UsageError, scrubSecrets } from './cli-helpers.mjs';
import { ConfigError, loadConfig, resolveFeishuDomain } from './config.mjs';
import {
  buildFeedDedupContext,
  compileDecisionPayload,
  decorateDecisionCard,
  resanitizeCompiledPayloadIfNeeded,
  runInboundAckPreflight,
} from './decision-pipeline.mjs';
import {
  collectServiceSecrets,
  getDecisionStatus,
  normalizeServicePatchError,
  updateDecisionExecution,
  updateDecisionLifecycle,
  validateDecisionExecutionInput,
} from './decision-send.mjs';
import { resolveCapabilityProfile } from './decision-send-cli-args.mjs';
import {
  buildCompileFailureEnvelope,
  buildSanitizedCompileFailureEnvelope,
  buildUnknownTemplateEnvelope,
  executeLiveDecisionSend,
  sanitizeReactionOutcome,
} from './decision-send-service.mjs';
import { createFeedDedup } from './feed-dedup.mjs';
import { assertValidDecisionRequest } from './hitl-protocol.mjs';
import { HitlRequestStore } from './hitl-store.mjs';
import { createLogger } from './logger.mjs';
import { createOutboxStore } from './outbox-store.mjs';
import { scrubConfiguredSecrets } from './security/redact.mjs';
import { loadExternalTemplates } from './templates/external-loader.mjs';
import { createTemplateCatalog } from './templates/index.mjs';
import {
  normalizeTemplateSecrets,
  sanitizeTemplateDiagnostic,
  sanitizeTemplatePayload,
} from './templates/sanitize.mjs';
import { getHostRegisteredComposerAdapter } from './ui-composer.mjs';

function resolveAuditLog({ options, env, config = null, now = undefined }) {
  const auditPath =
    options.auditPath ??
    (typeof env.AGENT_LARK_AUDIT_PATH === 'string' && env.AGENT_LARK_AUDIT_PATH.trim() !== ''
      ? env.AGENT_LARK_AUDIT_PATH
      : (config?.auditPath ?? null));
  if (!auditPath) return null;
  const auditSecrets = collectServiceSecrets(env, config);
  return createAuditLog({
    filePath: auditPath,
    ...(now ? { now } : {}),
    scrubber: (text) => scrubConfiguredSecrets(text, auditSecrets),
  });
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
      : (error?.message ?? String(error));
    throw new UsageError(`Invalid DecisionRequest: ${detail}`);
  }
}

export function runStatusMode({ options, storePath, io, stdout, stderrWrite }) {
  const now = io.now ?? (() => new Date().toISOString());
  const result = getDecisionStatus({
    storePath,
    requestId: options.status,
    now,
  });
  if (result.ok) {
    if (options.json) stdout.write(`${JSON.stringify(result)}\n`);
    else {
      stdout.write(
        `Decision ${result.request_id}: ${result.status} (decision_resolved: ${result.decision_resolved})\n`,
      );
      if (result.execution) {
        stdout.write(
          `Execution: ${result.execution.outcome} at ${result.execution.reported_at}${
            result.execution.summary ? ` — ${result.execution.summary}` : ''
          }\n`,
        );
      }
    }
    return 0;
  }
  stderrWrite(`agent-lark-send: ${result.message}`);
  if (options.json) stdout.write(`${JSON.stringify(result)}\n`);
  return 1;
}

export async function runOutboxAndMetricsMode({ options, storePath, io, stdout, stderrWrite }) {
  const now = io.now ?? (() => new Date().toISOString());
  const env = io.env ?? process.env;
  let validatedFeishuDomain = 'feishu';
  if (options.outboxDrain) {
    try {
      validatedFeishuDomain = resolveFeishuDomain({
        env,
        envFile: options.envFile,
      });
    } catch (error) {
      stderrWrite(`agent-lark-send: ${error?.message ?? error}`);
      return error instanceof ConfigError ? 2 : 1;
    }
  }
  let config = null;
  try {
    config = loadConfig({
      env,
      envFile: options.envFile,
      requireWebhook: false,
    });
  } catch {
    config = null;
  }
  const outboxPath =
    options.outboxPath ??
    (typeof env.AGENT_OUTBOX_PATH === 'string' && env.AGENT_OUTBOX_PATH.trim() !== ''
      ? env.AGENT_OUTBOX_PATH
      : (config?.outboxPath ?? storePath.replace(/\.json$/, '.outbox.json')));
  const auditSecrets = collectServiceSecrets(env, config);
  const auditLog = resolveAuditLog({ options, env, config, now });

  if (options.dryRun) {
    stdout.write(`${JSON.stringify({ dry_run: true })}\n`);
    return 0;
  }

  const store = createOutboxStore({
    filePath: outboxPath,
    now,
    readOnly: !options.outboxDrain,
    auditLog,
    scrubber: auditSecrets.length > 0 ? (text) => scrubConfiguredSecrets(text, auditSecrets) : undefined,
  });

  if (options.outboxStatus) {
    const status = store.status();
    if (options.json) stdout.write(`${JSON.stringify(status)}\n`);
    else {
      stdout.write(
        `Outbox: pending=${status.pending} in_flight=${status.in_flight} delivered=${status.delivered} dead_letter=${status.dead_letter} compacted=${status.compacted} corrupt=${status.corrupt}\n`,
      );
    }
    return 0;
  }

  if (options.metrics) {
    let events = [];
    let corruptLinesSkipped = 0;
    if (auditLog) {
      const stats = auditLog.readEventsWithStats();
      events = stats.events;
      corruptLinesSkipped = stats.corrupt_lines_skipped;
    }
    if (options.reconcile && auditLog) {
      const hitlStore = new HitlRequestStore({ filePath: storePath, now });
      const { reconcileFromStore } = await import('./audit-metrics.mjs');
      const { backfilled } = reconcileFromStore({ store: hitlStore, auditLog, now });
      const stats = auditLog.readEventsWithStats();
      events = stats.events;
      corruptLinesSkipped = stats.corrupt_lines_skipped;
      if (!options.json) {
        stderrWrite(`agent-lark-send: reconciled ${backfilled} missing terminal events from store`);
      }
    }
    const metrics = computeDecisionMetrics({
      events,
      corruptLinesSkipped,
      outboxStatus: store.status(),
    });
    if (options.json) stdout.write(`${JSON.stringify(metrics)}\n`);
    else {
      stdout.write(
        `Metrics: closed_loop_rate=${metrics.closed_loop_rate ?? 'null'} outbox_backlog=${metrics.outbox.backlog} unauthorized=${metrics.unauthorized_attempts} response_p50=${metrics.response_latency_ms.p50 ?? 'null'}ms\n`,
      );
    }
    return 0;
  }

  let resolvedOutboxConcurrency = options.outboxConcurrency;
  if (resolvedOutboxConcurrency === undefined) {
    const rawEnvConcurrency =
      typeof env.AGENT_OUTBOX_CONCURRENCY === 'string' && env.AGENT_OUTBOX_CONCURRENCY.trim() !== ''
        ? env.AGENT_OUTBOX_CONCURRENCY.trim()
        : typeof env.FEISHU_OUTBOX_CONCURRENCY === 'string' && env.FEISHU_OUTBOX_CONCURRENCY.trim() !== ''
          ? env.FEISHU_OUTBOX_CONCURRENCY.trim()
          : undefined;
    if (rawEnvConcurrency !== undefined) {
      if (
        !/^[0-9]+$/.test(rawEnvConcurrency) ||
        !Number.isSafeInteger(Number(rawEnvConcurrency)) ||
        Number(rawEnvConcurrency) < 1
      ) {
        stderrWrite(
          'agent-lark-send: AGENT_OUTBOX_CONCURRENCY (or FEISHU_OUTBOX_CONCURRENCY) must be a positive integer.',
        );
        return 2;
      }
      resolvedOutboxConcurrency = Number(rawEnvConcurrency);
    } else if (config?.outboxConcurrency !== undefined) {
      resolvedOutboxConcurrency = config.outboxConcurrency;
    }
  }

  const { createOutboxWorker } = await import('./outbox-worker.mjs');
  const { createOutboxDeliverer } = await import('./outbox-runtime.mjs');
  const deliverConfig = config
    ? { ...config, feishuDomain: validatedFeishuDomain }
    : { feishuDomain: validatedFeishuDomain };
  const hitlStore = new HitlRequestStore({ filePath: storePath, now });
  const deliver = createOutboxDeliverer({
    env,
    config: deliverConfig,
    feishuClient: io.feishuClient ?? null,
    sdk: io.sdk ?? null,
    hitlStore,
    outboxStore: store,
    ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
  });
  const worker = createOutboxWorker({
    store,
    deliver,
    now,
    ...(resolvedOutboxConcurrency !== undefined ? { concurrency: resolvedOutboxConcurrency } : {}),
  });
  const summary = await worker.drainAll();
  await auditLog?.waitForIdle?.();
  if (options.json) stdout.write(`${JSON.stringify(summary)}\n`);
  else {
    stdout.write(
      `Drain: claimed=${summary.claimed} delivered=${summary.delivered} failed=${summary.failed} dead_lettered=${summary.dead_lettered} skipped_future=${summary.skipped_future}\n`,
    );
  }
  return 0;
}

export async function runExecutionReceiptMode({ options, storePath, io, stdout, stderrWrite }) {
  const action = options.apply !== undefined ? 'apply' : 'fail';
  const requestId = action === 'apply' ? options.apply : options.fail;
  const now = io.now ?? (() => new Date().toISOString());
  const env = io.env ?? process.env;
  const auditStore = resolveAuditLog({ options, env });

  if (options.dryRun) {
    const secrets = collectServiceSecrets(env, null);
    try {
      const preview = await updateDecisionExecution({
        client: null,
        storePath,
        requestId,
        action,
        summary: options.summary,
        executionId: options.executionId,
        reportedBy: options.reportedBy,
        dryRun: true,
        now,
        secrets,
        auditStore,
      });
      if (options.json) stdout.write(`${JSON.stringify(preview)}\n`);
      else if (preview.ok) {
        stdout.write(`agent-lark-send: [dry-run] ${action} ${requestId} -> ${preview.status}\n`);
        stdout.write(`${JSON.stringify(preview.card, null, 2)}\n`);
      } else {
        stderrWrite(`agent-lark-send: ${scrubSecrets(preview.message ?? preview.code, secrets)}`);
      }
      return preview.ok ? 0 : 1;
    } catch (error) {
      stderrWrite(`agent-lark-send: ${scrubSecrets(error?.message ?? error, secrets)}`);
      return error instanceof UsageError ? 2 : 1;
    }
  }

  let config = null;
  let configError = null;
  try {
    config = loadConfig({
      env,
      envFile: options.envFile,
      requireWebhook: false,
    });
  } catch (error) {
    configError = error;
  }
  const secrets = collectServiceSecrets(env, config);
  const validation = validateDecisionExecutionInput(
    {
      summary: options.summary,
      executionId: options.executionId,
      reportedBy: options.reportedBy,
    },
    secrets,
  );
  if (!validation.ok) {
    stderrWrite(`agent-lark-send: ${scrubSecrets(validation.error, secrets)}`);
    return 2;
  }

  let channel = null;
  let initError = null;
  try {
    if (!io.client && !config) {
      throw configError ?? new Error('Feishu configuration unavailable.');
    }
    channel = await resolveFeishuChannel({
      client: io.client ?? null,
      sdk: io.sdk ?? null,
      config,
      secrets,
    });
  } catch (error) {
    initError = normalizeServicePatchError(error?.message ?? error, secrets);
  }

  let result;
  try {
    result = await updateDecisionExecution({
      channel,
      storePath,
      requestId,
      action,
      summary: options.summary,
      executionId: options.executionId,
      reportedBy: options.reportedBy,
      dryRun: false,
      now,
      secrets,
      patchUnavailableError: initError,
      auditStore,
    });
  } catch (error) {
    stderrWrite(`agent-lark-send: ${normalizeServicePatchError(error?.message ?? error, secrets)}`);
    return error instanceof UsageError ? 2 : 1;
  }
  if (
    initError !== null &&
    result.ok &&
    result.message_id != null &&
    result.execution?.card_patched_at == null &&
    !result.patch_error
  ) {
    result.patched = false;
    result.patch_error = normalizeServicePatchError(`Feishu client unavailable: ${initError}`, secrets);
  }
  if (typeof result.patch_error === 'string') {
    result.patch_error = normalizeServicePatchError(result.patch_error, secrets);
  }
  if (!result.ok) {
    stderrWrite(`agent-lark-send: ${scrubSecrets(result.message ?? `${action} failed: ${result.code}`, secrets)}`);
    if (options.json) stdout.write(`${JSON.stringify(result)}\n`);
    return 1;
  }
  if (options.json) stdout.write(`${JSON.stringify(result)}\n`);
  else {
    stdout.write(
      `Decision ${result.request_id} ${action} -> ${result.status} (message_id: ${result.message_id ?? 'none'}, patched: ${result.patched})\n`,
    );
  }
  return 0;
}

export async function runLifecycleMode({ options, storePath, io, stdout, stderrWrite }) {
  const action = options.cancel !== undefined ? 'cancel' : 'invalidate';
  const requestId = action === 'cancel' ? options.cancel : options.invalidate;
  const now = io.now ?? (() => new Date().toISOString());
  const env = io.env ?? process.env;
  const auditStore = resolveAuditLog({ options, env });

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
        auditStore,
      });
    } catch (error) {
      stderrWrite(`agent-lark-send: ${error?.message ?? error}`);
      return 2;
    }
    if (options.json) stdout.write(`${JSON.stringify(preview)}\n`);
    else if (preview.ok) {
      stdout.write(`agent-lark-send: [dry-run] ${action} ${requestId} -> ${preview.status}\n`);
      stdout.write(`${JSON.stringify(preview.card, null, 2)}\n`);
    } else {
      stderrWrite(`agent-lark-send: ${preview.message ?? preview.code}`);
    }
    return preview.ok ? 0 : 1;
  }

  const secrets = [];
  if (typeof io.env?.FEISHU_APP_SECRET === 'string') {
    secrets.push(io.env.FEISHU_APP_SECRET);
  }
  if (typeof io.env?.LARK_APP_SECRET === 'string') {
    secrets.push(io.env.LARK_APP_SECRET);
  }
  let channel = null;
  let initError = null;
  try {
    let config = null;
    if (!io.client) {
      config = loadConfig({
        env,
        envFile: options.envFile,
        requireWebhook: false,
      });
      if (config.appSecret) secrets.push(config.appSecret);
    }
    channel = await resolveFeishuChannel({
      client: io.client ?? null,
      sdk: io.sdk ?? null,
      config,
      secrets,
    });
  } catch (error) {
    initError = scrubSecrets(error?.message ?? error, secrets);
  }

  let result;
  try {
    result = await updateDecisionLifecycle({
      channel,
      storePath,
      requestId,
      action,
      reason: options.reason,
      dryRun: false,
      now,
      auditStore,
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
    stderrWrite(`agent-lark-send: ${scrubSecrets(result.message ?? `${action} failed: ${result.code}`, secrets)}`);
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

export function runBlocksSchemaMode({ stdout }) {
  stdout.write(`${JSON.stringify(BLOCKS_SCHEMA, null, 2)}\n`);
  return 0;
}

export function loadCliTemplateCatalog({ options, io, stdout, stderrWrite }) {
  const templateSecrets = collectServiceSecrets(io.env ?? process.env, null);
  const templateDiagnostic = (value, max) => sanitizeTemplateDiagnostic(value, templateSecrets, max);
  let loaded;
  try {
    loaded = loadExternalTemplates({
      file: options.templateFile,
      dir: options.templatesDir,
      env: io.env ?? process.env,
      secrets: templateSecrets,
    });
  } catch {
    loaded = {
      ok: false,
      code: 'TEMPLATE_IO_ERROR',
      errors: [
        {
          code: 'TEMPLATE_IO_ERROR',
          source: 'file',
          basename: null,
          why: 'template source could not be read',
          hint: 'Verify the configured path exists and is readable.',
        },
      ],
    };
  }
  if (loaded?.ok !== true) {
    let safeLoaderResult;
    try {
      safeLoaderResult = sanitizeTemplatePayload(loaded, templateSecrets);
    } catch {
      safeLoaderResult = {
        ok: false,
        code: 'TEMPLATE_IO_ERROR',
        errors: [
          {
            code: 'TEMPLATE_IO_ERROR',
            source: 'file',
            basename: null,
            why: 'template source could not be read',
            hint: 'Verify the configured path exists and is readable.',
          },
        ],
      };
    }
    stdout.write(`${JSON.stringify(safeLoaderResult)}\n`);
    const loadCode =
      typeof safeLoaderResult?.code === 'string' && safeLoaderResult.code.length > 0
        ? safeLoaderResult.code
        : 'TEMPLATE_IO_ERROR';
    stderrWrite(templateDiagnostic(`agent-lark-send: external template load failed (${loadCode}).`, 300));
    return { ok: false, exitCode: 2 };
  }
  const externalTemplates = Array.isArray(loaded.templates) ? loaded.templates : [];
  return {
    ok: true,
    templateSecrets,
    templateDiagnostic,
    templateCatalog: createTemplateCatalog({ external: externalTemplates }),
  };
}

export function runListTemplatesMode({ templateCatalog, templateSecrets, stdout }) {
  const descriptors = templateCatalog.listTemplateDescriptors({
    secrets: templateSecrets,
  });
  const payload = sanitizeTemplatePayload({ ok: true, templates: descriptors }, templateSecrets);
  stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  return 0;
}

export function runTemplateSchemaMode({
  options,
  templateCatalog,
  templateSecrets,
  templateDiagnostic,
  stdout,
  stderrWrite,
}) {
  const templateName = options.template;
  const template = templateCatalog.getTemplate(templateName);
  if (!template) {
    stdout.write(
      `${JSON.stringify(
        buildUnknownTemplateEnvelope({
          template: templateName,
          secrets: templateSecrets,
          available: templateCatalog.listTemplates(),
        }),
      )}\n`,
    );
    return 2;
  }
  if (typeof template.getSchema !== 'function') {
    stderrWrite(templateDiagnostic(`agent-lark-send: template "${templateName}" does not provide getSchema().`));
    return 2;
  }
  try {
    const schema = template.getSchema({ secrets: templateSecrets });
    const sanitized = sanitizeTemplatePayload(schema, templateSecrets);
    stdout.write(`${JSON.stringify(sanitized, null, 2)}\n`);
    return 0;
  } catch (error) {
    const failure = buildCompileFailureEnvelope({
      template: templateName,
      error,
      secrets: templateSecrets,
      sanitizePayload: true,
    });
    stdout.write(`${JSON.stringify(failure)}\n`);
    stderrWrite(
      templateDiagnostic(`agent-lark-send: template "${templateName}" schema generation failed (${failure.code}).`),
    );
    return 2;
  }
}

export async function runDecisionSendMode({
  options,
  storePath,
  io,
  stdout,
  stderrWrite,
  templateMode,
  templateCatalog,
  templateSecrets,
  templateDiagnostic,
}) {
  let selectedTemplate = null;
  if (options.template !== undefined) {
    selectedTemplate = templateCatalog.getTemplate(options.template);
    if (!selectedTemplate) {
      stdout.write(
        `${JSON.stringify(
          buildUnknownTemplateEnvelope({
            template: options.template,
            secrets: templateSecrets,
            available: templateCatalog.listTemplates(),
          }),
        )}\n`,
      );
      return 2;
    }
  }

  let parsed;
  try {
    parsed = await readJsonRequest(options, io);
  } catch (error) {
    stderrWrite(
      templateMode ? templateDiagnostic(`agent-lark-send: ${error.message}`) : `agent-lark-send: ${error.message}`,
    );
    return 2;
  }

  let request;
  let compiled = null;
  if (options.template !== undefined) {
    const template = selectedTemplate;
    let capabilityProfile;
    try {
      capabilityProfile =
        options.capabilityProfile === undefined ? undefined : resolveCapabilityProfile(options.capabilityProfile);
    } catch (error) {
      if (error instanceof UsageError) {
        stderrWrite(`agent-lark-send: ${error.message}`);
        stderrWrite('Run with --help for usage.');
        return 2;
      }
      throw error;
    }

    const compileResult = await compileDecisionPayload({
      catalog: templateCatalog,
      templateName: template.name,
      template,
      payload: parsed,
      secrets: templateSecrets,
      layoutHint: options.layoutHint,
      capabilityProfile,
      composerTimeoutMs: options.composerTimeoutMs,
      adapter: getHostRegisteredComposerAdapter(),
    });
    if (!compileResult.ok) {
      if (compileResult.kind === 'compile_threw') {
        if (compileResult.error instanceof UsageError) {
          stderrWrite(`agent-lark-send: ${compileResult.error.message}`);
          stderrWrite('Run with --help for usage.');
          return 2;
        }
        const failure = buildCompileFailureEnvelope({
          template: options.template,
          error: compileResult.error,
          secrets: templateSecrets,
          sanitizePayload: true,
        });
        stdout.write(`${JSON.stringify(failure)}\n`);
        stderrWrite(
          templateDiagnostic(`agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`),
        );
        return 2;
      }
      if (compileResult.kind === 'template_validation_error') {
        stdout.write(`${JSON.stringify(compileResult.result)}\n`);
        stderrWrite(
          templateDiagnostic(
            `agent-lark-send: template "${options.template}" validation failed (${compileResult.result?.code ?? 'INVALID_TEMPLATE_INPUT'}).`,
          ),
        );
        return 2;
      }
      const code =
        compileResult.kind === 'invalid_template_result' ? 'INVALID_TEMPLATE_RESULT' : 'SANITIZED_BOUNDS_ERROR';
      const detail =
        compileResult.kind === 'sanitize_bounds_error'
          ? compileResult.error instanceof Error
            ? compileResult.error.message
            : 'template result sanitization failed'
          : compileResult.message;
      const failure = buildSanitizedCompileFailureEnvelope({
        template: options.template,
        secrets: templateSecrets,
        code,
        why: detail,
        sanitizePayload: true,
      });
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        templateDiagnostic(`agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`),
      );
      return 2;
    }
    compiled = compileResult.compiled;
    request = compileResult.request;
  } else {
    try {
      request = normalizeOrThrow(parsed);
    } catch (error) {
      stderrWrite(
        templateMode ? templateDiagnostic(`agent-lark-send: ${error.message}`) : `agent-lark-send: ${error.message}`,
      );
      return 2;
    }
  }

  const decorated = decorateDecisionCard({
    request,
    card: compiled?.card ?? null,
    isTemplate: compiled !== null,
    allowedApprovers: options.allowedApprovers,
    intent: options.intent,
  });
  const card = decorated.card;
  if (options.dryRun) {
    const result = {
      ok: true,
      dry_run: true,
      request_id: decorated.request.request_id,
      card_schema: '2.0',
    };
    if (compiled) {
      result.template = options.template;
      result.blocks = compiled.blocks;
      if (Array.isArray(compiled.warnings) && compiled.warnings.length > 0) {
        result.warnings = compiled.warnings;
      }
    }
    result.card = card;
    const outputResult = templateMode ? sanitizeTemplatePayload(result, templateSecrets) : result;
    if (options.json) stdout.write(`${JSON.stringify(outputResult)}\n`);
    else {
      for (const warning of outputResult.warnings ?? []) {
        if (warning.code === 'LOW_SIGNAL_SUMMARY') {
          stderrWrite(`[warn] LOW_SIGNAL_SUMMARY: ${warning.message}`);
        }
      }
      stdout.write(
        `agent-lark-send: [dry-run] ${decorated.request.request_id} -> ${decorated.request.kind} Card 2.0\n`,
      );
      stdout.write(`${JSON.stringify(outputResult.card, null, 2)}\n`);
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
    stderrWrite(
      templateMode ? templateDiagnostic(`agent-lark-send: ${error.message}`, 300) : `agent-lark-send: ${error.message}`,
    );
    return 2;
  }

  const liveSecrets = templateMode
    ? normalizeTemplateSecrets([...templateSecrets, config.appSecret])
    : [config.appSecret];
  let outboundRequest = decorated.request;
  let outboundCard = compiled !== null ? decorated.card : null;
  if (templateMode) {
    const resanitized = resanitizeCompiledPayloadIfNeeded({
      request: outboundRequest,
      card: outboundCard,
      isTemplate: true,
      previousSecrets: templateSecrets,
      nextSecrets: liveSecrets,
    });
    if (!resanitized.ok) {
      const detail =
        resanitized.kind === 'sanitize_bounds_error'
          ? resanitized.error instanceof Error
            ? resanitized.error.message
            : 'template payload sanitization failed'
          : 'live template payload violates sanitized bounds.';
      stderrWrite(sanitizeTemplateDiagnostic(`agent-lark-send: ${detail}`, liveSecrets));
      return 2;
    }
    outboundRequest = resanitized.request;
    outboundCard = resanitized.card;
  }

  const ackMessageId = options.ackMessageId;
  const ackLeaseId = options.ackLeaseId;
  const inboxNow = () => {
    if (typeof io.inboxNow === 'function') {
      try {
        const value = io.inboxNow();
        if (typeof value === 'number' && Number.isFinite(value)) return value;
      } catch {
        // fall through
      }
    }
    if (typeof io.now === 'function') {
      try {
        const value = io.now();
        if (typeof value === 'number' && Number.isFinite(value)) return value;
      } catch {
        // fall through
      }
    }
    return Date.now();
  };
  const ackSleep =
    typeof io.sleep === 'function' ? io.sleep : typeof io.waitSleep === 'function' ? io.waitSleep : undefined;
  const ackPreflight = await runInboundAckPreflight({
    config,
    ackMessageId,
    ackLeaseId,
    inboxNow,
    ackSleep,
    inboxScrubber: (text) => scrubConfiguredSecrets(text, liveSecrets),
    scrubError: (text) => scrubSecrets(text, liveSecrets).split(/\r?\n/)[0],
  });
  if (!ackPreflight.ok) {
    stderrWrite(`agent-lark-send: ${ackPreflight.code}: ${ackPreflight.message}`);
    return 2;
  }
  if (ackPreflight.action === 'none') {
    if (options.json) stdout.write(`${JSON.stringify(ackPreflight.idempotentResult)}\n`);
    else stdout.write(`Already acked: ${ackMessageId}\n`);
    return 0;
  }
  const ackInbox = ackPreflight.inbox;

  const logger = createLogger({
    level: config.logLevel,
    secrets: liveSecrets,
    sink: {
      debug: stderrWrite,
      info: stderrWrite,
      warn: stderrWrite,
      error: stderrWrite,
    },
  });

  try {
    const now = io.now ?? (() => new Date().toISOString());
    const env = io.env ?? process.env;
    const channel = await resolveFeishuChannel({
      client: io.client ?? null,
      sdk: io.sdk ?? null,
      config,
      secrets: liveSecrets,
    });
    const auditStore = resolveAuditLog({ options, env, config });
    const feedDedupPath =
      options.feedDedupPath ??
      (typeof env.AGENT_LARK_FEED_DEDUP_PATH === 'string' && env.AGENT_LARK_FEED_DEDUP_PATH.trim() !== ''
        ? env.AGENT_LARK_FEED_DEDUP_PATH
        : (config.feedDedupPath ?? null));
    const feedDedup = feedDedupPath ? createFeedDedup({ filePath: feedDedupPath, now }) : null;
    const feedContext = buildFeedDedupContext({
      surfacePrefix: 'cli',
      feedDedup,
      chatId: options.chatId,
      request: outboundRequest,
    });

    const outcome = await executeLiveDecisionSend({
      channel,
      request: outboundRequest,
      card: outboundCard,
      chatId: options.chatId,
      storePath,
      now,
      intent: options.intent,
      auditStore,
      feedContext,
      compiledWarnings: compiled?.warnings,
      ackMessageId,
      ackLeaseId,
      ackInbox,
      inboxNow,
      config,
      logger,
      skipReaction: Boolean(options.noReaction),
      sanitizeReaction: (reactionOutcome) => sanitizeReactionOutcome(reactionOutcome, { secrets: liveSecrets }),
    });

    const result = { ...(outcome.result ?? {}) };
    if (outcome.ok && outcome.warnings.length > 0) {
      result.warnings = outcome.warnings;
    }
    if (outcome.ack !== undefined) {
      result.ack = outcome.ack;
    }
    if (outcome.reaction !== undefined) {
      result.reaction = outcome.reaction;
    }

    const outwardResult = templateMode ? sanitizeTemplatePayload(result, liveSecrets) : result;
    if (!outwardResult.ok) {
      const orphanSuffix =
        outwardResult.delivery === 'orphan'
          ? ` (request_id=${outwardResult.request_id}, message_id=${outwardResult.message_id}, orphan_card_patched=${outwardResult.orphan_card_patched === true})`
          : '';
      const failureLine = `agent-lark-send: ${outwardResult.error?.message ?? 'send failed'}${orphanSuffix}`;
      stderrWrite(
        templateMode
          ? sanitizeTemplateDiagnostic(failureLine, liveSecrets)
          : `agent-lark-send: ${scrubSecrets(`${result.error?.message ?? 'send failed'}${orphanSuffix}`, [
              config.appSecret,
            ])}`,
      );
      if (options.json && outwardResult.persisted === false) {
        stdout.write(`${JSON.stringify(outwardResult)}\n`);
      }
      return 1;
    }

    if (!options.json) {
      for (const warning of outwardResult.warnings ?? []) {
        if (warning.code === 'LOW_SIGNAL_SUMMARY') {
          stderrWrite(`[warn] LOW_SIGNAL_SUMMARY: ${warning.message}`);
        }
      }
    }

    const suppressed = (outwardResult.warnings ?? []).some(
      (w) => w.code === 'FEED_SUPPRESSED' || w.code === 'FEED_COALESCED',
    );
    if (suppressed) {
      logger.warn('agent_hitl_v1 decision card NOT sent (feed guard suppressed/coalesced)', {
        request_id: outwardResult.request_id,
        warnings: outwardResult.warnings,
        chat_id: options.chatId,
      });
    } else {
      logger.info('Sent agent_hitl_v1 decision card', {
        request_id: outwardResult.request_id,
        message_id: outwardResult.message_id,
        chat_id: options.chatId,
        store: storePath,
      });
    }

    if (options.json) stdout.write(`${JSON.stringify(outwardResult)}\n`);
    else {
      const line = suppressed
        ? `Feed guard suppressed/coalesced decision card ${outwardResult.request_id} (message_id: ${outwardResult.message_id ?? '(none)'}, reason: ${outwardResult.warnings?.[0]?.reason ?? 'unknown'})`
        : `Sent decision card ${outwardResult.request_id} to ${options.chatId} (message_id: ${outwardResult.message_id}, card_schema: 2.0)`;
      stdout.write(`${templateMode ? sanitizeTemplateDiagnostic(line, liveSecrets) : line}\n`);
      if (outwardResult.ack?.ok === true && typeof outwardResult.ack.status === 'string') {
        const ackLine = `Inbound ACK: ${outwardResult.ack.status}`;
        stdout.write(`${templateMode ? sanitizeTemplateDiagnostic(ackLine, liveSecrets) : ackLine}\n`);
      } else if (outwardResult.ack?.ok === false && typeof outwardResult.ack.code === 'string') {
        const warnLine = `agent-lark-send: warning: INBOUND_ACK_FAILED: ${outwardResult.ack.code}`;
        stderrWrite(templateMode ? sanitizeTemplateDiagnostic(warnLine, liveSecrets) : warnLine);
      }
    }
    return 0;
  } catch (error) {
    stderrWrite(
      templateMode
        ? sanitizeTemplateDiagnostic(`agent-lark-send: ${error?.message ?? error}`, liveSecrets)
        : `agent-lark-send: ${scrubSecrets(error?.message ?? error, [config.appSecret])}`,
    );
    return 1;
  }
}
