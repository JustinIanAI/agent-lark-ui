# 01 — Architecture Decisions (ADR-RID-001..ADR-RID-012)

- **Feature**: `reliable-inbound-delivery`
- **Status**: DRAFT (pending human Gate 1 approval; NOT self-approved)
- **Base**: `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc` (`v0.9.0`)
- **Revision**: Round 4 review closure (Codex REQUEST_CHANGES — 1 P0 + 1 P1 +
  1 P2, all closed inside the capsule; see `05-evidence.md` §0)

Every decision below is locked with a deterministic choice and the reason it
was chosen over the rejected alternative. No unresolved alternatives remain.

## ADR-RID-001 — Split the durable inbox (new module) from the bridge wiring;
  opt-in via a single env var whose absence preserves today's behavior exactly

**Decision.** `src/inbound-inbox.mjs` is a standalone zero-dependency module
(like `outbox-store.mjs` / `feed-dedup.mjs`): a factory
`createInboundInbox({ dir, now, scrubber, maxRetries, ackTimeoutMs,
retentionMs })` returning `{ enqueue, claimBatch, markDispatched, releaseClaim,
reclaimExpiredLease, requeueUnacked, ack, markDeadLetter, claimEnrichment,
completeEnrichment, failEnrichment, listByChat, sweepCursor, gc, status }`. The
bridge (`src/bridge.mjs`) constructs it ONLY when `config.inboundInboxDir` is
set; otherwise the inbox is absent and the handler runs today's synchronous
`forwardWebhook` path byte-for-byte.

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

## ADR-RID-002 — The inbox uses immutable per-revision files published with
  `linkSync` CAS — the repo's real atomic primitive (no rename, no SQLite)

**Decision.** Layout is `<inboxDir>/i-<sha256_hex(canonicalJSON([message_id]))>.r<NNNNNN>.json`
(one immutable revision file per state change, mode `0600`) plus
`<inboxDir>/watermarks/<sha256_hex(chat_id)>.json` (one per-chat sweep
cursor, `0600`), under a `0700` directory. Writes use the EXACT primitive
`src/outbox-store.mjs:388-433` (`publish`) and `src/hitl-store.mjs:796-830`
(`#publishRevision`) already prove:
`mkdirSync(dir, { recursive: true, mode: 0o700 })` + `openSync(temp, 'wx',
0o600)` + `writeFileSync` + `fsyncSync` + `linkSync(temp, target)` —
`linkSync` is the kernel-atomic primitive: if the target already exists the
call fails with `EEXIST` and NOTHING is clobbered, so two concurrent writers
can never overwrite each other. The writer then re-reads the highest
revision (mandatory post-link re-scan, exactly like the outbox store) and
reports `{ ok: false, conflict: true }` when the on-disk state is not what
it intended; the caller re-reads the winner's revision and retries or fails
closed. A state transition is therefore: read highest revision → validate
the expected pre-state → build revision N+1 → `linkSync` → re-read. A stale
writer loses the CAS race, never a silent overwrite.

File names are SHA-256 hashes of canonical JSON (never the raw id), so
distinct ids can never collide and no reserved name (`watermark.json`,
`.tmp-*`, `watermarks/`) is reachable from any id shape. `message_id` is
shape-validated before hashing (non-empty string, ≤ 256 chars, no control
characters) — `INBOX_INVALID_MESSAGE_ID` otherwise. Hard cap on record bytes
(`INBOUND_MAX_RECORD_BYTES = 256_000`, mirroring `OUTBOX_MAX_ENTRY_BYTES`).

**Rejected.** (a) `renameSync` + re-read (the Round 1 draft): `rename` is an
UNCONDITIONAL replace — two writers that both read v1 both rename v2 and the
later writer silently clobbers the earlier one, and both re-reads then agree
on v2 and report success. That is not CAS; it is last-writer-wins, and it
breaks idempotence and the single-flight guarantee in `04-contract.md`.
(b) SQLite / better-sqlite3: a native dependency for a single-host inbox is a
supply-chain and build burden the repo has deliberately avoided since v0.6.1
(zero-dependency is a stated design rule of `src/config.mjs`). (c) One big
JSON file for the whole inbox: rewrites the file on every message — the
exact contention the HITL store moved away from in v0.6.1. (d) Raw-id file
names: non-injective sanitization collides distinct ids and can reach
reserved names.

**Consequence.** The inbox inherits the exact primitive three shipped
modules prove (true CAS, EEXIST conflict, mandatory re-scan), concurrent
writers lose races instead of corrupting state, and the CAS is testable
with two REAL concurrent writers (RED tests spawn two inboxes on one dir
and interleave writes — not a sequentially constructed "external v2").

## ADR-RID-003 — State machine with explicit lease/in-flight, plus a
  background-enrichment stage; idempotent enqueue keyed by `message_id`

**Decision.** Each record carries `message_id`, `chat_id`, `chat_type`,
`sender_open_id`, `message_type`, `text`, `root_id`, `parent_id`,
`received_at`, `state`, `attempts`, `max_retries`, `state_version`,
`batch_id`, `lease_id`, `lease_expires_at`, `dispatched_at`, `acked_at`,
`dead_letter_at`, `last_error` (scrubbed), `enrichment`
(`pending` | `claimed` | `done` | `failed` — claimed = the enrichment lease,
fenced by `enrichment_lease_id` + `enrichment_lease_expires_at`, with
`enrichment_attempts` counting attempts, bounded by `max_retries`),
`attachments`, `enriched_at`, `enrichment_error` (scrubbed). States:
`received` → `in_flight` →
`dispatched` → `acked`, plus terminal `dead_letter`.

The locked migration matrix (every row is a CAS-published revision; illegal
transitions throw `INBOX_INVALID_TRANSITION`):

```
enqueue            (none)        → received            idempotent by message_id
claimBatch         received      → in_flight          claim + lease (dispatcher)
markDispatched     in_flight     → dispatched         webhook returned 2xx
releaseClaim       in_flight     → received           non-2xx / crash recovery
reclaimExpiredLease in_flight    → received           expired lease (recovery)
requeueUnacked     dispatched    → received           ACK timeout passed (P1-1)
                                                     re-derives the batch_id of
                                                     its EXACT unacked membership (P0-1)
ack                dispatched    → acked             explicit E2E ACK
markDeadLetter     received|in_flight|dispatched → dead_letter   bound exhausted
gc                 acked|dead_letter  (file removed)            retention
--- enrichment (delivery state untouched) ---
claimEnrichment    enrichment pending  → claimed    enrichment lease
completeEnrichment enrichment claimed → done        text/attachments applied
failEnrichment     enrichment claimed  → pending    transient: attempts <
                                       max_retries, re-queued for retry
failEnrichment     enrichment claimed  → failed     terminal: attempts >=
                                       max_retries (record still dispatches)
```

`enqueue` on an existing `message_id` returns the existing record and never
creates a second file. A retry is NOT a re-enqueue: the dispatcher
`claimBatch`s (`received` → `in_flight`), attempts the webhook, and on a
non-2xx `releaseClaim`s (`in_flight` → `received`, `attempts` advanced) so
the ack-timeout retry loop only ever sees `received`/`in_flight` records —
a record is never marked `dispatched` before its POST returns 2xx, so a
crash between claim and POST cannot leave an unsent message marked as
sent. `attempts` counts POST attempts; `max_retries` counts ADDITIONAL
attempts after the first (repo convention: `maxRetries = 0` means one
attempt, no retries — matching `DEFAULT_WEBHOOK_MAX_RETRIES` semantics).
Exhaustion (`attempts > max_retries`) moves the record to terminal
`dead_letter` with the scrubbed final error.

The unacked-retry leg is one explicit transition (P1-1): a record that
stays `dispatched` past the ack timeout is `requeueUnacked`-ed back to
`received` — it does NOT re-claim (the dispatcher's next tick re-claims,
so a crash between requeue and re-claim leaves `received`, which is
retryable); `attempts` increments per re-dispatch;
`maxRetries = 0` means the failed first dispatch is straight to
`dead_letter` (one attempt total).

**The key is derived from the exact dispatched payload (P0-1):** the
`Idempotency-Key` invariant is per-payload, not per-record-key.
`batch_id = sha256Hex(canonicalJSON([chat_id, ...sorted message_ids]))`
is derived from the EXACT members being dispatched, so a key is never
reused for a changed payload. Two cases, both closed: (1) a FULL-batch
retry with no partial ACK re-derives the same `message_ids`, the SAME
`batch_id` and the SAME `Idempotency-Key`; (2) after a PARTIAL ACK (m1
acked, m2 unacked), `requeueUnacked` re-queues only the remaining unacked
subset `[m2]`, a strictly smaller payload that derives a FRESH
`batch_id` / `Idempotency-Key` for that exact subset — never the old
key, never a mixed payload. The requeued records carry the derived
identity of their EXACT re-queued membership, and a re-claim re-derives
it again, so the receiver always sees one stable key per distinct payload.

**The group lock keeps a requeued batch's membership fixed (P1-1):** a
requeued batch is a FIXED membership set. `claimBatch` partitions a
chat's claimable records by existing non-null `batch_id` and claims each
partition as ONE group under that `batch_id` — so a full-batch requeue
re-dispatches with the exact same members and the exact same
`Idempotency-Key`. A message that arrives AFTER the requeue (a
`received` record with NO `batch_id`) is NEVER merged into the requeued
group; it forms its own new batch. Membership of a requeued batch is
immutable from requeue to re-dispatch.

**Rejected.** (a) The Round 1 draft's `received → dispatched` with
pre-POST `markDispatched`: a crash between the mark and the POST persists an
unsent message as `dispatched` — the exact loss the feature exists to
prevent. (b) Retrying by re-enqueue: the retry schedule and dead-letter
bound would be unauditable per message. (c) A single `pending|done`
boolean: cannot express "the webhook said 200 but the agent never ACKed".
(d) Free-form state strings: the five states are a closed set, pinned in
tests.

**Consequence.** The inbox answers "did the agent actually process this
message?" with a persisted `acked_at`, every crash window leaves the record
in a state that is either retryable or explicitly terminal, and the
dead-letter bound is a config number, not a hope.

## ADR-RID-004 — Backward compatibility is byte-for-byte when unconfigured:
  the inbox path is a strict superset of today's direct-forward path

**Decision.** When `AGENT_LARK_INBOUND_INBOX_DIR` is unset, `loadConfig`
leaves `inboundInboxDir === null`, `createIncomingHandler` skips every inbox
call, and the handler body is today's sequence unchanged (gates →
merge_forward → media → ack reaction → `buildIncomingMessagePayload` →
`forwardWebhook` → result). The webhook payload shape is identical. When the
inbox IS configured, the batch payload is a SUPERSET: the existing top-level
fields (`sender_open_id`, `chat_id`, `message_id` (first message), `root_id`,
`message_type`, `text` (first message), `received_at` (earliest)) keep their
meaning and a new `messages: [...]` array carries every batched record with
the same per-message fields. Both `generic` and `orca-inbound` adapters
carry the complete batch: `src/adapters/orca-inbound.mjs` is EDITED in
Slice 1 (Round 1 P0-2) because today's `formatOrcaInboundPayload`
(`src/adapters/orca-inbound.mjs:34-49`) rebuilds the payload field-by-field
and would silently drop `messages[]` — the edit copies `messages` through
(and keeps every existing field), so both formats deliver the full batch.

**Rejected.** (a) Changing the payload shape unconditionally: every existing
webhook receiver would see a new field with no migration path. (b) A new
`AGENT_WEBHOOK_FORMAT=batched` value: format selects an adapter; batching is
an inbox concern — one more format string to document and validate for a
concern that already has its own env var. (c) Dropping the top-level fields
in favor of `messages[]` only: receivers that read `text` directly (the
shipped `formatOrcaInboundPayload` consumers do) would break. (d) Leaving
`orca-inbound.mjs` unedited: the adapter silently drops every batched
message but the first — a delivery bug, not a compatibility choice.

**Consequence.** The 1 207-test floor is the regression proof: an
unconfigured bridge cannot change behavior, and a configured bridge only
ADDS fields to the payload it already sends — in BOTH formats.

## ADR-RID-005 — Coalescing window merges same-chat bursts into one batch;
  `0` disables coalescing; the window is config, not a heuristic

**Decision.** `AGENT_LARK_INBOUND_COALESCE_MS` is `null` when the inbox is
disabled and defaults to `1500` ms when the inbox is enabled; `0` (only
reachable when enabled) disables coalescing — one webhook call per message
(a one-element `messages[]` batch shape is still sent, so the receiver's
parse path never changes). With coalescing on, the handler enqueues the
message, then waits for the per-chat window to close (injectable `sleep`)
before the dispatcher forms the batch: every `received` record for the same
`chat_id` that arrived inside the window becomes one `messages[]` entry. The
window is per-chat (a burst in chat A never delays chat B's batch).

**Rejected.** (a) Fixed-shape batching (e.g. always 10): a 3-message burst
waits for 7 more that never come, and a 40-message burst becomes 4 batches
anyway. (b) Time-windowless batching by count: bursts are a TIME phenomenon
(rapid messages), not a count phenomenon. (c) Coalescing when the inbox is
disabled: batching without durability would make a crash lose MORE messages
than today (a batch is one unit of loss), so batching is strictly tied to
the inbox being enabled. (d) Saying "default 0 when disabled" (the Round 1
draft): `0` is a meaningful in-config value (disabled-coalescing); the
unconfigured value is `null` so "absent" and "explicitly off" stay
distinguishable in `describeConfig`.

**Consequence.** Operators get one knob (`0` = per-message dispatch even
with the inbox on), bursts collapse into one webhook call, and the default
1500 ms is documented in `.env.example` and README.

## ADR-RID-006 — Single-flight per-chat dispatch via persisted leases;
  HTTP 200 never marks `acked`

**Decision.** One in-flight dispatch per `chat_id` at any instant (a
`Map<chatId, Promise>` inside the dispatcher; a second batch for the same
chat queues behind the first rather than racing it). Dispatch is
`claimBatch` (`received` → `in_flight`, persisted lease) → webhook POST →
`markDispatched` (`in_flight` → `dispatched`) ONLY on 2xx; a non-2xx or a
crash `releaseClaim`s / `reclaimExpiredLease`s back to `received`. `acked`
is written only by the explicit E2E ACK path. `batch_id` is
`sha256Hex(canonicalJSON([chat_id, ...sorted message_ids]))` — derived
from the EXACT dispatched members, never caller-supplied, so the webhook
carries a STABLE `Idempotency-Key` (`inbound:<batch_id>`) for that one
payload on every attempt, letting receivers deduplicate (P0-1: a
full-batch retry re-derives the same key because its `message_ids` are
unchanged; a partially-ACKed batch re-queues only its remaining unacked
subset, whose smaller payload derives a FRESH key — a key is never
reused for a changed payload). A batch whose records stay
`dispatched` after `AGENT_LARK_INBOUND_ACK_TIMEOUT_MS` (default `60000` ms)
is retried through the ONE explicit transition `requeueUnacked`
(`dispatched` → `received`; it does not re-claim — the dispatcher's
next tick re-claims, so a crash between requeue and re-claim leaves
`received`, which is retryable), with capped exponential backoff
(`ackTimeoutMs` × 2^(attempt−1), capped at
`AGENT_LARK_INBOUND_MAX_RETRIES` ADDITIONAL attempts, default `5`;
`maxRetries = 0` = one attempt total — the failed first dispatch is
straight to `dead_letter`, matching the repo's retry convention).
`requeueUnacked` on a non-`dispatched` record throws
`INBOX_INVALID_TRANSITION`.
A chat's slow batch never blocks another chat's batch (per-chat
single-flight, not a global lock).

**Rejected.** (a) Marking `acked` on HTTP 200: that is receiver-receipt, not
agent-action — the exact confusion this feature exists to remove. (b)
Unbounded retries: a permanently broken agent would retry forever and grow
the inbox without bound. (c) A global single-flight lock: two chats'
batches are independent; serializing them would head-of-line block chat B
behind chat A's slow webhook. (d) In-memory-only leases: a crash would lose
the in-flight marker and a recovered dispatcher could double-send; the
lease is persisted and fenced by `lease_id` + `lease_expires_at` exactly
like the outbox store's.

**Consequence.** Delivery is at-least-once with an auditable bound, the
per-chat serialization is testable with an injectable clock, retries are
receiver-deduplicable by a stable key, and "the agent processed it" is a
persisted fact, not an inference from an HTTP status.

## ADR-RID-007 — E2E ACK is a library API plus two CLI surfaces, never a
  webhook receiver contract change

**Decision.** `ackInboundMessages({ inbox, messageIds, now })` is exported
from `src/inbound-inbox.mjs` (and re-exported from `src/index.mjs`). The
locked return envelope (P2-3):

```
{ ok: true,
  acked:        string[],   // dispatched → acked this call
  already_acked:string[],   // already acked before this call
  received:     string[],   // still received/in_flight — not acked,
                           // not rejected
  dead_letter:  string[],   // terminal dead_letter — acking them is a
                           // successful no-op
  unknown:      string[],   // no record for this message_id
  errors:       { message_id, code }[] }   // per-record failures
```

Terminal semantics (P2-1): `ack` on a `dead_letter` record is a successful
no-op — the id lands in `dead_letter` (never `acked`, never `errors`);
`ack` on `acked` → `already_acked`; `ack` on `received`/`in_flight` →
`received`. Every id lands in exactly one bucket. Idempotent-success `ok`
semantics (P2-1): `ok` is true iff NO unexpected failure occurred — a
fully-idempotent call (everything already `acked`, or everything
`dead_letter`) is `ok: true` and the CLI exits 0; CAS failures land in
`errors` and force `ok: false`.

Each record transition is its own atomic CAS (partial success is the
aggregate of per-record outcomes; a record that fails CAS is reported in
`errors` and left untouched). `bin/agent-lark-reply.mjs` gains
(a) auto-ack: when `--message-id <om_...>` succeeds AND the inbox is
configured, the CLI acks that exact inbound record after a successful
delivery (best-effort — an ack failure never fails the reply) and (b) a
standalone `--ack-message-id <om_...>` flag that acks without sending.
CLI conflict rules (locked): `--ack-message-id` is mutually exclusive with
`--message-id`, `--chat-id`, `--text`, `--text-file` and `--dry-run`
(any combination exits 2 `USAGE` before any Feishu call); it requires the
inbox to be configured, else exit 2 `INBOX_NOT_CONFIGURED`. No webhook
receiver is asked to call back — the ACK is a first-class library + CLI
surface, so the agent's own reply is the ACK signal.

**Rejected.** (a) A receiver callback endpoint ("POST /ack"): that is a new
outbound contract on every receiver, and receivers are third parties the
repo does not control. (b) Polling `im.message.list` to infer ACK: reading
chat history cannot distinguish "processed" from "received". (c) An
undefined envelope: the Round 1 draft promised "already-acked / received /
unknown are reported" with only a `{ ok, acked, unknown }` example —
implementations and tests would diverge on the same invariant. (d)
Auto-ack without the inbox configured: there would be no record to ack, so
the flag is inert-by-config and fails closed with an explanatory exit-2
message.

**Consequence.** The ACK is where the agent already proves action — its own
successful reply — the envelope is total and tested, and both surfaces are
additive flags/exports that cannot change unconfigured behavior.

## ADR-RID-008 — Watermark reconciliation sweep: per-chat cursors, chat
  discovery from the inbox, shared gates; `im.message.list` is read-only

**Decision.** `AGENT_LARK_INBOUND_SWEEP_MS` (default `60000` ms when the
inbox is enabled and sweeping is on; `0` disables) drives a sweep that, on
startup, WS `onReconnected`, and every interval, walks ONE cursor per chat:
`<inboxDir>/watermarks/<sha256(chat_id)>.json`. Chat discovery is the UNION
of (a) `config.allowedChatIds` when non-empty and (b) every `chat_id` that
appears in a persisted inbox record (scanned from the inbox directory) —
there is no other chat enumeration source. **First-cursor bootstrap
(P1-3):** a chat with no persisted cursor is swept ONCE with a bounded
bootstrap window (`start_time = now −
`AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS`, default 24 h; `0` disables the
look-back) — never the whole account history — after which the chat's
cursor exists and every later sweep is strictly newer-than-cursor. A chat
in NEITHER discovery source is never swept at all.
each discovered chat the sweep calls read-only
`client.im.message.list({ params: { container_id_type:
'chat', container_id: <chat_id>, start_time: <cursor>, sort_type:
'ByCreateTimeAsc', page_size: 50 } })` — **bounded paging (P2-2):** at
most `AGENT_LARK_INBOUND_SWEEP_MAX_PAGES` pages per chat per sweep
(default 20), a repeated `page_token` aborts that chat's sweep without
advancing its cursor, a page read failure likewise aborts — never a
hang — normalizes each item (`msg_type`/`body.content`/`sender.id`/
`sender.sender_type`/`create_time`/`mentions` → the WS-event shape the
shared gate function consumes), and re-enqueues any message whose
`create_time` is strictly newer than the cursor AND that passes the
IDENTICAL shared gate sequence: (1) `sender.sender_type === 'user'`
(bot self-filter), (2) empty `allowedOpenIds` rejects (fail-closed
discovery log), (3) sender allowlist via `sender.id`, (4) chat
allowlist, (5) group-mention requirement — the SDK list item DOES carry
`mentions` (`types/index.d.ts:264068-264073`), so the normalized record
carries the real evidence and the gate runs the SAME `hasBotMention`
check the WS path uses: a sweep-recovered GROUP message WITH bot-mention
evidence is enqueued, one WITHOUT is DROPPED (fail-closed; never
guessed), (6) `message_id` dedup against the inbox. The per-chat cursor
advances to the newest `create_time` seen ONLY after that chat's
enqueues succeed, so a crashed sweep re-reads the same window
(at-least-once; idempotent enqueue + hash-named files make that safe).

**Rejected.** (a) A single scalar watermark shared by all chats: a fast
chat's cursor would skip a slow chat's not-yet-processed window — the
Round 1 draft's shape. (b) Sweeping without gates: a sweep that re-enqueues
unauthorized messages would bypass the fail-closed posture the whole
handler is built on — the sweep is a delivery path, not a security
exception. (c) Advancing the cursor before enqueue: a crash between the
two loses the recovered messages permanently. (d) Unbounded paging: a
chat with 10 000 messages would read the entire history on every sweep;
the cursor + `has_more` loop is bounded and the window is strictly
newer-than-cursor. (e) Sweeping chats absent from BOTH discovery
sources: no enumeration source exists for "all chats"
(`im.message.list` needs a `container_id`), so sweeping unseen chats would
mean sweeping the entire account history — discovery from the persisted
inbox is the only bounded source (a chat IN either source gets the bounded
first-cursor bootstrap above). (f)
Recovering group messages without mention evidence: unverifiable
authorization is a fail-closed drop, not a guess.

**Consequence.** WS gaps become recoverable per chat, the sweep is a pure
consumer of the existing gates (one shared gate function, two entry points
— WS event and sweep record), cursors survive restarts, and no gate is
bypassed by reconciliation.

## ADR-RID-009 — Persist-first is fast-persist of the RAW event, then
  background enrichment, then dispatch

**Decision.** The handler persists the RAW inbound event (gates passed →
`enqueue` with `enrichment: 'pending'`, the raw `message_type` / `text` /
content fields, AND the immutable snapshot `raw_content` + the event's
`mentions`) and returns `{ status: 'persisted' }` immediately — no
network call inside the handler, well under 50 ms. Enrichment is an
explicit three-step CAS API (P1-2): `claimEnrichment` (`pending` →
`claimed`, enrichment lease, `enrichment_attempts` incremented),
`completeEnrichment` (`claimed` → `done`, CAS-updates `text` /
`attachments` / `enriched_at`), `failEnrichment` (`claimed` →
`pending` while `enrichment_attempts < max_retries` — the TRANSIENT
failure: the scrubbed `enrichment_error` is persisted and the record is
re-queued for retry, re-claimed by the background enrichment task on the
next tick; `claimed` → `failed` when `enrichment_attempts >= max_retries`
— the TERMINAL failure) — rebuilt from `raw_content` (image download
needs the raw `image_key`; merge_forward expansion needs the raw keyed
content), bounded by the same `max_retries`; a terminal `failed`
enrichment stays `failed` and the record STILL dispatches with the raw
text plus an explicit failure note (fail-graceful, matching today's
`expandMergeForward` fallback posture). The dispatcher only dispatches
records with `enrichment: 'done'` or `enrichment: 'failed'` — never
`pending` or `claimed` (a pending/claimed record waits for its
enrichment slot; crash recovery re-claims claimed enrichments on the
next tick; a transiently-failed `pending` enrichment is re-claimed by
the background enrichment task on the next tick).

**Rejected.** (a) Enriching inside the handler before persisting: the
`<50ms` fast ACK and AC-06 die on merge_forward's and image download's
network calls, and a crash mid-enrichment loses the raw event. (b)
Persisting an empty/unexpanded record and dispatching it as-is: inbound
images and merged transcripts would silently lose their payload — today's
semantics. (c) Enrichment failures blocking dispatch: today's posture is
fail-graceful (the webhook still delivers with a fallback transcript); a
hard block would regress shipped behavior. (d) No `raw_content` / `mentions` /
enrichment fields on the record (the Round 1 draft): image download needs
the raw `image_key` and merge_forward expansion needs the raw keyed
content — neither is rebuildable from extracted `text` alone, so the
persisted record would not be sufficient to reconstruct the input.

**Consequence.** The fast ACK is honest (the RAW event is durable the
moment the handler returns), enrichment is retryable and crash-safe, images
and merge_forward payloads survive, and the record envelope carries the
enrichment state the dispatcher needs.

## ADR-RID-010 — Secret scrubbing is mandatory and covers the whole
  serialized envelope, not just error strings

**Decision.** `createInboundInbox` REQUIRES a `scrubber` (a function
`(text) => text`); absent it throws `InboundInboxError`
(`INBOX_SCRUBBER_REQUIRED`) — there is no silent no-op default. The
scrubber is applied to the ENTIRE serialized envelope before write
(serialize → `scrubber(JSON string)` → parse back), so EVERY string field
(`text`, `sender_open_id`, `enrichment_error`, `last_error`, …) is
scrubbed, not only error fields. The scrubber is the configured service
secret triple (`webhookUrl`, `appSecret`, `appId` — the same triple
`createOutboxStore` scrubs via `scrubConfiguredSecrets`). The locked
invariant (P1-5): no value derived from repo configuration or platform
errors (webhook URL, app credentials, SDK error text) ever appears in any
inbox file, and inbound user text is scrubbed with those secrets before
persistence — so a user message that happens to contain the webhook URL or
an app secret does not persist it.

**Rejected.** (a) Scrubbing only `last_error` (the Round 1 draft): inbound
`text` can carry a webhook URL or an app secret verbatim, so "records never
carry the webhook URL" would be false the moment a user pastes one. (b) A
default no-op scrubber: a misconfiguration would silently persist secrets.
(c) Narrowing the invariant to "error strings only": the operator-facing
promise in `00-context.md` and REQ-RID-012 is stronger, and the stronger
one is achievable with one extra serialize/parse per write.

**Consequence.** The leak surface is closed at the write path for every
field, the scrubber is impossible to forget (construction fails without
it), and the invariant is testable by asserting the on-disk file after
writing a record whose `text` contains each configured secret.

## ADR-RID-011 — Bounded retention GC plus orphan-temp reclamation

**Decision.** `AGENT_LARK_INBOUND_RETENTION_MS` (default `86_400_000` ms =
24 h; `0` disables GC entirely — retain everything) bounds the inbox:
`gc(now)` removes `acked` records older than the retention window
(terminal `dead_letter` records are retained longer — default 7× retention
— so a dead message stays auditable) and reclaims orphan `.tmp-*` files
older than 10 minutes (mirroring `ORPHAN_TMP_MAX_AGE_MS` in the outbox
store; a live writer's fresh temp is never reclaimed).

**Rejected.** (a) Unbounded retention: the inbox is a queue, not an archive —
an unbounded queue grows forever on a chatty deployment. (b) GC'ing
`dead_letter` with `acked`: dead letters are the operator's evidence for
"the agent never processed these" — GC'ing them at the same bound as
successful acks deletes the audit trail. (c) Reclaiming fresh temps: a
concurrent writer's in-flight temp would be deleted mid-write.

**Consequence.** Disk use is bounded by config, the leak surface is closed
at the write path (ADR-RID-010), and dead letters outlive successful acks.

## ADR-RID-012 — PR #24's P2 is a scoped fix inside
  `capBlocksAtSchemaLimit`; the schema limit stays 64; the budget reserves
  TWO slots and the order is fixed

**Decision.** `capBlocksAtSchemaLimit` keeps its contract (final count
never exceeds `MAX_BLOCKS = 64`, `actions` always preserved and LAST, merged
markdown tail capped at `maxMarkdown`) and gains the behavior its comment
already promises: non-markdown blocks in the overflow tail are preserved,
not dropped. The locked budget formula (P1-4 — the Round 1 draft's
`MAX_BLOCKS - 1 - n` produced 65 blocks whenever the overflow contained
markdown):

```
actionsBlock   = the actions block, pulled out FIRST (always last in output)
markdownBlocks = blocks with a string markdown, in order
otherBlocks    = EVERY non-markdown block of the input, in input order
                 (P1-4 — the core emits checks table / metric_row /
                 review_bug_matrix BEFORE the evidence markdown,
                 src/ui-composer.mjs:562-588, so "the overflow's
                 non-markdown blocks" would silently delete those early
                 blocks; a block is in exactly one of the two sets)
keep           = markdownBlocks.slice(0, Math.max(0, MAX_BLOCKS - 2 -
                 otherBlocks.length))
overflowMd     = the merged tail (ONLY when the overflow has markdown):
                 joined markdown, hard-capped at maxMarkdown
output         = [...keep, ...otherBlocks, overflowMd?, actionsBlock]
count          = keep.length + otherBlocks.length + (overflowMd?1:0) + 1 ≤ 64
fail-closed    = otherBlocks.length > MAX_BLOCKS - 2 →
                 ComposerError(CAP_OVERFLOW_NON_MARKDOWN): the profile's
                 non-markdown blocks alone cannot fit; throw, never truncate
```

The order is fixed and identical everywhere in the capsule: kept markdown
blocks, then verbatim non-markdown blocks in input order, then the merged
markdown collapsible (only when the overflow has markdown), then `actions`
last.
A pure-markdown overflow emits only the merged collapsible; a
pure-non-markdown overflow emits the verbatim blocks with no collapsible;
a mixed overflow keeps both. `validateBlocks` stays `true` on the output.

**Rejected.** (a) Raising `MAX_BLOCKS`: the schema limit is a Feishu card
shape constraint pinned across the shipped tree. (b) `MAX_BLOCKS - 1 - n`
(the Round 1 draft): `(64 - 1 - n) + 1 + n + 1 = 65` whenever the
overflow has markdown — over AC-15/AC-16's limit. (c) Reordering blocks to
fit: reordering changes card semantics; preserving is strictly better than
reordering. (d) Non-markdown blocks BEFORE the merged tail (the Round 1
draft's 02-design text): the ADR and the contract say preserved-after — one
order, locked.

**Consequence.** The comment and the code agree, tiny-profile overflow
loses no `image`/`table`/`metric_row` evidence, the count is provably ≤ 64,
and the existing 64-block / actions-preserved assertions stay green.
