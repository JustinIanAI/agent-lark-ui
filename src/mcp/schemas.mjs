/**
 * Static JSON Schemas and tool descriptors for the local MCP server.
 */

import { LAYOUT_HINTS } from '../decision-send-service.mjs';
import {
  WAIT_FOR_DECISION_DEFAULT_POLL_INTERVAL_MS,
  WAIT_FOR_DECISION_DEFAULT_TIMEOUT_MS,
  WAIT_FOR_DECISION_MAX_POLL_INTERVAL_MS,
  WAIT_FOR_DECISION_MAX_TIMEOUT_MS,
  WAIT_FOR_DECISION_MIN_POLL_INTERVAL_MS,
} from '../mcp-wait.mjs';

export const EMPTY_ARGUMENTS_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {},
});

// Slice 2 (REQ-CU-012): closed layout enum shared with the composer.
export { LAYOUT_HINTS };

const RUNTIME_ROOT_CONTAINMENT_NOTE =
  'Must stay within the server-allowed runtime root (dirname of the configured store path, AGENT_HITL_STORE / FEISHU_HITL_STORE, or <cwd>/.runtime); path traversal, symlinks escaping the root, and non-regular files fail closed with INVALID_TOOL_ARGUMENTS.';

const STORE_PATH_DESCRIPTION = `Optional HitlRequestStore path; precedence: explicit > AGENT_HITL_STORE > FEISHU_HITL_STORE > <packageRoot>/.runtime/hitl-requests.json. ${RUNTIME_ROOT_CONTAINMENT_NOTE}`;

export const SEND_DECISION_CARD_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    template: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      description: 'Registered template name, e.g. "pr-review". Omit to send a raw agent_hitl_v1 DecisionRequest.',
    },
    input: {
      type: 'object',
      description:
        'Template input JSON (or raw DecisionRequest when template is omitted). Provide exactly one of input/request. For raw DecisionRequests, put comparison data in tables[] (TableSpec) rather than hand-built fullwidth-pipe rows in summary/detail_markdown.',
    },
    request: {
      type: 'object',
      description:
        'Alias for input. Provide exactly one of input/request. For raw DecisionRequests, prefer tables[] (TableSpec) for tabular comparisons.',
    },
    chat_id: {
      type: 'string',
      minLength: 1,
      maxLength: 128,
      description:
        'Optional channel-scoped target chat id for live sends (defaults to Feishu oc_... format and falls back to FEISHU_CHAT_ID or LARK_CHAT_ID when omitted). Ignored on dry-run previews.',
    },
    dry_run: {
      type: 'boolean',
      default: false,
      description: 'When true, compile and render the Card 2.0 without loading credentials or calling Feishu.',
    },
    store_path: {
      type: 'string',
      minLength: 1,
      maxLength: 1024,
      description: `Optional HitlRequestStore path for live sends; precedence: explicit > AGENT_HITL_STORE > FEISHU_HITL_STORE > <packageRoot>/.runtime/hitl-requests.json. ${RUNTIME_ROOT_CONTAINMENT_NOTE}`,
    },
    // v0.8.0 Slice 2 (REQ-RA-011): ONE additive optional top-level property.
    // Attached orthogonally post-compilation; the 8 frozen template schemas
    // are untouched.
    allowed_approvers: {
      type: 'array',
      minItems: 1,
      maxItems: 32,
      description:
        'Optional approver ID allowlist (validated by the active channel adapter; defaults to Feishu open_id ou_..., 6-64 chars each). Only listed users may act on the card; omitted means open-chat approval. Attached post-compilation; per-request, never inherited by superseding cards.',
      items: {
        type: 'string',
        minLength: 1,
        maxLength: 128,
      },
    },
    // Slice 2 (REQ-CU-012): additive optional composer surface. layout_hint
    // flows into template composition; composer_adapter_name names a
    // programmatically registered adapter (the wire carries the NAME only —
    // MCP cannot carry JS functions).
    layout_hint: {
      type: 'string',
      enum: ['compact', 'executive', 'detailed'],
      description:
        'Optional card layout density for template compilation (compact | executive | detailed; default detailed).',
    },
    composer_adapter_name: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      description:
        'Optional name of a ComposerAdapter registered programmatically at server startup (registerComposerAdapter). Unknown names fail closed with UNKNOWN_COMPOSER_ADAPTER.',
    },
    // Wave 3 Slice 2 (REQ-W3-018, ADR-W3-015): opt-in feed-dedup guard.
    feed_dedup: {
      type: 'object',
      additionalProperties: false,
      required: ['file_path'],
      description: `Optional opt-in feed-dedup guard. file_path ${RUNTIME_ROOT_CONTAINMENT_NOTE}`,
      properties: {
        file_path: { type: 'string', minLength: 1, maxLength: 4096 },
        dedup_key: { type: 'string', minLength: 1, maxLength: 256 },
        cooldown_ms: { type: 'integer', minimum: 0, maximum: 86400000 },
        burst_window_ms: {
          type: 'integer',
          minimum: 0,
          maximum: 604800000,
        },
        burst_cap_per_window: {
          type: 'integer',
          minimum: 1,
          maximum: 1000,
        },
      },
    },
    intent: {
      type: 'string',
      enum: ['success', 'info', 'warning', 'error'],
      description:
        'Optional semantic header intent mapped to a Card 2.0 header color via the active IM capability profile (success→green, info→blue, warning→orange, error→red). Overrides template/request-derived header color; does not change title or store record.',
    },
    ack_message_id: {
      type: 'string',
      minLength: 1,
      maxLength: 256,
      description:
        'Optional inbound inbox message_id closed in one step after the decision card is sent and persisted: commits the inbox ACK (strictly last) and completes its reaction. Requires AGENT_LARK_INBOUND_INBOX_DIR; not allowed with dry_run:true.',
    },
    ack_lease_id: {
      type: 'string',
      minLength: 1,
      maxLength: 128,
      description:
        'Optional claim lease_id required when ack_message_id targets an in_flight inbound record (for example from claim_inbound_batch); only valid together with ack_message_id.',
    },
  },
  oneOf: [{ required: ['input'] }, { required: ['request'] }],
});

export const LIFECYCLE_CARD_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['request_id'],
  properties: {
    request_id: {
      type: 'string',
      minLength: 1,
      maxLength: 128,
      pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
      description: 'Decision request_id to lock as invalidated/cancelled.',
    },
    reason: {
      type: 'string',
      minLength: 1,
      maxLength: 500,
      description: 'Optional human-readable reason shown on the locked card.',
    },
    store_path: {
      type: 'string',
      minLength: 1,
      maxLength: 1024,
      description: STORE_PATH_DESCRIPTION,
    },
    dry_run: {
      type: 'boolean',
      default: false,
      description:
        'When true, preview the locked Card 2.0 without mutating the store, loading credentials or calling Feishu.',
    },
  },
});

export const EXECUTION_CARD_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['request_id'],
  properties: {
    request_id: {
      type: 'string',
      minLength: 1,
      maxLength: 128,
      pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
      description: 'Resolved decision request_id to record an execution receipt for.',
    },
    summary: {
      type: 'string',
      minLength: 1,
      maxLength: 500,
      description: 'Optional concise execution summary (at most 500 characters after secret redaction).',
    },
    execution_id: {
      type: 'string',
      minLength: 1,
      maxLength: 128,
      pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
      description: 'Optional idempotency/correlation id (not an authorization fence).',
    },
    reported_by: {
      type: 'string',
      minLength: 1,
      maxLength: 128,
      description: 'Optional reporter label (at most 128 characters after secret redaction).',
    },
    store_path: {
      type: 'string',
      minLength: 1,
      maxLength: 1024,
      description: STORE_PATH_DESCRIPTION,
    },
    dry_run: {
      type: 'boolean',
      default: false,
      description:
        'When true, preview the receipt Card 2.0 without mutating the store, loading credentials or calling Feishu.',
    },
  },
});

export const DECISION_STATUS_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['request_id'],
  properties: {
    request_id: {
      type: 'string',
      minLength: 1,
      maxLength: 128,
      pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
      description: 'Decision request_id to query.',
    },
    store_path: {
      type: 'string',
      minLength: 1,
      maxLength: 1024,
      description: STORE_PATH_DESCRIPTION,
    },
  },
});

// v0.8.0 Slice 2 (REQ-RA-013): read-only decision metrics surface.
export const DECISION_METRICS_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    store_path: {
      type: 'string',
      minLength: 1,
      maxLength: 1024,
      description: STORE_PATH_DESCRIPTION,
    },
    since: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      description: 'Optional ISO timestamp lower bound: only audit events with event_ts >= since are counted.',
    },
    reconcile: {
      type: 'boolean',
      default: false,
      description:
        'When true, backfill missing terminal events from the store first (writes to the audit log only when reconciliation actually backfills).',
    },
  },
});

export const WAIT_FOR_DECISION_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['request_id'],
  properties: Object.freeze({
    request_id: Object.freeze({
      type: 'string',
      minLength: 1,
      maxLength: 128,
      pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
      description: 'Decision request_id to wait for.',
    }),
    store_path: Object.freeze({
      type: 'string',
      minLength: 1,
      maxLength: 1024,
      description: `Optional shared HitlRequestStore path; precedence: explicit > AGENT_HITL_STORE > FEISHU_HITL_STORE > <packageRoot>/.runtime/hitl-requests.json. ${RUNTIME_ROOT_CONTAINMENT_NOTE}`,
    }),
    timeout_ms: Object.freeze({
      type: 'integer',
      minimum: 0,
      maximum: WAIT_FOR_DECISION_MAX_TIMEOUT_MS,
      default: WAIT_FOR_DECISION_DEFAULT_TIMEOUT_MS,
      description: 'Maximum wait in milliseconds (0 performs a single read; capped at 600000).',
    }),
    poll_interval_ms: Object.freeze({
      type: 'integer',
      minimum: WAIT_FOR_DECISION_MIN_POLL_INTERVAL_MS,
      maximum: WAIT_FOR_DECISION_MAX_POLL_INTERVAL_MS,
      default: WAIT_FOR_DECISION_DEFAULT_POLL_INTERVAL_MS,
      description: 'Local store poll interval in milliseconds (10-5000).',
    }),
  }),
});

const INBOUND_CHAT_ID_SCHEMA = Object.freeze({
  type: 'string',
  minLength: 1,
  maxLength: 128,
  pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
  description: 'Optional chat_id filter for one chat.',
});

export const PEEK_INBOUND_INBOX_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: Object.freeze({
    chat_id: INBOUND_CHAT_ID_SCHEMA,
    limit: Object.freeze({
      type: 'integer',
      minimum: 1,
      maximum: 500,
      default: 50,
      description: 'Maximum preview batches to return (1..500, default 50).',
    }),
  }),
});

export const CLAIM_INBOUND_BATCH_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: Object.freeze({
    chat_id: INBOUND_CHAT_ID_SCHEMA,
    limit: Object.freeze({
      type: 'integer',
      minimum: 1,
      maximum: 50,
      default: 1,
      description: 'Maximum whole groups to claim (1..50, default 1).',
    }),
  }),
});

export const ACK_INBOUND_MESSAGES_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['message_ids'],
  properties: Object.freeze({
    message_ids: Object.freeze({
      type: 'array',
      minItems: 1,
      maxItems: 500,
      items: Object.freeze({
        type: 'string',
        minLength: 1,
        maxLength: 256,
        description: 'Inbound message_id to acknowledge.',
      }),
      description: 'Inbound message ids to acknowledge (1..500, deduped in order).',
    }),
    lease_id: Object.freeze({
      type: 'string',
      minLength: 1,
      maxLength: 128,
      description:
        'Optional claim lease_id; required to complete in_flight records via the lease-fenced ackClaimed transition.',
    }),
  }),
});

export const MCP_TOOLS = Object.freeze([
  Object.freeze({
    name: 'list_decision_templates',
    description: 'List registered decision card templates (name, version, description).',
    inputSchema: EMPTY_ARGUMENTS_SCHEMA,
  }),
  Object.freeze({
    name: 'get_decision_template_schema',
    description: 'Return the self-describing JSON Schema and minimal example for a registered decision template.',
    inputSchema: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: ['template'],
      properties: {
        template: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Registered template name, e.g. "pr-review".',
        },
      },
    }),
  }),
  Object.freeze({
    name: 'get_ui_blocks_schema',
    description: 'Return the safe semantic blocks[] JSON Schema catalog used by all card templates.',
    inputSchema: EMPTY_ARGUMENTS_SCHEMA,
  }),
  Object.freeze({
    name: 'send_decision_card',
    description:
      'Compile a template input (or raw agent_hitl_v1 DecisionRequest) into a Card 2.0 and send it, or preview with dry_run:true without credentials. Missing template evidence returns structured MISSING_REQUIRED_EVIDENCE. Put comparison matrices in the DecisionRequest tables[] field (TableSpec) so Card 2.0 renders a native table; hand-built fullwidth vertical bars in summary/detail_markdown emit non-blocking FULLWIDTH_PIPE_PSEUDO_TABLE warnings. Optional ack_message_id (+ ack_lease_id for in_flight) closes the inbound inbox record and its reaction in one step after the card is sent and persisted; already-acked targets return an idempotent no-op.',
    inputSchema: SEND_DECISION_CARD_SCHEMA,
  }),
  Object.freeze({
    name: 'invalidate_decision_card',
    description:
      'Lock a pending decision as invalidated in HitlRequestStore and best-effort patch its Feishu card to a locked invalidated Card 2.0. Resolved decisions are never overwritten. Use dry_run:true for a credential-free preview.',
    inputSchema: LIFECYCLE_CARD_SCHEMA,
  }),
  Object.freeze({
    name: 'cancel_decision_card',
    description:
      'Lock a pending decision as cancelled in HitlRequestStore and best-effort patch its Feishu card to a locked cancelled Card 2.0. Resolved decisions are never overwritten. Use dry_run:true for a credential-free preview.',
    inputSchema: LIFECYCLE_CARD_SCHEMA,
  }),
  Object.freeze({
    name: 'mark_decision_applied',
    description:
      'Record a resolved decision execution receipt as applied (resolved is not execution success) and best-effort patch its Feishu card to a locked receipt Card 2.0. Same-outcome matching execution_id retries are idempotent; conflicts return EXECUTION_CONFLICT. Use dry_run:true for a credential-free preview.',
    inputSchema: EXECUTION_CARD_SCHEMA,
  }),
  Object.freeze({
    name: 'mark_decision_failed',
    description:
      'Record a resolved decision execution receipt as failed and best-effort patch its Feishu card to a locked failure receipt Card 2.0. Same-outcome matching execution_id retries are idempotent; conflicts return EXECUTION_CONFLICT. Use dry_run:true for a credential-free preview.',
    inputSchema: EXECUTION_CARD_SCHEMA,
  }),
  Object.freeze({
    name: 'get_decision_status',
    description:
      'Pure-read status of one decision request (status, decision_resolved, resolution, execution receipt). Never writes to disk, loads credentials or calls Feishu.',
    inputSchema: DECISION_STATUS_SCHEMA,
  }),
  Object.freeze({
    name: 'get_decision_metrics',
    description:
      'Read-only decision metrics (counts_by_state, closed_loop_rate, latency percentiles, outbox backlog, unauthorized_attempts) computed from the audit log. Never loads credentials or calls Feishu; reconcile:true backfills missing terminal events first.',
    inputSchema: DECISION_METRICS_SCHEMA,
  }),
  Object.freeze({
    name: 'wait_for_decision',
    description:
      'Pure-local, credential-free wait for a decision request in the shared local HitlRequestStore. Polls until a terminal status (resolved, applied, failed, cancelled, invalidated, expired) or timeout; never calls Feishu or a webhook. Use short timeouts and re-call if needed; returns structured timed_out/code:"TIMEOUT" on timeout.',
    inputSchema: WAIT_FOR_DECISION_SCHEMA,
  }),
  Object.freeze({
    name: 'peek_inbound_inbox',
    description:
      'Pure local read-only preview of the durable inbound inbox pending records (received, in_flight, dispatched) with enrichment/claimable fields and pending-enrichment preview-only groups. Never creates directories, leases, writes or prunes; returns INBOX_NOT_CONFIGURED when the inbox dir is unset.',
    inputSchema: PEEK_INBOUND_INBOX_SCHEMA,
  }),
  Object.freeze({
    name: 'claim_inbound_batch',
    description:
      'Claim up to limit whole dispatchable inbound groups (received + enrichment done/failed) all-or-nothing under one shared per-group lease_id; first reclaims expired delivery/enrichment leases. Returns INBOX_NOT_CONFIGURED when the inbox dir is unset.',
    inputSchema: CLAIM_INBOUND_BATCH_SCHEMA,
  }),
  Object.freeze({
    name: 'ack_inbound_messages',
    description:
      'Idempotently acknowledge inbound message ids: acked ids report already_acked, dead_letter is a no-op, dispatched acks directly, and in_flight requires the matching unexpired lease_id (ackClaimed). Returns the ACK envelope plus mode:"ack", configured:true.',
    inputSchema: ACK_INBOUND_MESSAGES_SCHEMA,
  }),
]);
