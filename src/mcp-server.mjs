/**
 * Lightweight zero-dependency local stdio MCP server facade for `agent-lark-ui`.
 *
 * Transport: newline-delimited JSON-RPC 2.0 over stdin/stdout (concurrent).
 * Supported methods: initialize, notifications/initialized,
 * notifications/cancelled, ping, tools/list, tools/call.
 *
 * Tools (14):
 *   - list_decision_templates
 *   - get_decision_template_schema
 *   - get_ui_blocks_schema
 *   - send_decision_card
 *   - invalidate_decision_card
 *   - cancel_decision_card
 *   - mark_decision_applied
 *   - mark_decision_failed
 *   - get_decision_status
 *   - get_decision_metrics
 *   - wait_for_decision
 *   - peek_inbound_inbox
 *   - claim_inbound_batch
 *   - ack_inbound_messages
 */

import path from 'node:path';

import { createAuditLog } from './audit-metrics.mjs';
import { ChannelAdapterError, createChannelRegistry, createFeishuChannel } from './channels/index.mjs';
import { resolveAuditPath, resolveConfigValues, resolveHitlStorePath } from './config.mjs';
import { createFeishuClient, loadSdk } from './sdk.mjs';
import { normalizeSecrets, scrubConfiguredSecrets } from './secret-scrub.mjs';
import { redactSensitiveText } from './security/redact.mjs';
import { createInboxHandlers } from './mcp/handlers/inbox.mjs';
import { createLifecycleHandlers } from './mcp/handlers/lifecycle.mjs';
import { createMetricsHandler } from './mcp/handlers/metrics.mjs';
import { createSendHandler } from './mcp/handlers/send.mjs';
import { createTemplateHandlers } from './mcp/handlers/templates.mjs';
import { createWaitHandler } from './mcp/handlers/wait.mjs';
import { McpPathContainmentError, resolveContainedRuntimePath } from './mcp/path-containment.mjs';
import { ExternalTemplateLoadError, collectSecrets, createSanitizer } from './mcp/sanitize.mjs';
import {
  ACK_INBOUND_MESSAGES_SCHEMA,
  CLAIM_INBOUND_BATCH_SCHEMA,
  MCP_TOOLS,
  PEEK_INBOUND_INBOX_SCHEMA,
  WAIT_FOR_DECISION_SCHEMA,
} from './mcp/schemas.mjs';
import { MAX_MCP_LINE_BYTES, lineTooLargeError, rpcError, runMcpStdioLoop, toolResult } from './mcp/stdio.mjs';
import { invalidToolArguments, isPlainObject, validateSchema } from './mcp/validator.mjs';
import { loadExternalTemplates } from './templates/external-loader.mjs';
import { createTemplateCatalog } from './templates/index.mjs';
import { sanitizeTemplateDiagnostic } from './templates/sanitize.mjs';

export const MCP_SERVER_NAME = 'agent-lark-ui';
export const MCP_SERVER_VERSION = '1.1.0';
export {
  ACK_INBOUND_MESSAGES_SCHEMA,
  CLAIM_INBOUND_BATCH_SCHEMA,
  ExternalTemplateLoadError,
  MAX_MCP_LINE_BYTES,
  MCP_TOOLS,
  PEEK_INBOUND_INBOX_SCHEMA,
  WAIT_FOR_DECISION_SCHEMA,
};

const SERVER_INSTRUCTIONS =
  'Call list_decision_templates/get_decision_template_schema/get_ui_blocks_schema before send_decision_card. Use built-in templates pr-review (PR Review), contract-change (Gate 1), tech-decision (architecture), execution-blocked (unblock plan), info-request (information gathering), resource-coordination (resource allocation), risk-authorization (production risk), release-approval (gate + rollback), or an external template; dry_run:true for credential-free previews, and retry with the return of MISSING_REQUIRED_EVIDENCE. Default allow_input is false. Use invalidate_decision_card / cancel_decision_card to lock superseded or withdrawn pending decisions. A resolved decision is not execution success: use mark_decision_applied / mark_decision_failed to record the applied/failed execution receipt (idempotent with execution_id, dry_run:true previews without credentials), and get_decision_status for pure-read status. Use wait_for_decision to await local resolution after send_decision_card when running with local HITL (agent-lark-bridge --local-hitl): it polls the shared local store without network or credentials; keep timeout_ms short and re-call if needed. Use peek_inbound_inbox / claim_inbound_batch / ack_inbound_messages for local durable inbox drain (Doorbell + Pull/Ack); Webhook is a doorbell only and gateway idempotency keys do not rotate.';

/**
 * Create an MCP server bound to injectable options. `handleLine(line)` parses
 * one JSON-RPC line and returns a response object (or null for notifications).
 */
export function createMcpServer(options = {}) {
  const serverOptions = isPlainObject(options) ? options : {};
  const env = serverOptions.env ?? process.env;
  const configuredConfig = isPlainObject(serverOptions.config) ? serverOptions.config : null;
  const sanitizer = createSanitizer({
    env,
    configuredConfig,
    extraSecrets: serverOptions.secrets,
  });
  const { activeSecrets, sanitizeToolPayload, sanitizeRpcError } = sanitizer;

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
    const catalog = createTemplateCatalog({
      external: loadedExternal.templates,
    });
    currentCatalog = () => catalog;
  } else {
    // Unconfigured servers use the base registry view, picking up programmatic
    // custom templates registered after construction (Slice 1 compatibility).
    currentCatalog = () => createTemplateCatalog();
  }
  const clock = typeof serverOptions.now === 'function' ? serverOptions.now : () => new Date().toISOString();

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

  // Trusted runtime root for caller-supplied `store_path` and
  // `feed_dedup.file_path`: dirname of the server-configured store
  // (`serverOptions.storePath`, `configuredConfig.hitlStorePath`,
  // `AGENT_HITL_STORE`, or `FEISHU_HITL_STORE`), or `<cwd>/.runtime`.
  const resolveAllowedRuntimeRoot = () => {
    const baseCwd = serverOptions.cwd ?? process.cwd();
    if (typeof serverOptions.storePath === 'string' && serverOptions.storePath.trim() !== '') {
      return path.dirname(path.resolve(baseCwd, serverOptions.storePath));
    }
    if (
      configuredConfig &&
      typeof configuredConfig.hitlStorePath === 'string' &&
      configuredConfig.hitlStorePath.trim() !== ''
    ) {
      return path.dirname(path.resolve(baseCwd, configuredConfig.hitlStorePath));
    }
    try {
      const { values } = resolveConfigValues({
        env: serverOptions.env ?? process.env,
        envFile: serverOptions.envFile,
        packageRoot: serverOptions.packageRoot,
        cwd: serverOptions.cwd,
        existsSync: serverOptions.existsSync,
        readFileSync: serverOptions.readFileSync,
      });
      const fromEnv = String(values?.AGENT_HITL_STORE ?? '').trim() || String(values?.FEISHU_HITL_STORE ?? '').trim();
      if (fromEnv !== '') {
        return path.dirname(path.resolve(baseCwd, fromEnv));
      }
    } catch {
      // Fall back to `<cwd>/.runtime` if optional envFile resolution fails.
    }
    return path.resolve(baseCwd, '.runtime');
  };

  // Shared HITL store resolution: tool argument (confined to allowed runtime
  // root) > programmatic storePath > configured config >
  // AGENT_HITL_STORE / FEISHU_HITL_STORE (env or envFile) >
  // <packageRoot>/.runtime/hitl-requests.json.
  const resolveStorePath = (toolStorePath) => {
    const baseCwd = serverOptions.cwd ?? process.cwd();
    if (toolStorePath !== undefined) {
      const contained = resolveContainedRuntimePath(toolStorePath, {
        allowedRoot: resolveAllowedRuntimeRoot(),
        baseCwd,
        maxLength: 1024,
      });
      if (!contained.ok) {
        throw new McpPathContainmentError('arguments.store_path', /** @type {any} */ (contained).why);
      }
      return contained.path;
    }
    if (typeof serverOptions.storePath === 'string' && serverOptions.storePath.trim() !== '') {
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

  const injectedRegistry =
    serverOptions.channelRegistry && typeof serverOptions.channelRegistry === 'object'
      ? serverOptions.channelRegistry
      : null;
  const channelRegistry = injectedRegistry ?? createChannelRegistry();
  const explicitChannelId =
    typeof serverOptions.channelId === 'string' && serverOptions.channelId.trim() !== ''
      ? serverOptions.channelId.trim()
      : null;

  const resolveActiveChannelId = (requestedId) => {
    if (typeof requestedId === 'string' && requestedId.trim() !== '') {
      return requestedId.trim();
    }
    if (explicitChannelId !== null) return explicitChannelId;
    if (channelRegistry.has('feishu')) return 'feishu';
    if (injectedRegistry !== null && typeof channelRegistry.list === 'function') {
      const registered = channelRegistry.list();
      if (registered.length === 1) return registered[0];
    }
    return 'feishu';
  };

  const hasChannel = (requestedId) => channelRegistry.has(resolveActiveChannelId(requestedId));
  const peekChannel = (requestedId) => {
    const id = resolveActiveChannelId(requestedId);
    return channelRegistry.has(id) ? channelRegistry.get(id) : null;
  };

  const pendingChannelInits = new Map();
  const resolveChannel = async ({ config = undefined, secrets = undefined, channelId = undefined } = {}) => {
    const id = resolveActiveChannelId(channelId);
    if (channelRegistry.has(id)) {
      return channelRegistry.get(id);
    }
    if (id !== 'feishu') {
      throw new ChannelAdapterError(`Channel "${id}" is not registered.`);
    }
    if (pendingChannelInits.has(id)) {
      return pendingChannelInits.get(id);
    }
    const initPromise = (async () => {
      const client = serverOptions.client ?? createFeishuClient(serverOptions.sdk ?? (await loadSdk()), config);
      const adapter = createFeishuChannel({
        client,
        secrets: secrets ?? activeSecrets(),
        config,
      });
      if (channelRegistry.has(id)) {
        return channelRegistry.get(id);
      }
      return channelRegistry.register(adapter);
    })();
    pendingChannelInits.set(id, initPromise);
    try {
      return await initPromise;
    } finally {
      if (pendingChannelInits.get(id) === initPromise) {
        pendingChannelInits.delete(id);
      }
    }
  };

  const resolveConfiguredAuditPath = (config = undefined) => {
    const baseCwd = serverOptions.cwd ?? process.cwd();
    const envObj = env ?? {};
    for (const key of ['AGENT_LARK_AUDIT_PATH', 'FEISHU_AUDIT_PATH']) {
      if (typeof envObj[key] === 'string' && envObj[key].trim() !== '') {
        return path.resolve(baseCwd, envObj[key].trim());
      }
    }
    const configAuditPath =
      typeof config?.auditPath === 'string' && config.auditPath.trim() !== ''
        ? config.auditPath.trim()
        : typeof configuredConfig?.auditPath === 'string' && configuredConfig.auditPath.trim() !== ''
          ? configuredConfig.auditPath.trim()
          : null;
    if (configAuditPath !== null) {
      return path.resolve(baseCwd, configAuditPath);
    }
    try {
      return resolveAuditPath({
        env,
        envFile: serverOptions.envFile,
        packageRoot: serverOptions.packageRoot,
        cwd: serverOptions.cwd,
        existsSync: serverOptions.existsSync,
        readFileSync: serverOptions.readFileSync,
      });
    } catch {
      return null;
    }
  };

  const resolveAuditStore = ({ config = undefined, throwOnError = false } = {}) => {
    const auditPath = resolveConfiguredAuditPath(config);
    if (!auditPath) return null;
    try {
      return createAuditLog({
        filePath: auditPath,
        scrubber: (text) => scrubConfiguredSecrets(text, activeSecrets()),
        now: clock,
      });
    } catch (error) {
      if (throwOnError) throw error;
      return null;
    }
  };

  const ctx = {
    env,
    configuredConfig,
    serverOptions,
    currentCatalog,
    clock,
    inboxNow,
    resolveAllowedRuntimeRoot,
    resolveStorePath,
    resolveAuditStore,
    channelRegistry,
    hasChannel,
    peekChannel,
    resolveActiveChannelId,
    resolveChannel,
    sanitizer,
  };

  const toolHandlers = {
    ...createTemplateHandlers(ctx),
    send_decision_card: createSendHandler(ctx),
    ...createLifecycleHandlers(ctx),
    get_decision_metrics: createMetricsHandler(ctx),
    wait_for_decision: createWaitHandler(ctx),
    ...createInboxHandlers(ctx),
  };

  const inFlightRequests = new Map();
  const requestIdKey = (requestId) => (typeof requestId === 'number' ? `n:${requestId}` : `s:${requestId}`);

  const rawHandleMessage = async (message) => {
    if (!isPlainObject(message)) {
      return rpcError(null, -32600, 'Invalid Request');
    }
    const hasId = Object.hasOwn(message, 'id');
    const id = hasId ? message.id : undefined;
    if (hasId && !(typeof id === 'string' || typeof id === 'number' || id === null)) {
      return rpcError(null, -32600, 'Invalid Request');
    }
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || message.method === '') {
      return rpcError(hasId ? id : null, -32600, 'Invalid Request');
    }

    const { method, params } = message;
    if (method === 'notifications/initialized') {
      if (params !== undefined && !isPlainObject(params)) {
        return rpcError(hasId ? id : null, -32602, 'Invalid params');
      }
      return hasId ? { jsonrpc: '2.0', id, result: {} } : null;
    }
    if (method === 'notifications/cancelled') {
      if (isPlainObject(params) && (typeof params.requestId === 'string' || typeof params.requestId === 'number')) {
        const key = requestIdKey(params.requestId);
        const controller = inFlightRequests.get(key);
        if (controller && !controller.signal.aborted) {
          controller.abort(params.reason ?? 'cancelled by client');
        }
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
        typeof params?.protocolVersion === 'string' && params.protocolVersion.trim() !== ''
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
          instructions: SERVER_INSTRUCTIONS,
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
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!isPlainObject(args)) {
        return rpcError(id, -32602, 'Invalid params: arguments must be an object');
      }
      let schemaArgs = args;
      if (tool.name === 'mark_decision_applied' || tool.name === 'mark_decision_failed') {
        const scrubForSchema = (value) =>
          typeof value === 'string' ? redactSensitiveText(scrubConfiguredSecrets(value, activeSecrets())) : value;
        const summary = scrubForSchema(args.summary);
        const reportedBy = scrubForSchema(args.reported_by);
        if (summary !== args.summary || reportedBy !== args.reported_by) {
          schemaArgs = { ...args };
          if (Object.hasOwn(args, 'summary')) {
            schemaArgs.summary = summary;
          }
          if (Object.hasOwn(args, 'reported_by')) {
            schemaArgs.reported_by = reportedBy;
          }
        }
      }
      const decorateDecisionRequestInvalidArgs = (invalid) => {
        if (
          tool.name === 'invalidate_decision_card' ||
          tool.name === 'cancel_decision_card' ||
          tool.name === 'mark_decision_applied' ||
          tool.name === 'mark_decision_failed' ||
          tool.name === 'get_decision_status'
        ) {
          if (typeof args.request_id === 'string') {
            invalid.request_id = args.request_id;
          }
          invalid.message = 'Invalid tool arguments.';
        }
        return invalid;
      };
      const argErrors = validateSchema(tool.inputSchema, schemaArgs, 'arguments', []);
      if (argErrors.length > 0) {
        const invalid = decorateDecisionRequestInvalidArgs(invalidToolArguments(tool.name, argErrors));
        return {
          jsonrpc: '2.0',
          id,
          result: toolResult(sanitizeToolPayload(invalid, true), true),
        };
      }
      const cancellableKey = typeof id === 'string' || typeof id === 'number' ? requestIdKey(id) : null;
      const controller = cancellableKey ? new AbortController() : null;
      if (controller && cancellableKey && !inFlightRequests.has(cancellableKey)) {
        inFlightRequests.set(cancellableKey, controller);
      }
      let payload;
      try {
        payload = await toolHandlers[tool.name](args, controller ? { signal: controller.signal } : {});
      } catch (error) {
        if (error instanceof McpPathContainmentError) {
          payload = decorateDecisionRequestInvalidArgs(
            invalidToolArguments(tool.name, [{ path: error.field, why: error.why }]),
          );
        } else {
          payload = {
            ok: false,
            code: 'INTERNAL_ERROR',
            tool: tool.name,
            message: scrubConfiguredSecrets(error?.message ?? 'internal error', activeSecrets()).split('\n')[0],
          };
        }
      } finally {
        if (controller && cancellableKey && inFlightRequests.get(cancellableKey) === controller) {
          inFlightRequests.delete(cancellableKey);
        }
      }
      if (controller?.signal.aborted) {
        // Per MCP cancellation semantics, do not emit a response for a cancelled request.
        return null;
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

  /**
   * @param {any} message
   * @returns {Promise<Record<string, any> | null>}
   */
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
        Object.hasOwn(message, 'id') &&
        (typeof message.id === 'string' || typeof message.id === 'number' || message.id === null);
      return {
        jsonrpc: '2.0',
        id: hasValidId ? message.id : null,
        error: sanitizeRpcError({
          code: -32603,
          message: `Internal error: ${
            scrubConfiguredSecrets(error?.message ?? 'unexpected failure', activeSecrets()).split(/\r?\n/)[0]
          }`,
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

/**
 * Run the lightweight MCP server over newline-delimited stdio.
 * Handles partial chunks, CRLF, malformed JSON lines and a final EOF line.
 *
 * @param {Record<string, any>} [options]
 */
export async function runMcpStdio(options = {}) {
  const {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    maxPendingRequests = undefined,
    ...serverOptions
  } = options;
  let server;
  try {
    server = createMcpServer(serverOptions);
  } catch (error) {
    const env = serverOptions.env ?? process.env;
    const configuredConfig = isPlainObject(serverOptions.config) ? serverOptions.config : null;
    const secrets = normalizeSecrets(collectSecrets(env, configuredConfig, serverOptions.secrets));
    const rawMessage =
      error instanceof ExternalTemplateLoadError
        ? error.message
        : error instanceof Error
          ? error.message
          : 'startup failed';
    const line = sanitizeTemplateDiagnostic(`agent-lark-mcp: ${rawMessage}`, secrets);
    if (stderr && typeof stderr.write === 'function') {
      try {
        stderr.write(`${line}\n`);
      } catch {
        // stderr write failure must not alter the non-zero startup result.
      }
    }
    return 1;
  }
  return runMcpStdioLoop({ server, stdin, stdout, maxPendingRequests });
}
