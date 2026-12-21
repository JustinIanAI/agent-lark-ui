# 04 — Contract

| Field | Value |
| --- | --- |
| Contract-Status | DRAFT (Phase 0; awaiting Gate 1 approval) |
| Feature | `agent-lark-ui` Wave 3 (`v0.9.2` architecture freeze + `UX-007` + 7 evidenced defect closures + early consumer Pull/Ack drain) |
| Feature Slug | `wave3-v092-architecture-freeze-and-reliability` |
| Feature Branch | `JustinIanAI/feat-wave3-item58-phase0` (Phase 0 docs only); Slice 1 and Slice 2 implementation branches follow after Gate 1 |
| LoopX Goal | `PENDING-GATE1-REGISTRATION` |
| Base Commit | `638b53c3cbf0360df6f9393f88849d54a730f69f` (`origin/main`) |
| Spec Anchors | `00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md`, `04-contract.md` (this file), `05-evidence.md` |
| Freeze Rule | After Gate 1 approval, requirement IDs, allowed write scopes, schemas, orders, constants, and acceptance criteria in this contract are immutable within Wave 3. Any behavior change requires a new ADR and contract revision before code. |

---

## 1. Purpose

Freeze the contract for `agent-lark-ui` Wave 3 in two independently mergeable
slices while the version remains `0.9.1`:

- **Slice 1 (Block A)** closes six evidenced reliability/security/concurrency
  defects and the idempotency closure for Bug 1 in its corrected form:
  - **Gateway Webhook remains a Doorbell only.** Rotating or suffixing
    `Idempotency-Key` or `batch_id` for un-ACK retry is **forbidden** (it can
    double-execute the same business command when only the ACK was missed).
  - **Consumer-side Pull/Ack drain** is brought forward from the v1.2.0+
    roadmap on top of `v0.9.1` `src/inbound-inbox.mjs` CAS state machine: CLI
    `agent-lark-ui inbox pull|ack` and MCP `peek_inbound_inbox` /
    `claim_inbound_batch` / `ack_inbound_messages` (MCP total 14 tools). Target:
    local drain `< 50ms` per turn, zero duplicate execution, zero lost messages.
  - Bugs 2, 3, 4, 6, 7: sweep seconds unit, raw error/Authorization leak,
    inbox structured logs + revision GC, HITL store concurrent bind race,
    hard-coded webhook User-Agent.
  - After Slice 1 merges, a priority hot upgrade of the online resident bridge
    service stops the bleeding before Slice 2 proceeds (operational service
    identifiers/commands are intentionally absent from the repository to pass
    the leak gate).
- **Slice 2 (Block B)** freezes the `v0.9.2` architecture: deterministic inbound
  `context_hint`, opt-in topic batching, unified L4 card render pipeline for all
  templates/external/raw surfaces, `UX-007` five adaptive card items (Bug 5),
  MCP opt-in `feed_dedup`, and subtraction-default parity. No additional MCP
  tools are added in Slice 2 (stays 14).
- **Bug 5** is covered by Slice 2's `UX-007` items; **Bug 1,2,3,4,6,7** by
  Slice 1.

This Phase 0 PR is documentation-only: exactly six capsule documents under
`specs/features/wave3-v092-architecture-freeze-and-reliability/` with no
source, test, script, docs, or `package.json` changes.

---

## 2. Scope

### 2.1 In scope

1. Slice 1 reliability, Doorbell + Pull/Ack, and concurrency contract:
   - Error whitelist sanitizer + credential scrubbing across logs.
   - Structured inbox dispatch and dead-letter log events.
   - Inbox revision GC bounds (`DEFAULT_MAX_REVISIONS_PER_RECORD = 2`).
   - Gateway idempotency policy **unchanged** (no key/batch rotation); shared
     consumer module `src/inbox-consumer.mjs`, CLI `agent-lark-ui inbox
     pull|ack` (`src/cli-inbox.mjs`, `src/cli.mjs`), MCP `peek_inbound_inbox`,
     `claim_inbound_batch`, `ack_inbound_messages` (tool count 11 → 14), pure
     `peekUnacked` in `src/inbound-inbox.mjs`, `< 50ms` local drain goal.
   - Sweep `start_time` integer Unix seconds (floor), cursor remains ms.
   - Dynamic webhook `User-Agent: agent-lark-ui/<package version>`.
   - `HitlRequestStore` concurrent same-subject bind convergence and
     deterministic regression coverage.
2. Slice 2 architecture freeze and feature contract:
   - `deriveContextHint` deterministic three-field object and additive payload
     persistence.
   - `AGENT_LARK_INBOUND_BATCH_BY_ROOT` optional topic batching; consumer
     peek/claim grouping follows same `(chat_id, root_id)` partitions.
   - Unified L4 pipeline across all 8 built-in templates, external template
     compilation, and raw block surfaces with profile limits, warning
     propagation, adapter fallback, and never-throw degradation.
   - `UX-007` five items: table widths/rows/thresholds, `width_mode:'fill'`
     card configs, weighted `metric_row`, long reply collapsible folding +
     28,672-byte card chunking, image `scale_type:'fit_horizontal'`.
   - MCP `send_decision_card` optional `feed_dedup` (one additive property, no
     new tool) and unchanged behavior when absent.
   - Subtraction-default parity (`allow_input:false`, recommended/primary option
     highlight) across built-in/external/raw paths.
   - Compatibility boundaries and docs updates (`docs/protocol.md`,
     `.env.example` only for the new topic batching variable).
3. Phase 0 capsule itself: six documents, graph/traceability, evidence of all
   required gates, exact allowed scope compliance.

### 2.2 Out of scope

- Any actual source, test, script, `docs/*`, `.env.example`, `bin/`, or
  `package.json` edit in Phase 0 (including `package.json#version`; stays
  `0.9.1`).
- Version bump to `0.9.2`, release tagging, publishing, or release notes.
- New npm dependencies or MCP tools beyond the three Slice 1 inbox consumer
  tools.
- Gateway-layer `Idempotency-Key` rotation, attempt-scoped key suffix, or
  `batch_id` rotation on un-ACK retry (**forbidden**).
- Direct edits to `HitlRequestStore` lock-file design, protocol message
  schemas, or deletion of legacy APIs (`deriveBatchId`, `deriveBatchKey`,
  `batchKeyFor`, `renderBlocksToElements`, `composeDecisionSurface*`).
- Any file outside the closed allowed write scopes in §5.
- Operational/system-level changes (service restarts, host service-manager
  commands, environment editing, registry edits).

---

## 3. Technical Requirements (normative)

Requirement format: each `REQ-W3-*` is normative and references frozen ADRs in
`01-decisions.md` and detailed algorithms in `02-design.md`. Order and
dependency constraints are stated explicitly; slices are ordered Slice 1 →
priority hot upgrade after Slice 1 merge → Slice 2 (Dependency: Slice 2 starts
only after Slice 1 is merged or its changes are included in the integration
base).

### Slice 1

- **REQ-W3-001 — Error whitelist and credential scrubbing (ADR-W3-002).**
  `src/error-redact.mjs` MUST export `sanitizeError(error, { secrets,
  maxMessageLength })` returning only defined fields among
  `{ name, message, status, code, feishu_code }` (never `config`, `request`,
  `response`, `headers`, `stack`, `cause` or arbitrary keys). Message MUST be
  truncated to at most 500 characters and MUST scrub `Bearer <token>` of any
  length (standalone `Bearer` rule), `Authorization` values for any scheme
  including `Basic`/`Digest`/optional scheme token (consuming scheme plus full
  credential so no residual scheme/credential remains), `app_secret`,
  `access_token`, `tenant_access_token`, `user_access_token`, `refresh_token`,
  `token`, `secret` assignments, and every configured secret string (plain and
  URL-encoded) to `[REDACTED]`. `src/logger.mjs` `safeJson`/`createLogger` MUST
  delegate Error/Axios-like values through this sanitizer; all bridge,
  bridge-cli, and webhook error log sites MUST use it. Behavior is
  deterministic and safe on malformed/primitive input.

- **REQ-W3-002 — Structured inbound dispatch and dead-letter logs
  (ADR-W3-005).** `dispatchChat` MUST emit:
  - success: `event:'inbound_dispatch'`, `outcome:'succeeded'`, `chat_id`,
    `batch_id`, `attempt`, `message_count`, `message_ids`, `http_status`;
  - retryable failure: `event:'inbound_dispatch'`, `outcome:'failed_retry'`
    with above fields plus sanitized `error`;
  - exhausted failure: `event:'inbound_dead_letter'`,
    `reason:'dispatch_failed'`, `chat_id`, `batch_id`, `attempt`,
    `message_count`, `message_ids`, `max_retries`, sanitized `error`;
  - ACK-timeout expiration in tick: `event:'inbound_dead_letter'`,
    `reason:'ack_timeout'`, same identifying fields, sanitized/absent error.
  `attempt` is the durable observed claim-anchored counter only, never part of
  any header/key. Logs MUST NOT contain tokens, Authorization values, secrets,
  or message body secrets; event field names/values are fixed.

- **REQ-W3-003 — Inbox revision GC bounds (ADR-W3-005).** `src/inbound-inbox.mjs`
  MUST export `DEFAULT_MAX_REVISIONS_PER_RECORD = 2` and accept
  `maxRevisionsPerRecord` (integer 1..100; invalid rejected). `gc()` MUST
  pre-validate EVERY revision in a group (JSON parse, inbox version, legal
  state, matching message_id/filename/group/revision consistency); if any member
  is corrupt or inconsistent (excluding concurrent `ENOENT`, ignored), skip the
  whole group and delete nothing. `gc()` MUST prune only revisions older than
  the newest K per record group, never unlink the highest revision or newest K,
  defer groups whose latest record is `in_flight` with
  `lease_expires_at > at`, preserve CAS safety against concurrent publish/claim
  (including races with new higher revisions), leave whole-group retention
  behavior intact, and return `{ removed, prunedRevisions }` where `removed`
  keeps its previous meaning plus `prunedRevisions` count. `readHighest` and
  state transitions MUST tolerate `ENOENT` on vanished lower revisions, never
  fall back past a corrupt highest revision to a stale lower one, and lower
  corrupt/pruned revisions MUST NOT turn `ack`/`markDispatched`/`ackClaimed`/
  `releaseClaim`/`claimBatch` into `INBOX_CORRUPT` (only corrupt highest or no
  valid candidate). GC MUST be idempotent.

- **REQ-W3-004 — Gateway Doorbell keeps existing idempotency policy; no key
  rotation (ADR-W3-003).** `src/bridge.mjs` MUST keep the `v0.9.1`
  `Idempotency-Key` policy unchanged: `inbound:<batchId>` derived from the
  current claimed batch membership; same key across transport retries inside
  one `forwardWebhook` call; existing `requeueUnacked`/partial-ACK batch-id
  derivation unchanged; legacy non-inbox `im.message.receive_v1:<message_id>`
  unchanged. The Webhook MUST be documented and treated as an asynchronous
  doorbell (Doorbell) only. No attempt-scoped key helper, key suffix, or
  `batch_id` rotation for un-ACK retry may exist. Existing
  `test/bridge.test.mjs` key expectations MUST pass unchanged. Loss prevention
  MUST be closed by the consumer Pull/Ack interface in REQ-W3-022–024.

- **REQ-W3-005 — Sweep `start_time` in integer Unix seconds (ADR-W3-004).**
  `runInboundSweep` MUST pass `start_time = Math.max(0,
  Math.floor(startTimeMs / 1000))` (integer seconds, floor) to
  `client.im.message.list`, with `startTimeMs` derived from cursor or
  bootstrap delay in milliseconds and sweep cursor persistence remaining in
  milliseconds. Existing tests asserting millisecond `start_time` MUST be
  updated to seconds, and a non-whole-second boundary test MUST assert floor
  and unchanged ms cursor.

- **REQ-W3-006 — Dynamic webhook User-Agent (ADR-W3-006).**
  `src/adapters/webhook.mjs` MUST send
  `user-agent: agent-lark-ui/${readPackageVersion({ packageRoot })}` computed
  at request time using `src/cli-meta.mjs`; no hardcoded version literal (for
  example the stale `agent-lark-ui/0.2.0`) may remain. Existing hard-coded UA
  assertion in `test/webhook.test.mjs` MUST be updated to the shared version
  resolver, and a fixture package root test MUST prove override.

- **REQ-W3-007 — HitlRequestStore concurrent bind convergence (ADR-W3-007).**
  (a) In `#invalidateOlderGenerations` (disk and memory paths), an unbound
  record (`subject_generation` null/absent) whose allocated subject-generation
  envelope for the same subject has maximum generation `>= gmax` MUST NOT be
  invalidated by a binder at lower `gmax`. Legacy unbound records with no
  allocated envelope at or above `gmax` MUST continue to be invalidated
  (preserving CP3 expectations). (b) On bind, a reread record with non-integer
  `subject_generation` in `pending`/`invalidated` state MUST be normalized to
  `status:'pending'`, `processing:null`, without invalidation fields; a reread
  unbound record in `processing` state MUST preserve `status:'processing'` and
  the `processing` payload unchanged while publishing only the bind revision
  (`subject_generation`/metadata), then recomputing Gmax; any other terminal
  non-invalidation state MUST abort without overwrite. (c) The counter invariant
  covers crash-free completion only; a crash after allocation and before bind
  publish may leave an orphan unbound higher pending record that Rule A
  preserves (multiple pending records allowed during that crash window, safety
  over liveness); liveness resumes on retry/completion/terminal/operational
  cleanup and terminal records are never overwritten. (d) Existing barrier tests
  (`test/hitl-store-v2.test.mjs` `S1-T5.1`) MUST keep their exact assertions
  and pass deterministically; deterministic regression tests MUST cover the
  lower-generation-invalidates-higher-unbound-candidate race, processing
  preservation, crash-window simulation, and terminal-state guard.

- **REQ-W3-022 — Consumer CLI `agent-lark-ui inbox pull|ack` (ADR-W3-017).**
  The unified CLI MUST add an `inbox` command (no new binary) with:
  - `agent-lark-ui inbox pull [--chat-id <id>] [--peek | --claim]
    [--limit <n>] [--json] [--env-file <path>]`: default mode is read-only
    `--peek`; `--peek` and `--claim` are mutually exclusive (conflict exit 2);
    `--json` prints one JSON object; `--chat-id` filters one chat; `--limit`
    range is mode-dependent and parsed/rejected at parse time: `--peek`
    default 50, integer 1..500; `--claim` default 1, integer 1..50 (no silent
    clamping); missing inbox config exits 2 with `INBOX_NOT_CONFIGURED` even
    with zero credentials configured.
  - `agent-lark-ui inbox ack --message-id <id> [--message-id <id>...]
    [--message-ids <id,id,...>] [--lease-id <lease_id>] [--json]
    [--env-file <path>]`: requires at least one valid message id (1..256, no
    control chars; total <=500; merged/deduped in order; invalid args exit 2
    before writes); optional single `--lease-id` (1..128, no control chars,
    duplicate/blank exit 2) applies to ids in that invocation (distinct claim
    leases use separate calls); `--json` prints `{ok, mode:'ack', acked,
    already_acked, received, in_flight, dead_letter, unknown, errors}`; exit 0
    iff `ok:true`, else 1.
  - Config loading for CLI/MCP inbox paths MUST call
    `loadConfig({ ..., requireWebhook:false, requireCredentials:false })`:
    `loadConfig` gains an optional `requireCredentials` parameter defaulting to
    `true`; when `false`, missing app ID/secret do not throw and resolved
    credential fields are `''` while env-file/inbound parsing is unchanged.
    Zero-credential calls with missing inbox dir MUST yield `INBOX_NOT_CONFIGURED`
    not `CONFIG_ERROR`.
  - Shared module `src/inbox-consumer.mjs` MUST implement peek/claim/ack using
    `src/inbound-inbox.mjs` (`ackClaimed`, `claimBatch`, `ackInboundMessages`,
    new pure `peekUnacked`) so CLI and MCP semantics are identical.
  - Preview JSON shape: `{ok:true, mode:'peek', batches:[{chat_id, batch_id,
    state, claimable, message_ids, message_count, records}], total_batches,
    truncated}`. Pending states = `received`, `in_flight`, `dispatched`;
    `acked`/`dead_letter` excluded. Each record adds `enrichment`,
    `enrichment_attempts`, `enrichment_error`, `enrichment_lease_expires_at`,
    `claimable` (`true` iff fresh `received` and enrichment `done`/`failed`);
    pending-enrichment records form separate preview-only `claimable:false`/
    `batch_id:null` groups per `(chat_id, enrichment)` ordered after claimable
    groups and are never mixed into claimable groups until dispatchable.
  - Claim JSON shape: `{ok:true, mode:'claim', batches:[{chat_id, batch_id,
    lease_id, lease_expires_at, records}], claimed_count}`; every member in a
    claimed group shares one per-group `lease_id`/`lease_expires_at`/`batch_id`.
    `claimBatch` MUST be all-or-nothing: it MUST order group members
    deterministically by `(received_at, message_id)` and publish exists-only
    CAS in that order. On any member CAS publish loss it MUST stop forward
    publishing and roll back already-published members in reverse order with a
    lease-fenced CAS (`state==='in_flight' && lease_id===leaseId` → `received`,
    restoring prior `batch_id`/`attempts`, clearing lease fields), MUST NOT
    reselect a subset or retry selection, and MUST return `[]` (never partial).
    If a rollback CAS itself loses, that member MUST remain unchanged in
    `in_flight` under the shared lease until `lease_expires_at` for
    `reclaimExpiredLease` recovery (no overwrite retry). `claimInboundQueue`
    first calls `inbox.reclaimExpiredLease({at})` and
    `inbox.reclaimExpiredEnrichment({at})` for consumer-side expiry recovery.
  - Consumer clock parameter is `at` across the shared module:
    `claimInboundQueue({ inbox, chatId, limit, at })` and
    `ackInboundQueue({ inbox, messageIds, leaseId, at })`, where
    `ackInboundQueue` calls `ackInboundMessages({ inbox, messageIds,
    now: at ?? Date.now(), leaseId })`; CLI passes `at: nowMs()` and MCP passes
    `at: inboxNow()`. Injected clocks MUST control lease/ack timestamps.
  - New `ackClaimed(messageId, { leaseId, at } = {})` helper MUST perform
    lease-fenced CAS `in_flight → acked` requiring matching unexpired lease,
    clearing lease fields and setting `acked_at`, with typed errors
    `INBOX_RECORD_NOT_FOUND`, `INBOX_INVALID_TRANSITION`,
    `INBOX_LEASE_REQUIRED`, `INBOX_LEASE_MISMATCH`, `INBOX_LEASE_EXPIRED`,
    `INBOX_CAS_CONFLICT`; existing `markDispatched`/`ack` path unchanged.
  - `ackInboundMessages` envelope `{ok, acked, already_acked, received,
    in_flight, dead_letter, unknown, errors}`, `ok = errors.length === 0`:
    `acked` → `already_acked`; `dead_letter` no-op; `dispatched` → `ack`;
    `received` → `received` bucket + error `INBOX_INVALID_TRANSITION` +
    `ok:false`; `in_flight` missing/blank `leaseId` → `in_flight` bucket +
    `INBOX_LEASE_REQUIRED` + `ok:false`, matching unexpired lease → `ackClaimed`
    → `acked`, mismatch/expired → `in_flight` bucket + `INBOX_LEASE_MISMATCH`/
    `INBOX_LEASE_EXPIRED` + `ok:false`, CAS error → `INBOX_CAS_CONFLICT` +
    `ok:false`; absent ids in `unknown`; `errors` entries carry `message_id`
    and `code`.
  - `--peek` (and `peekUnacked`) MUST be strictly zero-side-effect: no
    directory creation, chmod, temp file, publish, lease, unlink, or state
    change even when the inbox directory is absent; `--claim` MUST use
    exists-only CAS leases and increment attempts only for dispatchable
    `received` records; `--ack` uses the fenced completion/bucket semantics
    above. Existing tests asserting old `received`/`in_flight` ACK `ok:true`
    (`test/reply-ack.test.mjs`, `test/inbound-inbox.test.mjs`) MUST be updated
    to `ok:false`/`in_flight` bucket plus add lease-fenced completion tests.

- **REQ-W3-023 — MCP inbox consumer tools (ADR-W3-018).**
  `src/mcp-server.mjs` MUST add exactly three tools to the existing 11
  (total **14**), closed schemas (`additionalProperties:false`):
  - `peek_inbound_inbox`: optional `chat_id` (string 1..128, safe chat-id
    pattern), optional `limit` (integer 1..500 default 50); pure local
    read-only preview, zero side effects, zero network; returns
    `{ok:true, configured:true, mode:'peek', batches, total_batches, truncated}`
    or `{ok:false, code:'INBOX_NOT_CONFIGURED'}`.
  - `claim_inbound_batch`: optional `chat_id` (same pattern), optional `limit`
    (integer 1..50 default 1); CAS claims through `inbound-inbox`; returns
    `{ok:true, configured:true, mode:'claim', batches, claimed_count}`; empty
    queue writes nothing; CAS/errors structured with scrubbed messages.
  - `ack_inbound_messages`: required `message_ids` (array 1..500 of strings
    1..256; handler rejects control chars/blank), optional `lease_id` (string
    1..128; handler rejects blank/control/over-128), dedupes in order, returns
    ACK envelope (including `in_flight` bucket) + `mode:'ack', configured:true`;
    second identical call yields `already_acked`; envelope `ok:false` maps to
    tool `isError:true`; `in_flight` requires matching unexpired `lease_id` to
    complete via `ackClaimed`, otherwise `in_flight` bucket + typed error +
    `ok:false`.
  Inbox config resolves from `configuredConfig` or lazy `loadConfig({
  requireWebhook:false, requireCredentials:false })`; `AGENT_LARK_INBOUND_INBOX_DIR`
  absent yields the structured not-configured error on all three even with
  zero credentials; injectable `inboxNow` controls epoch-ms timestamps/lease
  expiry through the shared `at` parameter on peek/claim/ack (default
  `Date.now`); no absolute inbox path, credentials, or secrets
  in responses; outputs go through existing `sanitizeToolPayload`.
  `MCP_SERVER_VERSION` remains `0.9.1`; instructions mention the three tools
  and Doorbell + Pull/Ack. Existing 11 tool schemas otherwise unchanged.
  Required test-file updates: `test/mcp-server.test.mjs` THREE count assertions
  11→14 (`:493`, `:573`, `:1552`) plus other-tools count `:1111` 10→13 and
  name list; `test/mcp-external-template.test.mjs` (`:617`, `:620-635`),
  `test/mcp-wait-for-decision.test.mjs` (`:546`, `:548-560`), and
  `test/cli-config-precedence.test.mjs` (`:479`) count/name lists.

- **REQ-W3-024 — Doorbell + Pull/Ack drain closure and compatibility
  (ADR-W3-019).** Inbox mode MUST persist every event before doorbell dispatch;
  consumer drain (`peek` → `claim` → execute → `ack` by `message_id`) MUST close
  missed doorbells without duplicate execution or lost messages. `peek`/pull
  MUST expose all unacked pending states (including enrichment/`claimable` and
  pending-enrichment preview-only groups); claim leases `received` dispatchable
  groups all-or-nothing in deterministic `(received_at, message_id)` order with
  one shared per-group lease, rolling back member CAS loss without subset
  reselection or selection retry (rollback CAS loss is recovered by lease
  expiry) and never returning partial; the consumer completes claimed records
  via lease-fenced `ackClaimed` (`in_flight→acked`) using optional `lease_id`
  while pending/`received`/unmatched-lease ACK is refused with `ok:false`; ACK
  is idempotent by `message_id`; consumer claim first recovers expired
  delivery/enrichment leases; retention owns deletion. A representative local
  peek+claim+ack drain MUST complete well under the `< 50ms` per-turn target on
  normal local storage (tests record elapsed and use a generous local pass
  ceiling, no sleeps). With Slice 2 `AGENT_LARK_INBOUND_BATCH_BY_ROOT=true`,
  consumer peek/claim MUST use the same topic grouping as `claimBatch`, while
  ACK remains by `message_id`; default false stays unchanged. Slice 1 MUST NOT
  modify gateway dispatch key.

### Slice 2

- **REQ-W3-008 — Deterministic `context_hint` derivation (ADR-W3-012).**
  New `src/context-hint.mjs` MUST export `deriveContextHint({ message, store })`
  returning exactly `{ has_explicit_mention: boolean, thread_root_id: string,
  related_request_id: string | null }` with:
  - `has_explicit_mention = hasBotMention(message)` (non-empty `mentions` array
    OR `/@_all\b/` in string `content`);
  - `thread_root_id = trimmed message.root_id` (empty string when absent,
    non-string, blank, or containing control characters; MUST NOT fall back to
    `parent_id`);
  - `related_request_id`: look up candidate message ids in order
    `[thread_root_id, trimmed parent_id]` (root preferred; deduplicated) in
    `store.list()` records where record `message_id` matches and record
    `request_id` is non-empty; choose root match first, then lexicographically
    smallest `request_id` deterministically; otherwise `null`.
  The function MUST be pure/deterministic with no network, clock, random, or
  file I/O and MUST NOT throw on malformed message/store/errors.

- **REQ-W3-009 — `context_hint` additive payload and persistence
  (ADR-W3-012).** `buildIncomingMessagePayload` MUST include normalized
  `context_hint` (exact 3 fields) only when the `contextHint` argument is
  supplied (not `undefined`); without the argument output stays byte-identical.
  The legacy single-message bridge path ALWAYS derives/passes the hint so its
  payload gains additive top-level `context_hint`. Inbox enqueue ALWAYS
  persists normalized `context_hint` on new records (including all-default
  hints); legacy records without the field remain readable. `buildBatchPayload`
  ALWAYS sets top-level normalized `context_hint` for non-empty records from the
  first ordered record's stored hint or deterministic derivation from its
  stored message fields (`related_request_id:null`). Envelope/hint scrubbing
  MUST cover hint string fields. Exact snapshot tests may be updated only for
  these additive fields; no changes to existing field names/types/order beyond
  additive `context_hint`.

- **REQ-W3-010 — Opt-in topic batching by thread root (ADR-W3-013).**
  Config MUST accept `AGENT_LARK_INBOUND_BATCH_BY_ROOT` as boolean (when inbox
  enabled; parseBoolean semantics default `false`), expose
  `config.inboundBatchByRoot` and `describeConfig.inbound_batch_by_root`
  (always boolean `false` when inbox disabled, never absent).
  `createInboundInbox({ batchByRoot })` MUST default `false` and preserve
  existing batch ids/order/keys/peek grouping exactly when false. When true:
  - fresh messages partition by `(chat_id, trimmed root_id)`; non-empty roots
    never mix with each other or chat-level (empty root) fallback; existing
    non-null batch groups claim first ascending, then non-empty roots sorted
    ascending, then empty-root fallback last;
  - topic batch id MUST be
    `deriveTopicBatchId(chatId, rootId, ids) = sha256Hex(canonicalTuple([chatId,
    'root', rootId, ...sortedIds]))`, empty-root uses existing
    `deriveBatchId`;
  - `dispatchChat` MUST drain all claimable groups in a bounded loop when
    successes continue, and stop at the first failure leaving unclaimed/failed
    groups for retry; gateway key remains `inbound:<batchId>` (no suffix);
  - `requeueUnacked` MUST re-partition requeued records by `(chat_id, trimmed
    root_id)` and assign topic/fallback batch ids accordingly;
  - consumer `peekUnacked`/pull and claim MUST expose/claim the same topic
    partitions (ACK stays by `message_id`);
  - watermark, ACK, retention, GC behavior MUST remain unchanged.

- **REQ-W3-011 — Unified L4 pipeline across all surfaces (ADR-W3-014).**
  New `src/l4-pipeline.mjs` MUST provide synchronous and async unified
  validate → compose → guarded render/fold → budget → Card 2.0 assembly for:
  all eight built-in templates (`contract-change`, `execution-blocked`,
  `info-request`, `pr-review`, `release-approval`, `resource-coordination`,
  `risk-authorization`, `tech-decision`), `src/templates/external-template.mjs`,
  and raw block surfaces. Generic block-surface composition MUST reuse existing
  `src/ui-composer.mjs` allowlist, markdown cap, and adapter validation/race
  semantics (profile limits only; no duplicate/alternate limiter); existing
  pr-review behavior and result keys MUST remain compatible. Raw surface
  helper MUST run the same pipeline with default config
  `{ width_mode:'fill', update_multi:true }`.

- **REQ-W3-012 — Pipeline warnings, fallback, and profile fidelity
  (ADR-W3-014).** Every stage MUST read limits from `FEISHU_CARD_V2_PROFILE`
  (or supplied profile) with no hard-coded profile limits in pipeline. Any
  stage exception MUST yield a valid Card 2.0 fallback element and warning
  `{ code:'L4_PIPELINE_FALLBACK', stage:'validate'|'compose'|'render'|'budget' }`
  and MUST NOT throw out of render/compile. Non-empty warnings (guard, fold,
  budget, composer adapter fallback, long reply fold, pipeline fallback) MUST
  propagate through template/external compile results, sanitized to the frozen
  warning key whitelist `code, message, suggestion, reason, adapter,
  bytes_over, elements_over, bytes, chars, kind, count, field, why, hint, stage,
  limit, cell_path` (external `{field,code,why,hint}` valid; feed-dedup warning
  envelopes keep their separate frozen keys), preserving existing result keys
  and warning meanings. Restricted
  profile allowlist/markdown/card-byte/element limits MUST apply identically to
  built-in, external, and raw surfaces.

- **REQ-W3-013 — `UX-007` table adaptive widths, row heights, thresholds
  (ADR-W3-008).** `src/table-card.mjs` and `src/blocks.mjs` MUST implement:
  `TABLE_ROW_HEIGHTS = ['low','medium','high','auto']`, default
  `row_height:'auto'`; `row_max_height` pattern `/^[1-9]\d{0,2}px$/`, default
  `'120px'` only with auto, error `INVALID_ROW_MAX_HEIGHT` when explicit with
  non-auto or invalid; column widths: explicit `%` widths reserved verbatim,
  remaining `100 - sum(explicit%)` (minimum `1%` each auto column, overflow
  reduced deterministically) distributed to auto columns proportionally to
  each column's max visual width (display name + cell plain text) as integer
  percentages with largest-remainder tie-break, sum equal to available budget,
  each `1..100`; native element columns carry computed `${pct}%` widths and
  `row_height` plus `row_max_height` only for auto; auto mode remains
  `wide_fallback` when columns exceed profile `native_table_max_columns`, else
  `kv_cards` only when the shared
  `tableCellExceedsProfile({visualWidth, text}, profile)` predicate returns true
  (`visualWidth > profile.native_table_max_cell_visual_width`, or contains
  fenced code delimiter ```` ``` ````, or line count
  `split('\n').length > profile.native_table_max_cell_lines`); newline alone
  MUST NOT switch to `kv_cards`. `src/im-capability.mjs` MUST extend
  `PROFILE_FIELDS`/`NUMERIC_LIMITS`/`FEISHU_CARD_V2_PROFILE` with
  `native_table_max_cell_visual_width` default `120` range `1..200` (replacing
  legacy 32) and `native_table_max_cell_lines` default `4` range `1..1000`, and
  both `table-card.resolveNormalizedMode` and
  `card-budget.degradeOversizedTables` MUST call that single shared predicate
  with no independent hard-coded 120/4/32 threshold (custom profiles apply
  consistently to both). Schema in `src/blocks.mjs` MUST reflect `row_height`
  enum/default and `row_max_height` pattern/default. Closed update scope
  (§5.2) includes `test/hitl-protocol.test.mjs:470` default auto/`row_max_height`
  `120px`, `test/review-round1.test.mjs:570-580,:603-607` schema property list
  and `row_height.enum`, `test/contract-change-template.test.mjs:294` default
  table `row_height:'auto'` with `row_max_height:'120px'`, and
  `examples/table-long-comparison.json` keeping 3 columns/3 rows and
  `requested_mode:'auto'` by adjusting a cell to exceed width 120 or use fenced
  code/`>4` lines so it remains a `kv_cards` demo under defaults.

- **REQ-W3-014 — Card config `width_mode:'fill'` (ADR-W3-009).**
  ALL card emitters MUST use config `{ width_mode:'fill', update_multi:true }`
  with no emitted `wide_screen_mode`: `src/reply.mjs` `buildCardContent`,
  `src/hitl-card.mjs` `baseCard`, `src/image-send.mjs` `buildImageCard`,
  `src/table-card.mjs` `renderTableCard`, `src/blocks.mjs` guarded fallback
  default (`:1134`), all eight template modules (`contract-change`,
  `execution-blocked`, `info-request`, `pr-review`, `release-approval`,
  `resource-coordination`, `risk-authorization`, `tech-decision`), and both
  config sites in `src/templates/external-template.mjs` (`:2592`, `:2623`).
  Caller-supplied explicit custom configs are preserved verbatim.

- **REQ-W3-015 — `metric_row` weighted columns (ADR-W3-010).**
  `src/blocks.mjs` `metric_row` render MUST use `column_set` with
  `flex_mode:'bisect'` for 2 items and `'trisect'` for 3–4 items,
  `horizontal_align:'left'`, `horizontal_spacing:'8px'`, and child columns
  `{ tag:'column', width:'weighted', weight:1, vertical_align:'center' }`
  containing existing label/value elements, tone and delta semantics, and the
  existing long-value markdown fallback when visual width `> 32`.

- **REQ-W3-016 — Image native `scale_type` (ADR-W3-009).**
  `buildImageElement` in `src/hitl-card.mjs` MUST default
  `scale_type:'fit_horizontal'` (validated `/^[A-Za-z0-9_-]+$/`, invalid throws
  RangeError), retain existing `mode` field/default for compatibility, and
  emitted `img` elements from all card paths MUST include `scale_type`.

- **REQ-W3-017 — Long reply folding and 28,672-byte card chunking
  (ADR-W3-011).** `format:'text'` MUST keep `MAX_MESSAGE_CHARS = 8000`
  `chunkText` splitting. `format:'card'` MUST NOT apply default 8,000-char
  splitting; instead, before rendering, long fenced code blocks and appendix
  heading sections (`/^#{1,6}\s+(附录|appendix)\b/i`) whose UTF-8 byte length is
  `> 2048` MUST be folded into collapsible panels with unique placeholders and
  warning `{ code:'LONG_REPLY_BLOCK_FOLDED', bytes, chars, kind:'code'|'appendix'
  }`. Chunks MUST be produced by greedily packing markdown segments/lines into
  cards whose serialized JSON UTF-8 byte length is `<= CARD_PAYLOAD_BYTE_LIMIT
  = 28672`, splitting overlong single lines at Unicode-safe boundaries and
  never splitting a folded placeholder line. Both `buildReplyPayloads` and
  `deliverReply` MUST default `maxChars` to `undefined` and `deliverReply` MUST
  forward it unchanged; only `format:'text'` resolves omitted `undefined`
  internally to `MAX_MESSAGE_CHARS` (8000). Explicit numeric `maxChars`, when
  passed, remains an additional cap for both formats. Required regression test:
  `deliverReply` with 9,000 ASCII card characters produces one card. Empty
  input, title suffix `(i/N)`, and warnings behavior MUST be preserved;
  pathological over-budget cards MUST degrade with warning
  `CARD_PAYLOAD_OVER_BUDGET` and never throw.

- **REQ-W3-018 — MCP opt-in `feed_dedup` (ADR-W3-015).**
  `SEND_DECISION_CARD_SCHEMA` MUST add exactly one optional property
  `feed_dedup` (object, required `file_path` string length 1..4096, optional
  `dedup_key` length 1..256, `cooldown_ms` integer 0..86400000,
  `burst_window_ms` integer 0..604800000, `burst_cap_per_window` integer
  1..1000). Tool count remains 14 (three inbox tools from Slice 1; no fourth
  new tool). Handler MUST reject malformed values/unknown keys/control
  chars/`burst_window_ms < cooldown_ms`/use with `dry_run:true` via
  `INVALID_TOOL_ARGUMENTS` before compile, channel init, or filesystem writes.
  When absent, behavior, output shape, and zero writes MUST be unchanged and
  MCP MUST NOT auto-enable configuration/environment feed-dedup.
  `test/cli-config-precedence.test.mjs` schema property assertions
  (`:1719-1729`) MUST update 9→10 properties for the additive `feed_dedup`
  property. When present
  on live send, construct feed guard with `now` clock, path resolved from cwd,
  key default `mcp:${subject_id ?? 'none'}:${request_id}:${kind ?? 'decision'}`,
  priority `approval` iff `kind === 'approval'` else `normal`, urgency from
  `request.urgency` else `normal`, `eventType` `approval` iff kind approval
  else null; channel MUST forward optional feed fields unchanged.

- **REQ-W3-019 — MCP feed-dedup response semantics (ADR-W3-015).**
  Suppressed/coalesced send MUST return `{ ok:true, dry_run:false, template,
  request_id, card_schema:'2.0', warnings:[{ code:'FEED_SUPPRESSED'|'FEED_COALESCED',
  reason, suppressed_count, next_allowed_at }] }` plus any compiled warnings,
  with NO `message_id` and NO HITL store persistence; approval priority MUST
  bypass suppression. Normal send keeps existing response keys and shape
  unchanged. Repeated call in cooldown returns same suppression warning.

- **REQ-W3-020 — Subtraction defaults and highlight parity (ADR-W3-015).**
  All eight built-ins, external template compilation, and raw request path MUST
  retain `allow_input:false` when caller omits `allow_input` (no MCP-side
  mutation), and template-defined recommended option highlight MUST remain
  unchanged (`style:'primary'` on default recommended choices; explicit option
  styles preserved). Rendered allow-input-false card MUST contain no input
  element; MCP must not reorder options/styles/labels.

- **REQ-W3-021 — Phase 0 capsule discipline and evidence (ADR-W3-001 /
  ADR-W3-016).** Phase 0 adds exactly six files under
  `specs/features/wave3-v092-architecture-freeze-and-reliability/`
  (`00-context.md`–`05-evidence.md`); changes no source/tests/scripts/docs or
  `package.json` (version remains `0.9.1`); passes `loopx-flow v1.2.4` contract
  verification; runs and records actual outputs for `TZ=UTC npm test`,
  `TZ=Asia/Shanghai npm test`, `npm run check:docs-onboarding`,
  `npm run check:leaks`, `npm pack --dry-run --json` (0 `specs/` entries,
  version `0.9.1`), scope diff, and restricted-vocabulary scan; opens a Ready
  (non-draft) PR against `main` and never self-merges.

---

## 4. Acceptance Criteria (AC Matrix)

| AC | Requirement(s) | Given / When / Then (observable) |
| --- | --- | --- |
| `AC-01` | REQ-W3-001 | Given an Axios-like error carrying `config.headers.Authorization: Bearer <secret>`, response data, stack, request (plus `Basic`/`Digest`/short Bearer fixtures); when `sanitizeError` or `logger.safeJson` runs; then output keys are only whitelist fields, credential patterns (including optional scheme + token and standalone short Bearer) are `[REDACTED]`, and message length `<= 500`. |
| `AC-02` | REQ-W3-001 | Given a configured secret string appearing plain or URL-encoded and malformed/primitive error input; when sanitize runs; then all secret occurrences are scrubbed, no throw occurs, and repeated sanitize is idempotent. |
| `AC-03` | REQ-W3-004 | Given inbox dispatch success, non-2xx release/re-claim, ACK-timeout requeue, partial-ACK fresh batch, and transport retries; when headers are observed; then gateway keys remain exactly the `v0.9.1` `inbound:<batchId>` policy with no attempt suffix/rotation, and existing `test/bridge.test.mjs` key assertions pass unchanged. |
| `AC-04` | REQ-W3-004, REQ-W3-024 | Given the bridge code and docs; when inspected; then Webhook is documented/treated as a Doorbell, no gateway key-rotation helper exists, and legacy non-inbox key `im.message.receive_v1:<message_id>` is unchanged. |
| `AC-05` | REQ-W3-002 | Given success, retryable failure, exhausted failure, and ACK timeout; when logged; then events/fields match REQ-W3-002 exactly, errors are sanitized, and no secret/body text leaks. |
| `AC-06` | REQ-W3-003 | Given a record with many revisions and default K=2; when `gc()` runs; then every group revision is pre-validated (any corrupt/inconsistent member skips whole group with no deletion), oldest validated revisions are removed (`prunedRevisions` reported), newest 2/highest kept, active lease defers, concurrent `ENOENT` ignored, CAS race fails closed, new higher revision race preserved, lower-corrupt pruning never makes ack/markDispatched/ackClaimed/releaseClaim/claimBatch `INBOX_CORRUPT`, and second `gc()` is idempotent. |
| `AC-07` | REQ-W3-005 | Given `nowMs=2_000_000_000_000` and 86,400,000 ms bootstrap; when sweep runs; then list param `start_time === 1_999_913_600`; given fractional `nowMs=1_700_000_000_999`; then `start_time === 1_700_000_000` and stored cursor remains milliseconds. |
| `AC-08` | REQ-W3-006 | Given package version at runtime (and temp fixture `9.8.7`); when webhook forward sends; then UA equals `agent-lark-ui/<version>` and source contains no semver UA literal. |
| `AC-09` | REQ-W3-007 | Given lower-generation binder racing an allocated higher unbound candidate, a `processing` candidate, crash-window allocated-unbound pending, and barrier/regression tests; when bind completes; then single pending at higher generation in crash-free completion, lower invalidated, `processing` status/payload preserved across bind, orphan crash-window pending preserved and later converges, terminal records not overwritten, legacy CP3 unbound still invalidated, all existing assertions unchanged and deterministic. |
| `AC-10` | REQ-W3-008, REQ-W3-009 | Given mention/root/parent/store fixture variants (including malformed/error); when `deriveContextHint` and payload builders run; then exact 3-field deterministic hint, root-preference/lexical tie-break; direct builder without `contextHint` argument stays byte-identical, argument-present adds normalized hint; legacy bridge path adds hint; inbox always persists normalized hint (all-default included); `buildBatchPayload` always includes top-level hint even for legacy records. |
| `AC-11` | REQ-W3-010, REQ-W3-024 | Given `AGENT_LARK_INBOUND_BATCH_BY_ROOT` default false; when batching/consumer peek+claim run; then ids/keys/order/grouping byte-equivalent to current behavior. Given true; then topic isolation/order/fallback/topic id formula, consumer peek/claim tower same partitions, multi-group drain on success, stop on failure, per-topic requeue, unchanged watermark/ACK. |
| `AC-12` | REQ-W3-011 | Given all 8 built-in templates, external template, and raw blocks; when compiled/rendered; then all pass through unified L4 pipeline with identical success result keys and profile-driven limits/allowlist. |
| `AC-13` | REQ-W3-012 | Given constrained profile limits or failing compose/render/budget/adapter; when pipeline runs; then warnings propagate sanitized to compile results, adapter fallback warning preserved, fallback card is valid Card 2.0, and render/compile never throws. |
| `AC-14` | REQ-W3-013 | Given tables with auto/explicit widths, row heights, 120/121 visual-width cells, 4/5 lines (defaults from `FEISHU_CARD_V2_PROFILE` via single shared `tableCellExceedsProfile`), fenced code, custom profile overrides, >5 columns, and card-budget degradation; when normalized/rendered; then weighted integer % widths sum to budget, explicit preserved, defaults/schema/errors match, profile fields width 120 range1..200 / lines 4 range1..1000, table-card and card-budget classify identically with no independent 120/4/32 constants; updated defaults/schema tests (`hitl-protocol`, `review-round1`, `contract-change-template`, `table-send`) pass and `examples/table-long-comparison.json` stays `kv_cards` under `auto`. |
| `AC-15` | REQ-W3-014 | Given reply, HITL decision, image, table, blocks guarded fallback, all eight built-in template, and both external-template cards; when rendered; then every emitted config equals `{width_mode:'fill', update_multi:true}` and contains no `wide_screen_mode`; explicit caller custom configs preserved. |
| `AC-16` | REQ-W3-015 | Given `metric_row` with 2, 3, and 4 items; when rendered; then `flex_mode` is `bisect`/`trisect`/`trisect`, spacing 8px, align left, child columns `width:'weighted', weight:1`, tone/delta/long-value fallback intact. |
| `AC-17` | REQ-W3-016 | Given image elements from hitl-card/image-send/table/blocks; when rendered; then each includes `scale_type:'fit_horizontal'` (or explicit valid value), invalid `scale_type` rejected, and `mode` preserved. |
| `AC-18` | REQ-W3-017 | Given long code block or appendix >2,048 UTF-8 bytes in card reply; when built; then folded collapsible panel + unique placeholder + `LONG_REPLY_BLOCK_FOLDED` warning; small blocks untouched. |
| `AC-19` | REQ-W3-017 | Given card reply of 9,000 chars via both `buildReplyPayloads` and `deliverReply` (both default `maxChars` undefined) or oversized sections; when chunked; then `deliverReply` 9,000-char yields one card, no default 8,000-char split, each chunk card JSON `<= 28672` UTF-8 bytes, safe boundaries, title suffix/warnings preserved, explicit `maxChars` caps both formats, over-budget degrades with `CARD_PAYLOAD_OVER_BUDGET` never throwing, text format still splits at 8,000. |
| `AC-20` | REQ-W3-018 | Given MCP schema and validation; when inspected/invoked; then 14 tools total, `feed_dedup` single additive property (`cli-config-precedence` property list 9→10), absent case unchanged/zero writes, invalid/dry_run cases rejected `INVALID_TOOL_ARGUMENTS` before effects, default key/priority/urgency/eventType match formula. |
| `AC-21` | REQ-W3-019 | Given active feed suppression/coalescing on live MCP send; when called; then response has `ok:true,dry_run:false,template,request_id,card_schema:'2.0'`, warning `{code,reason,suppressed_count,next_allowed_at}`, no `message_id`, no store persistence; approval bypasses; normal send shape unchanged. |
| `AC-22` | REQ-W3-020 | Given minimal inputs to all 8 templates, external template, and raw approval request; when compiled via MCP; then `allow_input === false` when omitted, options retain primary recommended highlight, explicit styles preserved, rendered card has no input control. |
| `AC-23` | REQ-W3-021 | Given Phase 0 branch at base `638b53c...`; when PR diff inspected; then exactly 6 new capsule docs changed, `package.json` version `0.9.1` unchanged, contract verifier returns `ok:true` with no errors, branch/PR Ready non-draft and unmerged. |
| `AC-24` | REQ-W3-021 | Given Phase 0 working tree; when gates run; then actual outputs recorded: UTC and Asia/Shanghai test suites pass, docs-onboarding and leaks pass, pack dry-run has 0 `specs/` entries and version `0.9.1`, restricted-vocabulary scan zero hits, scope diff exact, registry hash unchanged. |
| `AC-25` | REQ-W3-022 | Given `agent-lark-ui inbox pull` (default/--peek/--claim, --chat-id, mode-dependent --limit peek 50/1..500 vs claim 1/1..50, --json) and `inbox ack` (repeatable --message-id / --message-ids, optional --lease-id); when invoked against a temp inbox; then JSON shapes/envelope including `in_flight`/ordering/exit codes exact, peek leaves files/mtimes/directory untouched and creates nothing, claim returns whole groups sharing one lease in deterministic `(received_at,message_id)` order with all-or-nothing rollback and no subset reselection, increments attempts, rollback CAS loss leaves the member for lease-expiry recovery, `in_flight` ACK with matching unexpired lease completes via `ackClaimed`, missing/mismatch/expired lease and `received` refused with `ok:false`, repeat ack idempotent (`already_acked`), invalid args exit 2 with zero writes, zero-credential missing inbox exits 2 `INBOX_NOT_CONFIGURED`. |
| `AC-26` | REQ-W3-023 | Given MCP server; when `tools/list` and the 3 inbox tools are called; then tool count is 14 with closed schemas (ack optional `lease_id`), tool-count updates in `mcp-server` (three assertions plus other-tools), `mcp-external-template`, `mcp-wait-for-decision`, and `cli-config-precedence`, peek zero side effects with enrichment/`claimable` fields, claim whole-group shared-lease all-or-nothing, ack idempotent buckets with lease-fenced `in_flight` completion, zero-credential unconfigured returns structured `INBOX_NOT_CONFIGURED` zero writes, no secret/absolute path leaks, existing 11 tools unchanged. |
| `AC-27` | REQ-W3-024 | Given a representative seeded local queue (including `in_flight`/expired lease and pending-enrichment records); when peek+claim+ack drain runs; then elapsed is recorded and below the local test ceiling (target `<50ms` per turn), missed doorbell records remain drainable, two concurrent claims yield one full-group winner and one empty (deterministic member order, no subset reselection), claim is one shared-lease whole group with rollback on CAS loss and rollback-loss expiry recovery, `in_flight` completion requires matching lease, duplicate ack does not re-execute, pending/`received` ACK refused, and unacked pending states remain visible; tests use no sleeps. |
| `AC-28` | REQ-W3-024, REQ-W3-010 | Given Slice 2 topic batching enabled; when consumer peek/claim run on mixed-root records; then batches follow `(chat_id, root_id)` grouping topic ids/order, ack still by `message_id`, and disabled/default grouping is unchanged. |

---

## 5. Allowed Write Scope (closed lists)

Phase 0 allows exactly these six new capsule paths and no others:
- `specs/features/wave3-v092-architecture-freeze-and-reliability/00-context.md`
- `specs/features/wave3-v092-architecture-freeze-and-reliability/01-decisions.md`
- `specs/features/wave3-v092-architecture-freeze-and-reliability/02-design.md`
- `specs/features/wave3-v092-architecture-freeze-and-reliability/03-tasks.md`
- `specs/features/wave3-v092-architecture-freeze-and-reliability/04-contract.md`
- `specs/features/wave3-v092-architecture-freeze-and-reliability/05-evidence.md`

### 5.1 Slice 1 closed allowed paths (future PR; not this PR)

- `src/error-redact.mjs` (new)
- `src/inbox-consumer.mjs` (new)
- `src/cli-inbox.mjs` (new)
- `src/logger.mjs`
- `src/cli.mjs`
- `src/mcp-server.mjs`
- `src/bridge.mjs` (no gateway idempotency-key/batch-id behavior change)
- `src/bridge-cli.mjs`
- `src/adapters/webhook.mjs`
- `src/inbound-inbox.mjs` (incl. `ackClaimed`, shared-lease all-or-nothing `claimBatch`, ENOENT-tolerant reads, pure `peekUnacked`)
- `src/hitl-store.mjs`
- `src/config.mjs` (`requireCredentials` option + inbox option wiring)
- `src/cli-meta.mjs` (only if export needed; `readPackageVersion` exists)
- `src/index.mjs`
- `test/error-redact.test.mjs` (new)
- `test/inbox-consumer.test.mjs` (new)
- `test/cli-inbox.test.mjs` (new)
- `test/mcp-inbound-inbox.test.mjs` (new)
- `test/bridge-reliability.test.mjs` (new)
- `test/inbound-inbox-gc.test.mjs` (new)
- `test/bridge.test.mjs` (only if no key assertions change; prefer untouched)
- `test/bridge-inbox.test.mjs`
- `test/inbound-inbox.test.mjs`
- `test/reply-ack.test.mjs` (fenced ACK `ok:false`/`in_flight` updates + lease tests)
- `test/mcp-server.test.mjs` (tool count/name ledger 11 → 14 at three assertions + other-tools count)
- `test/mcp-external-template.test.mjs` (tool count/names 11→14)
- `test/mcp-wait-for-decision.test.mjs` (tool count/names 11→14)
- `test/cli-config-precedence.test.mjs` (tool count/names 11→14 at `:479`)
- `test/cli-unified.test.mjs` (usage/help includes `inbox`)
- `test/webhook.test.mjs`
- `test/hitl-store-v2.test.mjs`
- `test/config.test.mjs` (credential-optional `loadConfig` + `INBOX_NOT_CONFIGURED`)
- `test/bridge-local-hitl.test.mjs` (only if log fixture expectations require)
- `README.md`, `skills/agent-lark-ui/SKILL.md`, `docs/QUICKSTART.md`,
  `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, `docs/protocol.md`
  (Slice 1 docs sync: MCP count/names, CLI inbox, Doorbell+Pull/Ack, guard
  green; `SKILL.md` rewritten within existing lines and trimmed line count
  35..50 so `test/skill-drift.test.mjs:18-19` stays green; that test is not in
  scope)
- `specs/features/wave3-v092-architecture-freeze-and-reliability/05-evidence.md` (Slice 1 evidence update only)

### 5.2 Slice 2 closed allowed paths (future PR; not this PR)

- New: `src/context-hint.mjs`, `src/l4-pipeline.mjs`
- Source edits: `src/bridge.mjs`, `src/config.mjs`, `src/inbound-inbox.mjs`,
  `src/inbox-consumer.mjs` (grouping pass-through only if required),
  `src/adapters/webhook.mjs`, `src/table-card.mjs`, `src/blocks.mjs`,
  `src/im-capability.mjs` (profile fields/shared `tableCellExceedsProfile`),
  `src/ui-composer.mjs`, `src/card-budget.mjs` (shared predicate),
  `src/reply.mjs`, `src/hitl-card.mjs`, `src/image-send.mjs`,
  `src/markdown-normalize.mjs`, `src/templates/index.mjs`,
  `src/templates/contract-change.mjs`, `src/templates/execution-blocked.mjs`,
  `src/templates/info-request.mjs`, `src/templates/pr-review.mjs`,
  `src/templates/release-approval.mjs`,
  `src/templates/resource-coordination.mjs`,
  `src/templates/risk-authorization.mjs`,
  `src/templates/tech-decision.mjs`, `src/templates/external-template.mjs`,
  `src/mcp-server.mjs`, `src/channels/feishu.mjs`, `src/index.mjs`
- Docs/config example: `README.md`, `skills/agent-lark-ui/SKILL.md`,
  `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`,
  `docs/protocol.md`, `.env.example` (Slice 2 sync: MCP `feed_dedup`,
  `UX-007` defaults, `context_hint`, topic batching, subtraction; guard green;
  `SKILL.md` rewritten within existing lines and trimmed line count 35..50)
- Derived snapshot (owner-approved Feishu Gate 1 amendment
  `item58_pr38_s52_blocks_schema_amend_01`, 2026-12-21):
  `skills/agent-lark-ui/references/blocks-schema.json` — solely as the derived
  runtime snapshot kept in lockstep with `src/blocks.mjs` `BLOCKS_SCHEMA`
  changes to satisfy `test/skill-drift.test.mjs`
- Example adjustment: `examples/table-long-comparison.json` (keep 3 columns/
  3 rows and no explicit `mode`/`requested_mode:'auto'`; adjust at least one
  cell to exceed 120 visual-width units or use fenced code/`>4` lines so it
  remains the `kv_cards` demo under default profile 120/4; expectations in
  `test/table-send.test.mjs` and `test/table-card.test.mjs` stay `kv_cards`)
- New tests: `test/context-hint.test.mjs`, `test/inbound-topic-batch.test.mjs`,
  `test/l4-pipeline.test.mjs`, `test/mcp-feed-dedup.test.mjs`
- Existing test edits: `test/table-card.test.mjs`,
  `test/table-card-links.test.mjs`, `test/blocks-new-types.test.mjs`,
  `test/blocks.test.mjs`, `test/reply-card2.test.mjs`, `test/reply.test.mjs`,
  `test/reply-card-consistency.test.mjs`, `test/hitl-card.test.mjs`,
  `test/image-send.test.mjs`, `test/im-capability.test.mjs`,
  `test/ui-composer.test.mjs`, `test/ui-composer-adapter.test.mjs`,
  `test/ui-composer-cap.test.mjs`, `test/card-budget.test.mjs`,
  `test/markdown-normalize.test.mjs`, `test/mcp-server.test.mjs`,
  `test/cli-config-precedence.test.mjs` (schema property list 9→10),
  `test/mcp-external-template.test.mjs`, `test/hitl-protocol.test.mjs`,
  `test/review-round1.test.mjs`, `test/table-send.test.mjs`,
  `test/contract-change-template.test.mjs` (incl. `:294` default
  `row_height:'auto'`),
  `test/execution-blocked-template.test.mjs`,
  `test/info-request-template.test.mjs`,
  `test/release-approval-template.test.mjs`,
  `test/resource-coordination-template.test.mjs`,
  `test/risk-authorization-template.test.mjs`,
  `test/templates-pr-review.test.mjs`,
  `test/tech-decision-template.test.mjs`, template test files matching
  `test/*-template.test.mjs`, `test/external-template-compile.test.mjs`,
  `test/external-template-format.test.mjs`, `test/template-catalog.test.mjs`,
  `test/template-registry.test.mjs`, `test/template-sanitization.test.mjs`,
  `test/template-round1-review.test.mjs`,
  `test/template-round2-review.test.mjs`,
  `test/security-external-template.test.mjs`, `test/examples.test.mjs`,
  `test/bridge.test.mjs`, `test/bridge-inbox.test.mjs`,
  `test/inbound-inbox.test.mjs`, `test/inbox-consumer.test.mjs`,
  `test/webhook.test.mjs`, `test/config.test.mjs`,
  `test/bridge-local-hitl.test.mjs`, `test/channels.test.mjs`,
  `test/orca-inbound-batch.test.mjs`
- `specs/features/wave3-v092-architecture-freeze-and-reliability/05-evidence.md`
  (Slice 2 evidence update only)

### 5.3 Forbidden in all Wave 3 PRs

- Any path not enumerated in the relevant closed list above; in particular any
  code/test/doc change in the Phase 0 PR; `package.json` version change in
  Phase 0; any dependency addition; any modification to original repository
  checkout paths, running local services, host service-manager state, or the
  global registry file.
- Any gateway-layer `Idempotency-Key` rotation/attempt suffix, `batch_id`
  rotation on un-ACK retry, or blind gateway retry scheme.
- Any change to MCP tool count beyond 14, removed exports, or hidden fallback
  enabling.

---

## 6. Verification Plan and Dependency Order

Order: `V1`–`V7` Phase 0 gates before opening Ready PR; then Slice 1 gates
`V8`–`V12`; then priority hot upgrade of the online resident bridge service
after Slice 1 merges; then Slice 2 gates `V13`–`V16`. Dependency: Slice 1 must
merge before Slice 2 implementation PR is opened (or Slice 1 commits must be in
Slice 2 base).

| ID | Slice | Command / check | Pass condition |
| --- | --- | --- | --- |
| `V1` | 0 | `TZ=UTC npm test` | exit 0, all tests pass |
| `V2` | 0 | `TZ=Asia/Shanghai npm test` | exit 0, all tests pass |
| `V3` | 0 | `npm run check:docs-onboarding` | exit 0 |
| `V4` | 0 | `npm run check:leaks` | exit 0 |
| `V5` | 0 | `npm pack --dry-run --json` | version `0.9.1`, zero `specs/` paths |
| `V6` | 0 | `git diff --name-only origin/main...HEAD` | exactly 6 capsule docs; `package.json` absent/unchanged; restricted-vocabulary scan 0 hits |
| `V7` | 0 | `node /tmp/loopx-flow-v124/lib/contract-spec.js verify --contract <04-contract.md> --json` | `ok:true`, `errors:[]` |
| `V8` | 1 | `node --test test/error-redact.test.mjs test/inbox-consumer.test.mjs test/cli-inbox.test.mjs test/mcp-inbound-inbox.test.mjs test/bridge-reliability.test.mjs test/inbound-inbox-gc.test.mjs test/bridge.test.mjs test/bridge-inbox.test.mjs test/inbound-inbox.test.mjs test/reply-ack.test.mjs test/webhook.test.mjs test/hitl-store-v2.test.mjs test/mcp-server.test.mjs test/mcp-external-template.test.mjs test/mcp-wait-for-decision.test.mjs test/cli-config-precedence.test.mjs test/cli-unified.test.mjs test/config.test.mjs` | exit 0 |
| `V9` | 1 | `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` | exit 0 |
| `V10` | 1 | `npm run check:docs-onboarding && npm run check:leaks` | exit 0 |
| `V11` | 1 | Static checks: no attempt/key rotation helper or gateway `Idempotency-Key` change; no raw error serialization or semver UA literal; peek path no mkdir/write calls; credential-optional inbox resolution reaches `INBOX_NOT_CONFIGURED`; claim group shares one lease with rollback; no pending `ok:true` ACK bypass | none |
| `V12` | 1 | Repeated hitl-store barrier test (`--test-reporter` loop ≥10), GC race/ENOENT tests, concurrent whole-group Pull/Claim/Ack CAS race tests, lease completion tests | deterministic pass |
| `V13` | 2 | `node --test test/context-hint.test.mjs test/inbound-topic-batch.test.mjs test/l4-pipeline.test.mjs test/mcp-feed-dedup.test.mjs test/table-card.test.mjs test/table-send.test.mjs test/hitl-protocol.test.mjs test/review-round1.test.mjs test/blocks-new-types.test.mjs test/reply-card2.test.mjs test/hitl-card.test.mjs test/image-send.test.mjs test/im-capability.test.mjs test/card-budget.test.mjs test/mcp-server.test.mjs test/cli-config-precedence.test.mjs test/*-template.test.mjs test/templates-pr-review.test.mjs test/tech-decision-template.test.mjs test/external-template-compile.test.mjs` | exit 0 |
| `V14` | 2 | `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` | exit 0 |
| `V15` | 2 | `npm run check:docs-onboarding && npm run check:leaks` | exit 0 |
| `V16` | 2 | `npm pack --dry-run --json`; scope diff check against §5.2; restricted-vocabulary scan | version unchanged, 0 `specs/` entries for published package, diff within allowed scope, 0 hits |

---

## 7. Dependency, Order, Security, and Compatibility Guard

- **Dependency / Order:** Phase 0 capsule (this PR) → Gate 1 approval → Slice 1
  reliability + Pull/Ack PR (must merge green with full gates) → priority hot
  upgrade of the online resident bridge service (managed by the host system
  service manager; operational identifiers/commands are not recorded here to
  pass the leak gate) → Slice 2 architecture / `UX-007` / MCP PR (based on
  Slice 1 or containing it) → `v0.9.2` version bump is a later release task,
  not part of either slice. Within Slice 1: error sanitizer (S1-T1) and
  consumer foundation (S1-T2) precede CLI/MCP tasks (S1-T3/T4), which precede
  logs/sweep/UA/store tasks in task order. Within Slice 2: context hint
  (S2-T1), topic batching (S2-T2), L4 pipeline (S2-T3), then `UX-007`
  S2-T4..T7 in dependency order (table → config/image → metric_row → long
  reply), then MCP S2-T8, docs S2-T9.
- **Idempotency safety:** Gateway Webhook remains a Doorbell with existing
  `v0.9.1` `Idempotency-Key` policy unchanged; no key/`batch_id` rotation on
  un-ACK retry. Consumer Pull/Ack MUST NOT ACK before processing; whole-group
  claim uses deterministic `(received_at, message_id)` member order and shares
  one per-group lease with lease-fenced all-or-nothing rollback, no subset
  reselection or selection retry; rollback CAS loss leaves that member
  `in_flight` for lease-expiry recovery (`reclaimExpiredLease`); `in_flight`
  completion requires lease-fenced `ackClaimed` (`lease_id`); pending/`received`
  or unmatched-lease ACK is refused (`ok:false`, no state change); ACK by
  `message_id` is idempotent; lease-expiry recovery re-queues only unacked
  records; consumer claim recovers expired delivery/enrichment leases.
- **Security / leak guard:** No credentials, tokens, personal identifiers,
  absolute home paths, service-manager identifiers, or registry references in
  committed docs, code, tests, commit messages, or PR body. All error logs use
  whitelist sanitizer with configured secrets. New tests fixture-only fake
  secrets.
- **Compatibility matrix:** (a) defaults unchanged when inbox off or
  `AGENT_LARK_INBOUND_BATCH_BY_ROOT` false; (b) gateway key policy and legacy
  non-inbox key unchanged; (c) `deriveBatchId`, `deriveBatchKey`,
  `batchKeyFor`, `renderBlocksToElements`, `composeDecisionSurface*`, existing
  compile result keys preserved; (d) MCP tool count 14 (11 existing + 3 inbox
  consumer tools), `feed_dedup`-absent behavior unchanged; (e) `package.json`
  stays `0.9.1` for Wave 3 implementation until release task; (f) existing
  explicit test updates limited to the enumerated files and contract-specified
  behavior changes (sweep units, dynamic UA, inbox tool count/name ledgers and
  schema property counts, inbox ACK `ok:false`/`in_flight` lease semantics,
  config `requireCredentials:false` paths, CLI help/`--lease-id`/mode-dependent
  `--limit`, configs `width_mode`/`update_multi` across all emitters, profile
  thresholds/shared predicate, HITL processing preservation, warning whitelist,
  long-reply `deliverReply` default, additive context-hint/topic fields).
  `test/bridge.test.mjs` key expectations MUST NOT change. All docs sync updates
  (`README.md`, `skills/agent-lark-ui/SKILL.md`, `docs/QUICKSTART.md`,
  `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, `docs/protocol.md`) stay
  inside their slice allowlists and keep `check:docs-onboarding` green;
  `skills/agent-lark-ui/SKILL.md` MUST be rewritten within existing lines and
  keep a trimmed line count in `35..50` so `test/skill-drift.test.mjs:18-19`
  stays green (test file outside allowed scope). The shipped
  `examples/table-long-comparison.json` stays 3 columns/3 rows and
  `requested_mode:'auto'`, adjusted in its allowed Slice 2 scope to exceed
  profile width 120 (or fenced code/`>4` lines) so it remains `kv_cards`.
- **Restricted-vocabulary guard:** All Phase 0 and later Wave 3 docs, commit
  messages, and PR bodies MUST avoid restricted vocabulary and identifiers;
  automated scan hits MUST be zero.
