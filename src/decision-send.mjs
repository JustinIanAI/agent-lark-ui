#!/usr/bin/env node
/**
 * Send one `agent_hitl_v1` DecisionRequest as a Feishu/Lark Card 2.0 message.
 *
 *   node bin/agent-lark-send.mjs --chat-id oc_xxx --request decision.json
 *   node bin/agent-lark-send.mjs --request decision.json --dry-run --json
 *
 * The delivered request is persisted into HitlRequestStore so the
 * `card.action.trigger` callback can match it by request_id. Pass `--store`
 * to keep previews out of production state.
 */

import fs from 'node:fs';
import path from 'node:path';

import { BLOCKS_SCHEMA, validateBlocks } from './blocks.mjs';
import {
  ConfigError,
  DEFAULT_ACK_EMOJI,
  DEFAULT_DONE_EMOJI,
  PACKAGE_ROOT,
  defaultHitlStorePath,
  isValidChatId,
  loadConfig,
  resolveDefaultChatId,
  resolveEnvFilePath,
  resolveFeishuDomain,
  resolveHitlStorePath,
} from './config.mjs';
import { createAuditLog, computeDecisionMetrics } from './audit-metrics.mjs';
import { createFeedDedup } from './feed-dedup.mjs';
import { createOutboxStore } from './outbox-store.mjs';
import {
  renderAppliedDecisionCard,
  renderCancelledDecisionCard,
  renderDecisionCard,
  renderFailedDecisionCard,
  renderInvalidatedDecisionCard,
} from './hitl-card.mjs';
import {
  assertValidDecisionRequest,
  validateDecisionRequest,
} from './hitl-protocol.mjs';
import {
  HitlRequestStore,
  redactSensitiveText,
  scrubConfiguredSecrets,
} from './hitl-store.mjs';
import { createLogger } from './logger.mjs';
import { completeMessageReaction } from './reactions.mjs';
import { commitInboundAck, waitForAckablePreflight } from './inbound-ack.mjs';
import { createConfiguredInbox } from './inbox-consumer.mjs';
import { createFeishuClient, loadSdk } from './sdk.mjs';
import {
  createTemplateCatalog,
  getTemplate,
  listTemplates,
} from './templates/index.mjs';
import { PR_REVIEW_TEMPLATE, compilePrReviewInputAsync } from './templates/pr-review.mjs';
import { getHostRegisteredComposerAdapter } from './ui-composer.mjs';
import { loadExternalTemplates } from './templates/external-loader.mjs';
import {
  normalizeTemplateSecrets,
  sanitizeTemplateDiagnostic,
  sanitizeTemplatePayload,
} from './templates/sanitize.mjs';
import {
  createImCapabilityProfile,
  FEISHU_CARD_V2_PROFILE,
  headerTemplateForIntent,
} from './im-capability.mjs';

export const DEFAULT_STORE_PATH = defaultHitlStorePath();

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
  --metrics                 Read-only: print computeDecisionMetrics JSON, exit 0
  --metrics --reconcile     Also reconcile audit events from the store (the only write)
  --audit-path <path>       Enable audit recording for this invocation (or AGENT_LARK_AUDIT_PATH env)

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
  node bin/agent-lark-send.mjs --request /tmp/decision.json --chat-id oc_chat --store .runtime/hitl-requests.json \
    --allowed-approvers ou_aaaa11,ou_bbbb22 --json
  node bin/agent-lark-send.mjs --template pr-review --request examples/pr-review-request.json --dry-run \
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
const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{3,}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EXECUTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SUMMARY_MAX_CHARS = 500;
const REPORTED_BY_MAX_CHARS = 128;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
// v0.8.0 Slice 2 (REQ-RA-007): --allowed-approvers accepts a comma-separated
// open_id allowlist; blanks are rejected before any Feishu call.
const ALLOWED_APPROVER_RE = /^ou_[A-Za-z0-9_-]{6,64}$/;
// Slice 2 (REQ-CU-011): --layout-hint closed enum, validated fail-closed at
// parse time so an invalid value never reaches template compilation.
const LAYOUT_HINTS = ['compact', 'executive', 'detailed'];
// Slice 2: --capability-profile names the profile the template compiles
// against; only the built-in feishu_card_v2 profile ships today (an unknown
// name fails closed instead of silently falling back).
const CAPABILITY_PROFILES = ['feishu_card_v2'];

/**
 * BLOCK-5 (Codex R1): the CLI feedDedupKey comes from real request semantics —
 * subject_id + request_id + kind — so unrelated decisions never collide and
 * re-sends of the same subject+request+kind dedupe together.
 */
function buildCliFeedDedupKey(request) {
  return `cli:${request.subject_id ?? 'none'}:${request.request_id}:${request.kind ?? 'decision'}`;
}
function parseAllowedApprovers(value) {
  const raw = typeof value === 'string' ? value : '';
  // BLOCK-2 (Codex R1): reject empty segments like `ou_a,,ou_b` — a stray
  // comma silently dropping a slot would weaken the allowlist.
  const parts = raw.split(',').map((entry) => entry.trim());
  if (parts.some((entry) => entry === '')) {
    throw new UsageError(
      '--allowed-approvers must be a non-empty comma-separated list of open_ids (no empty segments).',
    );
  }
  if (parts.length === 0) {
    throw new UsageError(
      '--allowed-approvers must be a non-empty comma-separated list of open_ids.',
    );
  }
  if (parts.length > 32) {
    throw new UsageError(
      '--allowed-approvers supports at most 32 open_ids.',
    );
  }
  for (const entry of parts) {
    if (!ALLOWED_APPROVER_RE.test(entry)) {
      throw new UsageError(
        `--allowed-approvers entry "${entry}" is not a valid open_id (ou_…, 6-64 chars).`,
      );
    }
  }
  return [...new Set(parts)];
}
function parseLayoutHint(value) {
  if (!LAYOUT_HINTS.includes(value)) {
    throw new UsageError(
      `--layout-hint must be one of ${LAYOUT_HINTS.join(', ')} (got "${value}").`,
    );
  }
  return value;
}

function parseComposerTimeoutMs(value) {
  if (!/^[0-9]+$/.test(value)) {
    throw new UsageError(
      '--composer-timeout must be a non-negative integer number of milliseconds.',
    );
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new UsageError(
      '--composer-timeout must be a non-negative integer number of milliseconds.',
    );
  }
  return parsed;
}

const ACK_MESSAGE_ID_MAX_CHARS = 256;
const ACK_LEASE_ID_MAX_CHARS = 128;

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

function validateAckMessageId(value) {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > ACK_MESSAGE_ID_MAX_CHARS ||
    value.trim() === '' ||
    CONTROL_CHAR_RE.test(value)
  ) {
    throw invalidAckMessageIdError();
  }
  return value;
}

function validateAckLeaseId(value) {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > ACK_LEASE_ID_MAX_CHARS ||
    value.trim() === '' ||
    CONTROL_CHAR_RE.test(value)
  ) {
    throw invalidAckLeaseIdError();
  }
  return value;
}

function resolveCapabilityProfile(name) {
  if (!CAPABILITY_PROFILES.includes(name)) {
    throw new UsageError(
      `--capability-profile "${name}" is not a known profile (known: ${CAPABILITY_PROFILES.join(', ')}).`,
    );
  }
  // Only the built-in profile ships today; resolve to the frozen profile
  // object the template compiles against.
  return FEISHU_CARD_V2_PROFILE;
}

const SERVICE_SECRET_ENV_KEYS = [
  'LARK_APP_SECRET',
  'FEISHU_APP_SECRET',
  'LARK_APP_ID',
  'FEISHU_APP_ID',
  'AGENT_WEBHOOK_URL',
];

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

function argFlagName(token) {
  if (typeof token !== 'string') return '';
  if (token.startsWith('--') && token.includes('=')) {
    return token.slice(0, token.indexOf('='));
  }
  return token;
}

function prescanEnvFileArg(argv = []) {
  let envFile;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--env-file') {
      const value = argv[index + 1];
      if (typeof value === 'string' && value !== '' && !value.startsWith('--')) {
        envFile = value;
      }
      index += 1;
    } else if (typeof token === 'string' && token.startsWith('--env-file=')) {
      const value = token.slice('--env-file='.length);
      if (value !== '') envFile = value;
    }
  }
  return envFile;
}

const SEND_NON_DEFAULT_FLAGS = new Set([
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

function shouldResolveDefaultChatId(argv = []) {
  let hasRequest = false;
  let hasChatId = false;
  for (const token of argv) {
    const name = argFlagName(token);
    if (SEND_NON_DEFAULT_FLAGS.has(name)) return false;
    if (name === '--request' || name === '--template') hasRequest = true;
    if (name === '--chat-id') hasChatId = true;
  }
  return hasRequest && !hasChatId;
}

export function parseDecisionSendArgs(argv = [], parserOptions = {}) {
  const { defaultChatId } = parserOptions ?? {};  const options = {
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
  const args = [...argv];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (typeof token !== 'string' || token === '') {
      throw new UsageError('Unexpected empty argument.');
    }
    if (BOOLEAN_FLAGS.has(token)) {
      if (token === '--dry-run') options.dryRun = true;
      else if (token === '--json') options.json = true;
      else if (token === '--schema') options.schema = true;
      else if (token === '--list-templates') options.listTemplates = true;
      else if (token === '--blocks-schema') options.blocksSchema = true;
      else if (token === '--outbox-status') options.outboxStatus = true;
      else if (token === '--outbox-drain') options.outboxDrain = true;
      else if (token === '--metrics') options.metrics = true;
      else if (token === '--reconcile') options.reconcile = true;
      else if (token === '--no-reaction') options.noReaction = true;
      else options.help = true;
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
          throw new UsageError(
            'INVALID_INTENT: --intent requires one of success, info, warning, error.',
          );
        }
        if (flag === '--ack-message-id') throw invalidAckMessageIdError();
        if (flag === '--ack-lease-id') throw invalidAckLeaseIdError();
        throw new UsageError(`Missing value for ${flag}.`);
      }
    }
    if (value === '') {
      if (flag === '--intent') {
        throw new UsageError(
          'INVALID_INTENT: --intent requires one of success, info, warning, error.',
        );
      }
      if (flag === '--ack-message-id') throw invalidAckMessageIdError();
      if (flag === '--ack-lease-id') throw invalidAckLeaseIdError();
      throw new UsageError(`Empty value for ${flag}.`);
    }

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
      case '--allowed-approvers':
        options.allowedApprovers = parseAllowedApprovers(value);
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
        options.ackMessageId = validateAckMessageId(value);
        break;
      case '--ack-lease-id':
        options.ackLeaseId = validateAckLeaseId(value);
        break;
      default:
        throw new UsageError(`Unknown option: ${flag}`);
    }
  }

  const usesLoaderFlags =
    options.templateFile !== undefined || options.templatesDir !== undefined;
  const loaderFlagsUsageError = () =>
    new UsageError(
      '--template-file and --templates-dir are valid only with --template, --schema or --list-templates.',
    );

  if (options.help) {
    if (usesLoaderFlags) throw loaderFlagsUsageError();
    return options;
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
    throw new UsageError(
      '--intent is valid only when sending a decision card (--request / --template send).',
    );
  }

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
      throw new UsageError(
        '--invalidate/--cancel cannot be combined with another mode.',
      );
    }
    throw new UsageError(
      `Choose exactly one mode; got: ${modes.map((mode) => `--${mode}`).join(', ')}.`,
    );
  }
  const receiptMode =
    options.apply !== undefined
      ? 'apply'
      : options.fail !== undefined
        ? 'fail'
        : options.status !== undefined
          ? 'status'
          : null;
  const hasReceiptOptions =
    options.summary !== undefined ||
    options.executionId !== undefined ||
    options.reportedBy !== undefined;
  if (receiptMode === null && hasReceiptOptions) {
    throw new UsageError(
      '--summary, --execution-id and --reported-by require --apply or --fail.',
    );
  }
  if (receiptMode === 'status' && hasReceiptOptions) {
    throw new UsageError(
      '--summary, --execution-id and --reported-by are valid only with --apply or --fail.',
    );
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
  // v0.8.0: outbox-status / outbox-drain / metrics are standalone read-only
  // modes, structurally identical to --status exclusions.
  if (options.outboxStatus || options.outboxDrain || options.metrics) {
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
      throw new UsageError(
        '--outbox-status cannot be combined with --outbox-drain or --metrics.',
      );
    }
    if (options.outboxDrain && options.metrics) {
      throw new UsageError('--outbox-drain and --metrics are mutually exclusive.');
    }
    return options;
  }
  if (receiptMode !== null) {
    if (usesLoaderFlags) throw loaderFlagsUsageError();
    if (
      options.request !== undefined ||
      options.template !== undefined ||
      options.chatId !== undefined ||
      options.reason !== undefined
    ) {
      throw new UsageError(
        `--${receiptMode} cannot be combined with --request, --template, --chat-id or --reason.`,
      );
    }
    const receiptId =
      receiptMode === 'apply'
        ? options.apply
        : receiptMode === 'fail'
          ? options.fail
          : options.status;
    if (!REQUEST_ID_RE.test(receiptId)) {
      throw new UsageError(
        'request_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric.',
      );
    }
    if (
      options.executionId !== undefined &&
      !EXECUTION_ID_RE.test(options.executionId)
    ) {
      throw new UsageError(
        'execution_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric.',
      );
    }
    return options;
  }

  if (options.invalidate !== undefined || options.cancel !== undefined) {
    if (usesLoaderFlags) throw loaderFlagsUsageError();
    const lifecycleId = options.invalidate ?? options.cancel;
    if (
      options.request !== undefined ||
      options.template !== undefined ||
      options.chatId !== undefined
    ) {
      throw new UsageError(
        '--invalidate/--cancel cannot be combined with --request, --template or --chat-id.',
      );
    }
    if (!REQUEST_ID_RE.test(lifecycleId)) {
      throw new UsageError(
        'request_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric.',
      );
    }
    if (options.reason !== undefined) {
      if (
        options.reason.trim() === '' ||
        options.reason.length > 500 ||
        CONTROL_CHAR_RE.test(options.reason)
      ) {
        throw new UsageError(
          '--reason must be a non-blank string of at most 500 characters without control characters.',
        );
      }
    }
    return options;
  }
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
          throw new UsageError(
            'FEISHU_CHAT_ID/LARK_CHAT_ID must be a Feishu chat id (oc_...)',
          );
        }
        options.chatId = resolvedChatId;
      }
    }
    if (!options.chatId) throw new UsageError('--chat-id <oc_...> is required to send.');
    if (!CHAT_ID_RE.test(options.chatId)) {
      throw new UsageError('--chat-id must start with "oc_".');
    }
  }
  // Slice 2 (REQ-CU-011): composer flags only make sense on the template
  // compile path (they shape the card composition). Without --template
  // they are meaningless — reject rather than silently ignore.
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
  return options;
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
      : error?.message ?? String(error);
    throw new UsageError(`Invalid DecisionRequest: ${detail}`);
  }
}

function scrubSecrets(message, secrets) {
  return scrubConfiguredSecrets(message, secrets);
}

function sanitizeReactionOutcome(outcome, secrets) {
  const scrub = (value) =>
    redactSensitiveText(scrubSecrets(String(value ?? ''), secrets));
  if (!outcome || typeof outcome !== 'object') {
    return { ok: false, removed: 0, added: 0, errors: [] };
  }
  const errors = Array.isArray(outcome.errors)
    ? outcome.errors.map((entry) => {
        if (!entry || typeof entry !== 'object') {
          return { step: 'unexpected', error: scrub(entry) };
        }
        const copy = {};
        for (const [key, value] of Object.entries(entry)) {
          copy[key] = typeof value === 'string' ? scrub(value) : value;
        }
        return copy;
      })
    : [];
  return {
    ok: outcome.ok === true,
    removed: Number.isFinite(outcome.removed) ? outcome.removed : 0,
    added: Number.isFinite(outcome.added) ? outcome.added : 0,
    errors,
  };
}

function applyIntentToCard(card, intent) {
  if (intent === undefined) return card;
  const mapped = headerTemplateForIntent(intent);
  return {
    ...card,
    header: {
      ...(card && typeof card.header === 'object' && card.header !== null
        ? card.header
        : {}),
      template: mapped,
    },
  };
}

async function patchDecisionCard(client, messageId, card) {
  if (
    !client ||
    !messageId ||
    typeof client.im?.message?.patch !== 'function'
  ) {
    return { ok: false, error: 'Feishu message.patch is unavailable.' };
  }
  try {
    const response = await client.im.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    });
    if (!response || (typeof response.code === 'number' && response.code !== 0)) {
      return {
        ok: false,
        error: `Feishu API rejected the card patch: code=${response?.code ?? 'unknown'} msg=${response?.msg ?? 'unknown'}`,
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

function lifecycleCode(reason) {
  switch (reason) {
    case 'not_found':
      return 'NOT_FOUND';
    case 'already_resolved':
      return 'ALREADY_RESOLVED';
    case 'processing':
      return 'PROCESSING';
    case 'resolved':
      return 'ALREADY_RESOLVED';
    default:
      return String(reason ?? 'FAILED').toUpperCase();
  }
}

/**
 * Invalidate or cancel one stored decision and best-effort patch its Feishu
 * card in place. Never overwrites a resolved decision.
 *
 * @param {object} params
 */
export async function updateDecisionLifecycle({
  client = null,
  storePath,
  requestId,
  action,
  reason,
  dryRun = false,
  now = () => new Date().toISOString(),
  auditStore = null,
}) {
  if (action !== 'invalidate' && action !== 'cancel') {
    throw new UsageError('action must be "invalidate" or "cancel".');
  }
  if (reason !== undefined) {
    if (
      typeof reason !== 'string' ||
      reason.trim() === '' ||
      reason.length > 500 ||
      CONTROL_CHAR_RE.test(reason)
    ) {
      throw new UsageError(
        'reason must be a non-blank string of at most 500 characters without C0/C1 control characters.',
      );
    }
  }
  const store = new HitlRequestStore({ filePath: storePath, now });
  const current = store.get(requestId);
  if (!current) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      action,
      request_id: requestId,
      message: `Decision request not found: ${requestId}`,
    };
  }
  const targetStatus = action === 'cancel' ? 'cancelled' : 'invalidated';
  const renderLocked = (record, info = {}) =>
    action === 'cancel'
      ? renderCancelledDecisionCard(record.request, info)
      : renderInvalidatedDecisionCard(record.request, info);

  if (dryRun) {
    if (current.status === 'resolved') {
      return {
        ok: false,
        code: 'ALREADY_RESOLVED',
        action,
        request_id: requestId,
        status: current.status,
        message: 'Resolved decisions cannot be invalidated or cancelled.',
      };
    }
    if (current.status === targetStatus) {
      return {
        ok: true,
        dry_run: true,
        already: true,
        action,
        request_id: requestId,
        status: targetStatus,
        message_id: current.message_id ?? null,
        card: renderLocked(current, {
          reason:
            action === 'cancel'
              ? current.cancelled_reason ?? reason
              : current.invalidated_reason ?? reason,
          superseded_by: current.superseded_by ?? null,
          at:
            action === 'cancel'
              ? current.cancelled_at ?? now()
              : current.invalidated_at ?? now(),
        }),
      };
    }
    if (
      current.status === 'processing' &&
      !store.isProcessingStale(current, now())
    ) {
      return {
        ok: false,
        code: 'PROCESSING',
        action,
        request_id: requestId,
        status: current.status,
        message: 'Decision is actively processing; retry after the lease expires.',
      };
    }
    if (current.status !== 'pending' && current.status !== 'processing') {
      return {
        ok: false,
        code: lifecycleCode(current.status),
        action,
        request_id: requestId,
        status: current.status,
        message: `Decision is already ${current.status}.`,
      };
    }
    const at = now();
    return {
      ok: true,
      dry_run: true,
      action,
      request_id: requestId,
      status: targetStatus,
      message_id: current.message_id ?? null,
      card: renderLocked(current, { reason, at }),
    };
  }

  const at = now();
  const updated =
    action === 'cancel'
      ? store.cancel(requestId, { reason, now: at })
      : store.invalidate(requestId, { reason, now: at });
  if (!updated.ok) {
    return {
      ok: false,
      code: lifecycleCode(updated.reason),
      action,
      request_id: requestId,
      status: updated.record?.status ?? null,
      message: `Unable to ${action} ${requestId}: ${updated.reason}`,
    };
  }
  const record = updated.record;
  const card = renderLocked(record, {
    reason:
      action === 'cancel' ? record.cancelled_reason : record.invalidated_reason,
    superseded_by: record.superseded_by ?? null,
    at: action === 'cancel' ? record.cancelled_at : record.invalidated_at,
  });
  let patched = false;
  let patchError = null;
  if (client && record.message_id) {
    const result = await patchDecisionCard(client, record.message_id, card);
    patched = result.ok;
    if (!result.ok) patchError = result.error;
  }
  const outcome = {
    ok: true,
    action,
    request_id: requestId,
    status: record.status,
    message_id: record.message_id ?? null,
    patched,
  };
  if (patchError !== null) outcome.patch_error = patchError;
  // v0.8.0: audit the lifecycle transition when configured.
  if (auditStore && typeof auditStore.record === 'function') {
    try {
      auditStore.record({
        event: action === 'cancel' ? 'decision_cancelled' : 'decision_invalidated',
        event_ts: at,
        request_id: requestId,
        subject_id: record.request?.subject_id ?? null,
        execution_id: null,
        created_at: record.created_at ?? null,
        resolved_at: null,
        reported_at: null,
        outcome: record.status,
        actor_open_id: null,
        kind: record.request?.kind ?? null,
        choice_id: null,
        data: { reason: action === 'cancel' ? record.cancelled_reason : record.invalidated_reason },
      });
    } catch {
      // best-effort
    }
  }
  return outcome;
}

function collectServiceSecrets(env, config, extra = []) {
  const values = [];
  if (config && typeof config === 'object') {
    values.push(config.appSecret, config.appId, config.webhookUrl);
  }
  if (env && typeof env === 'object') {
    for (const key of SERVICE_SECRET_ENV_KEYS) {
      values.push(env[key]);
    }
  }
  if (Array.isArray(extra)) values.push(...extra);
  else if (extra) values.push(extra);
  return [...new Set(values.filter((value) => typeof value === 'string' && value.length > 0))].sort(
    (left, right) => right.length - left.length,
  );
}

/**
 * B6: real deliver for CLI --outbox-drain. Webhook entries are forwarded via
 * the real webhook adapter (AGENT_WEBHOOK_URL); card_patch entries are delivered
 * via the Feishu im.message.patch API. NEVER returns a fake { ok: true } —
 * missing endpoint/credentials or a failed call returns { ok: false, error }
 * so the worker records failure (markFailed -> retry / dead-letter).
 */
function makeRealDeliver(env, config = null, feishuClient = null, options = {}) {
  const webhookUrl =
    (typeof env?.AGENT_WEBHOOK_URL === 'string' && env.AGENT_WEBHOOK_URL.trim() !== ''
      ? env.AGENT_WEBHOOK_URL.trim()
      : config?.webhookUrl ?? '') ;
  const secrets = collectServiceSecrets(env, config);

  return async (entry) => {
    if (entry.kind === 'webhook') {
      if (!webhookUrl) {
        return { ok: false, error: 'no webhook endpoint configured (AGENT_WEBHOOK_URL)' };
      }
      const { forwardWebhook } = await import('./adapters/webhook.mjs');
      try {
        const requestId = entry.identity?.request_id ?? entry.payload?.request_id ?? null;
        const result = await forwardWebhook({
          url: webhookUrl,
          payload: entry.payload ?? {},
          format: 'generic',
          timeoutMs: 15_000,
          // R2-B6: restore the stable webhook idempotency key.
          idempotencyKey: requestId ? `hitl:${requestId}` : undefined,
        });
        // forwardWebhook resolves with { status, body } on HTTP success and
        // throws on failure; both are genuine delivery outcomes.
        const ok = result && typeof result === 'object' && (
          result.ok === true ||
          (Number.isInteger(result.status) && result.status >= 200 && result.status < 300)
        );
        return ok ? { ok: true } : { ok: false, error: result?.error ?? `webhook returned status ${result?.status ?? 'unknown'}` };
      } catch (error) {
        return { ok: false, error: error?.message ?? String(error) };
      }
    }
    if (entry.kind === 'card_patch') {
      const appId = env?.LARK_APP_ID ?? env?.FEISHU_APP_ID ?? config?.appId ?? '';
      const appSecret = env?.LARK_APP_SECRET ?? env?.FEISHU_APP_SECRET ?? config?.appSecret ?? '';
      const { messageId, card } = entry.payload ?? {};
      if (!messageId || !card) {
        return { ok: false, error: 'card_patch payload missing messageId/card' };
      }
      // R2-B6: real Feishu im.message.patch delivery. An injectable
      // client (io.feishuClient) wins for tests; otherwise build the SDK
      // client from loaded credentials. Never fake { ok: false } when
      // credentials exist — attempt the real patch.
      let client = feishuClient;
      if (!client) {
        if (!appId || !appSecret) {
          return { ok: false, error: 'Feishu credentials missing (LARK_APP_ID / LARK_APP_SECRET)' };
        }
        try {
          const { loadSdk, createFeishuClient } = await import('./sdk.mjs');
          const sdk = options.sdk ?? (await loadSdk());
          client = createFeishuClient(sdk, {
            appId,
            appSecret,
            logLevel: 'none',
            feishuDomain: config?.feishuDomain ?? 'feishu',
          });
        } catch (error) {
          return { ok: false, error: error?.message ?? String(error) };
        }
      }
      try {
        const response = await client.im.message.patch({
          path: { message_id: messageId },
          data: { content: JSON.stringify(card) },
        });
        if (response && typeof response.code === 'number' && response.code !== 0) {
          return { ok: false, error: `message patch API returned code ${response.code}` };
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error?.message ?? String(error) };
      }
    }
    return { ok: false, error: `unknown outbox kind: ${entry.kind}` };
  };
}

function scrubServiceFreeText(value, secrets, maxLength) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== 'string') return { ok: false };
  let text = scrubSecrets(value, secrets);
  text = redactSensitiveText(text);
  if (text.length > maxLength) return { ok: false };
  if (CONTROL_CHAR_RE.test(text)) return { ok: false };
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false };
  return { ok: true, value: trimmed };
}

export function validateDecisionExecutionInput(
  { summary, executionId, reportedBy } = {},
  secrets = [],
) {
  const scrubbedSummary = scrubServiceFreeText(
    summary,
    secrets,
    SUMMARY_MAX_CHARS,
  );
  if (!scrubbedSummary.ok) {
    return {
      ok: false,
      error: `summary must be a non-blank string of at most ${SUMMARY_MAX_CHARS} characters without control characters after redaction.`,
    };
  }
  const scrubbedReportedBy = scrubServiceFreeText(
    reportedBy,
    secrets,
    REPORTED_BY_MAX_CHARS,
  );
  if (!scrubbedReportedBy.ok) {
    return {
      ok: false,
      error: `reported_by must be a non-blank string of at most ${REPORTED_BY_MAX_CHARS} characters without control characters after redaction.`,
    };
  }
  let normalizedExecutionId = null;
  if (executionId !== undefined && executionId !== null) {
    if (
      typeof executionId !== 'string' ||
      !EXECUTION_ID_RE.test(executionId)
    ) {
      return {
        ok: false,
        error:
          'execution_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric.',
      };
    }
    normalizedExecutionId = executionId;
  }
  return {
    ok: true,
    summary: scrubbedSummary.value,
    execution_id: normalizedExecutionId,
    reported_by: scrubbedReportedBy.value,
  };
}

function normalizeServicePatchError(value, secrets = []) {
  let text = String(value ?? 'card patch failed');
  text = text.split(/\r\n|[\r\n\u2028\u2029]/)[0];
  text = scrubSecrets(text, secrets);
  text = redactSensitiveText(text);
  text = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  if (text.length > 500) text = text.slice(0, 500);
  return text === '' ? 'card patch failed' : text;
}

function executionReasonCode(reason) {
  switch (reason) {
    case 'not_found':
      return 'NOT_FOUND';
    case 'compacted':
      return 'NOT_FOUND';
    case 'not_resolved':
      return 'NOT_RESOLVED';
    case 'already_applied':
      return 'ALREADY_APPLIED';
    case 'already_failed':
      return 'ALREADY_FAILED';
    case 'execution_conflict':
      return 'EXECUTION_CONFLICT';
    case 'invalid_execution':
      return 'INVALID_ARGUMENTS';
    default:
      return 'STORE_ERROR';
  }
}

function executionConflictResult({
  code,
  action,
  requestId,
  status = null,
  message,
}) {
  return {
    ok: false,
    code,
    action,
    request_id: requestId,
    status,
    message,
  };
}

function renderExecutionReceiptCard(record, execution) {
  const info = {
    ...execution,
    choice_label: record?.resolution?.choice_label ?? null,
    at: execution?.reported_at ?? null,
  };
  return record.status === 'failed'
    ? renderFailedDecisionCard(record.request, info)
    : renderAppliedDecisionCard(record.request, info);
}

/**
 * Record a tri-state execution receipt (resolved -> applied | failed) and
 * best-effort patch the Feishu card to the locked receipt card.
 *
 * @param {object} params
 */
export async function updateDecisionExecution({
  client = null,
  storePath,
  requestId,
  action,
  summary,
  executionId,
  reportedBy,
  execution_id,
  reported_by,
  dryRun = false,
  now = () => new Date().toISOString(),
  secrets = [],
  patchUnavailableError = null,
  auditStore = null,
} = {}) {
  if (action !== 'apply' && action !== 'fail') {
    throw new UsageError('action must be "apply" or "fail".');
  }
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
    throw new UsageError(
      'request_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric.',
    );
  }
  const resolvedExecutionId =
    executionId !== undefined ? executionId : execution_id;
  const resolvedReportedBy = reportedBy !== undefined ? reportedBy : reported_by;
  const validated = validateDecisionExecutionInput(
    {
      summary,
      executionId: resolvedExecutionId,
      reportedBy: resolvedReportedBy,
    },
    secrets,
  );
  if (!validated.ok) throw new UsageError(validated.error);

  const outcome = action === 'apply' ? 'applied' : 'failed';
  const scrubber = (text) => scrubSecrets(text, secrets);
  const storeErrorResult = (error) =>
    executionConflictResult({
      code: 'STORE_ERROR',
      action,
      requestId,
      status: null,
      message: normalizeServicePatchError(
        error?.message ?? 'decision store error',
        secrets,
      ),
    });
  let store;
  try {
    store = new HitlRequestStore({
      filePath: storePath,
      now,
      scrubber,
    });
  } catch (error) {
    return storeErrorResult(error);
  }

  if (dryRun) {
    let current;
    try {
      current = store.get(requestId);
    } catch (error) {
      return storeErrorResult(error);
    }
    if (!current) {
      return executionConflictResult({
        code: 'NOT_FOUND',
        action,
        requestId,
        status: null,
        message: `Decision request not found: ${requestId}`,
      });
    }
    if (current.status === 'resolved') {
      const at = now();
      const execution = {
        outcome,
        summary: validated.summary,
        execution_id: validated.execution_id,
        reported_by: validated.reported_by,
        reported_at: at,
        card_patched_at: null,
        card_patch_error: null,
      };
      return {
        ok: true,
        dry_run: true,
        action,
        request_id: requestId,
        status: outcome,
        message_id: current.message_id ?? null,
        card: renderExecutionReceiptCard(
          { ...current, status: outcome, resolution: current.resolution },
          execution,
        ),
        execution,
      };
    }
    if (current.status === 'applied' || current.status === 'failed') {
      if (current.status !== outcome) {
        const code =
          current.status === 'applied' ? 'ALREADY_APPLIED' : 'ALREADY_FAILED';
        return executionConflictResult({
          code,
          action,
          requestId,
          status: current.status,
          message: `Decision is already ${current.status}: ${requestId}`,
        });
      }
      const currentExecutionId = current.execution?.execution_id ?? null;
      if (currentExecutionId !== validated.execution_id) {
        return executionConflictResult({
          code: 'EXECUTION_CONFLICT',
          action,
          requestId,
          status: current.status,
          message: `Decision execution conflict for ${requestId}.`,
        });
      }
      const execution = current.execution ?? null;
      return {
        ok: true,
        dry_run: true,
        idempotent: true,
        already: true,
        action,
        request_id: requestId,
        status: current.status,
        message_id: current.message_id ?? null,
        card: execution ? renderExecutionReceiptCard(current, execution) : null,
        execution,
      };
    }
    return executionConflictResult({
      code: 'NOT_RESOLVED',
      action,
      requestId,
      status: current.status,
      message: `Decision is not resolved: ${requestId} (${current.status})`,
    });
  }

  let recordResult;
  try {
    recordResult = store.recordExecution(requestId, {
      outcome,
      summary: validated.summary,
      execution_id: validated.execution_id,
      reported_by: validated.reported_by,
      now: now(),
    });
  } catch (error) {
    return storeErrorResult(error);
  }
  if (!recordResult.ok) {
    const code = executionReasonCode(recordResult.reason);
    const status = recordResult.record?.status ?? null;
    let message;
    if (code === 'NOT_FOUND') {
      message = `Decision request not found: ${requestId}`;
    } else if (code === 'NOT_RESOLVED') {
      message = `Decision is not resolved: ${requestId}`;
    } else if (code === 'ALREADY_APPLIED' || code === 'ALREADY_FAILED') {
      message = `Decision is already ${status}: ${requestId}`;
    } else if (code === 'EXECUTION_CONFLICT') {
      message = `Decision execution conflict for ${requestId}.`;
    } else {
      message = `Unable to ${action} ${requestId}: ${recordResult.reason}`;
    }
    return executionConflictResult({
      code,
      action,
      requestId,
      status,
      message: scrubSecrets(message, secrets),
    });
  }

  let record = recordResult.record;
  const idempotent = recordResult.idempotent === true;
  const changed = recordResult.changed === true;
  let patched = false;
  let patchError = null;
  const patchedAlready = record.execution?.card_patched_at != null;
  const shouldPatch =
    (changed || (idempotent && !patchedAlready)) && Boolean(record.message_id);

  if (shouldPatch) {
    let patchResult;
    if (client) {
      const card = renderExecutionReceiptCard(record, record.execution);
      patchResult = await patchDecisionCard(
        client,
        record.message_id,
        card,
      );
    } else {
      patchResult = {
        ok: false,
        error:
          typeof patchUnavailableError === 'string' &&
          patchUnavailableError !== ''
            ? `Feishu client unavailable: ${patchUnavailableError}`
            : 'Feishu client unavailable.',
      };
    }
    patched = patchResult.ok;
    if (!patchResult.ok) {
      patchError = normalizeServicePatchError(patchResult.error, secrets);
    }
    try {
      const metadata = store.recordExecutionPatch(requestId, {
        ok: patchResult.ok,
        error: patchResult.ok ? null : patchError,
        now: now(),
      });
      if (metadata?.ok && metadata.record) {
        record = metadata.record;
      }
    } catch {
      // Metadata recording is non-fatal after the receipt state committed.
    }
  }

  const result = {
    ok: true,
    action,
    request_id: requestId,
    status: record.status,
    message_id: record.message_id ?? null,
    patched,
  };
  if (idempotent) {
    result.idempotent = true;
    result.already = true;
  }
  if (patchError !== null) result.patch_error = patchError;
  result.execution = record.execution ?? null;
  // v0.8.0: audit the execution receipt outcome when configured.
  if (auditStore && typeof auditStore.record === 'function' && changed) {
    try {
      auditStore.record({
        event: outcome === 'applied' ? 'decision_applied' : 'decision_failed',
        event_ts: now(),
        request_id: requestId,
        subject_id: record.request?.subject_id ?? null,
        execution_id: record.execution?.execution_id ?? null,
        created_at: record.created_at ?? null,
        resolved_at: record.resolution?.resolved_at ?? null,
        reported_at: record.execution?.reported_at ?? null,
        outcome,
        actor_open_id: null,
        kind: record.request?.kind ?? null,
        choice_id: record.resolution?.choice_id ?? null,
        data: { summary: validated.summary ?? null },
      });
    } catch {
      // best-effort
    }
  }
  return result;
}

/**
 * Pure-read status projection for one decision request. Never writes to the
 * store, never loads credentials, never calls Feishu.
 */
export function getDecisionStatus({
  storePath,
  requestId,
  now = () => new Date().toISOString(),
} = {}) {
  const safeRequestId =
    typeof requestId === 'string'
      ? requestId.replace(CONTROL_CHAR_RE, ' ').trim().slice(0, 128)
      : null;
  if (typeof requestId !== 'string' || requestId === '') {
    return {
      ok: false,
      code: 'NOT_FOUND',
      found: false,
      request_id: safeRequestId,
      message: `Decision request not found: ${safeRequestId ?? ''}`,
    };
  }
  let status;
  try {
    const store = new HitlRequestStore({ filePath: storePath, now });
    status = store.getStatus(requestId);
  } catch (error) {
    return {
      ok: false,
      code: 'STORE_ERROR',
      found: false,
      request_id: requestId,
      message: normalizeServicePatchError(
        error?.message ?? 'decision store read failed',
        [],
      ),
    };
  }
  if (!status.found) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      found: false,
      request_id: safeRequestId,
      message: `Decision request not found: ${safeRequestId}`,
    };
  }
  return {
    ok: true,
    found: true,
    request_id: status.request_id,
    status: status.status,
    decision_resolved: status.decision_resolved,
    resolution: status.resolution,
    execution: status.execution,
    message_id: status.message_id,
    chat_id: status.chat_id,
    created_at: status.created_at,
    expires_at: status.expires_at,
    updated_at: status.updated_at,
  };
}

/**
 * @param {object} params
 * @param {object} params.client Feishu SDK client
 * @param {object} params.request normalized DecisionRequest
 * @param {string} params.chatId
 * @param {string} params.storePath
 * @param {() => string} [params.now]
 */
export async function sendDecisionRequest({
  client,
  request,
  chatId,
  storePath,
  card: prebuiltCard = null,
  now = () => new Date().toISOString(),
  secrets = [],
  auditStore = null,
  // v0.8.0 Slice 2 (REQ-RA-012): optional feed-dedup guard. When supplied,
  // decide() runs BEFORE the Feishu send: suppress/coalesce skips the send
  // and surfaces a FEED_SUPPRESSED/FEED_COALESCED warning on the result envelope.
  feedDedup = null,
  feedChatId = null,
  feedDedupKey = null,
  feedPriority = 'normal',
  feedUrgency = 'normal',
  feedSubjectId = null,
  feedEventType = null,
  // v0.8.0 Slice 2 (REQ-RA-011): orthogonal allowed_approvers attach —
  // validated with REQ-RA-008 rules and attached onto the request BEFORE
  // card rendering and persistence.
  allowedApprovers = null,
  // Wave 3.5: semantic header intent and canonical Store resolution inputs.
  intent,
  env,
  envFile,
  packageRoot,
  cwd,
  existsSync,
  readFileSync,
  // Programmatic test seams for Store persistence/readback.
  readbackStore = null,
  storeFactory = null,
}) {
  // S2-T5: orthogonal allowed_approvers attach — validate then attach onto
  // the request object before card rendering and persistence.
  let outboundRequest = request;
  if (allowedApprovers !== null && allowedApprovers !== undefined) {
    const validation = validateDecisionRequest({
      ...request,
      allowed_approvers: allowedApprovers,
    });
    if (!validation.ok) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ALLOWED_APPROVERS',
          message: validation.errors
            .map((e) => `${e.code}@${e.path}: ${e.message}`)
            .join('; '),
        },
      };
    }
    outboundRequest = validation.request;
  }

  // Wave 3.5 (REQ-W35-011): validate intent in step 1, before feed-dedup,
  // Store resolution/preflight, render, send, persist, or readback.
  if (intent !== undefined) {
    try {
      headerTemplateForIntent(intent);
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INTENT',
          message:
            error?.message ??
            'intent must be one of success, info, warning, error.',
        },
      };
    }
  }

  // S2-T4: feed-dedup decision runs BEFORE the Feishu send.
  const feedDecision = feedDedup
    ? feedDedup.decide({
        chatId: feedChatId ?? chatId,
        dedupKey: feedDedupKey ?? outboundRequest.request_id,
        priority: feedPriority,
        urgency: feedUrgency,
        subjectId: feedSubjectId,
        eventType: feedEventType,
        at: now(),
      })
    : null;
  if (feedDecision && feedDecision.action !== 'send') {
    // REQ-RA-012: every suppress/coalesce emits exactly one `feed_suppressed`
    // audit event when an audit store is configured, then surfaces the
    // non-blocking warnings[] entry.
    if (auditStore && typeof auditStore.record === 'function') {
      try {
        auditStore.record({
          event: 'feed_suppressed',
          event_ts: now(),
          request_id: outboundRequest.request_id,
          subject_id: outboundRequest.subject_id ?? null,
          execution_id: null,
          created_at: request.created_at ?? null,
          resolved_at: null,
          reported_at: null,
          outcome: feedDecision.action,
          actor_open_id: null,
          kind: outboundRequest.kind ?? null,
          choice_id: null,
          data: {
            reason: feedDecision.reason,
            suppressed_count: feedDecision.suppressed_count ?? 0,
            next_allowed_at: feedDecision.next_allowed_at ?? null,
          },
        });
      } catch { /* audit is best-effort */ }
    }
    return {
      ok: true,
      request_id: outboundRequest.request_id,
      warnings: [
        {
          code:
            feedDecision.action === 'suppress' ? 'FEED_SUPPRESSED' : 'FEED_COALESCED',
          reason: feedDecision.reason,
          suppressed_count: feedDecision.suppressed_count ?? 0,
          next_allowed_at: feedDecision.next_allowed_at ?? null,
        },
      ],
    };
  }

  // Wave 3.5 (REQ-W35-015): canonical Store path preflight runs strictly
  // AFTER feed-dedup and BEFORE render, send, persist, or readback.
  if (
    storePath !== undefined &&
    storePath !== null &&
    (typeof storePath !== 'string' || storePath.trim() === '')
  ) {
    return {
      ok: false,
      error: {
        code: 'STORE_PATH_UNRESOLVED',
        message: 'HITL store path is blank or not a string.',
      },
    };
  }
  let resolvedStorePath;
  try {
    resolvedStorePath = resolveHitlStorePath({
      ...(typeof storePath === 'string' && storePath.trim() !== ''
        ? { explicitPath: storePath }
        : {}),
      env: env ?? process.env,
      envFile,
      packageRoot,
      cwd,
      ...(existsSync !== undefined ? { existsSync } : {}),
      ...(readFileSync !== undefined ? { readFileSync } : {}),
    });
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'STORE_PATH_UNRESOLVED',
        message: scrubSecrets(
          error?.message ?? 'Failed to resolve HITL store path.',
          secrets,
        ),
      },
    };
  }
  if (
    typeof resolvedStorePath !== 'string' ||
    resolvedStorePath.trim() === ''
  ) {
    return {
      ok: false,
      error: {
        code: 'STORE_PATH_UNRESOLVED',
        message: 'HITL store path resolved to an empty value.',
      },
    };
  }

  // BLOCK-3 (Codex R1): whenever the orthogonal allowlist is attached
  // post-compilation, ALWAYS re-render the Card 2.0 from the updated
  // outboundRequest — never reuse the pre-attach prebuiltCard, so the
  // sent card always displays the 🔒 indicator (without leaking open_ids).
  const renderOpts = intent === undefined ? {} : { intent };
  const card =
    allowedApprovers !== null && allowedApprovers !== undefined
      ? renderDecisionCard(outboundRequest, renderOpts)
      : prebuiltCard != null
        ? applyIntentToCard(prebuiltCard, intent)
        : renderDecisionCard(outboundRequest, renderOpts);
  const response = await client.im.message.create({
    params: { receive_id_type: 'chat_id' },
    data: {
      receive_id: chatId,
      msg_type: 'interactive',
      content: JSON.stringify(card),
    },
  });
  if (!response || (typeof response.code === 'number' && response.code !== 0)) {
    return {
      ok: false,
      error: {
        code: 'FEISHU_API_ERROR',
        message: `Feishu API rejected the card: code=${response?.code ?? 'unknown'} msg=${response?.msg ?? 'unknown'}`,
      },
    };
  }
  const messageId = response?.data?.message_id;
  if (typeof messageId !== 'string' || messageId === '') {
    return {
      ok: false,
      error: {
        code: 'NO_MESSAGE_ID',
        message: 'Feishu accepted the request but returned no message_id.',
      },
    };
  }

  const openStore = () => {
    if (typeof storeFactory === 'function') {
      return storeFactory({ filePath: resolvedStorePath, now });
    }
    if (storeFactory && typeof storeFactory === 'object') return storeFactory;
    return new HitlRequestStore({ filePath: resolvedStorePath, now });
  };

  const orphanFailure = async (code, message, reason) => {
    let patchOutcome = { ok: false, error: 'Orphan patch failed.' };
    try {
      const lockedCard = renderInvalidatedDecisionCard(outboundRequest, {
        reason: '决策状态写入校验失败',
        superseded_by: null,
        at: now(),
      });
      patchOutcome = await patchDecisionCard(client, messageId, lockedCard);
    } catch (error) {
      patchOutcome = {
        ok: false,
        error: error?.message ?? String(error),
      };
    }
    const failure = {
      ok: false,
      request_id: outboundRequest.request_id,
      message_id: messageId,
      chat_id: chatId,
      persisted: false,
      delivery: 'orphan',
      orphan_card_patched: patchOutcome.ok === true,
      error: { code, message },
    };
    if (reason !== undefined) failure.error.reason = reason;
    if (patchOutcome.ok !== true) {
      failure.orphan_patch_error = scrubSecrets(
        patchOutcome.error ?? 'Orphan patch failed.',
        secrets,
      );
    }
    return failure;
  };

  let registered;
  try {
    const store = openStore();
    registered = store.registerAndSupersede(
      outboundRequest,
      {
        message_id: messageId,
        chat_id: chatId,
        created_at: now(),
      },
      {
        now: now(),
        reason: '对象版本已更新',
      },
    );
  } catch (error) {
    const detail =
      error?.message ??
      (typeof error === 'string' ? error : 'Failed to persist decision request');
    const message = scrubSecrets(detail, secrets);
    return orphanFailure('STORE_PERSIST_FAILED', message);
  }

  // Wave 3.5 (REQ-W35-016): post-write readback against a fresh store handle.
  let readbackStatus;
  let readbackRecord;
  try {
    const rbStore = readbackStore ?? openStore();
    readbackStatus = rbStore.getStatus(outboundRequest.request_id);
    readbackRecord = rbStore.get(outboundRequest.request_id);
  } catch (error) {
    const detail = scrubSecrets(
      error?.message ?? (typeof error === 'string' ? error : 'read failed'),
      secrets,
    );
    return orphanFailure(
      'STORE_READBACK_FAILED',
      `Store readback failed: ${detail}`,
      'read_error',
    );
  }
  let readbackReason = null;
  if (!readbackStatus || readbackStatus.found !== true || !readbackRecord) {
    readbackReason = 'missing_record';
  } else if (readbackStatus.status !== 'pending') {
    readbackReason = 'status_mismatch';
  } else if (
    readbackStatus.message_id !== messageId ||
    readbackRecord.message_id !== messageId
  ) {
    readbackReason = 'message_id_mismatch';
  } else if (
    readbackStatus.chat_id !== chatId ||
    readbackRecord.chat_id !== chatId
  ) {
    readbackReason = 'chat_id_mismatch';
  } else if (
    readbackRecord.request_id !== outboundRequest.request_id ||
    readbackRecord.request?.request_id !== outboundRequest.request_id
  ) {
    readbackReason = 'request_id_mismatch';
  }
  if (readbackReason !== null) {
    return orphanFailure(
      'STORE_READBACK_FAILED',
      `Store readback verification failed (${readbackReason}).`,
      readbackReason,
    );
  }

  const hasSubject = Boolean(outboundRequest.subject_id && outboundRequest.subject_revision);
  const supersededRequestIds = [];
  const supersededPatchErrors = [];
  if (hasSubject) {
    for (const entry of registered.superseded ?? []) {
      supersededRequestIds.push(entry.request_id);
      if (!entry.message_id) continue;
      const supersededCard = renderInvalidatedDecisionCard(entry.request, {
        reason: entry.record.invalidated_reason,
        superseded_by: entry.record.superseded_by,
        at: entry.record.invalidated_at,
      });
      const patchOutcome = await patchDecisionCard(
        client,
        entry.message_id,
        supersededCard,
      );
      if (!patchOutcome.ok) {
        supersededPatchErrors.push({
          request_id: entry.request_id,
          message_id: entry.message_id,
          error: scrubSecrets(patchOutcome.error ?? 'patch failed', secrets),
        });
      }
    }
  }
  const result = {
    ok: true,
    request_id: outboundRequest.request_id,
    message_id: messageId,
    card_schema: '2.0',
  };
  if (hasSubject) {
    result.superseded_request_ids = supersededRequestIds;
    result.superseded_patch_errors = supersededPatchErrors;
  }
  // v0.8.0: record `decision_sent` when an audit store is configured.
  if (auditStore && typeof auditStore.record === 'function') {
    try {
      auditStore.record({
        event: 'decision_sent',
        event_ts: now(),
        request_id: outboundRequest.request_id,
        subject_id: outboundRequest.subject_id ?? null,
        execution_id: null,
        created_at: outboundRequest.created_at ?? null,
        resolved_at: null,
        reported_at: null,
        outcome: null,
        actor_open_id: null,
        kind: outboundRequest.kind ?? null,
        choice_id: null,
        data: {},
      });
    } catch {
      // audit is best-effort; never break the send
    }
  }
  return result;
}

/**
 * CLI entry point. Returns the process exit code.
 *
 * @param {string[]} argv
 * @param {object} [io] injectable streams/sdk/client/clock for tests
 */
function unknownTemplateResult(template, secrets = [], available = listTemplates()) {
  const safeTemplate = sanitizeTemplateDiagnostic(template, secrets, 128);
  return sanitizeTemplatePayload(
    {
      ok: false,
      code: 'UNKNOWN_TEMPLATE',
      template: safeTemplate,
      available_templates: available,
    },
    secrets,
  );
}

function compileThrowResult(template, error, secrets = []) {
  const firstLine = (value, fallback) =>
    sanitizeTemplateDiagnostic(
      typeof value === 'string' && value.trim() !== '' ? value : fallback,
      secrets,
    );
  const safeTemplate = sanitizeTemplateDiagnostic(template, secrets, 128);
  const entries =
    Array.isArray(error?.errors) && error.errors.length > 0
      ? error.errors.map((entry) => ({
          field:
            typeof entry?.path === 'string'
              ? sanitizeTemplateDiagnostic(entry.path, secrets, 400)
              : '$',
          code:
            typeof entry?.code === 'string' && entry.code.length > 0
              ? sanitizeTemplateDiagnostic(entry.code, secrets, 128)
              : 'COMPILE_ERROR',
          why: firstLine(entry?.message, 'template compilation failed'),
          hint: 'Fix template input or template output to satisfy the safe semantic blocks contract.',
        }))
      : [
          {
            field: '$',
            code: 'TEMPLATE_COMPILE_ERROR',
            why: firstLine(error?.message, 'template compilation failed'),
            hint: 'Fix template input or template output to satisfy the safe semantic blocks contract.',
          },
        ];
  return sanitizeTemplatePayload(
    {
      ok: false,
      code: 'TEMPLATE_COMPILE_ERROR',
      template: safeTemplate,
      missing: [],
      errors: entries,
    },
    secrets,
  );
}

function sanitizedCompileFailure(template, secrets, code, why) {
  const safeTemplate = sanitizeTemplateDiagnostic(template, secrets, 128);
  return sanitizeTemplatePayload(
    {
      ok: false,
      code: 'TEMPLATE_COMPILE_ERROR',
      template: safeTemplate,
      missing: [],
      errors: [
        {
          field: '$',
          code: sanitizeTemplateDiagnostic(code, secrets, 128),
          why: sanitizeTemplateDiagnostic(why, secrets),
          hint: 'Fix template input or output so the sanitized payload satisfies the safe semantic blocks and agent_hitl_v1 bounds.',
        },
      ],
    },
    secrets,
  );
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const stderrWrite = (line) => stderr.write(`${line}\n`);

  let options;
  try {
    options = parseDecisionSendArgs(argv, {
      resolveDefaultChatId: () => {
        if (!shouldResolveDefaultChatId(argv)) return '';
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

  // Resolve the HITL store path once for every mode: explicit `--store`
  // wins; otherwise AGENT_HITL_STORE > FEISHU_HITL_STORE > default. A missing
  // explicit `--env-file` is a config/usage error (exit 2).
  let storePath;
  try {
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
      storePath = path.resolve(io.cwd ?? process.cwd(), options.store);
    } else {
      storePath = resolveHitlStorePath({
        env: io.env ?? process.env,
        envFile: options.envFile,
        cwd: io.cwd,
        packageRoot: io.packageRoot,
        existsSync: io.existsSync,
        readFileSync: io.readFileSync,
      });
    }
  } catch (error) {
    if (error instanceof ConfigError) {
      stderrWrite(`agent-lark-send: ${error.message}`);
      return 2;
    }
    throw error;
  }

  if (options.status !== undefined) {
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

  // v0.8.0: --outbox-status / --metrics / --outbox-drain read-only surfaces.
  if (options.outboxStatus || options.metrics || options.outboxDrain) {
    const now = io.now ?? (() => new Date().toISOString());
    const env = io.env ?? process.env;
    // P1-1: --outbox-drain must validate FEISHU_DOMAIN through the unified
    // credential-free resolver BEFORE touching the outbox or constructing a
    // client. loadConfig below is best-effort (credential-less webhook drain
    // must keep working), so an invalid non-empty FEISHU_DOMAIN would
    // otherwise be swallowed and fall back to 'feishu'.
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
    // B6: resolve outbox/audit paths through the unified config (CLI flag
    // > AGENT_OUTBOX_PATH / config.outboxPath > AGENT_LARK_AUDIT_PATH /
    // config.auditPath). Config is best-effort here: read-only surfaces must
    // work without credentials.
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
        : config?.outboxPath ??
          storePath.replace(/\.json$/, '.outbox.json'));
    const auditPath =
      options.auditPath ??
      (typeof env.AGENT_LARK_AUDIT_PATH === 'string' && env.AGENT_LARK_AUDIT_PATH.trim() !== ''
        ? env.AGENT_LARK_AUDIT_PATH
        : config?.auditPath ?? null);

    // R2-B6: --dry-run short-circuits BEFORE any store/salt/network write —
    // including --outbox-drain --dry-run (zero disk writes, zero claims).
    if (options.dryRun) {
      stdout.write(`${JSON.stringify({ dry_run: true })}\n`);
      return 0;
    }

    // B6: pure read-only inspection for --outbox-status / --metrics —
    // never recover(), never mkdir, never write any file on disk.
    // --outbox-drain needs a writable store (it claims and marks outcomes).
    const auditSecrets = collectServiceSecrets(env, config);
    // BLOCK-3: resolve the single auditLog (and scrubber) FIRST, then
    // construct the writable store ONCE with { auditLog, scrubber } so
    // recover() on startup emits outbox_dead_letter into the audit log.
    // Never construct an unaudited writable store beforehand.
    const auditLog = auditPath
      ? createAuditLog({
          filePath: auditPath,
          now,
          scrubber: (text) => scrubConfiguredSecrets(text, auditSecrets),
        })
      : null;
    const store = createOutboxStore({
      filePath: outboxPath,
      now,
      readOnly: !options.outboxDrain,
      auditLog,
      scrubber: auditSecrets.length > 0
        ? (text) => scrubConfiguredSecrets(text, auditSecrets)
        : undefined,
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
    // --outbox-drain: drain with the real deliver path (webhook forwarder /
    // Feishu card patch). Never fake { ok: true }. The store was already
    // constructed ONCE above with { auditLog, scrubber } wired in (BLOCK-3),
    // so recover()'s dead-letter audit events land in the audit log.
    if (options.outboxDrain) {
      const { createOutboxWorker } = await import('./outbox-worker.mjs');
      const deliverConfig = config
        ? { ...config, feishuDomain: validatedFeishuDomain }
        : { feishuDomain: validatedFeishuDomain };
      const deliver = makeRealDeliver(
        env,
        deliverConfig,
        io.feishuClient ?? null,
        { sdk: io.sdk ?? null },
      );
      const worker = createOutboxWorker({
        store,
        deliver,
        now,
      });
      const summary = await worker.drainAll();
      if (options.json) stdout.write(`${JSON.stringify(summary)}\n`);
      else {
        stdout.write(
          `Drain: claimed=${summary.claimed} delivered=${summary.delivered} failed=${summary.failed} dead_lettered=${summary.dead_lettered} skipped_future=${summary.skipped_future}\n`,
        );
      }
      return 0;
    }
  }

  if (options.apply !== undefined || options.fail !== undefined) {
    const action = options.apply !== undefined ? 'apply' : 'fail';
    const requestId = action === 'apply' ? options.apply : options.fail;
    const now = io.now ?? (() => new Date().toISOString());
    const env = io.env ?? process.env;
    // v0.8.0: audit injection for --apply / --fail.
    const auditPath =
      options.auditPath ??
      (typeof env.AGENT_LARK_AUDIT_PATH === 'string' && env.AGENT_LARK_AUDIT_PATH.trim() !== ''
        ? env.AGENT_LARK_AUDIT_PATH
        : null);
    const auditSecrets = collectServiceSecrets(env, null);
    const auditStore = auditPath
      ? createAuditLog({
          filePath: auditPath,
          scrubber: (text) => scrubConfiguredSecrets(text, auditSecrets),
        })
      : null;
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
          stdout.write(
            `agent-lark-send: [dry-run] ${action} ${requestId} -> ${preview.status}\n`,
          );
          stdout.write(`${JSON.stringify(preview.card, null, 2)}\n`);
        } else {
          stderrWrite(
            `agent-lark-send: ${scrubSecrets(preview.message ?? preview.code, secrets)}`,
          );
        }
        return preview.ok ? 0 : 1;
      } catch (error) {
        stderrWrite(
          `agent-lark-send: ${scrubSecrets(error?.message ?? error, secrets)}`,
        );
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
    let client = io.client ?? null;
    let initError = null;
    if (!client) {
      try {
        if (!config) {
          throw configError ?? new Error('Feishu configuration unavailable.');
        }
        const sdk = io.sdk ?? (await loadSdk());
        client = createFeishuClient(sdk, config);
      } catch (error) {
        initError = normalizeServicePatchError(error?.message ?? error, secrets);
      }
    }
    let result;
    try {
      result = await updateDecisionExecution({
        client,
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
      stderrWrite(
        `agent-lark-send: ${normalizeServicePatchError(error?.message ?? error, secrets)}`,
      );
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
      result.patch_error = normalizeServicePatchError(
        `Feishu client unavailable: ${initError}`,
        secrets,
      );
    }
    if (typeof result.patch_error === 'string') {
      result.patch_error = normalizeServicePatchError(
        result.patch_error,
        secrets,
      );
    }
    if (!result.ok) {
      stderrWrite(
        `agent-lark-send: ${scrubSecrets(
          result.message ?? `${action} failed: ${result.code}`,
          secrets,
        )}`,
      );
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

  if (options.invalidate !== undefined || options.cancel !== undefined) {
    const action = options.cancel !== undefined ? 'cancel' : 'invalidate';
    const requestId =
      action === 'cancel' ? options.cancel : options.invalidate;
    const now = io.now ?? (() => new Date().toISOString());
    // v0.8.0: audit injection for --invalidate / --cancel.
    const env = io.env ?? process.env;
    const auditPath =
      options.auditPath ??
      (typeof env.AGENT_LARK_AUDIT_PATH === 'string' && env.AGENT_LARK_AUDIT_PATH.trim() !== ''
        ? env.AGENT_LARK_AUDIT_PATH
        : null);
    const auditSecrets = collectServiceSecrets(env, null);
    const auditStore = auditPath
      ? createAuditLog({
          filePath: auditPath,
          scrubber: (text) => scrubConfiguredSecrets(text, auditSecrets),
        })
      : null;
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
        stdout.write(
          `agent-lark-send: [dry-run] ${action} ${requestId} -> ${preview.status}\n`,
        );
        stdout.write(`${JSON.stringify(preview.card, null, 2)}\n`);
      } else {
        if (options.json) stdout.write(`${JSON.stringify(preview)}\n`);
        stderrWrite(`agent-lark-send: ${preview.message ?? preview.code}`);
      }
      return preview.ok ? 0 : 1;
    }

    let client = io.client ?? null;
    const secrets = [];
    if (typeof io.env?.FEISHU_APP_SECRET === 'string') {
      secrets.push(io.env.FEISHU_APP_SECRET);
    }
    if (typeof io.env?.LARK_APP_SECRET === 'string') {
      secrets.push(io.env.LARK_APP_SECRET);
    }
    let initError = null;
    if (!client) {
      try {
        const config = loadConfig({
          env: io.env ?? process.env,
          envFile: options.envFile,
          requireWebhook: false,
        });
        if (config.appSecret) secrets.push(config.appSecret);
        const sdk = io.sdk ?? (await loadSdk());
        client = createFeishuClient(sdk, config);
      } catch (error) {
        initError = scrubSecrets(error?.message ?? error, secrets);
      }
    }
    let result;
    try {
      result = await updateDecisionLifecycle({
        client,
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
      stderrWrite(
        `agent-lark-send: ${scrubSecrets(result.message ?? `${action} failed: ${result.code}`, secrets)}`,
      );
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

  if (options.blocksSchema) {
    stdout.write(`${JSON.stringify(BLOCKS_SCHEMA, null, 2)}\n`);
    return 0;
  }

  const templateMode = options.listTemplates || options.schema || options.template !== undefined;
  const templateSecrets = templateMode
    ? collectServiceSecrets(io.env ?? process.env, null)
    : [];
  const templateDiagnostic = (value, max) =>
    sanitizeTemplateDiagnostic(value, templateSecrets, max);
  let externalTemplates = [];
  if (templateMode) {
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
    if (!loaded || loaded.ok !== true) {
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
      stderrWrite(
        templateDiagnostic(
          `agent-lark-send: external template load failed (${loadCode}).`,
          300,
        ),
      );
      return 2;
    }
    externalTemplates = Array.isArray(loaded.templates) ? loaded.templates : [];
  }
  const templateCatalog = templateMode
    ? createTemplateCatalog({ external: externalTemplates })
    : null;

  if (options.listTemplates) {
    const descriptors = templateCatalog.listTemplateDescriptors({
      secrets: templateSecrets,
    });
    const payload = sanitizeTemplatePayload(
      { ok: true, templates: descriptors },
      templateSecrets,
    );
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }

  if (options.schema) {
    const templateName = options.template;
    const template = templateCatalog.getTemplate(templateName);
    if (!template) {
      stdout.write(
        `${JSON.stringify(
          unknownTemplateResult(
            templateName,
            templateSecrets,
            templateCatalog.listTemplates(),
          ),
        )}\n`,
      );
      return 2;
    }
    if (typeof template.getSchema !== 'function') {
      stderrWrite(
        templateDiagnostic(
          `agent-lark-send: template "${templateName}" does not provide getSchema().`,
        ),
      );
      return 2;
    }
    try {
      const schema = template.getSchema({ secrets: templateSecrets });
      const sanitized = sanitizeTemplatePayload(schema, templateSecrets);
      stdout.write(`${JSON.stringify(sanitized, null, 2)}\n`);
      return 0;
    } catch (error) {
      const failure = compileThrowResult(templateName, error, templateSecrets);
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        templateDiagnostic(
          `agent-lark-send: template "${templateName}" schema generation failed (${failure.code}).`,
        ),
      );
      return 2;
    }
  }

  let selectedTemplate = null;
  if (options.template !== undefined) {
    selectedTemplate = templateCatalog.getTemplate(options.template);
    if (!selectedTemplate) {
      stdout.write(
        `${JSON.stringify(
          unknownTemplateResult(
            options.template,
            templateSecrets,
            templateCatalog.listTemplates(),
          ),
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
      templateMode
        ? templateDiagnostic(`agent-lark-send: ${error.message}`)
        : `agent-lark-send: ${error.message}`,
    );
    return 2;
  }

  let request;
  let compiled = null;
  if (options.template !== undefined) {
    const template = selectedTemplate;
    // Slice 2 (REQ-CU-011): --layout-hint / --capability-profile /
    // --composer-timeout thread into the template compile context.
    // --layout-hint is the ONLY composer knob on the public CLI surface
    // (P1-2 lock: NO --composer-adapter flag — adapters are a
    // programmatic JS/ESM seam, passed by reference, never named from argv).
    // --capability-profile is validated fail-closed at parse time; resolve
    // to the frozen profile object here so an unknown name never silently
    // falls back.
    let rawCompiled;
    try {
      const capabilityProfile =
        options.capabilityProfile === undefined
          ? undefined
          : resolveCapabilityProfile(options.capabilityProfile);
      // P1-2: the pr-review template exposes an explicit async entry that
      // awaits composeDecisionSurface so a registered ComposerAdapter
      // actually runs (timeout race + lossless fallback). Other templates
      // keep the synchronous registry contract.
      if (template.name === PR_REVIEW_TEMPLATE) {
        // P1-2 (R3): the CLI is a host process — adapters are registered
        // programmatically at startup (registerComposerAdapter) and live in the
        // same module registry, so main() resolves the REGISTERED adapter by
        // reference here. There is deliberately no --composer-adapter argv flag
        // (P1-2 lock): the wire never names an adapter, the host injects it.
        // With nothing registered the async entry runs the deterministic core
        // with zero warnings, and --composer-timeout still threads through.
        const registeredAdapter = getHostRegisteredComposerAdapter();
        rawCompiled = await compilePrReviewInputAsync(parsed, {
          secrets: templateSecrets,
          layoutHint: options.layoutHint,
          capabilityProfile,
          composerTimeoutMs: options.composerTimeoutMs,
          ...(registeredAdapter !== null ? { adapter: registeredAdapter } : {}),
        });
      } else {
        rawCompiled = template.compile(parsed, {
          secrets: templateSecrets,
          layoutHint: options.layoutHint,
          capabilityProfile,
          composerTimeoutMs: options.composerTimeoutMs,
        });
      }
    } catch (error) {
      if (error instanceof UsageError) {
        // Fail-closed profile/flag validation (Slice 2): report the usage
        // error directly, exit 2 before any Feishu call.
        stderrWrite(`agent-lark-send: ${error.message}`);
        stderrWrite('Run with --help for usage.');
        return 2;
      }
      const failure = compileThrowResult(options.template, error, templateSecrets);
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        templateDiagnostic(
          `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
        ),
      );
      return 2;
    }
    try {
      compiled = sanitizeTemplatePayload(rawCompiled, templateSecrets);
    } catch (error) {
      const failure = sanitizedCompileFailure(
        options.template,
        templateSecrets,
        'SANITIZED_BOUNDS_ERROR',
        error instanceof Error ? error.message : 'template result sanitization failed',
      );
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        templateDiagnostic(
          `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
        ),
      );
      return 2;
    }
    if (!compiled || typeof compiled !== 'object' || Array.isArray(compiled)) {
      const failure = sanitizedCompileFailure(
        options.template,
        templateSecrets,
        'INVALID_TEMPLATE_RESULT',
        'template compile() must return a result object',
      );
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        templateDiagnostic(
          `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
        ),
      );
      return 2;
    }
    if (compiled.ok === false) {
      stdout.write(`${JSON.stringify(compiled)}\n`);
      stderrWrite(
        templateDiagnostic(
          `agent-lark-send: template "${options.template}" validation failed (${compiled?.code ?? 'INVALID_TEMPLATE_INPUT'}).`,
        ),
      );
      return 2;
    }
    if (compiled.ok !== true) {
      const failure = sanitizedCompileFailure(
        options.template,
        templateSecrets,
        'INVALID_TEMPLATE_RESULT',
        'template compile() result must include ok: true or ok: false',
      );
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        templateDiagnostic(
          `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
        ),
      );
      return 2;
    }
    if (!compiled.request || !compiled.card) {
      const failure = sanitizedCompileFailure(
        options.template,
        templateSecrets,
        'INVALID_TEMPLATE_RESULT',
        'template did not return a request and card',
      );
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        templateDiagnostic(
          `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
        ),
      );
      return 2;
    }
    let requestForCheck = compiled.request;
    if (
      requestForCheck &&
      typeof requestForCheck === 'object' &&
      !Array.isArray(requestForCheck) &&
      requestForCheck.protocol === 'agent_hitl_v1'
    ) {
      requestForCheck = { ...requestForCheck };
      delete requestForCheck.protocol;
    }
    const requestCheck = validateDecisionRequest(requestForCheck);
    if (!requestCheck.ok) {
      const failure = sanitizedCompileFailure(
        options.template,
        templateSecrets,
        'SANITIZED_BOUNDS_ERROR',
        'sanitized template request violates agent_hitl_v1 bounds',
      );
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        templateDiagnostic(
          `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
        ),
      );
      return 2;
    }
    if (compiled.blocks !== undefined) {
      const blocksCheck = validateBlocks(compiled.blocks);
      if (!blocksCheck.ok) {
        const failure = sanitizedCompileFailure(
          options.template,
          templateSecrets,
          'SANITIZED_BOUNDS_ERROR',
          'sanitized template blocks violate safe semantic blocks bounds',
        );
        stdout.write(`${JSON.stringify(failure)}\n`);
        stderrWrite(
          templateDiagnostic(
            `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
          ),
        );
        return 2;
      }
    }
    if (
      !compiled.card ||
      typeof compiled.card !== 'object' ||
      Array.isArray(compiled.card) ||
      compiled.card.schema !== '2.0' ||
      (typeof compiled.card.header?.title?.content === 'string' &&
        compiled.card.header.title.content.length > 200)
    ) {
      const failure = sanitizedCompileFailure(
        options.template,
        templateSecrets,
        'SANITIZED_BOUNDS_ERROR',
        'sanitized template card violates Card 2.0 bounds',
      );
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        templateDiagnostic(
          `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
        ),
      );
      return 2;
    }
    request = compiled.request;
  } else {
    try {
      request = normalizeOrThrow(parsed);
    } catch (error) {
      stderrWrite(
        templateMode
          ? templateDiagnostic(`agent-lark-send: ${error.message}`)
          : `agent-lark-send: ${error.message}`,
      );
      return 2;
    }
  }

  // BLOCK-3 (Codex R1): when --allowed-approvers attaches orthogonally,
  // re-render the Card 2.0 from the updated request so the dry-run preview
  // ALWAYS displays the 🔒 indicator.
  let dryRunRequest = request;
  let card = compiled?.card ?? renderDecisionCard(request);
  if (options.dryRun && options.allowedApprovers && options.allowedApprovers.length > 0) {
    dryRunRequest = {
      ...request,
      allowed_approvers: options.allowedApprovers,
    };
    card = renderDecisionCard(dryRunRequest);
  }
  if (options.intent !== undefined) {
    card = applyIntentToCard(card, options.intent);
  }
  if (options.dryRun) {
    const result = {
      ok: true,
      dry_run: true,
      request_id: request.request_id,
      card_schema: '2.0',
    };
    if (compiled) {
      result.template = options.template;
      result.blocks = compiled.blocks;
      // P2-3c (R2): the compiled warnings (adapter fallback, budget guard,
      // review_links without matrix) surface through the dry-run result so a
      // host never loses a non-blocking warning on the preview path.
      if (Array.isArray(compiled.warnings) && compiled.warnings.length > 0) {
        result.warnings = compiled.warnings;
      }
    }
    result.card = card;
    const outputResult = templateMode
      ? sanitizeTemplatePayload(result, templateSecrets)
      : result;
    if (options.json) stdout.write(`${JSON.stringify(outputResult)}\n`);
    else {
      for (const warning of outputResult.warnings ?? []) {
        if (warning.code === 'LOW_SIGNAL_SUMMARY') {
          stderrWrite(`[warn] LOW_SIGNAL_SUMMARY: ${warning.message}`);
        }
      }
      stdout.write(
        `agent-lark-send: [dry-run] ${request.request_id} -> ${request.kind} Card 2.0\n`,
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
      templateMode
        ? templateDiagnostic(`agent-lark-send: ${error.message}`, 300)
        : `agent-lark-send: ${error.message}`,
    );
    return 2;
  }

  const liveSecrets = templateMode
    ? normalizeTemplateSecrets([...templateSecrets, config.appSecret])
    : [config.appSecret];
  let outboundRequest = request;
  let outboundCard = compiled?.card ?? null;
  if (templateMode) {
    try {
      outboundRequest = sanitizeTemplatePayload(request, liveSecrets);
      if (outboundCard !== null) {
        outboundCard = sanitizeTemplatePayload(outboundCard, liveSecrets);
      }
    } catch (error) {
      stderrWrite(
        sanitizeTemplateDiagnostic(
          `agent-lark-send: ${error instanceof Error ? error.message : 'template payload sanitization failed'}`,
          liveSecrets,
        ),
      );
      return 2;
    }
    let liveCheckRequest = outboundRequest;
    if (
      liveCheckRequest &&
      typeof liveCheckRequest === 'object' &&
      !Array.isArray(liveCheckRequest) &&
      liveCheckRequest.protocol === 'agent_hitl_v1'
    ) {
      liveCheckRequest = { ...liveCheckRequest };
      delete liveCheckRequest.protocol;
    }
    if (
      !validateDecisionRequest(liveCheckRequest).ok ||
      !outboundCard ||
      typeof outboundCard !== 'object' ||
      Array.isArray(outboundCard) ||
      outboundCard.schema !== '2.0' ||
      (typeof outboundCard.header?.title?.content === 'string' &&
        outboundCard.header.title.content.length > 200)
    ) {
      stderrWrite(
        sanitizeTemplateDiagnostic(
          'agent-lark-send: live template payload violates sanitized bounds.',
          liveSecrets,
        ),
      );
      return 2;
    }
  }

  // v1.1.0 Layer ② (REQ-V11-009 / AC-21): fail-closed, read-only inbound ACK
  // preflight runs after config + request/template validation and before any
  // SDK load, Feishu call, store write, or inbox mutation. The inbox is
  // constructed with ensureDir:false (baseline option name) and a dedicated
  // epoch-millisecond clock; decision-send's ISO `now` is never reused.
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
    typeof io.sleep === 'function'
      ? io.sleep
      : typeof io.waitSleep === 'function'
        ? io.waitSleep
        : undefined;
  let ackInbox = null;
  if (ackMessageId !== undefined) {
    if (
      typeof config.inboundInboxDir === 'string' &&
      config.inboundInboxDir.trim() !== ''
    ) {
      try {
        ackInbox = createConfiguredInbox(config, {
          now: inboxNow,
          scrubber: (text) => scrubConfiguredSecrets(text, liveSecrets),
          ensure: false,
        });
      } catch (error) {
        const code =
          typeof error?.code === 'string' && error.code.startsWith('INBOX_')
            ? error.code
            : 'INBOX_NOT_CONFIGURED';
        const message = scrubSecrets(
          error?.message ?? 'AGENT_LARK_INBOUND_INBOX_DIR is not configured.',
          liveSecrets,
        ).split(/\r?\n/)[0];
        stderrWrite(`agent-lark-send: ${code}: ${message}`);
        return 2;
      }
    }
    const preflight = await waitForAckablePreflight({
      inbox: ackInbox,
      messageId: ackMessageId,
      ...(ackLeaseId !== undefined ? { leaseId: ackLeaseId } : {}),
      now: inboxNow,
      ...(ackSleep !== undefined ? { sleep: ackSleep } : {}),
    });
    if (!preflight.ok) {
      const code =
        typeof preflight.code === 'string' ? preflight.code : 'INBOX_ERROR';
      const message = scrubSecrets(
        preflight.message ?? 'Inbound ACK preflight failed.',
        liveSecrets,
      ).split(/\r?\n/)[0];
      stderrWrite(`agent-lark-send: ${code}: ${message}`);
      return 2;
    }
    if (preflight.action === 'none') {
      const idempotent = {
        ok: true,
        idempotent: true,
        skipped: true,
        reason: 'already_acked',
        ack: { ok: true, message_id: ackMessageId, status: 'already_acked' },
      };
      if (options.json) stdout.write(`${JSON.stringify(idempotent)}\n`);
      else stdout.write(`Already acked: ${ackMessageId}\n`);
      return 0;
    }
  }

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
    const sdk = io.sdk ?? (await loadSdk());
    const client = io.client ?? createFeishuClient(sdk, config);
    // v0.8.0: audit injection for --request / --template send path.
    const sendAuditPath =
      options.auditPath ??
      (typeof (io.env ?? process.env).AGENT_LARK_AUDIT_PATH === 'string' &&
        (io.env ?? process.env).AGENT_LARK_AUDIT_PATH.trim() !== ''
        ? (io.env ?? process.env).AGENT_LARK_AUDIT_PATH
        : null);
    const auditSecrets = collectServiceSecrets(io.env ?? process.env, config);
    const auditStore = sendAuditPath
      ? createAuditLog({
          filePath: sendAuditPath,
          scrubber: (text) => scrubConfiguredSecrets(text, auditSecrets),
        })
      : null;
    // v0.8.0 Slice 2 (REQ-RA-012): optional feed-dedup guard — constructed
    // ONLY when the path is configured (zero disk writes when unset).
    const feedDedupPath =
      options.feedDedupPath ??
      (typeof (io.env ?? process.env).AGENT_LARK_FEED_DEDUP_PATH === 'string' &&
        (io.env ?? process.env).AGENT_LARK_FEED_DEDUP_PATH.trim() !== ''
        ? (io.env ?? process.env).AGENT_LARK_FEED_DEDUP_PATH
        : config.feedDedupPath ?? null);
    const feedDedup = feedDedupPath
      ? createFeedDedup({ filePath: feedDedupPath, now })
      : null;
    const result = await sendDecisionRequest({
      client,
      request: outboundRequest,
      chatId: options.chatId,
      storePath,
      card: outboundCard,
      now,
      secrets: liveSecrets,
      auditStore,
      ...(feedDedup
        ? {
            feedDedup,
            feedChatId: options.chatId,
            // BLOCK-5 (Codex R1): the CLI feedDedupKey comes from real request
            // semantics — subject_id + request_id + kind — NOT the bare
            // chatId (which would collide every unrelated decision in the
            // same chat into one dedup window).
            feedDedupKey: buildCliFeedDedupKey(outboundRequest),
            // BLOCK-5: priority/eventType derive from request.kind so
            // `kind === 'approval'` ALWAYS bypasses the feed guard.
            feedPriority: outboundRequest.kind === 'approval' ? 'approval' : 'normal',
            feedEventType: outboundRequest.kind === 'approval' ? 'approval' : null,
          }
        : {}),
      ...(options.allowedApprovers
        ? { allowedApprovers: options.allowedApprovers }
        : {}),
      ...(options.intent !== undefined ? { intent: options.intent } : {}),
    });
    // Wave 3.5 (REQ-W35-006): live JSON/outward result merges compiled
    // template warnings before any transport/feed warnings.
    const compiledWarnings =
      compiled && Array.isArray(compiled.warnings) ? compiled.warnings : [];
    if (result.ok && compiledWarnings.length > 0) {
      result.warnings = [
        ...compiledWarnings,
        ...(Array.isArray(result.warnings) ? result.warnings : []),
      ];
    }
    // v1.1.0 Layer ② (REQ-V11-009 / AC-22..25): ACK is strictly last — only
    // after the card was sent, persisted and read back. Failures/suppression
    // never ACK or touch reactions; post-send ACK failures stay visible and
    // never turn a delivered card into a failure or a duplicate-send retry.
    if (ackMessageId !== undefined) {
      if (result.ok !== true) {
        result.ack = { ok: false, skipped: true, reason: 'send_failed' };
      } else if (
        typeof result.message_id !== 'string' ||
        result.message_id === ''
      ) {
        result.ack = { ok: false, skipped: true, reason: 'feed_suppressed' };
      } else {
        const outcome = commitInboundAck({
          inbox: ackInbox,
          messageId: ackMessageId,
          ...(ackLeaseId !== undefined ? { leaseId: ackLeaseId } : {}),
          now: inboxNow,
        });
        if (outcome.ok) {
          result.ack = {
            ok: true,
            message_id: ackMessageId,
            status: outcome.status,
          };
        } else {
          const ackCode =
            typeof outcome.code === 'string' ? outcome.code : 'INBOX_ACK_FAILED';
          result.ack = { ok: false, message_id: ackMessageId, code: ackCode };
          const ackWarning = {
            code: 'INBOUND_ACK_FAILED',
            message_id: ackMessageId,
            ack_code: ackCode,
          };
          result.warnings = [
            ...(Array.isArray(result.warnings) ? result.warnings : []),
            ackWarning,
          ];
        }
        if (!options.noReaction) {
          let reactionOutcome;
          try {
            reactionOutcome = await completeMessageReaction(client, {
              messageId: ackMessageId,
              workingEmoji: config.ackEmoji ?? DEFAULT_ACK_EMOJI,
              doneEmoji: config.doneEmoji ?? DEFAULT_DONE_EMOJI,
              logger,
            });
          } catch (error) {
            reactionOutcome = {
              ok: false,
              removed: 0,
              added: 0,
              errors: [
                {
                  step: 'unexpected',
                  error: error?.message ?? String(error ?? 'reaction failed'),
                },
              ],
            };
          }
          result.reaction = sanitizeReactionOutcome(reactionOutcome, liveSecrets);
        }
      }
    }
    const outwardResult = templateMode
      ? sanitizeTemplatePayload(result, liveSecrets)
      : result;

    if (!outwardResult.ok) {
      const orphanSuffix =
        outwardResult.delivery === 'orphan'
          ? ` (request_id=${outwardResult.request_id}, message_id=${outwardResult.message_id}, orphan_card_patched=${outwardResult.orphan_card_patched === true})`
          : '';
      const failureLine = `agent-lark-send: ${outwardResult.error?.message ?? 'send failed'}${orphanSuffix}`;
      stderrWrite(
        templateMode
          ? sanitizeTemplateDiagnostic(failureLine, liveSecrets)
          : `agent-lark-send: ${scrubSecrets(
              `${result.error?.message ?? 'send failed'}${orphanSuffix}`,
              [config.appSecret],
            )}`,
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

    if ((outwardResult.warnings ?? []).some((w) => w.code === 'FEED_SUPPRESSED' || w.code === 'FEED_COALESCED')) {
      // BLOCK-5 (Codex R1): never claim "Sent …" when the feed guard
      // suppressed/coalesced this send — the card was NOT delivered.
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
      // BLOCK-5 (Codex R1): the human-readable line must not claim the card
      // was Sent when the feed guard suppressed/coalesced it.
      const suppressed = (outwardResult.warnings ?? []).some(
        (w) => w.code === 'FEED_SUPPRESSED' || w.code === 'FEED_COALESCED',
      );
      const line = suppressed
        ? `Feed guard suppressed/coalesced decision card ${outwardResult.request_id} (message_id: ${outwardResult.message_id ?? '(none)'}, reason: ${outwardResult.warnings?.[0]?.reason ?? 'unknown'})`
        : `Sent decision card ${outwardResult.request_id} to ${options.chatId} (message_id: ${outwardResult.message_id}, card_schema: 2.0)`;
      stdout.write(
        `${templateMode ? sanitizeTemplateDiagnostic(line, liveSecrets) : line}\n`,
      );
      if (outwardResult.ack?.ok === true && typeof outwardResult.ack.status === 'string') {
        const ackLine = `Inbound ACK: ${outwardResult.ack.status}`;
        stdout.write(
          `${templateMode ? sanitizeTemplateDiagnostic(ackLine, liveSecrets) : ackLine}\n`,
        );
      } else if (
        outwardResult.ack?.ok === false &&
        typeof outwardResult.ack.code === 'string'
      ) {
        const warnLine = `agent-lark-send: warning: INBOUND_ACK_FAILED: ${outwardResult.ack.code}`;
        stderrWrite(
          templateMode ? sanitizeTemplateDiagnostic(warnLine, liveSecrets) : warnLine,
        );
      }
    }
    return 0;
  } catch (error) {
    stderrWrite(
      templateMode
        ? sanitizeTemplateDiagnostic(
            `agent-lark-send: ${error?.message ?? error}`,
            liveSecrets,
          )
        : `agent-lark-send: ${scrubSecrets(error?.message ?? error, [config.appSecret])}`,
    );
    return 1;
  }
}
