/**
 * Argument parser and per-mode validation helpers for `agent-lark-send`.
 *
 * Delegates approver allowlist, layout hint, and inbound ACK validation to
 * `src/decision-send-service.mjs` so CLI and MCP never drift.
 */

import { UsageError } from './cli-helpers.mjs';
import { isValidChatId } from './config.mjs';
import { CONTROL_CHAR_RE, DEFAULT_STORE_PATH, EXECUTION_ID_RE, REQUEST_ID_RE } from './decision-send.mjs';
import {
  ACK_LEASE_ID_MAX_CHARS,
  ACK_MESSAGE_ID_MAX_CHARS,
  LAYOUT_HINTS,
  isValidAckLeaseId,
  isValidAckMessageId,
  parseAllowedApprovers as parseAllowedApproversShared,
} from './decision-send-service.mjs';
import { FEISHU_CARD_V2_PROFILE, headerTemplateForIntent } from './im-capability.mjs';

export const DECISION_SEND_USAGE = `Usage: agent-lark-send.mjs --request <path|-> [options]

Required:
  --request <path|->       DecisionRequest JSON file, or "-" for stdin
                           (not required with --schema, --blocks-schema,
                            --invalidate, --cancel, --apply, --fail or
                            --status)

Send target:
  --chat-id <oc_...>       Feishu chat to send the card to (required unless --dry-run)

Authorization (v0.8.0 Slice 2):
  --allowed-approvers <list>
                           Comma-separated open_id allowlist (ou_..., 6-64
                           chars each, max 32). Only listed users may act on
                           the card; omitted means open-chat approval. Attached
                           post-compilation; per-request, never inherited by a
                           superseding card. Invalid values exit 2 before any
                           Feishu call.

Lifecycle options:
  --invalidate <request_id> Lock a pending decision as invalidated and patch its card
  --cancel <request_id>     Lock a pending decision as cancelled and patch its card
  --reason <text>           Optional reason recorded with --invalidate / --cancel

Execution receipt options:
  --apply <request_id>      Report a resolved choice executed successfully (applied)
  --fail <request_id>       Report a resolved choice execution failed (failed)
  --status <request_id>     Read-only: print decision status and execution receipt
  --summary <text>          Optional concise summary for --apply / --fail (<= 500 chars)
  --execution-id <id>       Optional receipt deduplication/correlation id
  --reported-by <label>     Optional reporter label for --apply / --fail (<= 128 chars)

Outbox & metrics (v0.8.0):
  --outbox-status           Read-only: print outbox store counts as JSON, exit 0
  --outbox-drain            Drain the outbox with the real deliver path
  --outbox-path <path>      Override the outbox store path (or AGENT_OUTBOX_PATH env)
  --outbox-concurrency <n>  Max concurrent deliveries for --outbox-drain (default 4)
  --metrics                 Read-only: print computeDecisionMetrics JSON, exit 0
  --metrics --reconcile     Also reconcile audit events from the store (the only write)
  --audit-path <path>       Enable audit recording for this invocation (or AGENT_LARK_AUDIT_PATH env)
  --feed-dedup-path <path>  Opt-in feed-dedup state file path (or AGENT_LARK_FEED_DEDUP_PATH env)

Template options:
  --template <name>        Compile input JSON with a registered template
                           (built-in or loaded external declarative template)
  --schema                 With --template: print the template's self-describing
                           JSON Schema + minimal example JSON and exit 0
  --list-templates         Print registered template descriptors as JSON and exit 0
  --template-file <path>   Load one external declarative JSON template file
                           (valid only with --template, --schema or --list-templates)
  --templates-dir <dir>    Load direct .json template definitions from a directory
                           (valid only with --template, --schema or --list-templates)
  --blocks-schema          Print the safe semantic blocks catalog JSON Schema
                           and exit 0
  --layout-hint <compact|executive|detailed>
                           Optional card layout density for template compilation
                           (default detailed; requires --template)
  --capability-profile <feishu_card_v2>
                           Target IM capability profile for template compilation
                           (default feishu_card_v2; requires --template)
  --composer-timeout <ms>  Optional non-negative integer timeout in ms for
                           template composition (requires --template)
  --intent <success|info|warning|error>
                           Optional semantic Card 2.0 header intent mapped
                           through the IM capability profile (success→green,
                           info→blue, warning→orange, error→red). Overrides
                           the template/request header color; card sends only.

Options:
  --ack-message-id <om_...>
                           After a successful live send and store readback, ACK
                           this inbound inbox record and complete its reaction
                           (requires AGENT_LARK_INBOUND_INBOX_DIR). Not valid
                           with --dry-run or lifecycle/read-only modes.
  --ack-lease-id <lease_id>
                           Lease id (1-128 chars) required when
                           --ack-message-id targets an in_flight record (for
                           example from claim_inbound_batch). Only valid with
                           --ack-message-id.
  --no-reaction            With --ack-message-id, skip removing the working
                           reaction and adding the completion reaction.
  --store <path>           HitlRequestStore file (default .runtime/hitl-requests.json)
  --env-file <path>        Override the agent-lark-ui .env file
  --dry-run                Print the Card 2.0 JSON without calling Feishu
  --json                   Machine-readable result
  -h, --help               Show this help

Examples:
  node bin/agent-lark-send.mjs --chat-id oc_xxx --request /tmp/decision.json --json
  node bin/agent-lark-send.mjs --request /tmp/decision.json --dry-run --json
  node bin/agent-lark-send.mjs --template pr-review --schema
  node bin/agent-lark-send.mjs --template contract-change --schema
  node bin/agent-lark-send.mjs --template tech-decision --schema
  node bin/agent-lark-send.mjs --template execution-blocked --schema
  node bin/agent-lark-send.mjs --template risk-authorization --schema
  node bin/agent-lark-send.mjs --template release-approval --schema
  node bin/agent-lark-send.mjs --template info-request --schema
  node bin/agent-lark-send.mjs --template resource-coordination --schema
  node bin/agent-lark-send.mjs --list-templates
  node bin/agent-lark-send.mjs --list-templates --template-file /tmp/template.json
  node bin/agent-lark-send.mjs --template release-readiness --schema --templates-dir /tmp/templates
  node bin/agent-lark-send.mjs --blocks-schema
  node bin/agent-lark-send.mjs --template pr-review --request examples/pr-review-request.json --dry-run --json
  node bin/agent-lark-send.mjs --invalidate req_old --reason "superseded" --store .runtime/hitl-requests.json --json
  node bin/agent-lark-send.mjs --cancel req_old --dry-run --json
  node bin/agent-lark-send.mjs --apply req_1 --summary "deployed" --execution-id exec-1 --json
  node bin/agent-lark-send.mjs --fail req_1 --summary "build failed" --reported-by ci-bot --json
  node bin/agent-lark-send.mjs --status req_1 --json
  node bin/agent-lark-send.mjs --outbox-status --store .runtime/hitl-requests.json --json
  node bin/agent-lark-send.mjs --outbox-drain --store .runtime/hitl-requests.json --json
  node bin/agent-lark-send.mjs --metrics --store .runtime/hitl-requests.json --json
  node bin/agent-lark-send.mjs --metrics --reconcile --store .runtime/hitl-requests.json --json
  node bin/agent-lark-send.mjs --request /tmp/decision.json --chat-id oc_chat --store .runtime/hitl-requests.json \\
    --allowed-approvers ou_aaaa11,ou_bbbb22 --json
  node bin/agent-lark-send.mjs --template pr-review --request examples/pr-review-request.json --dry-run \\
    --layout-hint executive --capability-profile feishu_card_v2 --composer-timeout 500 --json`;

const VALUE_FLAGS = new Set([
  '--request',
  '--chat-id',
  '--store',
  '--env-file',
  '--template',
  '--template-file',
  '--templates-dir',
  '--invalidate',
  '--cancel',
  '--reason',
  '--apply',
  '--fail',
  '--status',
  '--summary',
  '--execution-id',
  '--reported-by',
  '--audit-path',
  '--outbox-path',
  '--outbox-concurrency',
  '--allowed-approvers',
  '--feed-dedup-path',
  '--layout-hint',
  '--capability-profile',
  '--composer-timeout',
  '--intent',
  '--ack-message-id',
  '--ack-lease-id',
]);

const BOOLEAN_FLAGS = new Set([
  '--dry-run',
  '--json',
  '--help',
  '-h',
  '--schema',
  '--list-templates',
  '--blocks-schema',
  '--outbox-status',
  '--outbox-drain',
  '--metrics',
  '--reconcile',
  '--no-reaction',
]);

const BOOLEAN_OPTION_KEYS = new Map([
  ['--dry-run', 'dryRun'],
  ['--json', 'json'],
  ['--schema', 'schema'],
  ['--list-templates', 'listTemplates'],
  ['--blocks-schema', 'blocksSchema'],
  ['--outbox-status', 'outboxStatus'],
  ['--outbox-drain', 'outboxDrain'],
  ['--metrics', 'metrics'],
  ['--reconcile', 'reconcile'],
  ['--no-reaction', 'noReaction'],
  ['--help', 'help'],
  ['-h', 'help'],
]);

const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{3,}$/;
const CAPABILITY_PROFILES = ['feishu_card_v2'];

export const SEND_NON_DEFAULT_FLAGS = new Set([
  '--help',
  '-h',
  '--dry-run',
  '--status',
  '--outbox-status',
  '--outbox-drain',
  '--metrics',
  '--apply',
  '--fail',
  '--invalidate',
  '--cancel',
  '--schema',
  '--list-templates',
  '--blocks-schema',
]);

function parseAllowedApproversFlag(value) {
  const result = parseAllowedApproversShared(value);
  if (!result.ok) throw new UsageError(result.message);
  return result.value;
}

function parseLayoutHint(value) {
  if (!LAYOUT_HINTS.includes(value)) {
    throw new UsageError(`--layout-hint must be one of ${LAYOUT_HINTS.join(', ')} (got "${value}").`);
  }
  return value;
}

function parseComposerTimeoutMs(value) {
  if (!/^[0-9]+$/.test(value)) {
    throw new UsageError('--composer-timeout must be a non-negative integer number of milliseconds.');
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new UsageError('--composer-timeout must be a non-negative integer number of milliseconds.');
  }
  return parsed;
}

function parseOutboxConcurrency(value) {
  if (!/^[0-9]+$/.test(value)) {
    throw new UsageError('--outbox-concurrency must be a positive integer.');
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new UsageError('--outbox-concurrency must be a positive integer.');
  }
  return parsed;
}

function invalidAckMessageIdError() {
  return new UsageError(
    `INVALID_MESSAGE_ID: --ack-message-id must be a non-empty string of at most ${ACK_MESSAGE_ID_MAX_CHARS} characters without control characters.`,
  );
}

function invalidAckLeaseIdError() {
  return new UsageError(
    `INVALID_LEASE_ID: --ack-lease-id must be a non-empty string of at most ${ACK_LEASE_ID_MAX_CHARS} characters without control characters.`,
  );
}

function validateAckMessageIdFlag(value) {
  if (!isValidAckMessageId(value)) throw invalidAckMessageIdError();
  return value;
}

function validateAckLeaseIdFlag(value) {
  if (!isValidAckLeaseId(value)) throw invalidAckLeaseIdError();
  return value;
}

export function resolveCapabilityProfile(name) {
  if (!CAPABILITY_PROFILES.includes(name)) {
    throw new UsageError(
      `--capability-profile "${name}" is not a known profile (known: ${CAPABILITY_PROFILES.join(', ')}).`,
    );
  }
  return FEISHU_CARD_V2_PROFILE;
}

function createDefaultOptions() {
  return {
    request: undefined,
    chatId: undefined,
    store: DEFAULT_STORE_PATH,
    storeExplicit: false,
    envFile: undefined,
    template: undefined,
    templateFile: undefined,
    templatesDir: undefined,
    dryRun: false,
    json: false,
    help: false,
    schema: false,
    listTemplates: false,
    blocksSchema: false,
    invalidate: undefined,
    cancel: undefined,
    reason: undefined,
    apply: undefined,
    fail: undefined,
    status: undefined,
    summary: undefined,
    executionId: undefined,
    reportedBy: undefined,
    outboxStatus: false,
    outboxDrain: false,
    metrics: false,
    reconcile: false,
    auditPath: undefined,
    outboxPath: undefined,
    outboxConcurrency: undefined,
    allowedApprovers: null,
    feedDedupPath: undefined,
    layoutHint: undefined,
    capabilityProfile: undefined,
    composerTimeoutMs: undefined,
    intent: undefined,
    ackMessageId: undefined,
    ackLeaseId: undefined,
    noReaction: false,
  };
}

function applyValueFlag(options, flag, value) {
  switch (flag) {
    case '--request':
      options.request = value;
      break;
    case '--chat-id':
      options.chatId = value;
      break;
    case '--store':
      options.store = value;
      options.storeExplicit = true;
      break;
    case '--env-file':
      options.envFile = value;
      break;
    case '--template':
      options.template = value;
      break;
    case '--template-file':
      options.templateFile = value;
      break;
    case '--templates-dir':
      options.templatesDir = value;
      break;
    case '--invalidate':
      options.invalidate = value;
      break;
    case '--cancel':
      options.cancel = value;
      break;
    case '--reason':
      options.reason = value;
      break;
    case '--apply':
      options.apply = value;
      break;
    case '--fail':
      options.fail = value;
      break;
    case '--status':
      options.status = value;
      break;
    case '--summary':
      options.summary = value;
      break;
    case '--execution-id':
      options.executionId = value;
      break;
    case '--reported-by':
      options.reportedBy = value;
      break;
    case '--audit-path':
      options.auditPath = value;
      break;
    case '--outbox-path':
      options.outboxPath = value;
      break;
    case '--outbox-concurrency':
      options.outboxConcurrency = parseOutboxConcurrency(value);
      break;
    case '--allowed-approvers':
      options.allowedApprovers = parseAllowedApproversFlag(value);
      break;
    case '--feed-dedup-path':
      options.feedDedupPath = value;
      break;
    case '--layout-hint':
      options.layoutHint = parseLayoutHint(value);
      break;
    case '--capability-profile':
      options.capabilityProfile = value;
      break;
    case '--composer-timeout':
      options.composerTimeoutMs = parseComposerTimeoutMs(value);
      break;
    case '--intent':
      try {
        headerTemplateForIntent(value);
      } catch (error) {
        throw new UsageError(`INVALID_INTENT: ${error.message}`);
      }
      options.intent = value;
      break;
    case '--ack-message-id':
      options.ackMessageId = validateAckMessageIdFlag(value);
      break;
    case '--ack-lease-id':
      options.ackLeaseId = validateAckLeaseIdFlag(value);
      break;
    default:
      throw new UsageError(`Unknown option: ${flag}`);
  }
}

function tokenizeArgs(argv) {
  const options = createDefaultOptions();
  const args = [...argv];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (typeof token !== 'string' || token === '') {
      throw new UsageError('Unexpected empty argument.');
    }
    if (BOOLEAN_FLAGS.has(token)) {
      const key = BOOLEAN_OPTION_KEYS.get(token);
      if (key) options[key] = true;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new UsageError(`Unexpected argument: ${token}`);
    }
    const equals = token.indexOf('=');
    const flag = equals === -1 ? token : token.slice(0, equals);
    let value = equals === -1 ? undefined : token.slice(equals + 1);
    if (BOOLEAN_FLAGS.has(flag)) {
      throw new UsageError(`Option ${flag} does not take a value.`);
    }
    if (!VALUE_FLAGS.has(flag)) {
      throw new UsageError(`Unknown option: ${flag}`);
    }
    if (value === undefined) {
      index += 1;
      value = args[index];
      if (value === undefined || value.startsWith('--')) {
        if (flag === '--intent') {
          throw new UsageError('INVALID_INTENT: --intent requires one of success, info, warning, error.');
        }
        if (flag === '--ack-message-id') throw invalidAckMessageIdError();
        if (flag === '--ack-lease-id') throw invalidAckLeaseIdError();
        throw new UsageError(`Missing value for ${flag}.`);
      }
    }
    if (value === '') {
      if (flag === '--intent') {
        throw new UsageError('INVALID_INTENT: --intent requires one of success, info, warning, error.');
      }
      if (flag === '--ack-message-id') throw invalidAckMessageIdError();
      if (flag === '--ack-lease-id') throw invalidAckLeaseIdError();
      throw new UsageError(`Empty value for ${flag}.`);
    }
    applyValueFlag(options, flag, value);
  }
  return options;
}

function loaderFlagsUsageError() {
  return new UsageError(
    '--template-file and --templates-dir are valid only with --template, --schema or --list-templates.',
  );
}

function validateAckAndIntentConstraints(options) {
  if (options.outboxConcurrency !== undefined && !options.outboxDrain) {
    throw new UsageError('--outbox-concurrency requires --outbox-drain.');
  }
  if (options.ackLeaseId !== undefined && options.ackMessageId === undefined) {
    throw new UsageError('--ack-lease-id requires --ack-message-id.');
  }
  if (options.noReaction && options.ackMessageId === undefined) {
    throw new UsageError('--no-reaction requires --ack-message-id.');
  }
  if (options.ackMessageId !== undefined) {
    const ackNoSendMode =
      options.dryRun ||
      options.schema ||
      options.listTemplates ||
      options.blocksSchema ||
      options.invalidate !== undefined ||
      options.cancel !== undefined ||
      options.apply !== undefined ||
      options.fail !== undefined ||
      options.status !== undefined ||
      options.outboxStatus ||
      options.outboxDrain ||
      options.metrics ||
      options.request === undefined;
    if (ackNoSendMode) {
      throw new UsageError(
        '--ack-message-id is valid only for a live decision card send (--request/--template) and cannot be combined with --dry-run or lifecycle/read-only modes.',
      );
    }
  }
  const intentDisallowedMode =
    options.listTemplates ||
    options.schema ||
    options.blocksSchema ||
    options.invalidate !== undefined ||
    options.cancel !== undefined ||
    options.apply !== undefined ||
    options.fail !== undefined ||
    options.status !== undefined ||
    options.outboxStatus ||
    options.outboxDrain ||
    options.metrics;
  if (options.intent !== undefined && intentDisallowedMode) {
    throw new UsageError('--intent is valid only when sending a decision card (--request / --template send).');
  }
}

function validateModeExclusivity(options) {
  const modes = [];
  if (options.request !== undefined) modes.push('request');
  if (options.invalidate !== undefined) modes.push('invalidate');
  if (options.cancel !== undefined) modes.push('cancel');
  if (options.apply !== undefined) modes.push('apply');
  if (options.fail !== undefined) modes.push('fail');
  if (options.status !== undefined) modes.push('status');
  if (options.schema) modes.push('schema');
  if (options.blocksSchema) modes.push('blocksSchema');
  if (options.outboxStatus) modes.push('outbox-status');
  if (options.outboxDrain) modes.push('outbox-drain');
  if (options.metrics) modes.push('metrics');
  if (modes.length > 1) {
    if (modes.includes('invalidate') && modes.includes('cancel')) {
      throw new UsageError('--invalidate and --cancel are mutually exclusive.');
    }
    if (modes.includes('invalidate') || modes.includes('cancel')) {
      throw new UsageError('--invalidate/--cancel cannot be combined with another mode.');
    }
    throw new UsageError(`Choose exactly one mode; got: ${modes.map((mode) => `--${mode}`).join(', ')}.`);
  }
}

function validateOutboxMetricsOptions(options, usesLoaderFlags) {
  if (usesLoaderFlags) throw loaderFlagsUsageError();
  if (
    options.request !== undefined ||
    options.template !== undefined ||
    options.invalidate !== undefined ||
    options.cancel !== undefined ||
    options.apply !== undefined ||
    options.fail !== undefined ||
    options.status !== undefined ||
    options.chatId !== undefined ||
    options.reason !== undefined
  ) {
    throw new UsageError(
      '--outbox-status, --outbox-drain and --metrics are standalone and cannot be combined with --request, --template, --invalidate, --cancel, --apply, --fail, --status, --chat-id or --reason.',
    );
  }
  if (options.outboxStatus && (options.outboxDrain || options.metrics)) {
    throw new UsageError('--outbox-status cannot be combined with --outbox-drain or --metrics.');
  }
  if (options.outboxDrain && options.metrics) {
    throw new UsageError('--outbox-drain and --metrics are mutually exclusive.');
  }
}

function validateReceiptOptions(options, receiptMode, usesLoaderFlags) {
  if (usesLoaderFlags) throw loaderFlagsUsageError();
  if (
    options.request !== undefined ||
    options.template !== undefined ||
    options.chatId !== undefined ||
    options.reason !== undefined
  ) {
    throw new UsageError(`--${receiptMode} cannot be combined with --request, --template, --chat-id or --reason.`);
  }
  const receiptId = receiptMode === 'apply' ? options.apply : receiptMode === 'fail' ? options.fail : options.status;
  if (!REQUEST_ID_RE.test(receiptId)) {
    throw new UsageError('request_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric.');
  }
  if (options.executionId !== undefined && !EXECUTION_ID_RE.test(options.executionId)) {
    throw new UsageError('execution_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric.');
  }
}

function validateLifecycleOptions(options, usesLoaderFlags) {
  if (usesLoaderFlags) throw loaderFlagsUsageError();
  const lifecycleId = options.invalidate ?? options.cancel;
  if (options.request !== undefined || options.template !== undefined || options.chatId !== undefined) {
    throw new UsageError('--invalidate/--cancel cannot be combined with --request, --template or --chat-id.');
  }
  if (!REQUEST_ID_RE.test(lifecycleId)) {
    throw new UsageError('request_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric.');
  }
  if (options.reason !== undefined) {
    if (options.reason.trim() === '' || options.reason.length > 500 || CONTROL_CHAR_RE.test(options.reason)) {
      throw new UsageError('--reason must be a non-blank string of at most 500 characters without control characters.');
    }
  }
}

function validateSendOptions(options, parserOptions, usesLoaderFlags) {
  const { defaultChatId } = parserOptions ?? {};
  if (options.reason !== undefined) {
    throw new UsageError('--reason requires --invalidate or --cancel.');
  }
  if (options.template === undefined && usesLoaderFlags) {
    throw loaderFlagsUsageError();
  }
  if (!options.request) throw new UsageError('--request <path|-> is required.');
  if (!options.dryRun) {
    if (!options.chatId) {
      const resolvedChatId =
        typeof parserOptions?.resolveDefaultChatId === 'function'
          ? parserOptions.resolveDefaultChatId()
          : defaultChatId;
      if (resolvedChatId) {
        if (!isValidChatId(resolvedChatId)) {
          throw new UsageError('FEISHU_CHAT_ID/LARK_CHAT_ID must be a Feishu chat id (oc_...)');
        }
        options.chatId = resolvedChatId;
      }
    }
    if (!options.chatId) throw new UsageError('--chat-id <oc_...> is required to send.');
    if (!CHAT_ID_RE.test(options.chatId)) {
      throw new UsageError('--chat-id must start with "oc_".');
    }
  }
  if (options.template === undefined) {
    if (options.layoutHint !== undefined) {
      throw new UsageError('--layout-hint requires --template <name>.');
    }
    if (options.capabilityProfile !== undefined) {
      throw new UsageError('--capability-profile requires --template <name>.');
    }
    if (options.composerTimeoutMs !== undefined) {
      throw new UsageError('--composer-timeout requires --template <name>.');
    }
  }
}

export function parseDecisionSendArgs(argv = [], parserOptions = {}) {
  const options = tokenizeArgs(argv);
  const usesLoaderFlags = options.templateFile !== undefined || options.templatesDir !== undefined;

  if (options.help) {
    if (usesLoaderFlags) throw loaderFlagsUsageError();
    return options;
  }

  validateAckAndIntentConstraints(options);

  if (options.listTemplates) {
    if (
      options.request !== undefined ||
      options.template !== undefined ||
      options.schema ||
      options.blocksSchema ||
      options.invalidate !== undefined ||
      options.cancel !== undefined ||
      options.apply !== undefined ||
      options.fail !== undefined ||
      options.status !== undefined
    ) {
      throw new UsageError(
        '--list-templates is standalone and cannot be combined with --request, --template, --schema, --blocks-schema, --invalidate, --cancel, --apply, --fail or --status.',
      );
    }
    return options;
  }

  validateModeExclusivity(options);

  const receiptMode =
    options.apply !== undefined
      ? 'apply'
      : options.fail !== undefined
        ? 'fail'
        : options.status !== undefined
          ? 'status'
          : null;
  const hasReceiptOptions =
    options.summary !== undefined || options.executionId !== undefined || options.reportedBy !== undefined;
  if (receiptMode === null && hasReceiptOptions) {
    throw new UsageError('--summary, --execution-id and --reported-by require --apply or --fail.');
  }
  if (receiptMode === 'status' && hasReceiptOptions) {
    throw new UsageError('--summary, --execution-id and --reported-by are valid only with --apply or --fail.');
  }

  if (options.schema) {
    if (!options.template) {
      throw new UsageError('--schema requires --template <name>.');
    }
    return options;
  }
  if (options.blocksSchema) {
    if (usesLoaderFlags) throw loaderFlagsUsageError();
    return options;
  }
  if (options.outboxStatus || options.outboxDrain || options.metrics) {
    validateOutboxMetricsOptions(options, usesLoaderFlags);
    return options;
  }
  if (receiptMode !== null) {
    validateReceiptOptions(options, receiptMode, usesLoaderFlags);
    return options;
  }
  if (options.invalidate !== undefined || options.cancel !== undefined) {
    validateLifecycleOptions(options, usesLoaderFlags);
    return options;
  }

  validateSendOptions(options, parserOptions, usesLoaderFlags);
  return options;
}
