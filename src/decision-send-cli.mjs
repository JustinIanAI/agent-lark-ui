/**
 * Outbound HITL decision CLI router: parses CLI arguments, resolves the HITL
 * store path, and dispatches to focused mode handlers in
 * `src/decision-send-modes.mjs`.
 */

import path from 'node:path';

import { UsageError, prescanEnvFileArg, shouldResolveDefaultChatId } from './cli-helpers.mjs';
import { ConfigError, resolveDefaultChatId, resolveEnvFilePath, resolveHitlStorePath } from './config.mjs';
import { DECISION_SEND_USAGE, SEND_NON_DEFAULT_FLAGS, parseDecisionSendArgs } from './decision-send-cli-args.mjs';
import {
  loadCliTemplateCatalog,
  runBlocksSchemaMode,
  runDecisionSendMode,
  runExecutionReceiptMode,
  runLifecycleMode,
  runListTemplatesMode,
  runOutboxAndMetricsMode,
  runStatusMode,
  runTemplateSchemaMode,
} from './decision-send-modes.mjs';

export { DECISION_SEND_USAGE, UsageError, parseDecisionSendArgs };

function resolveStorePathForCli(options, io) {
  if (options.storeExplicit) {
    // An explicit --store never needs the environment (keeps --status
    // pure-read and env-free); only validate an explicit --env-file path.
    if (options.envFile !== undefined) {
      resolveEnvFilePath({
        explicitPath: options.envFile,
        env: {},
        existsSync: io.existsSync,
      });
    }
    return path.resolve(io.cwd ?? process.cwd(), options.store);
  }
  return resolveHitlStorePath({
    env: io.env ?? process.env,
    envFile: options.envFile,
    cwd: io.cwd,
    packageRoot: io.packageRoot,
    existsSync: io.existsSync,
    readFileSync: io.readFileSync,
  });
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const stderrWrite = (line) => stderr.write(`${line}\n`);

  let options;
  try {
    options = parseDecisionSendArgs(argv, {
      resolveDefaultChatId: () => {
        if (
          !shouldResolveDefaultChatId(argv, {
            skipFlags: SEND_NON_DEFAULT_FLAGS,
            requiredFlags: ['--request', '--template'],
            targetFlags: ['--chat-id'],
          })
        ) {
          return '';
        }
        return resolveDefaultChatId({
          env: io.env ?? process.env,
          envFile: prescanEnvFileArg(argv),
          cwd: io.cwd,
          packageRoot: io.packageRoot,
          existsSync: io.existsSync,
          readFileSync: io.readFileSync,
        }).chat_id;
      },
    });
  } catch (error) {
    stderrWrite(`agent-lark-send: ${error.message}`);
    if (error instanceof UsageError) stderrWrite('Run with --help for usage.');
    return 2;
  }

  if (options.help) {
    stdout.write(`${DECISION_SEND_USAGE}\n`);
    return 0;
  }

  let storePath;
  try {
    storePath = resolveStorePathForCli(options, io);
  } catch (error) {
    if (error instanceof ConfigError) {
      stderrWrite(`agent-lark-send: ${error.message}`);
      return 2;
    }
    throw error;
  }

  if (options.status !== undefined) {
    return runStatusMode({ options, storePath, io, stdout, stderrWrite });
  }
  if (options.outboxStatus || options.metrics || options.outboxDrain) {
    return runOutboxAndMetricsMode({ options, storePath, io, stdout, stderrWrite });
  }
  if (options.apply !== undefined || options.fail !== undefined) {
    return runExecutionReceiptMode({ options, storePath, io, stdout, stderrWrite });
  }
  if (options.invalidate !== undefined || options.cancel !== undefined) {
    return runLifecycleMode({ options, storePath, io, stdout, stderrWrite });
  }
  if (options.blocksSchema) {
    return runBlocksSchemaMode({ stdout });
  }

  const templateMode = options.listTemplates || options.schema || options.template !== undefined;
  let templateSecrets = [];
  let templateDiagnostic = (value) => String(value ?? '');
  let templateCatalog = null;
  if (templateMode) {
    const loaded = loadCliTemplateCatalog({ options, io, stdout, stderrWrite });
    if (!loaded.ok) return loaded.exitCode;
    templateSecrets = loaded.templateSecrets;
    templateDiagnostic = loaded.templateDiagnostic;
    templateCatalog = loaded.templateCatalog;
  }

  if (options.listTemplates) {
    return runListTemplatesMode({ templateCatalog, templateSecrets, stdout });
  }
  if (options.schema) {
    return runTemplateSchemaMode({
      options,
      templateCatalog,
      templateSecrets,
      templateDiagnostic,
      stdout,
      stderrWrite,
    });
  }

  return runDecisionSendMode({
    options,
    storePath,
    io,
    stdout,
    stderrWrite,
    templateMode,
    templateCatalog,
    templateSecrets,
    templateDiagnostic,
  });
}
