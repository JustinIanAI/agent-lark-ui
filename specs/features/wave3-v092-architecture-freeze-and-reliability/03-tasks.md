# 03 — Tasks (TDD)

Feature: `wave3-v092-architecture-freeze-and-reliability`.
Phase 0 adds **only** the six capsule documents; no implementation task below
starts until Gate 1 approval and a Slice 1 implementation branch is opened
from the approved Phase 0 commit. Each task is test-first (write/adjust the
listed tests, observe RED, implement, observe GREEN, run targeted suite).
Slice 2 branches from merged Slice 1 (or approved integration base) on the same
feature branch lineage. Requirement IDs (`REQ-W3-*`) and acceptance criteria
(`AC-*`) refer to `04-contract.md`.

**Correction applied (Round 2)**: the earlier draft gateway attempt-scoped
idempotency-key/`batch_id` rotation task is **deleted and forbidden** because an
un-ACK retry with a rotated key can double-execute the same business command.
In its place Slice 1 keeps the existing `v0.9.1` gateway Doorbell identity
policy unchanged and brings forward the consumer-side **Pull/Ack** interfaces
(CLI + MCP) on `src/inbound-inbox.mjs`. Slice 1 merges first and receives a
priority online resident-service hot upgrade before Slice 2 proceeds.

---

## Slice 1 — reliability, Doorbell + Pull/Ack closure, and concurrency

### S1-T1 — Error redaction whitelist (`REQ-W3-001`, `AC-01`, `AC-02`)

- **Covers:** AxiosError credential leak (Bug 3), structured error whitelist
  and logger integration.
- **Files:** `src/error-redact.mjs` (new), `src/logger.mjs`,
  `test/error-redact.test.mjs` (new).
- **Test-first:**
  - Whitelist output keys exactly `{name,message,status,code,feishu_code}` as
    applicable; Axios-like `{ config: { headers: { Authorization: 'Bearer
    sk-secret' } }, request, response: { headers: {...}, data: {...} },
    message: 'Bearer sk-secret failed', stack }` emits no `config`, `request`,
    `response`, `headers`, `stack`, `cause`; message has `Bearer [REDACTED]`.
  - Scrubs `app_secret`, `access_token`, `tenant_access_token`, `token`,
    configured `secrets`, URL-encoded secret variant; truncates >500 chars.
  - Primitive/null/malformed input safe; sanitize idempotent.
  - `logger.safeJson`/`createLogger` on Axios error and secrets emits sanitized
    JSON only.
- **Implement:** create `src/error-redact.mjs`; make `logger.mjs` delegate
  Error/Axios-like values; wire `sanitizeError` into bridge/webhook/bridge-cli
  log call sites in the same slice (log assertions also in S1-T5/S1-T9).
- **Verify:** `node --test test/error-redact.test.mjs test/logger*.test.mjs` and
  grep-based leak assertion in tests.

### S1-T2 — Inbox pure preview + shared consumer logic (`REQ-W3-022`,
`REQ-W3-024`, `AC-25`, `AC-27`)

- **Covers:** Pull/Ack foundation (Bug 1 corrected): local preview/claim/ack
  shared by CLI and MCP; no gateway key change.
- **Files:** `src/inbound-inbox.mjs` (`peekUnacked`, optional `ensureDir`
  construction flag, exports if needed), `src/inbox-consumer.mjs` (new),
  `src/index.mjs`, `test/inbox-consumer.test.mjs` (new),
  `test/inbound-inbox.test.mjs` (additive if needed).
- **Test-first:**
  - `peekUnacked` is strictly read-only: missing inbox dir returns empty
    preview and stays absent; existing files/mtimes unchanged; acked and
    dead_letter excluded; received/in_flight/dispatched included.
  - Deterministic grouping/order (`chat_id` asc, state rank in_flight/
    dispatched/received, `batch_id` asc), `chatId` filter, `limit` bounds
    (default 50, 1..500), `total_batches`/`truncated` accurate; records scrubbed
    and ordered by `received_at` then `message_id`.
  - `createConfiguredInbox` rejects missing `inboundInboxDir` with
    `INBOX_NOT_CONFIGURED`; wires config `maxRetries/ackTimeoutMs/coalesceMs/
    retentionMs`; `ensure:false` skips mkdir until an actual write.
  - `claimInboundQueue`: claims only dispatchable `received` groups via
    `claimBatch` CAS; sets `lease_id`/`lease_expires_at`, increments `attempts`;
    honors `limit` (default 1, 1..50), `chatId` filter, multi-chat deterministic
    order; empty inbox returns `claimed_count:0` and writes nothing; CAS
    failure propagates.
  - `ackInboundQueue`: single/multi ids, dedupe order, buckets exact; repeat
    call yields `already_acked`; `received`/`in_flight` bucketed `received` not
    acked; `dead_letter` no-op; unknown reported; partial CAS error gives
    `ok:false` + errors.
  - Drain timing: seeded ~20-message local queue; peek+claim+ack elapsed well
    below generous test bound; assert typical `< 50ms` target in test (use
    500ms CI ceiling and record actual).
- **Implement:** `peekUnacked` pure view reusing live read/grouping logic;
  `ensureDir` option on constructor; `src/inbox-consumer.mjs` functions;
  export from `src/index.mjs`.
- **Verify:** `node --test test/inbox-consumer.test.mjs
  test/inbound-inbox.test.mjs`.

### S1-T3 — Unified CLI `agent-lark-ui inbox pull|ack` (`REQ-W3-022`,
`AC-25`)

- **Covers:** CLI consumer interface (Bug 1 corrected).
- **Files:** `src/cli-inbox.mjs` (new), `src/cli.mjs`,
  `test/cli-inbox.test.mjs` (new), `test/cli-unified.test.mjs`.
- **Test-first:**
  - `agent-lark-ui help inbox` / `inbox --help` prints usage containing `pull`
    and `ack`; `TOP_USAGE` lists `inbox`; global `--env-file` forwards to inbox.
  - `pull` default mode peek (zero writes), explicit `--peek`; `--claim` mutates
    with lease; `--peek --claim` together exit 2; `--chat-id` filter;
    `--limit` parsing/bounds (peek 1..500, claim 1..50); `--json` outputs exact
    shapes (peek with batches/total_batches/truncated; claim with batches/
    claimed_count); human output deterministic; missing config exit 2
    `INBOX_NOT_CONFIGURED`; config load errors exit 2.
  - `ack`: repeatable `--message-id` plus `--message-ids a,b` merge/dedupe;
    no ids / empty / control chars / >256 / >500 ids exit 2 before writes;
    `--json` exact envelope + `mode:'ack'`; exit 0 on `ok:true`, 1 on
    `ok:false`; repeats are idempotent (`already_acked` second time); no
    secrets/absolute paths in stdout/stderr.
  - Unified CLI existing commands/flags/help tests stay green (only usage list
    gains `inbox`).
- **Implement:** `src/cli-inbox.mjs`; register command/help/env-file in
  `src/cli.mjs`.
- **Verify:** `node --test test/cli-inbox.test.mjs test/cli-unified.test.mjs`.

### S1-T4 — MCP inbox consumer tools (`REQ-W3-023`, `AC-26`)

- **Covers:** MCP `peek_inbound_inbox`, `claim_inbound_batch`,
  `ack_inbound_messages`; total tools 14.
- **Files:** `src/mcp-server.mjs`, `test/mcp-inbound-inbox.test.mjs` (new),
  `test/mcp-server.test.mjs`.
- **Test-first:**
  - `tools/list` returns 14 tools; names sorted include
    `ack_inbound_messages`, `claim_inbound_batch`, `peek_inbound_inbox`; update
    name ledger and two tool-count assertions (11→14) with no other schema
    changes.
  - Schemas closed `additionalProperties:false`: peek `chat_id` optional |
    `limit` 1..500 default 50; claim `chat_id` optional | `limit` 1..50 default
    1; ack required `message_ids` array 1..500 strings 1..256 (handler rejects
    control chars/blank).
  - Missing inbox config returns `{ok:false, code:'INBOX_NOT_CONFIGURED'}`
    with `isError:true` and zero writes for all three.
  - Peek zero dir creation/state change; filter/limit/order/truncated; in-flight
    and dispatched visible.
  - Claim leases via CAS, bumps attempts, zero writes on empty; limit claims
    multiple batches; CAS conflict surfaces structured error.
  - Ack single/multi idempotent, buckets exact, second call `already_acked`;
    payloads scrubbed/no secret/absolute path; `inboxNow` injection controls
    timestamps/lease expiry; instructions string mentions the three tools and
    Doorbell + Pull/Ack.
  - Existing 11 MCP tool tests/schemas remain unchanged.
- **Implement:** add 3 tool schemas/entries/handlers, lazy inbox config
  resolver, `inboxNow` option, instructions update.
- **Verify:** `node --test test/mcp-inbound-inbox.test.mjs
  test/mcp-server.test.mjs`.

### S1-T5 — Inbox structured logs and revision GC (`REQ-W3-002`,
`REQ-W3-003`, `AC-05`, `AC-06`)

- **Covers:** Bug 4 dispatch/dead-letter logs + inbox revision GC.
- **Files:** `src/inbound-inbox.mjs`, `src/bridge.mjs`, `src/config.mjs`
  (only if wiring option), `test/inbound-inbox-gc.test.mjs` (new),
  `test/bridge-reliability.test.mjs` (new), `test/inbound-inbox.test.mjs`.
- **Test-first:**
  - `DEFAULT_MAX_REVISIONS_PER_RECORD === 2`; `gc()` keeps newest N revisions
    for same message id, removes strictly older, returns
    `{removed, prunedRevisions}`; idempotent; whole-group retention unchanged.
  - `in_flight` record with future `lease_expires_at` defers pruning; after
    lease expiry prune proceeds if retention no longer active.
  - Corrupt newest/lower revision skips whole group; no delete.
  - Concurrent publish/claim during GC: CAS revision conflict fails closed;
    stale writer cannot overwrite higher revision.
  - Dispatch success emits `event:'inbound_dispatch', outcome:'succeeded'`
    with `chat_id,batch_id,attempt(s),message_count,message_ids,http_status`;
    `attempt` is the observed claim count (not part of any key).
  - Retryable failure emits `outcome:'failed_retry'` with sanitized error, no
    bearer/secret fields; exhausted emits `event:'inbound_dead_letter',
    reason:'dispatch_failed'`; ACK timeout emits `reason:'ack_timeout'`.
  - Existing retention/dead-letter tests unchanged.
- **Implement:** inbox option/validation; prune pass ordering/fail-closed;
  bridge structured events with `sanitizeError` and secrets list.
- **Verify:** `node --test test/inbound-inbox.test.mjs
  test/inbound-inbox-gc.test.mjs test/bridge-reliability.test.mjs`.

### S1-T6 — Sweep `start_time` seconds (`REQ-W3-005`, `AC-07`)

- **Covers:** Bug 2 milliseconds sent as Unix seconds.
- **Files:** `src/bridge.mjs`, `test/bridge-inbox.test.mjs`,
  `test/bridge-reliability.test.mjs`.
- **Test-first:**
  - `nowMs=2_000_000_000_000`, bootstrap `86_400_000` →
    `client.im.message.list` params `[0].start_time === 1_999_913_600`.
  - `nowMs=1_700_000_000_999`, bootstrap 0 → `start_time === 1_700_000_000`
    (floor); cursor persisted remains ms (`sweepCursor === 1_700_000_000_999`).
  - Update existing expectations at `test/bridge-inbox.test.mjs:137` and `:477`
    to seconds.
- **Implement:** floor conversion immediately before list call; cursor
  unchanged.
- **Verify:** `node --test test/bridge-inbox.test.mjs
  test/bridge-reliability.test.mjs`.

### S1-T7 — Dynamic webhook User-Agent (`REQ-W3-006`, `AC-08`)

- **Covers:** Bug 7 hardcoded `agent-lark-ui/0.2.0`.
- **Files:** `src/adapters/webhook.mjs`, `test/webhook.test.mjs`,
  `test/bridge-reliability.test.mjs`.
- **Test-first:**
  - Request header UA equals `` `agent-lark-ui/${readPackageVersion()}` ``
    (currently `agent-lark-ui/0.9.1`).
  - Fixture temp `package.json` version `9.8.7` with `packageRoot` yields
    `agent-lark-ui/9.8.7`.
  - Static source check: no `agent-lark-ui/<semver>` literal in
    `src/adapters/webhook.mjs`.
  - `test/webhook.test.mjs:595` key-preservation across transport retries stays
    green.
- **Implement:** import `readPackageVersion` from `../cli-meta.mjs`, compute
  per request, optional `packageRoot`.
- **Verify:** `node --test test/webhook.test.mjs`.

### S1-T8 — HitlRequestStore concurrent bind convergence (`REQ-W3-007`,
`AC-09`)

- **Covers:** Bug 6 `test/hitl-store-v2.test.mjs:1142` S1-T5.1 barrier race.
- **Files:** `src/hitl-store.mjs`, `test/hitl-store-v2.test.mjs`.
- **Test-first:**
  - Deterministic regression: unbound candidate with allocated generation G2
    is not invalidated by lower-G binder; higher bind normalizes to `pending`,
    clears `invalidated_at`/`invalidated_reason`/`superseded_by`, succeeds;
    G1 invalidated; single pending at G2.
  - Existing `S1-T5.1` tests (`:1113-1150`, `:1152-1189`, `:1191`, `:1254`)
    keep exact assertions; add repeat loop (e.g. 25x) to confirm deterministic
    convergence.
  - Terminal state guard: if candidate already `resolved`/`applied` before
    higher bind, bind aborts without resurrecting or overwriting.
  - Legacy CP3 test expectation (`req_cp3` bound G1 invalidates unbound
    `req_old3` with no allocation) remains unchanged and green.
  - Memory path behavior matches disk path.
- **Implement:** allocated-envelope guard in `#invalidateOlderGenerations`
  (`bound === null && allocatedMax >= gmax` skip); bind-read normalization for
  unbound candidate (`pending` reset + clear invalidated fields unless
  terminal non-invalidation state); same logic in memory invalidation/bind.
- **Verify:** `node --test test/hitl-store-v2.test.mjs` repeated; full suite.

### S1-T9 — Slice 1 docs, compatibility evidence, and rollout note
(`REQ-W3-001`–`007`, `REQ-W3-022`–`024`, all Slice 1 ACs)

- **Covers:** documentation sync, evidence, post-merge hot-upgrade note.
- **Files:** `docs/protocol.md` (additive Doorbell + Pull/Ack CLI/MCP commands,
  sweep seconds, structured logs, revision retention, no-key-rotation
  invariant), Phase 0 evidence file (`05-evidence.md`) Slice 1 update in the
  Slice 1 PR only.
- **Test-first:** doc assertions in
  `scripts/user-docs-onboarding-guard.mjs`/existing docs tests stay green; no
  new required env keys except existing inbox config.
- **Implement:** docs edits + evidence table actual commands + rollout note
  "Slice 1 merges → priority hot upgrade of resident online bridge service to
  stop bleeding → Slice 2"; operational service identifiers stay out of the
  repository to satisfy check:leaks.
- **Verify:** full gates from `04-contract.md` §6 (`TZ=UTC npm test`,
  `TZ=Asia/Shanghai npm test`, `npm run check:docs-onboarding`,
  `npm run check:leaks`, `npm pack --dry-run --json`, scope diff check,
  restricted vocabulary scan).

---

## Slice 2 — architecture freeze, `UX-007`, MCP alignment

### S2-T1 — Context hint extraction + additive payload (`REQ-W3-008`,
`REQ-W3-009`, `AC-10`)

- **Covers:** inbound contract freeze `context_hint`.
- **Files:** `src/context-hint.mjs` (new), `src/adapters/webhook.mjs`,
  `src/bridge.mjs`, `src/inbound-inbox.mjs`, `src/index.mjs`,
  `test/context-hint.test.mjs` (new), related payload tests.
- **Test-first:**
  - `has_explicit_mention` true for non-empty `mentions` array, false for `[]`;
    true for `@_all` in content, false otherwise.
  - `thread_root_id`: trimmed `root_id`; empty string when absent/blank/
    non-string/control-char; never falls back to `parent_id`.
  - `related_request_id`: lookup receives `[thread_root_id, trimmed parent_id]`
    candidates; matches `record.message_id`; prefers root match over parent;
    lexicographically smallest `request_id` among ties; `null` when no
    candidates/match/store/list error/malformed.
  - Output exact 3 keys and deterministic/no throw.
  - `buildIncomingMessagePayload` without `contextHint` has no `context_hint`
    key (byte-compatible); with hint normalizes exact 3 fields.
  - Inbox record persists `context_hint`; `buildBatchPayload` sets top-level
    `context_hint` from first ordered record or deterministic derivation from
    stored message fields; legacy bridge payload receives derived hint.
- **Implement:** module + adapter optional arg + bridge derivation/persistence
  + batch top-level.
- **Verify:** `node --test test/context-hint.test.mjs test/webhook.test.mjs
  test/bridge.test.mjs test/inbound-inbox.test.mjs`.

### S2-T2 — Optional topic batching (`REQ-W3-010`, `AC-11`)

- **Covers:** `AGENT_LARK_INBOUND_BATCH_BY_ROOT` opt-in batching by thread root;
  consumer peek/claim use same grouping.
- **Files:** `src/config.mjs`, `src/inbound-inbox.mjs`, `src/bridge.mjs`,
  `src/inbox-consumer.mjs` (only grouping pass-through if needed),
  `test/inbound-topic-batch.test.mjs` (new), `test/config.test.mjs`,
  `test/orca-inbound-batch.test.mjs`, `.env.example`.
- **Test-first:**
  - Default/unset/false: batch id/order/key/peek grouping identical to current
    `deriveBatchId`; existing inbox/batch tests pass unchanged.
  - Enabled: root messages partitioned by `(chat_id, trimmed root_id)`; no
    cross-chat/cross-topic mixing; rootless fallback never mixes with topic
    group; topic ids via `deriveTopicBatchId(chatId, rootId, sortedIds)`.
  - Existing non-null batch group claimed first; non-empty roots sorted
    ascending, empty-root group last; consumer peek/claim reflect same partitions
    while ACK remains by `message_id`.
  - `dispatchChat` drains multiple groups on success; stops after a failure and
    leaves remaining groups unclaimed for next tick; bounded loop; gateway key
    remains `inbound:<batchId>` (no attempt suffix).
  - `requeueUnacked` re-partitions per (chat, trimmed root) and rewrites
    `batch_id` per topic/fallback; watermark/ACK/retention unchanged.
  - Config parse values: `'1'/'true'/'yes'/'on'` true when inbox enabled;
    `'0'/'false'` false; invalid fallback false; `describeConfig` exposes
    `inbound_batch_by_root`; absent when inbox disabled.
- **Implement:** config field + inbox option + partition/claim/requeue +
  bridge loop + `.env.example`/docs.
- **Verify:** `node --test test/inbound-topic-batch.test.mjs
  test/config.test.mjs test/bridge-inbox.test.mjs test/inbound-inbox.test.mjs
  test/inbox-consumer.test.mjs test/orca-inbound-batch.test.mjs`.

### S2-T3 — L4 unified pipeline (`REQ-W3-011`, `REQ-W3-012`, `AC-12`, `AC-13`)

- **Covers:** Block B L4 architecture freeze: every built-in, external, and
  raw card path validates/composes/guards/budgets with profile limits.
- **Files:** `src/l4-pipeline.mjs` (new), `src/ui-composer.mjs`,
  `src/blocks.mjs` (only exports if required), `src/im-capability.mjs`
  (typing/constants only), `src/templates/index.mjs`, all eight template
  modules (`contract-change`, `execution-blocked`, `info-request`, `pr-review`,
  `release-approval`, `resource-coordination`, `risk-authorization`,
  `tech-decision`), `src/templates/external-template.mjs`, `src/index.mjs`,
  `test/l4-pipeline.test.mjs` (new), existing template/pr-review/external/
  composer/budget tests.
- **Test-first:**
  - All eight built-ins compile through pipeline: warnings from guarded render/
    fold/budget propagated in compile result (sanitized); success keys unchanged.
  - Restricted custom profile (`allowed_block_types`, `max_block_markdown`,
    `card_byte_limit`, `element_limit`) enforced identically on built-in,
    external, and raw surfaces; no hardcoded profile limits leak.
  - Async adapter path on pr-review: valid adapter output used; invalid/error/
    timeout falls back to deterministic core with `COMPOSER_ADAPTER_FALLBACK`;
    generic `composeBlockSurface` tests mirror existing race/validation cases.
  - Render/validation/compose/budget stage error returns valid Card 2.0
    fallback element with `L4_PIPELINE_FALLBACK` stage warning, never throws.
  - `renderRawL4Surface` raw path uses same pipeline and warning envelope.
  - `test/card-budget.test.mjs`, `test/ui-composer*.test.mjs`,
    `test/mcp-external-template.test.mjs`, template tests updated only for
    contract-specified warning/config expectations.
- **Implement:** generic `composeBlockSurface*`, `renderL4Blocks`,
  `runL4Pipeline`, `renderRawL4Surface`; migrate templates/external to it while
  preserving headers/configs/existing result keys.
- **Verify:** `node --test test/l4-pipeline.test.mjs test/templates-pr-review.test.mjs
  test/*-template.test.mjs test/card-budget.test.mjs
  test/ui-composer*.test.mjs test/external-template-*.test.mjs`.

### S2-T4 — `UX-007` table adaptive widths/rows/thresholds (`REQ-W3-013`,
`AC-14`)

- **Covers:** UX-007 item 1.
- **Files:** `src/table-card.mjs`, `src/blocks.mjs`, `src/im-capability.mjs`
  (compat profile fields), `test/table-card.test.mjs`,
  `test/table-card-links.test.mjs`, `test/blocks.test.mjs`,
  `test/blocks-new-types.test.mjs`.
- **Test-first:**
  - `row_height` enum low/medium/high/auto, default auto;
    `row_max_height` default `120px` only for auto; valid `1px..999px` pattern;
    invalid non-auto combo error `INVALID_ROW_MAX_HEIGHT`; schema updates.
  - Weighted column widths: auto columns distribute remaining 100% minus
    explicit percentages in proportion to max visual width, integer percents
    sum to budget, each >=1%, largest-remainder deterministic tie-break; explicit
    widths preserved; all-explicit untouched; no auto unchanged.
  - `resolveNormalizedMode`: >5 cols fallback; cell visual width 120 ok / 121
    kv; fenced code block kv; 4 lines ok / 5 lines kv; plain newline alone stays
    native; `native_table_max_columns` etc honored from profile.
  - Native element includes computed `${pct}%` widths, `row_height`, and
    `row_max_height` only for auto; explicit low/medium/high omits max height.
  - `renderTableCard` config `{width_mode:'fill', update_multi:true}`.
- **Implement:** constants/validation/allocation/render updates.
- **Verify:** `node --test test/table-card.test.mjs
  test/table-card-links.test.mjs test/blocks.test.mjs
  test/blocks-new-types.test.mjs`.

### S2-T5 — `UX-007` card configs and image scale type (`REQ-W3-014`,
`REQ-W3-016`, `AC-15`, `AC-17`)

- **Covers:** UX-007 items 2 and 5.
- **Files:** `src/reply.mjs`, `src/hitl-card.mjs`, `src/image-send.mjs`,
  `src/table-card.mjs` (config already S2-T4), `src/blocks.mjs` (image
  elements use default), `test/reply-card2.test.mjs`,
  `test/hitl-card.test.mjs`, `test/image-send.test.mjs`.
- **Test-first:**
  - All four card config sites emit `{width_mode:'fill', update_multi:true}`;
    no `wide_screen_mode` in emitted card configs for these surfaces.
  - `buildImageElement` defaults `scale_type:'fit_horizontal'` and keeps
    `mode:'fit_horizontal'`; custom valid scale_type accepted; invalid rejected;
    image block elements from `hitl-card`, `image-send`, table wide image
    include `scale_type`.
- **Implement:** config replacements; buildImageElement scale_type.
- **Verify:** `node --test test/reply-card2.test.mjs test/hitl-card.test.mjs
  test/image-send.test.mjs test/blocks-new-types.test.mjs`.

### S2-T6 — `UX-007` metric_row weighted columns (`REQ-W3-015`, `AC-16`)

- **Covers:** UX-007 item 3.
- **Files:** `src/blocks.mjs`, `test/blocks-new-types.test.mjs`,
  `test/blocks.test.mjs`.
- **Test-first:**
  - 2 items → `column_set.flex_mode='bisect'`; 3 or 4 → `'trisect'`;
    `horizontal_align:'left'`, `horizontal_spacing:'8px'`; each child column
    `{tag:'column', width:'weighted', weight:1, vertical_align:'center'}` with
    label+value markdown and tone/delta preserved.
  - Long value fallback remains per-item markdown lines; 1 or 5 items still
    validation errors.
- **Implement:** update renderBlock metric_row branch; validation unchanged.
- **Verify:** `node --test test/blocks-new-types.test.mjs test/blocks.test.mjs`.

### S2-T7 — `UX-007` long reply folding and byte-budget chunks (`REQ-W3-017`,
`AC-18`, `AC-19`)

- **Covers:** UX-007 item 4.
- **Files:** `src/reply.mjs`, `src/markdown-normalize.mjs`,
  `test/reply-card2.test.mjs`, `test/markdown-normalize.test.mjs`,
  `test/reply.test.mjs`, `test/reply-card-consistency.test.mjs`.
- **Test-first:**
  - Text format still splits at 8,000 chars (`MAX_MESSAGE_CHARS`).
  - Card format: 9,000 ASCII characters produce a single chunk/card (no
    default 8,000-char split); explicit `maxChars` still caps.
  - Code block >2,048 UTF-8 bytes (or appendix heading section >2,048 bytes)
    becomes collapsed panel with generated placeholder and warning
    `{code:'LONG_REPLY_BLOCK_FOLDED', bytes, chars, kind:'code'|'appendix'}`;
    small blocks untouched.
  - Every produced chunk card JSON `Buffer.byteLength <= 28672`; large sections
    split at segment/line/Unicode-safe boundary; placeholder lines never split;
    title suffix `(i/N)` and warnings preserved; empty input behavior
    unchanged.
  - Pathological card over budget degrades deterministically with
    `CARD_PAYLOAD_OVER_BUDGET` warning and never throws.
  - Existing fold-placeholder panel tests adjusted for `width_mode` config only.
- **Implement:** pre-fold pass + byte-budget chunking + warnings wiring.
- **Verify:** `node --test test/reply-card2.test.mjs test/reply.test.mjs
  test/reply-card-consistency.test.mjs test/markdown-normalize.test.mjs`.

### S2-T8 — MCP `feed_dedup` and subtraction parity (`REQ-W3-018`,
`REQ-W3-019`, `REQ-W3-020`, `AC-20`, `AC-21`, `AC-22`)

- **Covers:** MCP alignment opt-in feed dedup + default `allow_input:false` /
  recommended option highlight parity; no new MCP tools (stays 14).
- **Files:** `src/mcp-server.mjs`, `src/channels/feishu.mjs`,
  `test/mcp-feed-dedup.test.mjs` (new), `test/mcp-server.test.mjs`,
  `test/channels.test.mjs`, `test/mcp-external-template.test.mjs`.
- **Test-first:**
  - `SEND_DECISION_CARD_SCHEMA.properties` sorted list adds only `feed_dedup`
    (exact list per `02-design.md` §6.1); tool count remains 14.
  - Absent `feed_dedup`: output and zero-write behavior unchanged; env-based
    feed config not auto-enabled by MCP.
  - Invalid values (wrong type/ranges/unknown key/missing file_path/control
    chars/`burst_window_ms < cooldown_ms`/with `dry_run:true`) reject
    `INVALID_TOOL_ARGUMENTS` before compile/channel/fs writes.
  - Opt-in suppress and coalesce: handler returns `ok:true, dry_run:false,
    template, request_id, card_schema:'2.0', warnings:[{code:
    'FEED_SUPPRESSED'|'FEED_COALESCED', reason, suppressed_count,
    next_allowed_at}]`, no `message_id`, no HITL store persistence; priority
    approval bypasses suppression; repeated call in cooldown returns same
    suppression.
  - Normal send shape unchanged, feed fields forwarded via channel allowlist.
  - Subtraction parity: eight built-ins minimal-input + external + raw approval
    normalize `allow_input:false`; execution-blocked/tech-decision default
    first option highlight primary; explicit styles preserved; rendered card
    has no input element.
- **Implement:** schema/validation/context/key/response handling; channel
  allowlist/forward; handler ordering checks.
- **Verify:** `node --test test/mcp-feed-dedup.test.mjs
  test/mcp-server.test.mjs test/channels.test.mjs
  test/mcp-external-template.test.mjs`.

### S2-T9 — Slice 2 docs, compatibility sweep, and gate evidence
(`REQ-W3-008`–`020`, all Slice 2 ACs)

- **Covers:** protocol docs, config docs, `.env.example`, evidence.
- **Files:** `docs/protocol.md`, `.env.example`, Phase 0 evidence file
  (`05-evidence.md`) Slice 2 update in Slice 2 PR only.
- **Test-first:** docs guard/leaks checks stay green after additive changes.
- **Implement:** document `context_hint`, topic batching env (and consumer
  peek/claim grouping), L4 warnings/fallback, `UX-007` fields and defaults, MCP
  `feed_dedup`, subtraction defaults; record actual gate outputs.
- **Verify:** full verification plan `04-contract.md` §6 (`V1`–`V16`).

---

## Traceability matrix (requirements ↔ tasks ↔ acceptance criteria)

| Req | Decision | Slice | Tasks | ACs |
| --- | --- | --- | --- | --- |
| `REQ-W3-001` error whitelist/redaction | ADR-W3-002 | 1 | S1-T1 | `AC-01`, `AC-02` |
| `REQ-W3-002` inbox structured logs | ADR-W3-005 | 1 | S1-T5 | `AC-05` |
| `REQ-W3-003` revision GC bounds | ADR-W3-005 | 1 | S1-T5 | `AC-06` |
| `REQ-W3-004` gateway Doorbell policy unchanged (no key rotation) | ADR-W3-003 | 1 | S1-T2, S1-T5, S1-T9 | `AC-03`, `AC-04` |
| `REQ-W3-005` sweep seconds | ADR-W3-004 | 1 | S1-T6 | `AC-07` |
| `REQ-W3-006` dynamic UA | ADR-W3-006 | 1 | S1-T7 | `AC-08` |
| `REQ-W3-007` store race convergence | ADR-W3-007 | 1 | S1-T8 | `AC-09` |
| `REQ-W3-008` context hint derivation | ADR-W3-012 | 2 | S2-T1 | `AC-10` |
| `REQ-W3-009` context hint payload/persistence | ADR-W3-012 | 2 | S2-T1 | `AC-10` |
| `REQ-W3-010` topic batching opt-in | ADR-W3-013 | 2 | S2-T2 | `AC-11` |
| `REQ-W3-011` L4 unified pipeline coverage | ADR-W3-014 | 2 | S2-T3 | `AC-12` |
| `REQ-W3-012` L4 warnings/fallback/profile limits | ADR-W3-014 | 2 | S2-T3 | `AC-13` |
| `REQ-W3-013` table UX-007 | ADR-W3-008 | 2 | S2-T4 | `AC-14` |
| `REQ-W3-014` card config width_mode | ADR-W3-009 | 2 | S2-T5 | `AC-15` |
| `REQ-W3-015` metric_row weighted | ADR-W3-010 | 2 | S2-T6 | `AC-16` |
| `REQ-W3-016` image scale_type | ADR-W3-009 | 2 | S2-T5 | `AC-17` |
| `REQ-W3-017` long reply fold/byte chunks | ADR-W3-011 | 2 | S2-T7 | `AC-18`, `AC-19` |
| `REQ-W3-018` MCP feed_dedup opt-in | ADR-W3-015 | 2 | S2-T8 | `AC-20` |
| `REQ-W3-019` MCP response/zero-write semantics | ADR-W3-015 | 2 | S2-T8 | `AC-21` |
| `REQ-W3-020` subtraction defaults parity | ADR-W3-015 | 2 | S2-T8 | `AC-22` |
| `REQ-W3-021` Phase 0 capsule + gates + scope | ADR-W3-001 / 016 | 0 | Phase 0 (this PR) | `AC-23`, `AC-24` |
| `REQ-W3-022` CLI `inbox pull|ack` | ADR-W3-017 | 1 | S1-T2, S1-T3 | `AC-25` |
| `REQ-W3-023` MCP inbox consumer tools (14 total) | ADR-W3-018 | 1 | S1-T4 | `AC-26` |
| `REQ-W3-024` Doorbell + Pull/Ack drain closure & compatibility | ADR-W3-003 / 019 | 1 | S1-T2, S1-T5, S2-T2 | `AC-27`, `AC-28` |
