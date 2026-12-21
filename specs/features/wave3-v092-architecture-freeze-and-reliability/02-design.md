# 02 — Technical Design

Feature: `wave3-v092-architecture-freeze-and-reliability` (Wave 3: Slice 1
reliability hotfix, Slice 2 architecture freeze + `UX-007` + MCP alignment).
Specification only; implementation begins after Gate 1 approval. All schemas,
formats, orderings, constants, and algorithms in this document are normative.
`04-contract.md` wins if the two ever disagree.

---

## 1. Artifact map and dependency order

### 1.1 Slice 1 artifacts (closed list; see `04-contract.md` §5.2)

New modules/tests:
| Path | Kind | Depends on |
| --- | --- | --- |
| `src/error-redact.mjs` | new whitelist error sanitizer + credential scrub | Node built-ins only |
| `src/inbox-consumer.mjs` | new shared consumer Pull/Ack logic for CLI + MCP (pure peek preview, all-or-nothing CAS claim with shared lease, lease-fenced ACK/expiry recovery, configured inbox factory) | `src/inbound-inbox.mjs`, `src/adapters/webhook.mjs` (`scrubConfiguredSecrets`) |
| `src/cli-inbox.mjs` | new `agent-lark-ui inbox pull|ack` implementation | `src/inbox-consumer.mjs`, `src/config.mjs`, `src/cli-meta.mjs` |
| `test/error-redact.test.mjs` | new sanitizer unit/leak tests | `src/error-redact.mjs`, `src/logger.mjs` |
| `test/bridge-reliability.test.mjs` | new structured log + sweep + dynamic UA integration tests | `src/bridge.mjs`, `src/inbound-inbox.mjs`, `src/adapters/webhook.mjs` |
| `test/inbound-inbox-gc.test.mjs` | new revision GC / concurrency tests | `src/inbound-inbox.mjs` |
| `test/inbox-consumer.test.mjs` | new shared peek/claim/ack + zero-side-effect + topic grouping-ready tests | `src/inbox-consumer.mjs`, `src/inbound-inbox.mjs` |
| `test/cli-inbox.test.mjs` | new unified CLI `inbox pull|ack` tests | `src/cli.mjs`, `src/cli-inbox.mjs` |
| `test/mcp-inbound-inbox.test.mjs` | new MCP inbox tools schema/peek/claim/ack/zero-write tests | `src/mcp-server.mjs`, `src/inbox-consumer.mjs` |

Edited modules/tests/docs:
| Path | Change |
| --- | --- |
| `src/error-redact.mjs` | `sanitizeError`, `sanitizeLogFields`, constant whitelist |
| `src/logger.mjs` | `safeJson` delegates Error/Axios-like values to whitelist sanitizer; uses configured `secrets` |
| `src/bridge.mjs` | gateway Doorbell/idempotency policy **unchanged** (no key rotation); sweep `Math.floor(ms/1000)`; `sanitizeError` at all error log call sites; structured dispatch/dead-letter logs; passes `maxRevisionsPerRecord` to inbox |
| `src/bridge-cli.mjs` | `sanitizeError` at startup/tick/error logs |
| `src/adapters/webhook.mjs` | `User-Agent` from `readPackageVersion()`; any error logging sanitized via shared helper |
| `src/inbound-inbox.mjs` | `DEFAULT_MAX_REVISIONS_PER_RECORD = 2`; `maxRevisionsPerRecord`; full-group pre-validated GC so lower corrupt revisions are detected and skipped, concurrent-prune `ENOENT`-tolerant `readHighest`/transitions, active-lease defer, `{ removed, prunedRevisions }`; shared per-group `claimBatch` lease with deterministic `(received_at, message_id)` order, no subset reselection, lease-fenced all-or-nothing rollback, and rollback-loss expiry recovery; `ackClaimed` lease-fenced `in_flight → acked`; pure `peekUnacked` view with enrichment/`claimable` fields |
| `src/cli.mjs` | register `inbox` command in `TOP_USAGE`, `ENV_FILE_COMMANDS`, `HELP_TARGETS`, `dispatchCommand`; help text |
| `src/mcp-server.mjs` | register 3 inbox consumer tools (`peek_inbound_inbox`, `claim_inbound_batch`, `ack_inbound_messages` incl. optional `lease_id`), handlers, instructions; total 14 tools; no other MCP changes |
| `src/hitl-store.mjs` | bind normalization (including processing preservation/crash-window liveness documentation) + invalidation guard for unbound allocated candidates (disk + memory) |
| `src/config.mjs` | `loadConfig` optional `requireCredentials` (default true; false leaves credentials empty while parsing env-file/inbound settings); inbox option wiring for credential-free CLI/MCP resolution; default `maxRevisionsPerRecord = 2` stays in inbox module |
| `src/cli-meta.mjs` | reuse existing `readPackageVersion`; no version literal |
| `src/index.mjs` | additive exports for new helpers (error redaction, consumer, `peekUnacked`) |
| `test/cli-unified.test.mjs` | usage/help expectations include new `inbox` command; existing commands/flags unchanged |
| `test/bridge.test.mjs` | **unchanged expectations** for gateway `inbound:<batchId>` keys (no key rotation) |
| `test/bridge-inbox.test.mjs` | update sweep `start_time` assertions to seconds; add floor boundary test |
| `test/inbound-inbox.test.mjs` | existing GC/retention tests stay green; add bounds if colocated (new GC file also allowed) |
| `test/webhook.test.mjs` | assert dynamic `User-Agent` equals `agent-lark-ui/${readPackageVersion()}`; transport retry key test unchanged |
| `test/hitl-store-v2.test.mjs` | keep `S1-T5.1` assertions unchanged; add deterministic race regression tests |
| `test/mcp-server.test.mjs` | update tool count/name list 11 → 14 (three count assertions `:493`, `:573`, `:1552`; other-tools count `:1111` 10→13) and expected names; add no-change assertions for existing 11 tools/schemas |
| `test/mcp-external-template.test.mjs`, `test/mcp-wait-for-decision.test.mjs` | update 11→14 tool-count/exact name-list assertions (`617,620-635`; `546,548-560`) |
| `test/cli-config-precedence.test.mjs` | update `MCP_TOOLS.length` 11→14 at `:479` (Slice 2 also updates schema properties 9→10 at `:1719-1729`) |
| `test/config.test.mjs`, `test/bridge-local-hitl.test.mjs`, `test/reply-ack.test.mjs` | `config` credential-optional/`INBOX_NOT_CONFIGURED` tests; optional log fixture updates; `test/reply-ack.test.mjs` + `test/inbound-inbox.test.mjs` update old received/in_flight `ok:true` expectations to ok:false/in_flight bucket and add lease-fenced ACK tests |
| `docs/protocol.md`, `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, `skills/agent-lark-ui/SKILL.md` | Slice 1 docs sync: MCP tool count 11→14/names/inbox tools, CLI `inbox pull|ack` help/subcommand, Doorbell + Pull/Ack closure, sweep seconds, structured logs/revision GC; no gateway key rotation. `SKILL.md` is rewritten within existing lines and keeps trimmed line count 35..50 (`test/skill-drift.test.mjs:18-19`, not in scope) |
| `specs/features/wave3-v092-architecture-freeze-and-reliability/05-evidence.md` | evidence-only update for Slice 1 PR |

### 1.2 Slice 2 artifacts (closed list; see `04-contract.md` §5.3)

New modules/tests:
| Path | Kind | Depends on |
| --- | --- | --- |
| `src/context-hint.mjs` | deterministic `deriveContextHint` | `src/messages.mjs` (`hasBotMention`) |
| `src/l4-pipeline.mjs` | unified L4 validation/compose/render/budget/fallback pipeline | `src/blocks.mjs`, `src/ui-composer.mjs`, `src/im-capability.mjs`, `src/card-budget.mjs` |
| `test/context-hint.test.mjs` | context hint extraction + payload compatibility | `src/context-hint.mjs`, `src/adapters/webhook.mjs` |
| `test/inbound-topic-batch.test.mjs` | topic batching isolation/fallback/dispatch/requeue | `src/inbound-inbox.mjs`, `src/bridge.mjs`, `src/config.mjs` |
| `test/l4-pipeline.test.mjs` | all-template/external/raw pipeline, warnings, fallback, profile limits | `src/l4-pipeline.mjs`, templates, `src/ui-composer.mjs` |
| `test/mcp-feed-dedup.test.mjs` | MCP opt-in feed-dedup + subtraction parity | `src/mcp-server.mjs`, `src/channels/feishu.mjs`, `src/feed-dedup.mjs` |

Edited modules/tests/docs:
| Path | Change |
| --- | --- |
| `src/context-hint.mjs` | new pure module per §4.1 |
| `src/l4-pipeline.mjs` | new unified pipeline per §5 |
| `src/bridge.mjs` | derive/persist/pass `context_hint`; `inboundBatchByRoot` → inbox option; topic groups drained on dispatch; no default behavior change |
| `src/config.mjs` | `AGENT_LARK_INBOUND_BATCH_BY_ROOT` boolean default false; `inboundBatchByRoot`; `describeConfig.inbound_batch_by_root` |
| `src/inbound-inbox.mjs` | `batchByRoot` option; `deriveTopicBatchId`/`topicBatchIdFor`; topic partition in `claimBatch`; per-topic `requeueUnacked`; default unchanged |
| `src/adapters/webhook.mjs` | `buildIncomingMessagePayload` optional `contextHint` additive field; legacy payload unchanged without it |
| `src/table-card.mjs` | `row_height` adds `auto` (default), `row_max_height` default `120px`, weighted column width allocation, tightened `kv_cards` thresholds, `width_mode: 'fill'` in `renderTableCard` |
| `src/blocks.mjs` | tableSpec JSON schema `row_height` auto, `row_max_height`; `metric_row` `weighted`/`weight:1` + `bisect`/`trisect`; table block passes profile/warnings |
| `src/im-capability.mjs` | add `native_table_max_cell_lines` profile field/default 4 (range 1..1000), change `native_table_max_cell_visual_width` default 32→120, export shared `tableCellExceedsProfile`; pipeline/table/card-budget read limits from profile only |
| `src/ui-composer.mjs` | generic block-surface compose (`composeBlockSurfaceSync`/`composeBlockSurface`) reusing adapter validation/race/fallback; existing pr-review API unchanged |
| `src/card-budget.mjs` | `degradeOversizedTables` uses the shared profile predicate (`native_table_max_cell_visual_width`/`native_table_max_cell_lines`) so its threshold matches table-card; degradation/warnings contract preserved |
| `src/reply.mjs` | `width_mode: 'fill'`; long-reply folding call; byte-budget card chunking (default no 8,000 split; explicit `maxChars` still honored); both `buildReplyPayloads` and `deliverReply` default `maxChars` to `undefined` (text resolves 8000 internally) |
| `src/hitl-card.mjs` | `baseCard` `width_mode: 'fill'`; `buildImageElement` default `scale_type: 'fit_horizontal'` (keeps `mode`) |
| `src/image-send.mjs` | `buildImageCard` `config: { width_mode: 'fill', update_multi: true }`; inherits `scale_type` |
| `src/markdown-normalize.mjs` | export long-reply pre-fold pass (`LONG_REPLY_BLOCK_FOLDED`), preserve existing normalization/folding/warnings |
| `src/templates/index.mjs` | preserve/forward `warnings` and pipeline warnings through finalization/sanitization |
| `src/templates/contract-change.mjs` | `buildCard` config `width_mode:'fill'` + uses L4 pipeline; attach warnings when present |
| `src/templates/execution-blocked.mjs` | same |
| `src/templates/info-request.mjs` | same |
| `src/templates/pr-review.mjs` | config `width_mode:'fill'`; `buildReviewCard`/compose path uses L4 pipeline; existing warnings/async adapter behavior preserved |
| `src/templates/release-approval.mjs` | config `width_mode:'fill'`; same pipeline/warnings |
| `src/templates/resource-coordination.mjs` | same pipeline/warnings |
| `src/templates/risk-authorization.mjs` | same pipeline/warnings |
| `src/templates/tech-decision.mjs` | same pipeline/warnings |
| `src/templates/external-template.mjs` | both card configs `width_mode:'fill'`; render/budget via L4 pipeline while preserving normalization/folded warnings and existing compile shape |
| `src/mcp-server.mjs` | `feed_dedup` schema/validation/wiring/response plus tool schema property-list test updates; pass feed context through channel; subtraction parity preserved |
| `src/channels/feishu.mjs` | allow and forward optional feed-dedup fields to `sendDecisionRequest` |
| `src/index.mjs` | additive exports for context hint, topic batch id, L4 pipeline, raw surface helper |
| `.env.example` | additive documented `AGENT_LARK_INBOUND_BATCH_BY_ROOT` comment (no required-key changes) |
| `docs/protocol.md`, `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, `skills/agent-lark-ui/SKILL.md` | Slice 2 docs sync: MCP `feed_dedup`/tool count 14, context_hint, topic batching, L4 warnings/fallback, `UX-007` card fields/defaults, subtraction defaults; docs guard stays green. `SKILL.md` is rewritten within existing lines and keeps trimmed line count 35..50 (`test/skill-drift.test.mjs:18-19`, not in scope) |
| `specs/features/wave3-v092-architecture-freeze-and-reliability/05-evidence.md` | evidence-only update for Slice 2 PR |

Existing tests updated in Slice 2 (no behavior may change silently): see §8.2.

Implementation order:
- **Slice 1**: `src/error-redact.mjs` + logger integration/tests → `inbound-inbox`
  `peekUnacked` + `src/inbox-consumer.mjs` + tests → unified CLI `inbox pull|ack`
  + tests → MCP three inbox tools + count updates/tests → `User-Agent` dynamic +
  test → sweep seconds + tests → inbox structured logs + GC + tests →
  hitl-store race fix + regression tests → docs/protocol sync → full gates. (No
  gateway dispatch-key change; `test/bridge.test.mjs` key assertions stay.)
- **Slice 2**: `context-hint` module + payload additive wiring + tests → topic batching config/inbox/bridge + tests → L4 pipeline + generic composer + warnings across all templates/external/raw + tests → `UX-007` table/config/metric_row/reply/image in dependency order (table-card → blocks/metric_row → reply/markdown-normalize → hitl-card/image-send) + tests → MCP `feed_dedup` + channel pass-through + subtraction parity tests → docs/protocol + `.env.example` sync → full gates.

---

## 2. Slice 1 — reliability and concurrency design

### 2.1 Error redaction (`src/error-redact.mjs`)

Exports:
- `ERROR_WHITELIST_FIELDS = Object.freeze(['name', 'message', 'status', 'code', 'feishu_code'])`
- `sanitizeError(error, { secrets = [], maxMessageLength = 500 } = {})`
- `sanitizeLogFields(fields, { secrets = [] } = {})` (maps each own property of a plain
  fields object; values that are `Error`/Axios-like objects go through
  `sanitizeError`; primitives pass through; other objects become a safe
  placeholder or sanitized scalar map, never raw `JSON.stringify` of config).

`sanitizeError` algorithm:
1. If `error` is null/undefined return `{ name: 'Error', message: '' }`.
2. If primitive (`string`, `number`, `boolean`), return `{ name: 'Error', message: scrub(text) }`.
3. Read only:
   - `name`: `error.name` if safe string (control chars stripped, max 64), else `'Error'`.
   - `message`: `error.message` if string else `String(error)`; truncate to
     500 characters (UTF-16-safe slice); scrub secrets and credential patterns.
   - `status`: `error.status` if finite integer, else `error.statusCode` if finite integer;
     omit if absent. Never read `error.response?.config`/headers.
   - `code`: safe scalar string/number max 64 from `error.code` or
     `error.response?.data?.code` only if finite integer or `/^[A-Za-z0-9_.-]{1,64}$/`.
   - `feishu_code`: integer from `error.feishu_code` or
     `error.response?.data?.code` or `error.response?.data?.error?.code` when finite integer.
4. Scrub function: replace every configured `secret` string (and URI-encoded
   variant) with `[REDACTED]`; then replace regex matches for:
   - `/(authorization\s*[:=]\s*)(?:[A-Za-z][A-Za-z0-9_-]*\s+)?[^\s,;}"']+/gi` → `$1[REDACTED]`
     (consumes optional scheme + full credential, so `Basic`/`Digest`/short
     `Bearer` values cannot survive as a leftover scheme or token)
   - `/Bearer\s+[^\s,;}"']+/gi` → `Bearer [REDACTED]` (standalone Bearer of
     any token length, including short tokens)
   - `/((?:app_secret|access_token|tenant_access_token|user_access_token|refresh_token|token|secret)\s*[:=]\s*)["']?[^\s,;}"']+["']?/gi` → `$1[REDACTED]`
5. Return a plain object containing only whitelisted defined fields. Never
   include `config`, `request`, `response`, `headers`, `stack`, `cause`, or
   extra enumerable keys.

Integration:
- `src/logger.mjs`: `createLogger` passes its `secrets` list into `safeJson`;
  `safeJson` detects `Error` instances and objects with `isAxiosError === true`
  or an own `config`+`headers` shape and emits `sanitizeError(value, { secrets })`.
- `src/bridge.mjs`: every logger call with `error`, `reason`, or catch value uses
  `sanitizeError`; `dispatchChat`, `runInboundSweep`, sweep handler catch,
  startup sweep, WS `onError`, tick catch, enrichment/merge/ack warnings,
  forward failure.
- `src/bridge-cli.mjs`: startup load failure, sweep timer error, tick error,
  fatal error logs use `sanitizeError`.
- `src/adapters/webhook.mjs`: any logged HTTP/fetch error uses existing
  scrubbers plus `sanitizeError`; webhook URL display remains redacted as today.

### 2.2 Gateway Webhook Doorbell + Consumer Pull/Ack closure (`src/inbound-inbox.mjs`, `src/inbox-consumer.mjs`, `src/cli.mjs`, `src/cli-inbox.mjs`, `src/mcp-server.mjs`)

**Forbidden**: rotating or suffixing the gateway `Idempotency-Key`, or rotating
`batch_id`, on un-ACK retry; no helper such as an attempt-scoped key may be
added. `src/bridge.mjs` keeps the `v0.9.1` policy exactly:
`idempotencyKey: batchId ? \`inbound:${batchId}\` : undefined`, computed from
the claimed batch; transport retries inside one `forwardWebhook` call reuse
the same key; `requeueUnacked`/partial-ACK derivation and
`test/bridge.test.mjs:1421-1472` remain unchanged. The Webhook is an
asynchronous doorbell; durability comes from inbox persistence plus the
consumer-side Pull/Ack drain below.

#### 2.2.1 Inbox pure preview (`peekUnacked`)

- Export/return `peekUnacked({ chatId, limit } = {})` from the inbox instance
  (consumed by `inbox-consumer.mjs`). Pure read-only: only directory listing
  and file reads; never creates directories, chmods, writes/publishes, leases,
  or prunes. If the inbox directory is absent, returns an empty preview.
- Pending states = `received`, `in_flight`, `dispatched`; excludes `acked` and
  `dead_letter`. Validate `limit`: default 50, integer `1..500` (throw
  `RangeError` otherwise). `chatId` optional; when provided filter
  `entry.chat_id === chatId`.
- Each preview record is the scrubbed live record plus additive fields
  `enrichment` (stored status or default), `enrichment_attempts`,
  `enrichment_error`, `enrichment_lease_expires_at`, and `claimable` where
  `claimable === true` iff `state === 'received'` and enrichment is dispatchable
  (`done` or `failed`; same `isDispatchable` rule as `claimBatch`). `in_flight`
  records report stored `lease_id`/`lease_expires_at`.
- Grouping preview (pure; no filesystem writes):
  - Fresh `received` dispatchable records form groups using the same grouping
    rule as `claimBatch`: non-null `batch_id` key per `(chat_id, batch_id)`;
    fresh `received` records for a chat group by existing `claimBatch` logic
    (Slice 1: all fresh dispatchable of the chat one group with
    `deriveBatchId`; Slice 2 `batchByRoot: true`: non-empty roots partition via
    `deriveTopicBatchId`, empty root via `deriveBatchId`, same ordering).
  - Fresh non-dispatchable `received` records pending enrichment are preview-only
    groups keyed by `(chat_id, enrichment)` (e.g. `pending`/`claimed`), ordered
    after claimable received groups by that deterministic key; they carry
    `claimable: false`, `batch_id: null`, and are never mixed into claimable
    fresh groups (so they are never claimed until enrichment reaches
    `done`/`failed`).
  - `in_flight`/`dispatched` records always have a `batch_id` (claim sets it);
    group under it and report the predominant record state
    (`in_flight` > `dispatched` > `received` rank for ordering).
- Batch ordering: `chat_id` ascending, then state rank (`in_flight`=0,
  `dispatched`=1, `received`=2), then `batch_id` ascending, with pending-
  enrichment preview groups last; `batch_id: null` preview groups use their
  deterministic `(chat_id, enrichment)` key order. Truncate to `limit` batches;
  `total_batches` counts all candidate groups before truncation;
  `truncated = total_batches > batches.length`.
- Each batch object:
  `{ chat_id, batch_id, state, claimable, message_ids, message_count, records }`
  where `claimable` is true only when every member is fresh dispatchable
  `received` (false for pending-enrichment, `in_flight`, `dispatched`);
  `message_ids` is ordered identically to `claimBatch` claimed order
  (`received_at` ascending, then `message_id` lexicographic); the record shape
  above includes `message_id, chat_id, chat_type, sender_open_id, message_type,
  state, batch_id, attempts, text, root_id, parent_id, raw_content, mentions,
  received_at, dispatched_at, lease_id, lease_expires_at, max_retries,
  state_version` plus the enrichment/`claimable` fields (fields present on the
  record; no unscrubbed data, no new filesystem reads beyond existing read
  path).
- Return `{ batches, total_batches, truncated }`; deterministic (no clock use,
  no writes).

#### 2.2.2 Shared consumer module (`src/inbox-consumer.mjs`)

Exports:
- `INBOX_CONSUMER_JSON_LIMIT_DEFAULT = 50`, `INBOX_CONSUMER_PEER_LIMIT_MAX = 500`,
  `INBOX_CONSUMER_CLAIM_LIMIT_MAX = 50`.
- `createConfiguredInbox(config, { now, scrubber, ensure = true } = {})`:
  - If `!config || typeof config.inboundInboxDir !== 'string' || config.inboundInboxDir.trim() === ''`
    throw an Error with `code = 'INBOX_NOT_CONFIGURED'` and message
    `INBOX_NOT_CONFIGURED: AGENT_LARK_INBOUND_INBOX_DIR is not set.`
  - Builds `createInboundInbox({ dir: config.inboundInboxDir, now, scrubber,
    maxRetries: config.inboundMaxRetries ?? 5,
    ackTimeoutMs: config.inboundAckTimeoutMs ?? 60_000,
    coalesceMs: config.inboundCoalesceMs ?? 1_500,
    retentionMs: config.inboundRetentionMs ?? 86_400_000,
    maxRevisionsPerRecord: config.inboundMaxRevisions ?? 2,
    batchByRoot: config.inboundBatchByRoot === true (Slice 2),
    ensureDir: ensure })`.
  - Caller supplies `scrubber(text)` implemented via
    `scrubConfiguredSecrets(text, [config.webhookUrl, config.appSecret, config.appId])`.
    `ensure = false` for peek paths (inbox constructor skips initial
    mkdir/chmod; write methods still ensure when actually mutating).
- `peekInboundQueue({ inbox, chatId, limit } = {})`:
  - Validate limit default 50 integer 1..500; chatId optional non-empty safe
    string <=128 no control chars.
  - `return { ok: true, mode: 'peek', ...inbox.peekUnacked({ chatId, limit }) }`.
- `claimInboundQueue({ inbox, chatId, limit = 1, at } = {})`:
  - Validate limit default 1 integer 1..50; `at` optional epoch ms default
    `Date.now()` (caller injects clock in tests).
  - First call `inbox.reclaimExpiredLease({ at })` and
    `inbox.reclaimExpiredEnrichment({ at })` (consumer-side expiry recovery so
    crashed consumers do not strand records); recovery failures propagate as
    sanitized errors.
  - Determine chat order: if `chatId` provided only `[chatId]`; else
    `inbox.listChatIds().sort()`.
  - Loop up to `limit` successful groups: for each chat in order repeatedly call
    `inbox.claimBatch(chatId, { at })`; if empty move to next chat; if non-empty
    record batch `{ chat_id, batch_id, lease_id, lease_expires_at, records:
    claimed }` where all members share the per-group `lease_id`/expiry and
    `batch_id` (all-or-nothing; no partial group is ever returned); continue
    until `limit` reached or all chats exhausted (guard iterations <=
    `limit * chats.length + 1`).
  - Claim only dispatchable `received` records (`claimBatch` semantics); does
    not claim `dispatched` waiting ACK. `claimBatch` performs its own
    all-or-nothing rollback: it orders group members deterministically by
    `(received_at, message_id)` and publishes exists-only CAS in that order.
    If publishing any member CAS loses, it stops forward publishing, rolls back
    already-published members in reverse order with a lease-fenced CAS
    (`state === 'in_flight' && lease_id === leaseId` → `received`, restoring
    prior `batch_id`/`attempts`, clearing lease fields), never reselects a
    subset or retries selection, and returns `[]` rather than partial records.
    If a rollback CAS itself loses, that member is left unchanged in
    `in_flight` under the shared lease for `reclaimExpiredLease` recovery at
    expiry (no overwrite retry). Unexpected IO errors propagate as sanitized
    errors.
  - Return `{ ok: true, mode: 'claim', batches, claimed_count:
    batches.length }` (exact keys fixed).
- `ackInboundQueue({ inbox, messageIds, leaseId, at } = {})`:
  - Validate `messageIds` array non-empty length 1..500, each string 1..256,
    no control chars, deduplicated preserving first occurrence; optional
    `leaseId` string 1..128 no control chars; optional `at` epoch ms default
    `Date.now()`.
  - Call `ackInboundMessages({ inbox, messageIds, now: at ?? Date.now(), leaseId })`
    and return the envelope plus `mode: 'ack'` (CLI adds `mode`, MCP returns
    envelope + `configured: true`; frozen shapes per §2.2.3/2.2.4).
  - `ackInboundMessages({ inbox, messageIds, now, leaseId } = {})` envelope:
    `{ ok, acked, already_acked, received, in_flight, dead_letter, unknown,
    errors }`; `ok = errors.length === 0`.
    - `acked` → `already_acked`; `dead_letter` → `dead_letter` no-op;
      `dispatched` → existing `ack` (`dispatched → acked`).
    - `received` → bucket `received` + error
      `{ message_id, code: 'INBOX_INVALID_TRANSITION' }`, `ok:false`.
    - `in_flight`: missing/blank `leaseId` → bucket `in_flight` + error
      `INBOX_LEASE_REQUIRED`, `ok:false`; matching unexpired lease →
      `inbox.ackClaimed({ messageId, leaseId, at: now })` → `acked`;
      mismatch/expired → bucket `in_flight` + error
      `INBOX_LEASE_MISMATCH`/`INBOX_LEASE_EXPIRED`, `ok:false`; CAS error →
      error `INBOX_CAS_CONFLICT`, `ok:false`.
    - Absent ids in `unknown`; `errors` entries include `message_id` and
      `code`.
  - New inbox helper `ackClaimed(messageId, { leaseId, at } = {})` in
    `src/inbound-inbox.mjs`: lease-fenced CAS `in_flight → acked`, requires
    matching `leaseId`, unexpired lease, clears lease fields, sets `acked_at`;
    typed errors `INBOX_RECORD_NOT_FOUND`, `INBOX_INVALID_TRANSITION`,
    `INBOX_LEASE_REQUIRED`, `INBOX_LEASE_MISMATCH`,
    `INBOX_LEASE_EXPIRED`, `INBOX_CAS_CONFLICT`. Existing `markDispatched`
    (`in_flight → dispatched`) and `ack` (`dispatched → acked`) stay unchanged.
  - Idempotent: a second call with the same ids returns them under
    `already_acked`; `received` and non-acknowledgeable `in_flight` are NOT
    acked and force `ok:false` with `errors`; `dead_letter` in `dead_letter`;
    absent ids in `unknown`.
- All exported results pass through scrubbers; no clock/filesystem reads inside
  `peekInboundQueue`; typical local peek/claim/ack completes `< 50ms` for
  per-turn queues (no network, no artificial waits).

#### 2.2.3 Unified CLI `agent-lark-ui inbox pull|ack` (`src/cli-inbox.mjs`, `src/cli.mjs`)

- `src/cli.mjs`: add `inbox` to `TOP_USAGE` command list (`inbox    Pull or
  ACK durable inbound inbox batches`), `ENV_FILE_COMMANDS` (so global
  `--env-file` forwards), `HELP_TARGETS`, and `dispatchCommand` case to
  `runInboxCli(args, io)`. `bin/agent-lark-ui.mjs` unchanged thin delegate.
- `runInboxCli(argv = [], io = {})` accepts injectable `io` (`stdout`, `stderr`,
  `env`, `cwd`, `envFile`, `packageRoot`, `now`, `loadConfig`,
  `createInbox`, `scrubber`, `readFileSync`, `existsSync`, `stdin` not needed).
- Usage:
  ```
  Usage: agent-lark-ui inbox <pull|ack> [options]
  Pull subcommand:
    agent-lark-ui inbox pull [--chat-id <id>] [--peek | --claim]
                             [--limit <n>] [--json] [--env-file <path>]
  Ack subcommand:
    agent-lark-ui inbox ack --message-id <id> [--message-id <id>...]
                            [--message-ids <id,id,...>]
                            [--lease-id <lease_id>]
                            [--json] [--env-file <path>]
  ```
  `--help/-h` and `help inbox` print usage exit 0; missing/unknown subcommand or
  bad flags exit 2 with `agent-lark-ui inbox: ...` on stderr; no stdout.
- `pull` parsing:
  - `--peek` and `--claim` mutually exclusive; if neither, mode `peek`
    (read-only default). Both given → exit 2.
  - `--chat-id <id>` / `--chat-id=<id>`: safe string 1..128 no control chars;
    missing/empty/duplicate → exit 2.
  - `--limit <n>` mode-dependent integer range parsed at parse time: `--peek`
    default 50, range 1..500; `--claim` default 1, range 1..50 (values outside
    that mode's range are rejected with exit 2; no silent clamping). Missing/
    non-integer/duplicate → exit 2.
  - `--json` boolean; `--env-file` handled by unified CLI forwarding (module
    also accepts explicit `--env-file` when invoked directly).
  - Loads config with `loadConfig({ env, envFile, cwd, packageRoot,
    requireWebhook: false, requireCredentials: false })`; missing credentials
    are allowed so inbox paths return `INBOX_NOT_CONFIGURED` when the inbox
    directory is unset; other config errors exit 2 with message on stderr.
  - Peek: constructs inbox with `ensure:false`, calls
    `peekInboundQueue`; JSON output is exactly
    `{ ok:true, mode:'peek', batches, total_batches, truncated }` (one line +
    newline); human output deterministic lines: first
    `peek: <total_batches> batch(es), showing <batches.length>, truncated=<bool>`
    then one line per batch `- <chat_id> <batch_id> <state> (<message_count>):
    <message_ids joined by comma>`; exit 0.
  - Claim: constructs inbox with `ensure:false` (claim writes only when group
    exists; a claim on empty inbox performs no mkdir), calls
    `claimInboundQueue`; JSON output
    `{ ok:true, mode:'claim', batches, claimed_count }` where each batch has
    shared `lease_id`/`lease_expires_at` and whole-group `records`; human output
    `claimed: <claimed_count> batch(es)` plus per batch lines with lease id and
    lease expiry and message ids; exit 0. Unexpected CAS/IO error prints
    sanitized message to stderr, exit 1.
- `ack` parsing:
  - Accept repeated `--message-id <id>` and repeated/optional comma-separated
    `--message-ids <id,id>` (both forms accepted; merge + dedupe in order).
    Missing value/empty/control chars/over 256/invalid comma producing empty
    element/no ids → exit 2 before config load/writes. Limit total ids 500.
  - Optional `--lease-id <lease_id>` single value string 1..128 no control
    chars (missing value/empty/duplicate/control chars → exit 2); applies to
    all ids in one invocation (consumers issue separate calls for ids claimed
    under distinct leases).
  - `--json` boolean; load config with `requireCredentials:false`; construct
    inbox (`ensure:false`; ack only writes existing records), call
    `ackInboundQueue({ inbox, messageIds, leaseId, at: nowMs() })`.
  - JSON output exact envelope keys: `ok, mode:'ack', acked, already_acked,
    received, in_flight, dead_letter, unknown, errors`; human output
    deterministic summary lines (`ack: ok=<bool> acked=<n> already_acked=<n>
    received=<n> in_flight=<n> dead_letter=<n> unknown=<n> errors=<n>` plus
    per-bucket ids). Exit 0 when `ok === true`, exit 1 otherwise.
- Output never contains config secrets/paths; all values scrubbed.

#### 2.2.4 MCP inbox consumer tools (`src/mcp-server.mjs`)

- Add exactly 3 tools to `MCP_TOOLS`/`toolHandlers`; total = **14**. No
  existing tool removed/renamed; `MCP_SERVER_VERSION` stays `0.9.1` in Wave 3.
- Schemas (closed `additionalProperties:false`):
  1. `peek_inbound_inbox`:
     `properties: { chat_id: { type:'string', minLength:1, maxLength:128,
     pattern:'^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' }, limit: { type:'integer',
     minimum:1, maximum:500, default:50 } }`; no required.
     Handler: load configured/current config lazily (configuredConfig or
     `loadConfig({ env, envFile, requireWebhook:false,
     requireCredentials:false })`), reject missing `inboundInboxDir` with
     `{ ok:false, code:'INBOX_NOT_CONFIGURED', tool:'peek_inbound_inbox',
     message }`; construct inbox with `ensure:false`, return
     `{ ok:true, configured:true, mode:'peek', batches, total_batches,
     truncated }`. Pure read: no dir creation/state change.
  2. `claim_inbound_batch`:
     `properties: { chat_id: <same>, limit: { type:'integer', minimum:1,
     maximum:50, default:1 } }`; no required.
     Handler: same config resolution (`requireCredentials:false`, missing
     credentials allowed); construct inbox with `ensure:false` (claim writes
     only if records exist); call
     `claimInboundQueue({ inbox, chatId, limit, at: inboxNow() })`; return
     `{ ok:true, configured:true, mode:'claim', batches, claimed_count }`.
     On `InboundInboxError` return
     `{ ok:false, code:error.code, tool:'claim_inbound_batch', message:
     scrubText(error.message) }` (MCP wrapper marks isError).
  3. `ack_inbound_messages`:
     `required:['message_ids']`, `properties: { message_ids: { type:'array',
     minItems:1, maxItems:500, items: { type:'string', minLength:1,
     maxLength:256 } }, lease_id: { type:'string', minLength:1,
     maxLength:128 } }`; handler additionally rejects control chars/empty ids
     and blank/control/over-128 `lease_id`, dedupes ids in order, calls
     `ackInboundQueue({ inbox, messageIds, leaseId, at: inboxNow() })`; returns
     `{ ...envelope, mode:'ack', configured:true }`; envelope `ok:false`
     naturally maps to `isError:true` via dispatcher. Second identical call
     returns ids under `already_acked`, `ok:true`; missing `leaseId` or
     mismatch/expiry on `in_flight` ids yields `in_flight` bucket plus `errors`
     and `ok:false` (`INBOX_LEASE_REQUIRED`/`INBOX_LEASE_MISMATCH`/
     `INBOX_LEASE_EXPIRED`).
- Config/clock injection: add server options `inboxNow` (function returning
  epoch ms; default `() => Date.now()`) and reuse configured `config` / `env` /
  `envFile`; all three inbox handlers resolve via
  `loadConfig({ ..., requireWebhook:false, requireCredentials:false })` so
  zero-credential local inbox use reaches `INBOX_NOT_CONFIGURED` instead of
  `CONFIG_ERROR`; optional `inboxFactory` not required (tests use real temp
  `AGENT_LARK_INBOUND_INBOX_DIR`). Scrubber:
  `(text) => scrubText(text, activeSecrets())` (or configured secrets list);
  tool payloads run through existing `sanitizeToolPayload`. Absolute inbox
  directory is never included in results.
- Update MCP instructions string to add: "Use peek_inbound_inbox /
  claim_inbound_batch / ack_inbound_messages for local durable inbox drain
  (Doorbell + Pull/Ack); Webhook is a doorbell only and gateway idempotency
  keys do not rotate." No existing instruction phrase removed.
- Required test updates: `test/mcp-server.test.mjs` expected tool names list
  adds `'ack_inbound_messages'`, `'claim_inbound_batch'`,
  `'peek_inbound_inbox'` (sorted: first three); tool-count assertions
  `11` → `14` at THREE locations (`:493`, `:573`, `:1552`) and other-tools
  count at `:1111` 10→13. `test/mcp-external-template.test.mjs` (`:617`,
  `:620-635`), `test/mcp-wait-for-decision.test.mjs` (`:546`, `:548-560`), and
  `test/cli-config-precedence.test.mjs` (`:479`) update their 11→14 tool
  count/name-list assertions. All existing 11 tools and
  `SEND_DECISION_CARD_SCHEMA` assertions otherwise unchanged in Slice 1.
- Tests (`test/mcp-inbound-inbox.test.mjs` + `test/inbox-consumer.test.mjs` +
  `test/cli-inbox.test.mjs` + `test/cli-unified.test.mjs`):
  - Peek zero-side-effect: missing dir stays nonexistent, existing dir files
    and mtimes unchanged; `in_flight`/`dispatched` previewed; `acked`/`dead_letter`
    excluded; enrichment/`claimable` fields and pending-enrichment preview-only
    groups (`claimable:false`, `batch_id:null`) never mixed with claimable
    groups; filter/limit/truncation/sort deterministic.
  - Claim increments attempts, sets shared `lease_id`/`lease_expires_at` on
    every member of a whole group, only `received` dispatchable; two consumers
    concurrent claim → one wins the full group, other gets empty (both follow
    the same deterministic order and contend on the same first member; loser
    returns `[]` without reselecting a subset; all-or-nothing rollback restores
    prior `batch_id`/`attempts`/lease, never partial under same `batch_id`);
    a simulated rollback CAS loss leaves that member unchanged `in_flight`
    under the shared lease, returns `[]`, never overwrite-retries, and expiry
    recovery via `reclaimExpiredLease` makes the whole group claimable again;
    release/requeue/lease expiry then claim works; `claimInboundQueue` reclaims
    expired delivery/enrichment leases first.
  - Ack single and batch; repeat idempotent (`already_acked`); `dispatched`
    ACK unchanged; `in_flight` requires matching unexpired `leaseId` via
    `ackClaimed` (missing/mismatch/expired refused with `in_flight` bucket,
    `ok:false`, errors, no state change); `received` bucket refused with
    `ok:false` and `INBOX_INVALID_TRANSITION`; `dead_letter` no-op; unknown
    reported; partial CAS error (`ok:false`); no secret/path in outputs.
  - CLI parsing/help/exit codes/JSON/human shapes including mode-dependent
    `--limit` (peek 50/1..500, claim 1/1..50) and `--lease-id`; unified CLI
    recognizes `inbox`/`help inbox` and routes `--env-file`.
  - MCP schema closed, tool count 14, unconfigured `INBOX_NOT_CONFIGURED`
    zero writes (including zero credentials configured), records scrubbed via
    `sanitizeToolPayload`, no absolute path.
  - Drain timing check: queue of e.g. 20 messages peek+claim+ack in local temp
    dir completes well under 50ms budget in measured test (assert e.g.
    `elapsed < 500ms` generous CI bound while logging actual elapsed; contract
    target `<50ms` on typical local disk, no waits/sleeps).
  - Existing `test/reply-ack.test.mjs` and `test/inbound-inbox.test.mjs`
    assertions expecting `received`/`in_flight` ACK `ok:true` update to
    `ok:false`/`in_flight` bucket; add lease completion tests.

### 2.3 Sweep timestamp conversion (`runInboundSweep`)

- Keep `nowValue = nowMs()`, `cursor = inbox.sweepCursor(chatId)`,
  `startTime = cursor > 0 ? cursor : bootstrapMs > 0 ? nowValue - bootstrapMs : nowValue`
  in milliseconds.
- Immediately before `client.im.message.list`:
  ```js
  const startTimeSeconds = Math.max(0, Math.floor(startTime / 1000));
  ```
  Pass `start_time: startTimeSeconds` in `params`.
- Cursor updates continue storing `created` epoch milliseconds
  (`inbox.sweepCursor(chatId, { at: cursorMs, chatType })`), unchanged.
- Tests:
  - Bootstrap: `nowMs = 2_000_000_000_000`, bootstrap `86_400_000` →
    `params[0].start_time === 1_999_913_600`.
  - Zero bootstrap: `params[0].start_time === Math.floor(nowMs / 1000)`.
  - Fractional ms: `nowMs = 1_700_000_000_999`, bootstrap 0 → `1_700_000_000`
    (floor, not round) and `inbox.sweepCursor('oc_1') === 1_700_000_000_999`.

### 2.4 Inbox structured logs and revision GC

#### Structured logs

In `src/bridge.mjs` `dispatchChat`:
- On entry after claim compute `attempt = Math.max(...claimed.map((record) => Number(record.attempts) || 0), 1)`
  as an observability counter only (never part of any gateway key; gateway
  `Idempotency-Key` remains `inbound:<batchId>` unchanged).
- On successful HTTP 2xx + `markDispatched`:
  ```js
  logger.info('Inbound dispatch attempted', {
    event: 'inbound_dispatch',
    outcome: 'succeeded',
    chat_id: chatId,
    batch_id: batchId ?? null,
    attempt,
    message_count: ids.length,
    message_ids: ids,
    http_status: status,
  });
  ```
- On failure after releasing retryable claims and/or marking dead letters:
  - Retryable records present:
    ```js
    logger.warn('Inbound dispatch attempted', {
      event: 'inbound_dispatch',
      outcome: 'failed_retry',
      chat_id: chatId,
      batch_id: batchId ?? null,
      attempt,
      message_count: ids.length,
      message_ids: ids,
      http_status: Number.isInteger(status) ? status : null,
      error: sanitizeError(error, { secrets: bridgeSecrets }),
    });
    ```
  - Exhausted records present:
    ```js
    logger.error('Inbound message batch dead-lettered', {
      event: 'inbound_dead_letter',
      reason: 'dispatch_failed',
      chat_id: chatId,
      batch_id: batchId ?? null,
      attempt,
      message_count: exhaustedIds.length,
      message_ids: exhaustedIds,
      max_retries: config.inboundMaxRetries ?? null,
      error: sanitizeError(error, { secrets: bridgeSecrets }),
    });
    ```
- ACK-timeout dead letters in `tick`: when `exhausted` items are marked
  `dead_letter`, emit `event: 'inbound_dead_letter'`, `reason: 'ack_timeout'`,
  `chat_id`, `batch_id`, `attempt` (max attempts), `message_count`,
  `message_ids`, `max_retries`, `error: null`.
- Never log payload text/raw content or any secret.

#### Revision GC (`gc({ at })`)

Constants/options:
- `DEFAULT_MAX_REVISIONS_PER_RECORD = 2` exported from
  `src/inbound-inbox.mjs`.
- `createInboundInbox({ ..., maxRevisionsPerRecord = DEFAULT_MAX_REVISIONS_PER_RECORD })`;
  validate integer `>= 1` and `<= 100` (otherwise TypeError).
- Bridge passes `config.inboundMaxRevisions ?? DEFAULT_MAX_REVISIONS_PER_RECORD`
  if a config knob is added; default behavior is 2 even without config.

Algorithm at end of `gc` (after temp cleanup and whole-group retention):
1. Build groups from `readdirSync(inboxDir)` entries matching `RECORD_RE` (or
   name prefix `i-`): map group hash (`match[1]`) → sorted descending revision
   numbers `[rN, ..., r1]` and file names.
2. Pre-validate EVERY revision file in the group before pruning (do not rely
   only on the newest): parse JSON, verify `INBOX_INBOX_VERSION`, a legal state,
   matching `message_id`/filename/group hash, and consistent revision fields.
   If ANY member is corrupt or inconsistent (excluding a concurrent `ENOENT`
   which is ignored/treated as vanished and skipped), skip the whole group
   (corrupt evidence preserved, zero deletions).
3. Determine the latest validated entry (highest revision). If
   `entry.state === 'in_flight'` and `Number.isFinite(entry.lease_expires_at)`
   and `entry.lease_expires_at > at/nowMs`, defer (skip) the group.
4. `keepCount = maxRevisionsPerRecord` (default 2, integer 1..100); never delete
   the highest revision or the newest `keepCount` revisions — deletion
   candidates are strictly `< highestRev - keepCount + 1`.
5. For each candidate oldest-first, verify filename still matches `RECORD_RE`
   and revision `< highestRev - keepCount + 1`; `unlinkSync` best-effort,
   ignoring concurrent `ENOENT`; increment `prunedRevisions` and `removed` on
   success. Never touch watermark files or `.tmp-*` here (temp cleanup already
   ran).
6. Return `{ removed, prunedRevisions }` (`removed` total remains backward
   compatible; `prunedRevisions` new additive field).

Read-path resilience tied to GC:
- `readHighest` and state transitions tolerate `ENOENT` on a vanished lower
  revision by skipping it and continuing the scan; they never fall back past a
  corrupt highest revision to a stale lower revision. Lower-revision corruption
  or concurrent pruning must not turn `ack`, `markDispatched`, `ackClaimed`,
  `releaseClaim`, or `claimBatch` into `INBOX_CORRUPT`; only a corrupt highest
  revision or no valid candidate yields corrupt/not-found.

Concurrency properties to test (`test/inbound-inbox-gc.test.mjs` and
`test/inbound-inbox.test.mjs`):
- Pruning leaves `recordFor`, `claimBatch`, transitions working; next publish
  uses highest revision + 1 and CAS fails closed if a concurrent writer already
  published that revision.
- A stale writer reading revision `N` cannot overwrite after GC/prune; CAS
  `rN+1` conflict preserved.
- Active `in_flight` lease defers pruning until lease expires.
- Corrupt/inconsistent revision anywhere in the group skips the whole group (no
  files deleted); lower-corrupt group does not break ack/markDispatched/
  ackClaimed/releaseClaim/claimBatch.
- Concurrent `ENOENT` during GC or transitions is ignored; a new higher
  revision published concurrently is preserved and never deleted.
- `gc` twice is idempotent; `removed`/`prunedRevisions` stable.
- Existing retention tests (`test/inbound-inbox.test.mjs:524-546`) remain green;
  `removed >= 1`, dead letter retained.

### 2.5 Webhook User-Agent

- `src/adapters/webhook.mjs` imports `readPackageVersion` from
  `../cli-meta.mjs`.
- In `forwardWebhook` options accept `packageRoot` (optional).
- Header:
  ```js
  'user-agent': `agent-lark-ui/${readPackageVersion({ packageRoot })}`,
  ```
- Compute per request; no module-level cached literal.
- Tests:
  - Existing call in `test/webhook.test.mjs:162` expects
    `` `agent-lark-ui/${readPackageVersion()}` ``.
  - New test with temp package root (`package.json` version `9.8.7`) asserts
    `agent-lark-ui/9.8.7`.
  - Source assertion: `src/adapters/webhook.mjs` contains no
    `/agent-lark-ui\/\d+\.\d+\.\d+/` literal.

### 2.6 `HitlRequestStore` concurrent same-subject convergence

Files: `src/hitl-store.mjs` (`#invalidateOlderGenerations`, `#memoryInvalidateOlder`,
`#registerAndSupersedeDisk`, and memory bind path as applicable).

Normative invariants:
1. A record with an allocated subject-generation envelope whose generation is
   `>= gmax` is never invalidated by a process with lower `gmax` while unbound.
2. A binding revision for an unbound candidate (`subject_generation` null):
   - If reread status is `pending` or `invalidated`, normalize to
     `status: 'pending'`, `processing: null`, and remove `invalidated_at`,
     `invalidated_reason`, `superseded_by` (plus publish `subject_generation`
     and revision metadata).
   - If reread status is `processing`, preserve `status: 'processing'` and the
     `processing` payload unchanged while publishing the bind revision setting
     only `subject_generation`/metadata; do NOT clear processing or convert to
     pending; then recompute Gmax as usual.
   - Any other terminal non-invalidation state aborts without overwriting.
   - Invariant scope: crash-free completion only. Explicit liveness assumption:
     a crash after `gNNNNN` allocation and before the bind publish can leave an
     orphan unbound higher pending record; Rule A preserves it, so multiple
     pending records may coexist during that crash window (safety over
     liveness); liveness resumes on retry/completion/terminal transition or
     operational cleanup; terminal records are never overwritten.
3. After bind, the existing `#computeBoundGmax` check self-invalidates only if
   `Gmax > chosenGeneration`; if equal, the record is the sole pending winner.
4. `#invalidateOlderGenerations` continues to invalidate strictly lower bound
   generations and legacy unbound records with no allocated envelope at or above
   `gmax` (preserves CP3 behavior where `req_old3` unbound null is invalidated
   by bound `req_cp3` generation 1).

Helper inside `#invalidateOlderGenerations`:
- Build map `allocatedByRequest` from subject generation envelopes for `subject`
  (`s-<sha256(subject)>.gNNNNNN.json`): `request_id -> max generation`.
- For each candidate record:
  - Compute `bound = Number.isInteger(record.subject_generation) ? record.subject_generation : null`.
  - If `bound === null && (allocatedByRequest.get(id) ?? 0) >= gmax` → `continue`.
  - Otherwise existing bound comparison: `boundOrZero = bound ?? 0`; skip if
    `boundOrZero >= gmax`; publish invalidated next revision.
- Bind loop normalization:
  - When re-reading after conflict and `st.record.subject_generation` is not an
    integer:
    - If `st.record.status` is `pending` or `invalidated` (not unbound-terminal),
      set `bindRecord = { ...st.record, status: 'pending', processing: null }`
      and delete invalidation fields on the next publish.
    - If `st.record.status === 'processing'`, preserve `status: 'processing'`
      and the `processing` payload unchanged; publish only the bind revision
      (`subject_generation` + metadata), then recompute Gmax.
    - If `st.record.status` is any other terminal non-invalidation state
      (`resolved`, `applied`, `failed`, `cancelled`, `expired`, `compacted`),
      stop and return the existing state without binding.
  - Apply same normalization to memory path.

Deterministic regression tests in `test/hitl-store-v2.test.mjs` (plus repeat
runs):
- Premature lower-generation invalidation reproduction: create subject with a
  bound G1 record and an unbound candidate; simulate a publish of candidate
  rev2 invalidated before its bind (or use barrier orchestrated call); invoke
  registerAndSupersede for candidate at G2; assert candidate `pending`,
  generation 2, G1 invalidated, `pending.length === 1`.
- Processing preservation: unbound candidate with `status:'processing'` and a
  processing payload retains both unchanged across bind; Gmax recomputed.
- Crash-window simulation: allocated-but-unbound higher pending record from a
  crashed allocator is preserved by Rule A (multiple pending possible during
  crash window), then retry/completion converges; terminal records untouched.
- Existing barrier tests `S1-T5.1` lines 1113-1150, 1152-1189, 1191, 1254 keep
  exact assertions (no skip, no weakened equality); run repeats to verify
  deterministic convergence.
- Terminal-state safety: candidate record resolved before bind is not
  resurrected; invalidated legacy unbound with no allocation remains
  invalidated per CP3.

---

## 3. Slice 2 — `UX-007` Card 2.0 adaptive design

### 3.1 Table (`src/table-card.mjs`, `src/blocks.mjs` tableSpec)

Constants:
- `TABLE_ROW_HEIGHTS = Object.freeze(['low', 'medium', 'high', 'auto'])`
- `DEFAULT_ROW_HEIGHT = 'auto'`
- `DEFAULT_ROW_MAX_HEIGHT = '120px'`
- `ROW_MAX_HEIGHT_RE = /^[1-9]\d{0,2}px$/` (1..999px)
- `TABLE_KV_MAX_CELL_VISUAL_WIDTH`/`TABLE_KV_MAX_LINES` are not independent
  hard-coded thresholds; table auto mode uses the shared profile predicate
  below (profile defaults provide 120/4).

Fields:
- `TABLE_FIELDS` adds `'row_max_height'` (after `row_height`); `COLUMN_FIELDS`
  unchanged (`width` explicit string remains accepted).
- Normalization:
  - `row_height`: if omitted → `'auto'`; if provided must be in
    `TABLE_ROW_HEIGHTS` else `INVALID_ROW_HEIGHT` with hint listing new enum.
  - `row_max_height`: if provided must be string matching `ROW_MAX_HEIGHT_RE`
    else `INVALID_ROW_MAX_HEIGHT`; if provided while effective `row_height !== 'auto'`
    → `INVALID_ROW_MAX_HEIGHT` ("only valid with row_height auto"). If
    `row_height === 'auto'` and omitted → `'120px'`. For non-auto effective
    `row_height`, omit `row_max_height` from normalized spec. Normalized spec
    always includes `row_height`; includes `row_max_height` only when auto.
  - `columns[].width`: explicit string validation remains (trimmed, non-blank,
    <=32 chars, no control chars). Keep undefined when user omitted (internal
    auto calculation happens at render time, not normalization).
- `src/blocks.mjs` `tableSpec` JSON schema:
  - `row_height`: `enum: ['low', 'medium', 'high', 'auto'], default: 'auto'`.
  - `row_max_height`: `{ type: 'string', pattern: '^[1-9]\\d{0,2}px$', default: '120px' }`.
  - Keep `additionalProperties: false`.

Cell visual width:
- Helper `cellPlainText(column, cell)`: for `data_type === 'options'`, join
  `pill.text` with `' / '`; for `markdown`, use `cellToPlainText` existing
  (or `String(cell)`); for others `String(cell ?? '')`.
- `maxVisualWidthForColumn(column, rows)` = `max(measureVisualWidth(column.display_name), ...rows.map(row => measureVisualWidth(cellPlainText(column, row[column.name]))))`,
  at least 1.
- Weighted column width allocation (`resolveColumnWidths(spec)`):
  - Let explicit percentage columns: `column.width` matching `/^(\d{1,3})%$/`
    with integer `1..100`; `reservedPercent = min(99, sum of explicit %)` only
    if at least one auto column remains; if no auto columns return none.
  - Auto columns = columns where `width === undefined`.
  - `budget = 100 - reservedPercent`.
  - If `budget < autoColumns.length`, set `budget = autoColumns.length`
    (each auto gets minimum `1%`).
  - Weights `w_i = max(1, maxVisualWidthForColumn(...))`; initial raw
    `raw_i = w_i * budget / sumW`.
  - Floor each `pct_i = max(1, Math.floor(raw_i))`; if sum exceeds `budget`,
    reduce largest remainders that are `> 1` until sum equals `budget`.
  - Distribute remaining `budget - sum` one by one to auto columns with largest
    fractional remainder (tie-break: earlier column index), respecting
    `pct_i < 100`.
  - Result map column index → `${pct}%`; clamp all to `[1,100]`. Sum of auto
    percentages equals `budget`; explicit widths are returned verbatim and never
    overwritten.
- `buildNativeTableElement` sets each column entry `width` to explicit width if
  present else computed `${pct}%`; existing optional `horizontal_align`
  preserved.
- `buildNativeTableElement` output includes:
  - `row_height: spec.row_height`
  - when `spec.row_height === 'auto': row_max_height: spec.row_max_height ?? '120px'`
  - existing `page_size`, `header_style`, `columns`, `rows`.

Auto layout (`resolveNormalizedMode(spec, profile = FEISHU_CARD_V2_PROFILE)`):
```text
if spec.mode !== 'auto' return spec.mode
if spec.columns.length > profile.native_table_max_columns return 'wide_fallback'
for each row, column:
  text = cellPlainText(column, row[column.name])
  if tableCellExceedsProfile({ visualWidth: measureVisualWidth(text), text }, profile)
    return 'kv_cards'
return 'native_table'
```
- `src/im-capability.mjs` extends `PROFILE_FIELDS`, `NUMERIC_LIMITS`, and
  `FEISHU_CARD_V2_PROFILE` with
  `native_table_max_cell_visual_width` default **120** (range 1..200; replaces
  legacy value 32) and `native_table_max_cell_lines` default **4** (range
  1..1000), and exports shared
  `tableCellExceedsProfile({ visualWidth, text }, profile = FEISHU_CARD_V2_PROFILE)`
  returning true when `visualWidth > profile.native_table_max_cell_visual_width`
  OR `/```/.test(text)` OR `text.split('\n').length > profile.native_table_max_cell_lines`.
  Both `table-card.resolveNormalizedMode` and
  `card-budget.degradeOversizedTables` call this one shared predicate; there is
  no independent hard-coded 120/4/32 threshold. Newlines alone do not trigger
  `kv_cards`; only exceeding the profile line limit. Custom profiles override
  both limits consistently across table-card and card-budget.
- `src/blocks.mjs` `review_bug_matrix` table spec keeps explicit
  `row_height: 'low'` for its compact summary to avoid changing bug matrix
  layout tests; only default tables use `auto`. The contract allows explicit
  `low` to remain.

### 3.2 Card config `width_mode` and image `scale_type`

- `src/reply.mjs` `buildCardContent`: config `{ width_mode: 'fill', update_multi: true }`.
- `src/hitl-card.mjs` `baseCard` (all decision cards): config
  `{ width_mode: 'fill', update_multi: true }`.
- `src/image-send.mjs` `buildImageCard`: config
  `{ width_mode: 'fill', update_multi: true }`.
- `src/table-card.mjs` `renderTableCard`: config
  `{ width_mode: 'fill', update_multi: true }`.
- All other built-in emitters: `src/blocks.mjs` guarded fallback default
  (`:1134`) uses `{ width_mode: 'fill', update_multi: true }`; all eight
  templates (`contract-change`, `execution-blocked`, `info-request`,
  `pr-review`, `release-approval`, `resource-coordination`, `risk-authorization`,
  `tech-decision`) and both config sites in
  `src/templates/external-template.mjs` (`:2592`, `:2623`) use
  `{ width_mode: 'fill', update_multi: true }`. Caller-supplied explicit custom
  configs are preserved verbatim.
- No `wide_screen_mode` key in any emitted config (source-wide replacement);
  all emitters consistently use `update_multi: true`.
- `buildImageElement({ img_key, alt, mode = 'fit_horizontal', scale_type = 'fit_horizontal', preview = true } = {})`:
  - Validate `scale_type` with `/^[A-Za-z0-9_-]+$/`; invalid throws
    `RangeError('buildImageElement requires a valid img scale_type string.')`.
  - Returned element:
    ```js
    {
      tag: 'img',
      img_key: imgKey,
      alt: { tag: 'plain_text', content: altText },
      mode,
      scale_type,
      preview: preview !== false,
    }
    ```
  - Existing `mode` validation/default stays; all callers (`hitl-card`,
    `image-send`, `table-card` wide image, `blocks` image) inherit
    `scale_type: 'fit_horizontal'`.

### 3.3 `metric_row` (`src/blocks.mjs`)

- Keep `validateBlocks` constraints (2–4 items, labels/values/tone bounds).
- In `renderBlock` case `metric_row`:
  - Long value fallback (`measureVisualWidth(item.value) > METRIC_ROW_VALUE_FALLBACK_VISUAL_WIDTH` = 32) keeps existing markdown line fallback.
  - Otherwise:
    ```js
    const flexMode = block.items.length === 2 ? 'bisect' : 'trisect';
    // each column:
    {
      tag: 'column',
      width: 'weighted',
      weight: 1,
      vertical_align: 'center',
      elements: [labelMarkdown, valueMarkdown],
    }
    // column_set:
    {
      tag: 'column_set',
      flex_mode: flexMode,
      horizontal_align: 'left',
      horizontal_spacing: '8px',
      columns,
    }
    ```
  - Delta/tone rendering objects unchanged (`**${value}**${delta}`, tone emoji +
    word label).
- Tests update `test/blocks-new-types.test.mjs:57` and related tone tests to
  expect new `flex_mode` and column width/weight; keep all fallback tests.

### 3.4 Long replies (`src/reply.mjs`, `src/markdown-normalize.mjs`)

Constants:
- `MAX_MESSAGE_CHARS = 8000` stays for `format: 'text'` and explicit `maxChars`.
- In `src/reply.mjs`:
  - `export const CARD_PAYLOAD_BYTE_LIMIT = 28672` (documented as matching
    `FEISHU_CARD_V2_PROFILE.card_byte_limit`).
  - `export const REPLY_FOLD_MIN_BYTES = 2048` (or imported from
    markdown-normalize).
- `format: 'text'`: unchanged `chunkText(text, maxChars = MAX_MESSAGE_CHARS)`.
- `format: 'card'`:
  1. Resolve header and normalize with `normalizeMarkdownForCard`.
  2. Run new long-reply pre-fold pass (can live in
     `src/markdown-normalize.mjs` as `foldLongReplyBlocks(text, { minBytes = 2048, profile, warnings, folded })`
     returning `{ text, folded, warnings }`):
     - Scan fenced code blocks using line-based delimiter detection: an opening
       line matching `/^\s*```/` through the next line matching `/^\s*```/`
       inclusive (unclosed until EOF is still a block). If UTF-8 byte length of
       the block (including fences) `> 2048`, replace it with a placeholder line
       `<!-- folded: <bytes> bytes -->` (or existing `<!-- folded: N chars -->`
       format accepted by `foldedEntriesToPanelElements`; use existing
       placeholder format `<!-- folded: ${chars} chars -->` and extend folded
       entry with `bytes`, `kind`). Push warning
       `{ code: 'LONG_REPLY_BLOCK_FOLDED', bytes, chars, kind: 'code', message: ... }`.
     - Scan appendix sections: a heading line matching
       `/^#{1,6}\s+(附录|appendix)\b/i` extends until the next heading line of
       level `<=` current level (or EOF). If UTF-8 bytes of the section
       `> 2048`, fold the section into one placeholder/panel with
       `kind: 'appendix'` and same warning code.
     - Never fold content inside an already folded placeholder; do not throw on
       malformed markdown (best-effort, keep original on error).
     - Preserve folded entries and warnings; do not double-normalize.
  3. Make placeholders unique across `folded[]` before splitting (existing
     `foldCursor` logic, now applied before byte chunking).
  4. Split into card chunks using byte budget:
     - Candidate card built via `buildCardContent(chunk, { title: chunkTitle,
       headerTemplate, noHeader, folded })`; measure
       `Buffer.byteLength(CARD_JSON, 'utf8')` where `CARD_JSON` is the card JSON
       string. Limit `CARD_PAYLOAD_BYTE_LIMIT = 28672`.
     - Default: partition by markdown segments (from `parseMarkdownSegments`,
       preserving tables/hr/panels) then by line; greedily append next unit while
       the resulting full card JSON bytes `<= 28672`; if a single line itself
       exceeds limit, split the line at a safe Unicode boundary (code-point
       iteration) into substrings each producing a card `<= 28672` bytes.
     - Page-size/segment splitting must never split inside a folded placeholder
       line; placeholders are resolved per card.
     - If caller explicitly passes `maxChars` (not `undefined`), additionally
       enforce `chunk.length <= maxChars` as an upper bound (used by existing
       multi-chunk fold tests).
     - If an empty input or no chunk, preserve existing `ReplyError('Reply text
       is empty.')`.
     - Title suffix ` (i/N)` preserved when chunks > 1.
     - Pathological minimum interactive card still exceeds limit → truncate
       passive content on safe boundary and add warning
       `{ code: 'CARD_PAYLOAD_OVER_BUDGET', bytes, limit: 28672 }`; never throw.
  5. Return payloads with `payloads.warnings = warnings`.
- Both `buildReplyPayloads` and `deliverReply` default `maxChars = undefined`;
  `deliverReply` forwards the argument unchanged to `buildReplyPayloads`.
  Only `format: 'text'` resolves omitted `undefined` internally to
  `MAX_MESSAGE_CHARS` (8000); an explicit numeric `maxChars` continues to cap
  both formats. A 9000-character ASCII card reply therefore produces one card
  (no 8,000-char split); add a `deliverReply` 9000-char single-card regression
  test.

### 3.5 `UX-007` test anchors to update in Slice 2

- `test/table-card.test.mjs`:
  - default `row_height` becomes `'auto'`; default table includes
    `row_max_height: '120px'`; explicit `medium`/`low` omits it.
  - `TABLE_ROW_HEIGHTS` includes `'auto'`; `DEFAULT_ROW_HEIGHT` change.
  - `normalizeTableSpec` error hint/cases for `row_height: 'tall'` updated;
    add invalid `row_max_height` cases.
  - native table columns now include computed `width: "<n>%"` when explicit
    omitted; explicit `'120px'` preserved. Update exact deepEqual.
  - `resolveTableLayoutMode` boundary tests: 5 cols native / 6 cols
    wide_fallback; 120 visual units native / 121 kv; 4 lines native / 5 lines
    kv; fenced code block kv; newline alone native; `longSpec` (cells around
    40 units, 2 lines) now resolves to `native_table`; long pill >120 resolves
    to `kv_cards`.
  - `renderTableCard` config `{ width_mode: 'fill', update_multi: true }`.
  - `table-card-links` expectations for computed widths / config / schema.
- `test/blocks-new-types.test.mjs`: metric_row flex_mode `bisect` (2) /
  `trisect` (3–4), child columns `width:'weighted', weight:1`; fallback tests
  unchanged.
- `test/reply-card2.test.mjs`: config expectation `width_mode: 'fill'`; default
  long reply tests: 9,000 ASCII chars → 1 card (no 8,000 split); long code
  block/appendix folding produces `collapsible_panel` + warning; byte-budget
  split creates valid cards each `<= 28672` bytes; existing explicit
  `maxChars: 8000` folded-placeholder tests stay valid or are updated only where
  card config changed.
- `test/hitl-card.test.mjs`: expected config `width_mode: 'fill'` plus
  `update_multi: true`; image elements include `scale_type: 'fit_horizontal'`.
- `test/image-send.test.mjs`: config and image element expected include
  `width_mode: 'fill'`, `update_multi: true`, `scale_type: 'fit_horizontal'`.
- `test/blocks-new-types.test.mjs`/`test/blocks.test.mjs`: image block elements
  include `scale_type`.

---

## 4. Slice 2 — inbound contract freeze

### 4.1 `context_hint` (`src/context-hint.mjs`)

Signature:
```js
export function deriveContextHint({ message, store } = {}) -> {
  has_explicit_mention: boolean,
  thread_root_id: string,
  related_request_id: string | null,
}
```
Rules:
1. `message` must be a plain object; otherwise return default
   `{ has_explicit_mention: false, thread_root_id: '', related_request_id: null }`.
2. `has_explicit_mention = hasBotMention(message)` (from `src/messages.mjs`):
   - `Array.isArray(message.mentions) && message.mentions.length > 0` → true
   - else `typeof message.content === 'string' && /@_all\b/.test(message.content)` → true
   - else false.
3. `thread_root_id`: `typeof message.root_id === 'string' ? message.root_id.trim() : ''`.
   Do not fall back to `parent_id`. If the trimmed value contains control chars
   (`/[\u0000-\u001f\u007f-\u009f]/`), return `''`; no control characters
   survive in the result.
4. `related_request_id`:
   - Candidate ids array in order: `thread_root_id`, then trimmed
     `parent_id` when string/non-empty and not equal to root.
   - If no candidates or `!store` or `typeof store.list !== 'function'`, `null`.
   - Try `const records = store.list()`; must be array; iterate:
     - Match record where `record && typeof record === 'object' && typeof record.message_id === 'string' && candidates.includes(record.message_id.trim()) && typeof record.request_id === 'string' && record.request_id.length > 0`.
     - Choose candidate priority: prefer matches for the first candidate id
       (root over parent); among matches for that id choose lexicographically
       smallest `request_id` (deterministic), or if exactly one return it.
   - On any thrown store error return `null` (never throw).
5. Pure/deterministic: no network, no clock, no random, no model, no file I/O.

Payload:
- `src/adapters/webhook.mjs` `buildIncomingMessagePayload({ message, senderOpenId, text, receivedAt, attachments, contextHint })`:
  - After existing fields, if `contextHint !== undefined`:
    - Normalize to exact 3 keys: `has_explicit_mention: contextHint?.has_explicit_mention === true`,
      `thread_root_id: typeof contextHint?.thread_root_id === 'string' ? contextHint.thread_root_id : ''`,
      `related_request_id: typeof contextHint?.related_request_id === 'string' && contextHint.related_request_id !== '' ? contextHint.related_request_id : null`.
    - Set `payload.context_hint = normalized`.
  - When `contextHint` argument is omitted (`undefined`), payload is
    byte-identical to today with no `context_hint` key (frozen direct-builder
    contract).
- `src/bridge.mjs`:
  - `createIncomingHandler` accepts optional `hitlStore` (and `startBridge`
    passes the created store). Legacy single-message bridge path always
    derives `deriveContextHint({ message, store: hitlStore })` and passes it as
    `contextHint`, so legacy payloads gain additive top-level `context_hint`.
  - Inbox enqueue always derives the hint from the event message and store
    when available and ALWAYS persists normalized `context_hint` on the inbox
    record (including all-default hints; legacy records without the field stay
    readable). `buildRecord` adds optional `context_hint` field (scrubbed);
    `scrubEnvelope` scrubs its strings.
  - `buildBatchPayload(records)` ALWAYS includes normalized top-level
    `context_hint` for non-empty records: if `first.context_hint` is a plain
    object use its normalized 3 keys; otherwise derive deterministically from
    the stored fields `{ content: raw_content, mentions, root_id, parent_id }`
    with `related_request_id: null` (no store lookup). This applies to both
    legacy persisted records and new records.
  - Existing tests with exact payload/record snapshots may be updated only for
    these additive fields; direct builder without argument unchanged.
- Tests: mention variants, root trim/no parent fallback, parent lookup when no
  root, root pref priority, tie-break lexical, malformed/default, store throw,
  direct builder with/without contextHint exact key differences (omitted
  byte-identical), legacy bridge additive field, inbox always-persist for
  all-default and enriched hints, legacy-record batch derivation, batch
  top-level presence, scrub.

### 4.2 Optional topic batching (`src/inbound-inbox.mjs`, `src/config.mjs`, `src/bridge.mjs`)

Config:
- `AGENT_LARK_INBOUND_BATCH_BY_ROOT`: when inbox is enabled (`AGENT_LARK_INBOUND_INBOX_DIR` non-empty),
  `inboundBatchByRoot = parseBoolean(raw('AGENT_LARK_INBOUND_BATCH_BY_ROOT'), false)`;
  when inbox disabled, `false`. No throw on unknown values (parseBoolean
  defaults false). Add to returned config and `describeConfig` as
  `inbound_batch_by_root: config.inboundBatchByRoot === true` — always boolean
  `false` when inbox disabled (never absent).
- `createInboundInbox({ batchByRoot = false, ... })`; validate boolean.
- Bridge creates inbox with `batchByRoot: config.inboundBatchByRoot === true`.

Exports in `src/inbound-inbox.mjs`:
```js
export function deriveTopicBatchId(chatId, rootId, messageIds) {
  const ids = [...messageIds].sort();
  return sha256Hex(canonicalTuple([chatId, 'root', rootId, ...ids]));
}
```
- `topicBatchIdFor(chatId, rootId, messageIds)` returns `deriveTopicBatchId`.
- Existing `deriveBatchId`/`deriveBatchKey` unchanged. Topic batch key when
  dispatched remains the existing `inbound:${batchId}` identity (no attempt
  suffix; consumer Pull/Ack uses the same `batch_id`).
- `inbox.peekUnacked` and `claimBatch` share this grouping so consumer
  `agent-lark-ui inbox pull` / MCP `peek_inbound_inbox` / `claim_inbound_batch`
  automatically honor topic partitions when `batchByRoot === true`.

`claimBatch(chatId, { at })`:
- Existing groups: records with non-null `batch_id` grouped as today; smallest
  batch_id first.
- If `!batchByRoot`: fresh records all one group with `deriveBatchId` (exact
  current behavior).
- If `batchByRoot`:
  - `freshByTopic`: partition fresh records by `trimmed root_id`; key
    `root:<rootId>` for non-empty, `chat:''` for empty. Sort order:
    1. existing batch_id group(s) first (ascending batch_id);
    2. else topic keys with non-empty root sorted ascending by rootId;
    3. else empty-root fallback group last.
  - For chosen group, batchId = non-empty root ? `deriveTopicBatchId(chatId, rootId, members.map(m=>m.message_id))` : `deriveBatchId(chatId, members.map(m=>m.message_id))`.
  - Claim members as one whole group in deterministic `(received_at,
    message_id)` order with shared per-group `lease_id` and lease expiry,
    `state: in_flight`, attempts+1, `batch_id`. Publish exists-only CAS in that
    order; on any member CAS loss stop forward publishing, roll back
    already-published members in reverse order via lease-fenced CAS
    (`state === 'in_flight' && lease_id === leaseId` → `received`, restoring
    prior `batch_id`/`attempts`, clearing lease fields), do not reselect a
    subset or retry selection, and return `[]` (no partial group). A rollback
    CAS loss leaves that member unchanged in `in_flight` for lease-expiry
    recovery by `reclaimExpiredLease` (no overwrite retry). Claimed output is
    sorted by received_at/message_id.
- Existing `claimBatch` return `[]` when no dispatchable records.

`dispatchChat(chatId)`:
- Loop up to 100 groups:
  1. claim existing/fresh group via `inbox.claimBatch(chatId, { at })`; if empty
     break.
  2. Build payload; call `forwardWebhook` with the existing
     `inbound:${batchId}` key (unchanged).
  3. On 2xx: `markDispatched`, structured log, continue loop to claim next group.
  4. On failure: release retryable claims / dead-letter exhausted as today,
     structured logs, then **break** (do not immediately spin retry); remaining
     groups stay `received`/existing batch for next tick/notify.
- Guard prevents infinite loop if inbox behaves unexpectedly.

`requeueUnacked(messageIds, { at })`:
- Read current records, validate dispatched→received.
- If `!batchByRoot`: current behavior (chat members all requeued ids;
  `deriveBatchId`).
- If `batchByRoot`: for each record, bucket key = `(chat_id, trimmed root_id)`;
  within each bucket compute topic batch id via `deriveTopicBatchId` if root
  non-empty else `deriveBatchId`; set each record's `batch_id` accordingly;
  publish per record CAS.
- `sweepCursor`, `ack`, retention, GC unchanged.

Backward boundaries:
- With default false: batch ids/keys identical to pre-Wave 3; claim order
  identical; requeue identity identical; tests existing pass byte-equivalent.
- When true: no cross-topic/cross-chat mixing; rootless messages never mix with
  topic messages; existing non-null group claimed first intact; per-chat
  watermark/ACK unchanged.

---

## 5. Slice 2 — L4 unified pipeline

### 5.1 `src/ui-composer.mjs` generic surface helpers

Additive exports:
- `composeBlockSurfaceSync(blocks, { profile = FEISHU_CARD_V2_PROFILE, layoutHint = 'detailed' } = {})`:
  - Validate `layoutHint` via existing `validateLayoutHint` (closed enum).
  - Validate input `blocks` array via `validateBlocks`; throw `ComposerError`
    `INVALID_BLOCKS` if invalid (pipeline catches).
  - Deterministic core: `filterBlocksByAllowlist(capBlocksAtSchemaLimit(blocks, Math.min(profile.max_block_markdown, MAX_BLOCK_MARKDOWN)), profile)`.
  - Returns `{ blocks, warnings: [], source: 'core' }`.
- `composeBlockSurface(blocks, { profile, layoutHint, adapter, timeoutMs } = {})` async:
  - Same adapter resolution/validation/race as `composeDecisionSurface`
    (`resolveAdapter`, timeout clamp, `adapterOutputIsValid` against
    `validateBlocks` + `profile.allowed_block_types`), fallback to deterministic
    core with `COMPOSER_ADAPTER_FALLBACK` warning `{ code, reason, adapter }`;
    adapter success `{ blocks: adapterOutput, warnings: [], source: 'adapter', adapter_name }`.
- Existing pr-review functions (`composeDecisionSurfaceSync`,
  `composeDecisionSurface`, `composeCoreBlocks`) unchanged in behavior and
  tests.

### 5.2 `src/l4-pipeline.mjs`

Constants:
- `L4_PIPELINE_FALLBACK_CODE = 'L4_PIPELINE_FALLBACK'`
- Fallback element: `{ tag: 'markdown', content: '⚠️ 卡片渲染已降级，请查看原始请求内容。' }`
- Fallback warning: `{ code: 'L4_PIPELINE_FALLBACK', stage: 'validate'|'compose'|'render'|'budget' }`.

Exports:
1. `renderL4Blocks(blocks, options = {})` synchronous deterministic render:
   - Options: `{ profile = FEISHU_CARD_V2_PROFILE, warnings = [], folded = [], header = null, config = null, applyBudgetGuard = true }`.
   - Stage validate/compose: `composeBlockSurfaceSync(blocks, { profile })` →
     `{ blocks: composed }`.
   - Render: `renderBlocksToElementsGuarded(composed, { profile, warnings, folded, header, config, applyBudgetGuard })`.
   - Catch any error thrown at any stage; on error push fallback warning with
     appropriate stage (`validate`/`compose`/`render`/`budget`, default
     `render` if from guarded; budget errors only if separable) and return
     `{ elements: [fallbackElement], warnings }`.
   - Return `{ elements, warnings }`; never throws.
2. `runL4Pipeline(blocks, options = {})` async:
   - Options: `{ profile, layoutHint, adapter, timeoutMs, header, config, warnings = [], folded = [], applyBudgetGuard = true }`.
   - Uses `composeBlockSurface` (adapter seam) then `renderL4Blocks`-equivalent
     rendering on composed blocks; adapter fallback warning propagated.
   - Builds card `{ schema: '2.0', ...(header ? { header } : {}), config: config ?? { width_mode: 'fill', update_multi: true }, body: { elements } }`.
   - Returns `{ ok: true, blocks: composedBlocks, elements, warnings, card, source: 'core'|'adapter' }`.
   - On any stage exception returns fallback `{ ok: true, blocks: [], elements: [fallbackElement], warnings: [...fallback], card: fallbackCard, source: 'fallback' }`.
3. `renderRawL4Surface(blocks, options = {})`:
   - Convenience for raw `blocks[]`: defaults `config` to
     `{ width_mode: 'fill', update_multi: true }`, optional `header`, runs
     `runL4Pipeline`, returns `{ ok: true, schema: '2.0', elements, warnings, card, blocks, source }`.
   - No template request validation; still validates `blocks` via pipeline.

### 5.3 Template/external integration

- Every built-in `buildCard(request, blocks, context)` uses
  `renderL4Blocks(blocks, { profile, warnings: guardWarnings, header, config })`
  through pipeline; keeps template header/config shape (except `UX-007` config
  changes where applicable) and body elements from pipeline (or fallback).
- Compile results preserve existing successful keys; add `warnings` when
  non-empty using sanitized warning mapping restricted to the frozen warning
  key whitelist: `code, message, suggestion, reason, adapter, bytes_over,
  elements_over, bytes, chars, kind, count, field, why, hint, stage, limit,
  cell_path`. Template pr-review mapping keys (`code`, `message`, `suggestion`,
  `bytes_over`, `elements_over`), adapter fallback (`reason`, `adapter`),
  `LONG_REPLY_BLOCK_FOLDED` (`bytes`, `chars`, `kind`),
  `L4_PIPELINE_FALLBACK` (`stage`), and external-template `{ field, code, why,
  hint }` are all valid members. Feed-dedup warning envelopes
  (`FEED_SUPPRESSED`/`FEED_COALESCED`) keep their separate frozen keys
  (`code, reason, suppressed_count, next_allowed_at`). `finalizeCompileResult`
  preserves warnings through sanitization (drops non-whitelisted keys).
- `pr-review`: async adapter path still calls `composeDecisionSurface` (or
  generic equivalent) then L4 render; fallback warning shape stays identical
  (`COMPOSER_ADAPTER_FALLBACK`); `buildReviewCard` uses
  `renderL4Blocks`/guarded pipeline with real header/config.
- `external-template.mjs`: keeps existing block validation, markdown
  normalization/folded collection and warning mapping; final render/budget uses
  L4 pipeline (`renderL4Blocks` or `runL4Pipeline` with pre-folded entries);
  compile success warnings shape unchanged (still sanitized array).
- Raw blocks: exposed via `renderRawL4Surface` / `runL4Pipeline` from
  `src/l4-pipeline.mjs` and `src/index.mjs`; MCP raw blocks path may use it
  where applicable without changing existing raw validation semantics.
- `im-capability`: all stages read `profile.card_byte_limit`,
  `profile.element_limit`, `profile.native_table_*`, `profile.max_block_*`,
  `profile.allowed_block_types`; no hard-coded profile limits in pipeline.
  Restricted custom profile tests ensure allowlist filtering/budget apply
  uniformly to template, external, and raw paths.
- `card-budget`: `renderBlocksToElementsGuarded` invokes `degradeCardBudget`
  and `measureCardBudget` with the same profile; pipeline never bypasses it.
- Never-block rule: rendering/degradation exceptions never fail compile/send;
  they yield the fallback element + warning; invalid template inputs still fail
  validation exactly as before (input errors are not render failures).

---

## 6. Slice 2 — MCP alignment

### 6.1 `feed_dedup` schema and validation

- `SEND_DECISION_CARD_SCHEMA` adds one optional property `feed_dedup` exactly as
  declared in ADR-W3-015. Property order alphabetical in tests:
  `['allowed_approvers', 'chat_id', 'composer_adapter_name', 'dry_run', 'feed_dedup', 'input', 'layout_hint', 'request', 'store_path', 'template']`.
  MCP total tool count is 14 (Slice 1 added three inbox tools); Slice 2 adds
  no new tool and makes no other schema/tool changes.
- Handler validation (before template compile or channel init):
  - If `args.feed_dedup !== undefined`:
    - plain object, only allowed keys `file_path`, `dedup_key`, `cooldown_ms`,
      `burst_window_ms`, `burst_cap_per_window`; unknown key → invalid args path
      `arguments.feed_dedup.<key>`.
    - `file_path`: non-empty string, length <=4096, no control chars; resolve
      with `path.resolve(serverOptions.cwd ?? process.cwd(), file_path)`.
    - `dedup_key` optional: non-empty string <=256, no control chars.
    - `cooldown_ms` optional integer 0..86_400_000.
    - `burst_window_ms` optional integer 0..604_800_000.
    - `burst_cap_per_window` optional integer 1..1000.
    - Resolve defaults (`cooldownMs=30_000`, `burstWindowMs=300_000`,
      `burstCapPerWindow=5`); require `burstWindowMs >= cooldownMs`.
    - If `args.dry_run === true` → invalid args path `arguments.feed_dedup` why
      `'is not allowed with dry_run: true'` (zero writes).
    - Any failure returns `invalidToolArguments('send_decision_card', [...])`
      before compile, channel init, or filesystem creation.
- Absent `args.feed_dedup`: handler code path and output object unchanged; zero
  writes; ignore environment feed-dedup configuration in MCP.

### 6.2 Live send integration

- In live branch, after outbound request/card prepared and `storePath` resolved:
  - Build feed guard only if `feedDedupOptions` present:
    ```js
    const feedDedup = createFeedDedup({
      filePath: resolvedFeedPath,
      now: clock,
      cooldownMs, burstWindowMs, burstCapPerWindow,
    });
    const feedContext = {
      feedDedup,
      feedChatId: chatId,
      feedDedupKey: providedDedupKey ??
        `mcp:${outboundRequest.subject_id ?? 'none'}:${outboundRequest.request_id}:${outboundRequest.kind ?? 'decision'}`,
      feedPriority: outboundRequest.kind === 'approval' ? 'approval' : 'normal',
      feedUrgency: outboundRequest.urgency ?? 'normal',
      feedSubjectId: outboundRequest.subject_id ?? null,
      feedEventType: outboundRequest.kind === 'approval' ? 'approval' : null,
    };
    ```
    (only include when feed guard enabled; default call sends no extra keys).
- `channels/feishu.mjs` `sendDecisionCard` allowed keys extended with those
  optional feed fields; forwards them to `sendDecisionRequest` unchanged. Other
  channel behavior unchanged.
- Result handling:
  - `sendDecisionRequest` feed suppress/coalesce returns
    `{ ok: true, request_id, warnings: [{ code: 'FEED_SUPPRESSED'|'FEED_COALESCED', reason, suppressed_count, next_allowed_at }] }`
    and skips Feishu call and store persistence.
  - Channel returns scrubbed result; MCP handler detects feed warning codes:
    ```js
    const feedWarning = result.warnings?.find((w) =>
      w.code === 'FEED_SUPPRESSED' || w.code === 'FEED_COALESCED');
    if (feedWarning) {
      const payload = {
        ok: true,
        dry_run: false,
        template: templateField,
        request_id: result.request_id ?? outboundRequest.request_id,
        card_schema: '2.0',
        warnings: [{
          code: feedWarning.code,
          reason: feedWarning.reason,
          suppressed_count: feedWarning.suppressed_count ?? 0,
          next_allowed_at: feedWarning.next_allowed_at ?? null,
        }],
      };
      if (Array.isArray(compiled.warnings) && compiled.warnings.length > 0) {
        payload.warnings = [...compiled.warnings, ...payload.warnings];
      }
      return payload;
    }
    ```
    No `message_id`; no HITL store persistence; repeated calls in the cooldown
    window return the same warning code/reason shape.
  - Normal send keeps existing payload fields (`ok, dry_run, template,
    request_id, message_id, card_schema` + optional compiled warnings +
    superseded fields) unchanged.

### 6.3 Subtraction-default parity

- No handler/compile changes to defaults: templates and protocol normalization
  already produce `allow_input: false` when omitted (`src/hitl-protocol.mjs:714`;
  all eight templates and external template default false).
- Recommended option highlight stays template-owned (`style: "primary"` on
  default/recommended option); MCP must not rewrite option order, style, or
  labels; raw request path passes through `validateDecisionRequest` +
  `renderDecisionCard` identically to CLI.
- Tests assert via MCP dry_run and live path:
  - all eight built-ins with minimal valid input omit `allow_input` → compiled
    request `allow_input === false`;
  - external template compiled request `allow_input === false` when omitted;
  - raw approval request without `allow_input` normalizes false and default
    options retain approve(primary)/reject(danger);
  - execution-blocked/tech-decision default options first recommended item has
    `style === 'primary'`; explicit options preserve provided styles;
  - rendered card for allow_input false contains no input control (no `input`
    tag/form edit control) and contains recommended primary button.

---

## 7. Config and docs matrix

| Surface | Slice 1 | Slice 2 |
| --- | --- | --- |
| Config fields | optional `inboundMaxRevisions` if wired; default 2 in inbox module | `inboundBatchByRoot` boolean default false; `describeConfig.inbound_batch_by_root` |
| `.env.example` | unchanged | additive comment for `AGENT_LARK_INBOUND_BATCH_BY_ROOT` |
| Docs (`README.md`, `skills/agent-lark-ui/SKILL.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, `docs/protocol.md`) | modified: sync MCP tool count 11→14 and names, CLI `inbox pull|ack`/help subcommand lists, Doorbell + Pull/Ack closure, sweep seconds, revision GC evidence; guard stays green. `SKILL.md` stays within existing lines and trimmed line count 35..50 (`test/skill-drift.test.mjs:18-19`) | modified: sync MCP `feed_dedup` support (remove CLI-only/no-feedDedup claims), `UX-007` defaults, `context_hint`, topic batching, subtraction defaults; guard stays green; same `SKILL.md` 35..50 line budget |

---

## 8. Test plan and compatibility boundaries

### 8.1 New tests (normative minimum coverage)

| Test file | Slice | Must cover |
| --- | --- | --- |
| `test/error-redact.test.mjs` | 1 | whitelist keys; Axios-like `config.headers.Authorization: Bearer ...` absent; secrets/credential patterns scrubbed; primitive/malformed; logger `safeJson`; idempotent sanitize |
| `test/bridge-reliability.test.mjs` | 1 | gateway key unchanged (`inbound:<batchId>` no rotation); transport retry same header; sweep seconds/floor/cursor; structured dispatch/dead_letter logs sanitized; no token/secret in any log; dynamic User-Agent parity/override |
| `test/inbound-inbox-gc.test.mjs` | 1 | keep newest K; K=2 default; active lease defer; full-group validation any corrupt/inconsistent member skips whole group; concurrent ENOENT ignored; CAS race with GC; stale writer conflict; lower-corrupt read-path transitions stay working; unchanged retention; `removed`/`prunedRevisions` |
| `test/inbox-consumer.test.mjs` | 1 | pure peek zero-write/no-mkdir; pending-state filter/order/truncation; enrichment/`claimable` fields/pending-enrichment preview-only groups; shared-lease deterministic-order whole-group all-or-nothing claim, no subset reselection, rollback-loss expiry recovery, concurrency; expiry recovery; ack buckets/fenced `in_flight` completion/idempotent/partial errors; drain timing target; configured inbox guards |
| `test/cli-inbox.test.mjs` | 1 | `inbox pull` default peek, `--peek`/`--claim` conflict, `--chat-id`, mode-dependent `--limit` (peek 50/1..500, claim 1/1..50), `--json`, `inbox ack` single/batch ids/`--lease-id`, `in_flight` envelope/exit codes, credential-free `INBOX_NOT_CONFIGURED`; unified CLI routing/help |
| `test/hitl-store-v2.test.mjs` additions | 1 | unbound lower-threshold invalidation then higher bind restores pending; processing status/payload preserved across bind; crash-window unbound allocated higher pending preserved (multiple pending possible) then converges; existing `S1-T5.1` assertions unchanged; terminal-state safety; legacy CP3 stays invalidated |
| `test/context-hint.test.mjs` | 2 | mention/root/parent/lookup/tie-break/malformed/no-throw; direct builder omitted-arg byte-identical, argument-present additive; bridge legacy additive; inbox always persists normalized hint (all-default included); legacy-record batch derivation; batch top-level always present |
| `test/inbound-topic-batch.test.mjs` | 2 | default false legacy; root partition/isolation; empty-root fallback; existing batch group first; dispatch drains all; requeue per topic; watermark/ACK unchanged; config parsing |
| `test/l4-pipeline.test.mjs` | 2 | all 8 built-ins + external + raw use pipeline; warnings propagate; restricted profile limits/allowlist; adapter fallback; never-block fallback valid Card 2.0; budget degradation |
| `test/ux-007` coverage (in table/blocks/reply/hitl-card/image tests + `test/im-capability.test.mjs` + `test/card-budget.test.mjs` + all template tests + optional new file) | 2 | all five UX-007 items and boundary cases listed in §3.5; profile single-threshold parity width 120/lines 4; `deliverReply` 9000-char single card; all-emitter configs; template/external warning whitelist |
| `test/mcp-inbound-inbox.test.mjs` | 1 | 14 tools; 3 new tool schemas closed incl. optional `lease_id`; peek zero writes/order/filter/limit/enrichment preview groups; whole-group shared-lease claim/all-or-nothing concurrency/expiry recovery; ack fenced `in_flight` completion/idempotent buckets/`ok:false` errors; zero-credential `INBOX_NOT_CONFIGURED` zero writes; outputs scrubbed/no absolute path |
| `test/mcp-feed-dedup.test.mjs` | 2 | schema single additive property; absent unchanged/zero writes; opt-in suppress/coalesce response shape/no message_id/no persistence; approval bypass; invalid/dry_run rejection zero writes; subtraction parity across templates/raw; `cli-config-precedence` schema property count 9→10 |

Note: Phase 0 changes documentation only; the tests and source artifacts above
are implementation-slice obligations frozen for Slice 1/Slice 2, not modified in
this Phase 0 PR.

### 8.2 Existing test updates (explicit)

- **Slice 1**:
  - `test/bridge.test.mjs`: **no gateway key expectation changes**; existing
    `inbound:<batchId>`, partial-ACK fresh-batch and legacy non-inbox key tests
    remain exactly green (confirms forbidden key rotation is absent).
  - `test/bridge-inbox.test.mjs`: lines 137/477 start_time in seconds plus floor
    boundary.
  - `test/webhook.test.mjs`: line 162 dynamic UA; line 595 transport retry key
    unchanged.
  - `test/inbound-inbox.test.mjs`, `test/reply-ack.test.mjs`: existing GC
    test unchanged (additive `prunedRevisions`); update old ACK assertions
    expecting `received`/`in_flight` `ok:true` to `ok:false`/`in_flight` bucket
    and add lease-fenced `ackClaimed` tests.
  - `test/config.test.mjs`, `test/bridge-local-hitl.test.mjs`: credential-free
    `loadConfig({ requireCredentials:false })` + inbox `INBOX_NOT_CONFIGURED`
    cases; optional log fixture updates.
  - `test/hitl-store-v2.test.mjs`: only additive tests; existing assertions
    unchanged.
  - `test/mcp-server.test.mjs`: expected tool name list gains
    `ack_inbound_messages`, `claim_inbound_batch`, `peek_inbound_inbox`; tool
    count assertions 11 → 14 at THREE assertions (`:493`, `:573`, `:1552`) and
    other-tools count `:1111` 10→13; existing 11 tools/schemas otherwise
    unchanged.
  - `test/mcp-external-template.test.mjs` (`:617`, `:620-635`),
    `test/mcp-wait-for-decision.test.mjs` (`:546`, `:548-560`),
    `test/cli-config-precedence.test.mjs` (`:479`): update 11→14 tool counts and
    name lists.
  - `test/cli-unified.test.mjs`: usage/help includes `inbox`; existing command
    routing/help assertions stay unchanged.
  - Docs sync in `README.md`, `skills/agent-lark-ui/SKILL.md`,
    `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`,
    `docs/protocol.md`: tool count 11→14/names, CLI inbox subcommand/help
    lists, Doorbell + Pull/Ack closure; docs guard (`check:docs-onboarding`)
    stays green. Rewrite `SKILL.md` within its existing lines and keep trimmed
    line count 35..50 (`test/skill-drift.test.mjs:18-19`, not in allowed
    scope).
- **Slice 2** (behavior intentionally changed by contract):
  - `test/table-card.test.mjs`, `test/table-card-links.test.mjs`: defaults,
    widths, thresholds, config (§3.5); `test/table-card.test.mjs:660-663` keeps
    the shipped examples resolving `native_table`/`kv_cards`/`wide_fallback`
    after the `examples/table-long-comparison.json` content adjustment.
  - `test/hitl-protocol.test.mjs`: update `:470` normalized default
    `row_height` from `'low'` to `'auto'` and assert default
    `row_max_height: '120px'`.
  - `test/review-round1.test.mjs`: `:570-580` sorted `tableSpec.properties`
    includes `row_max_height`; `:603-607` `row_height.enum` includes `'auto'`;
    explicit `medium` fixtures stay valid without `row_max_height`.
  - `test/table-send.test.mjs` and `examples/table-long-comparison.json`:
    adjust one example cell (for example a single-line plain-text value whose
    visual width is `>120` units, or fenced code / `>4` lines) while keeping
    `requested_mode:'auto'`, 3 columns, and 3 rows, so the example continues
    demonstrating `kv_cards` under default profile 120/4; `:415-416` and
    `:575-577` (and `test/table-card.test.mjs:660-663`) keep their `kv_cards`
    expectations.
  - `test/blocks-new-types.test.mjs`, `test/blocks.test.mjs`: metric_row
    layout, table/image element fields.
  - `test/reply-card2.test.mjs`, `test/reply.test.mjs`,
    `test/reply-card-consistency.test.mjs`: config `width_mode`, long reply
    chunking/folding defaults.
  - `test/hitl-card.test.mjs`, `test/image-send.test.mjs`: config + image
    element fields.
  - `test/markdown-normalize.test.mjs`: new folding helper/warnings additive.
  - `test/im-capability.test.mjs`, `test/card-budget.test.mjs`: assert new
  profile fields/defaults (`native_table_max_cell_visual_width` 120 range
  1..200, `native_table_max_cell_lines` 4 range 1..1000), shared
  `tableCellExceedsProfile`, custom-profile boundary parity between
  table-card and card-budget; existing pr-review tests unchanged except any
  expected warning additions verified.
- All template/config emitters: `test/contract-change-template.test.mjs`,
  `test/execution-blocked-template.test.mjs`,
  `test/info-request-template.test.mjs`,
  `test/release-approval-template.test.mjs`,
  `test/resource-coordination-template.test.mjs`,
  `test/risk-authorization-template.test.mjs`,
  `test/templates-pr-review.test.mjs`,
  `test/tech-decision-template.test.mjs`,
  `test/external-template-compile.test.mjs`, `test/blocks.test.mjs`,
  `test/image-send.test.mjs`, `test/reply-card2.test.mjs`,
  `test/hitl-card.test.mjs` — update expected config to
  `{ width_mode: 'fill', update_multi: true }`; add `deliverReply` 9000-char
  single-card test. `test/contract-change-template.test.mjs:294` updates the
  default compiled table expectation from `row_height: 'low'` to
  `row_height: 'auto'` with default `row_max_height: '120px'`.
  - `test/mcp-server.test.mjs`: tool count stays 14 (as frozen in Slice 1);
    `SEND_DECISION_CARD_SCHEMA` property array adds `feed_dedup` (exact sorted
    list); `test/cli-config-precedence.test.mjs` property list `:1719-1729`
    9→10. No other tool/schema change.
  - Template test files (`test/contract-change-template.test.mjs`,
    `test/execution-blocked-template.test.mjs`,
    `test/info-request-template.test.mjs`,
    `test/release-approval-template.test.mjs`,
    `test/resource-coordination-template.test.mjs`,
    `test/risk-authorization-template.test.mjs`,
    `test/templates-pr-review.test.mjs`, `test/tech-decision-template.test.mjs`,
    `test/external-template-compile.test.mjs`, `test/template-*.test.mjs`,
    `test/external-template-*.test.mjs`, `test/cli-*.test.mjs`,
    `test/security-external-template.test.mjs`, `test/examples.test.mjs`):
    update expected config `{ width_mode: 'fill', update_multi: true }` (all
    emitters), `scale_type: 'fit_horizontal'`, warning whitelist and additive
    warning assertions; no assertion weakening.
  - `test/bridge.test.mjs`, `test/bridge-inbox.test.mjs`,
    `test/inbound-inbox.test.mjs`, `test/webhook.test.mjs`,
    `test/orca-inbound-batch.test.mjs`, `test/config.test.mjs`,
    `test/bridge-local-hitl.test.mjs`: additive `context_hint` (always
    persisted in inbox records, always top-level in batch payloads) /
    `inbound_batch_by_root` boolean (false when disabled); update exact
    snapshots only where additive keys appear.
  - `test/channels.test.mjs`: optional allowed feed fields forwarded.
  - Docs sync in `README.md`, `skills/agent-lark-ui/SKILL.md`,
    `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`,
    `docs/protocol.md`: MCP `feed_dedup` support/tool count 14, `UX-007`
    defaults, `context_hint`, topic batching, subtraction defaults; docs guard
    stays green. Rewrite `SKILL.md` within its existing lines and keep trimmed
    line count 35..50 (`test/skill-drift.test.mjs:18-19`, not in allowed
    scope).

### 8.3 Backward compatibility rules

- Default inbox behavior when `AGENT_LARK_INBOUND_INBOX_DIR` unset or
  `AGENT_LARK_INBOUND_BATCH_BY_ROOT` false/unset is unchanged (batch ids,
  ordering, requeue identity, payload fields except the additive `context_hint`
  top-level field for bridge-derived events; direct
  `buildIncomingMessagePayload` without `contextHint` stays byte-identical).
  Inbox records always persist normalized `context_hint`; legacy records
  without it are read and batch-derived cleanly.
- `deriveBatchId`, `deriveBatchKey`, `batchKeyFor`, `renderBlocksToElements`,
  `composeDecisionSurface*`, and existing compile result keys remain exported
  and compatible; new fields are additive or contract-specified replacements
  for legacy `wide_screen_mode` / 8,000-char card split.
- No version bump, no new dependencies, no MCP tool-count change in Slice 2
  (stays 14 frozen in Slice 1), no change to `feed_dedup`-absent MCP behavior;
  no gateway idempotency-key rotation in any slice (gateway `inbound:<batchId>`
  invariant preserved).

---

## 9. Verification alignment

- The contract's AC matrix (`04-contract.md` §4) maps each requirement to
  observable acceptance criteria and verification commands (`V1`–`V16`).
- Phase 0 evidence (`05-evidence.md`) records actual command outputs for the
  six-file documentation tree; Slice 1 and Slice 2 each update the evidence file
  in their own PRs with their targeted tests plus full gates.
- `loopx-flow v1.2.4` verifier must pass against `04-contract.md`; its SHA-256
  is recorded in `05-evidence.md` §5/§6.
