# 01 — Architecture Decisions (ADR-RID-001..ADR-RID-010)

- **Feature**: `reliable-inbound-delivery`
- **Status**: DRAFT (pending human Gate 1 approval; NOT self-approved)
- **Base**: `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc` (`v0.9.0`)

Every decision below is locked with a deterministic choice and the reason it
was chosen over the rejected alternative. No unresolved alternatives remain.

## ADR-RID-001 — Split the durable inbox (new module) from the bridge wiring;
  opt-in via a single env var whose absence preserves today's behavior exactly

**Decision.** `src/inbound-inbox.mjs` is a standalone zero-dependency module
(like `outbox-store.mjs` / `feed-dedup.mjs`): a factory
`createInboundInbox({ dir, now, scrubber, maxRetries, ackTimeoutMs, retentionMs })`
returning `{ enqueue, listByChat, markDispatched, ack, markDeadLetter, sweepWatermark, gc, status }`.
The bridge (`src/bridge.mjs`) constructs it ONLY when
`config.inboundInboxDir` is set; otherwise the inbox is absent and the handler
runs today's synchronous `forwardWebhook` path byte-for-byte.

**Rejected.** (a) Embedding inbox logic inline in `createIncomingHandler`: the
handler is already 240 lines with five security gates; adding persistence,
batching and a dispatch loop inline would make it untestable and would force
every handler test to stub a filesystem. (b) Always-on inbox with a
"compatibility mode": the feature is explicitly opt-in for operators — an
always-on inbox writes `.runtime/inbound/` files on every existing deployment
with zero operator consent, and changes the timing profile of every shipped
bridge. (c) A separate daemon process: one more thing to run, and the
single-flight dispatcher must share the WS handler's process anyway to see
events the moment they arrive.

**Consequence.** One env var gates the whole feature; every existing test and
deployment is untouched; the inbox module is unit-testable with injected
`now` and a temp dir, exactly like the outbox store's tests.

## ADR-RID-002 — The inbox is per-message files plus one watermark file, using
  the repo's proven atomic rename discipline (no SQLite, no native deps)

**Decision.** Layout is exactly `<inboxDir>/<safe_msg_id>.json` (one file per
message, `0600`) plus `<inboxDir>/watermark.json` (the sweep cursor, `0600`),
under a `0700` directory. Writes use the proven pattern from
`src/hitl-store.mjs:730-800` / `src/outbox-store.mjs:388-433`:
`mkdirSync(dir, { recursive: true, mode: 0o700 })` + `openSync(temp, 'wx',
0o600)` + `writeFileSync` + `renameSync(temp, target)` (rename is atomic on
the same filesystem and REPLACES the target — unlike the outbox's
`linkSync`, which needs immutable revisions; a message record is a single
mutable state machine, so rename is the correct primitive), then a mandatory
post-write re-read to confirm the on-disk state is what the writer intended.
Directory `0700` / file `0600`, hard cap on record bytes
(`INBOUND_MAX_RECORD_BYTES = 256_000`, mirroring
`OUTBOX_MAX_ENTRY_BYTES`), and lockless CAS via a per-file
`state_version` integer: a stale writer's rename still lands, but the
re-read compares the writer's expected version and a mismatch is reported as
a conflict rather than silently overwriting a newer state.

**Rejected.** (a) SQLite / better-sqlite3: a native dependency for a
single-host inbox is a supply-chain and build burden the repo has
deliberately avoided since v0.6.1 (zero-dependency is a stated design rule of
`src/config.mjs`). (b) One big JSON file for the whole inbox: rewrites the
file on every message — the exact contention the HITL store moved away from in
v0.6.1. (c) Immutable per-revision files like the outbox: the inbox record is
a small state machine (`received` → `dispatched` → `acked`) that always
mutates in place; revision files would churn disk on every dispatch retry
with no reader benefit. (d) `linkSync` hard-link CAS: `renameSync` is
simpler for single-writer-per-record state and is what the audit log's
claim files already use (`src/audit-metrics.mjs:677-684`).

**Consequence.** The inbox needs zero new dependencies, inherits a pattern
three shipped modules already prove, and every write is atomic (a crash mid-
write leaves a `.tmp-*` file that GC reclaims, never a truncated record).

## ADR-RID-003 — State machine `received` → `dispatched` → `acked` plus
  `dead_letter`, with idempotent enqueue keyed by `message_id`

**Decision.** Each record carries `message_id`, `chat_id`, `chat_type`,
`sender_open_id`, `message_type`, `text`, `root_id`, `parent_id`,
`received_at`, `state`, `attempts`, `max_retries`, `dispatched_at`,
`acked_at`, `dead_letter_at`, `last_error` (scrubbed), and `state_version`.
Transitions are fail-closed on illegal ones (`INBOX_INVALID_TRANSITION`):
`enqueue` on an existing `message_id` is idempotent — it returns the existing
record and never creates a second file; `markDispatched` requires
`state === 'received'`; `ack` requires `state === 'dispatched'`; a retry
that exhausts `attempts >= max_retries` moves the record to `dead_letter`
(with `dead_letter_at` and the scrubbed final error) and the record is then
terminal — never re-dispatched, never silently dropped.

**Rejected.** (a) A single `pending|done` boolean: it cannot express "the
webhook said 200 but the agent never ACKed", which is the exact gap this
feature closes. (b) Free-form state strings: the four states are a closed
set, pinned in tests, and illegal transitions must fail closed. (c) Re-enqueue
on retry: retries advance `attempts` on the SAME record so the retry
schedule and the dead-letter bound are auditable per message.

**Consequence.** The inbox answers "did the agent actually process this
message?" with a persisted, auditable `acked_at`, and the dead-letter bound is
a config number, not a hope.

## ADR-RID-004 — Backward compatibility is byte-for-byte when unconfigured:
  the inbox path is a strict superset of today's direct-forward path

**Decision.** When `AGENT_LARK_INBOUND_INBOX_DIR` is unset, `loadConfig`
leaves `inboundInboxDir === null`, `createIncomingHandler` skips every inbox
call, and the handler body is today's sequence unchanged (gates →
merge_forward → media → ack reaction → `buildIncomingMessagePayload` →
`forwardWebhook` → result). The webhook payload shape is identical. When the
inbox IS configured, the handler persists first and returns early, and the
batch payload is a SUPERSET: the existing top-level fields
(`sender_open_id`, `chat_id`, `message_id`, `root_id`, `message_type`,
`text`, `received_at`) keep their meaning (first message of the batch /
chat summary) and a new `messages: [...]` array carries every batched record
with the same per-message fields. Both `generic` and `orca-inbound`
adapters receive the batch shape unchanged through their existing
`format(payload, context)` seam.

**Rejected.** (a) Changing the payload shape unconditionally: every existing
webhook receiver would see a new field with no migration path. (b) A new
`AGENT_WEBHOOK_FORMAT=batched` value: format selects an adapter; batching is
an inbox concern — one more format string to document and validate for a
concern that already has its own env var. (c) Dropping the top-level fields
in favor of `messages[]` only: receivers that read `text` directly (the
shipped `formatOrcaInboundPayload` consumers do) would break.

**Consequence.** The 1 207-test floor is the regression proof: an
unconfigured bridge cannot change behavior, and a configured bridge only
ADDS fields to the payload it already sends.

## ADR-RID-005 — Coalescing window merges same-chat bursts into one batch;
  `0` disables coalescing; the window is config, not a heuristic

**Decision.** `AGENT_LARK_INBOUND_COALESCE_MS` defaults to `1500` ms when
the inbox is enabled and `0` when it is not. With coalescing on, the handler
enqueues the message, then waits for the window to close (injectable `sleep`)
before the dispatcher forms the batch: every `received` record for the same
`chat_id` that arrived inside the window becomes one `messages[]` entry. The
window is per-chat (a burst in chat A never delays chat B's batch). A
message that arrives alone still ships as a one-element batch — the receiver
sees the same shape it always saw, plus an array.

**Rejected.** (a) Fixed-shape batching (e.g. always 10): a 3-message burst
waits for 7 more that never come, and a 40-message burst becomes 4 batches
anyway. (b) Time-windowless batching by count: bursts are a TIME phenomenon
(rapid messages), not a count phenomenon. (c) Coalescing when the inbox is
disabled: batching without durability would make a crash lose MORE messages
than today (a batch is one unit of loss), so batching is strictly tied to
the inbox being enabled.

**Consequence.** Operators get one knob (`0` = today's per-message behavior
even with the inbox on), bursts collapse into one webhook call, and the
default 1500 ms is documented in `.env.example` and README.

## ADR-RID-006 — Single-flight per-chat dispatch; HTTP 200 never marks `acked`

**Decision.** One in-flight dispatch per `chat_id` at any instant (a
`Map<chatId, Promise>` inside the dispatcher; a second batch for the same
chat queues behind the first rather than racing it). Dispatch marks records
`dispatched` only AFTER the webhook POST returns 2xx — and even then it does
NOT mark `acked`. `acked` is written only by the explicit E2E ACK path:
`ackInboundMessages(ids)` from the library, or `agent-lark-reply.mjs`
auto-acking the inbound record whose `message_id` equals the replied-to
message when the inbox is configured, or the standalone
`--ack-message-id <om_...>` flag. A batch whose records are still
`dispatched` after `AGENT_LARK_INBOUND_ACK_TIMEOUT_MS` (default `60000` ms)
is retried with capped exponential backoff
(`AGENT_LARK_INBOUND_ACK_TIMEOUT_MS` × 2^(attempt−1), capped at
`AGENT_LARK_INBOUND_MAX_RETRIES`, default `5`).

**Rejected.** (a) Marking `acked` on HTTP 200: that is receiver-receipt, not
agent-action — the exact confusion this feature exists to remove. (b)
Unbounded retries: a permanently broken agent would retry forever and grow
the inbox without bound. (c) A global single-flight lock: two chats'
batches are independent; serializing them would head-of-line block chat B
behind chat A's slow webhook.

**Consequence.** Delivery is at-least-once with an auditable bound, the
per-chat serialization is testable with an injectable clock, and "the agent
processed it" is a persisted fact, not an inference from an HTTP status.

## ADR-RID-007 — E2E ACK is a library API plus two CLI surfaces, never a
  webhook receiver contract change

**Decision.** `ackInboundMessages({ inbox, messageIds, now })` is exported
from `src/inbound-inbox.mjs` (and re-exported from `src/index.mjs`): it
moves the named records `dispatched` → `acked` idempotently (an already-
`acked` or `received` record is reported, not rejected; an unknown
`message_id` is reported as unknown). `bin/agent-lark-reply.mjs` gains
(a) auto-ack: when `--message-id <om_...>` succeeds AND the inbox is
configured, the CLI acks that exact inbound record after a successful
delivery (best-effort — an ack failure never fails the reply) and (b) a
standalone `--ack-message-id <om_...>` flag that acks without sending
anything (requires the inbox to be configured; exits 2 with a clear message
otherwise). No webhook receiver is asked to call back — the ACK is a
first-class library + CLI surface, so the agent's own reply is the ACK
signal.

**Rejected.** (a) A receiver callback endpoint ("POST /ack"): that is a new
outbound contract on every receiver, and receivers are third parties the
repo does not control. (b) Polling `im.message.list` to infer ACK: reading
chat history cannot distinguish "processed" from "received". (c) Auto-ack
without the inbox configured: there would be no record to ack, so the flag
is inert-by-config and fails closed with an explanatory exit-2 message.

**Consequence.** The ACK is where the agent already proves action — its own
successful reply — and both surfaces are additive flags/exports that cannot
change unconfigured behavior.

## ADR-RID-008 — Watermark reconciliation sweep reuses every existing
  security gate; `im.message.list` is read-only and strictly cursor-bounded

**Decision.** `AGENT_LARK_INBOUND_SWEEP_MS` (default `60000` ms when the
inbox is enabled and sweeping is on; `0` disables) drives a sweep that, on
startup, WS `onReconnected`, and every interval, calls read-only
`client.im.message.list({ params: { container_id_type: 'chat',
container_id: <chat_id>, start_time: <watermark>, sort_type:
'ByCreateTimeAsc', page_size: 50 } })` for every allowlisted chat, pages
until `has_more` is false, and re-enqueues any message whose `create_time`
is strictly newer than the watermark AND that passes the identical inbound
gate sequence (sender allowlist via `sender.id`/`sender.sender_type`,
chat allowlist, group-mention requirement, `message_id` dedup against the
inbox). The watermark advances to the newest `create_time` seen ONLY after
the sweep's enqueues succeed, so a crashed sweep re-reads the same window
on the next run (at-least-once, idempotent enqueue makes that safe).

**Rejected.** (a) Sweeping without gates: a sweep that re-enqueues
unauthorized messages would bypass the fail-closed posture the whole
handler is built on — the sweep is a delivery path, not a security
exception. (b) Advancing the watermark before enqueue: a crash between the
two loses the recovered messages permanently. (c) Unbounded paging: a
chat with 10 000 messages would read the entire history on every sweep;
the cursor + `has_more` loop is bounded and the window is strictly
newer-than-watermark. (d) Sweeping when the inbox is disabled: there is
nothing to reconcile into, so the sweep is strictly tied to the inbox.

**Consequence.** WS gaps become recoverable, the sweep is a pure
consumer of the existing gates (one code path, two entry points — WS event
and sweep record), and the watermark is a persisted cursor that survives
restarts.

## ADR-RID-009 — Bounded retention GC plus secret-scrubbed error persistence

**Decision.** `AGENT_LARK_INBOUND_RETENTION_MS` (default `86_400_000` ms =
24 h) bounds the inbox: `gc(now)` removes `acked` records older than the
retention window (terminal `dead_letter` records are retained longer —
default 7× retention — so a dead message stays auditable) and reclaims
orphan `.tmp-*` files older than 10 minutes (mirroring
`ORPHAN_TMP_MAX_AGE_MS` in the outbox store). Every error string persisted
into a record (`last_error`, dead-letter reason) is scrubbed with the
configured service secrets (`webhookUrl`, `appSecret`, `appId` — the same
triple `createOutboxStore` scrubs) before write, and inbox records never
carry the webhook URL at all.

**Rejected.** (a) Unbounded retention: the inbox is a queue, not an archive —
an unbounded queue grows forever on a chatty deployment. (b) Scrubbing only
log lines: an unscrubbed `last_error` containing the webhook URL or an
app secret is exactly the leak class `check-leaks.mjs` and the outbox store
exist to prevent. (c) GC'ing `dead_letter` with `acked`: dead letters are
the operator's evidence for "the agent never processed these" — GC'ing them
at the same bound as successful acks deletes the audit trail.

**Consequence.** Disk use is bounded by config, the leak surface is closed
at the write path (not just at log time), and dead letters outlive
successful acks.

## ADR-RID-010 — PR #24's P2 is a scoped two-line-equivalent fix inside
  `capBlocksAtSchemaLimit`; the schema limit stays 64

**Decision.** `capBlocksAtSchemaLimit` keeps its contract (final count
never exceeds `MAX_BLOCKS = 64`, `actions` always preserved, merged markdown
tail capped at `maxMarkdown`) and gains the behavior its comment already
promises: non-markdown blocks in the overflow tail are preserved, not
dropped. Concretely the overflow tail keeps, in order, every non-markdown
block verbatim (`image`, `table`, `metric_row`, `review_bug_matrix`,
`checklist`, `diff_summary`) after the merged markdown collapsible, still
inside the 64-block budget — the markdown-merge slot count is reduced to
make room (the merged tail collapsible is emitted only when the overflow
actually contains markdown; an overflow of pure non-markdown blocks emits
them verbatim with no merged collapsible at all). `validateBlocks` stays
`true` on the output and `actions` stays last.

**Rejected.** (a) Raising `MAX_BLOCKS`: the schema limit is a Feishu card
shape constraint pinned across the shipped tree. (b) Dropping the merged
tail entirely to make room: that would regress the markdown-overflow
behavior PR #24's earlier rounds deliberately built. (c) Reordering blocks
to fit: reordering changes card semantics; preserving is strictly better
than reordering.

**Consequence.** The comment and the code agree, tiny-profile overflow
loses no `image`/`table`/`metric_row` evidence, and the existing
64-block / actions-preserved assertions stay green.
