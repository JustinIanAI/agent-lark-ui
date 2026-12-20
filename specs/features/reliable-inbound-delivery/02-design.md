# 02 — Design

- **Feature**: `reliable-inbound-delivery`
- **Base**: `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc` (`v0.9.0`)
- **Slices**: Slice 1 only (durable inbox + batching + single-flight + E2E
  ACK + sweep + composer P2 cleanup)
- **Revision**: Phase 0 initial draft (2026-12-20)

## 1. Architecture overview

One new module, five integration surfaces, one opt-in gate:

```
src/inbound-inbox.mjs      durable local inbox (atomic per-file + watermark)
                           + createInboundInbox / ackInboundMessages / sweep

integration surfaces:
  src/config.mjs           AGENT_LARK_INBOUND_* keys → config.inbound*
  src/bridge.mjs           persist-first handler path + coalescing +
                           single-flight dispatcher + sweep wiring
  src/reply.mjs            --ack-message-id flag + auto-ack on --message-id
  bin/agent-lark-reply.mjs thin shim over src/reply.mjs main (no edit)
  src/index.mjs            additive re-exports for the inbox API
  src/ui-composer.mjs      capBlocksAtSchemaLimit P2 cleanup
  test/inbound-inbox.test.mjs, test/bridge-inbox.test.mjs,
  test/reply-ack.test.mjs, test/ui-composer-cap.test.mjs  (new tests)
  test/bridge.test.mjs, test/config.test.mjs, test/reply.test.mjs,
  test/ui-composer.test.mjs                                  (appended cases)
```

Everything is additive. With `AGENT_LARK_INBOUND_INBOX_DIR` unset the shipped
bridge, payload shape, webhook call pattern and all 1 207 tests behave
byte-for-byte as today.

## 2. Module responsibilities

### 2.1 `src/inbound-inbox.mjs` (Slice 1) — durable local inbox (ADR-RID-002/003)

- `createInboundInbox({ dir, now, scrubber, maxRetries = 5, ackTimeoutMs =
  60_000, retentionMs = 86_400_000, deadLetterRetentionMs = 604_800_000,
  readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, unlinkSync,
  statSync } = {})` → inbox handle. `dir` is resolved absolute; the directory
  is created `0700` on first write; every record file is written `0600`.
- Record file name: `<safe_msg_id>.json` where `safe_msg_id` is the
  `message_id` with every character outside `[A-Za-z0-9._:-]` replaced by `_`
  (a `message_id` is `om_...`-shaped in practice, so names stay filesystem-
  safe; two distinct ids can never collide because the substitution is
  injective on the Feishu id alphabet) — plus the reserved names
  `watermark.json` and `.tmp-*` prefixes that a raw `message_id` can never
  produce.
- Record envelope:

```js
{
  inbox_version: 1,
  message_id, chat_id, chat_type, sender_open_id, message_type,
  text, root_id, parent_id,
  received_at,            // ISO-8601 UTC, from the injected now()
  state,                 // 'received' | 'dispatched' | 'acked' | 'dead_letter'
  attempts, max_retries,
  state_version,         // CAS counter, bumped on every state write
  dispatched_at, acked_at, dead_letter_at,
  last_error,            // scrubbed before write, null when clean
  batch_id,              // set when the record is part of a dispatched batch
}
```

- Atomic write (ADR-RID-002): `openSync(temp, 'wx', 0o600)` →
  `writeFileSync(JSON.stringify(record))` → `renameSync(temp, target)` →
  mandatory re-read comparing `state_version`; a mismatch returns
  `{ ok: false, conflict: true }` and never reports success. Oversized
  records (`> INBOUND_MAX_RECORD_BYTES = 256_000`) are rejected with
  `INBOX_RECORD_TOO_LARGE` before any write.
- API surface:

```
enqueue(record)             idempotent by message_id; returns the record
listByChat(chatId, {state})  records for a chat, oldest-first
markDispatched(messageIds, {batchId, at})   received → dispatched (CAS)
ack(messageIds, {at})       dispatched → acked (CAS); idempotent on acked
markDeadLetter(messageIds, {error, at})    terminal dead_letter
sweepWatermark({at})        read/write the watermark.json cursor
gc({at})                    retention GC + orphan .tmp-* reclamation
status()                    { received, dispatched, acked, dead_letter,
                             corrupt, total } counts
```

- Illegal transitions throw `InboundInboxError` with a stable code
  (`INBOX_INVALID_TRANSITION`, `INBOX_RECORD_NOT_FOUND`,
  `INBOX_RECORD_TOO_LARGE`, `INBOX_CAS_CONFLICT`, `INBOX_CORRUPT`).
- Pure reads (`listByChat`, `status`, `sweepWatermark` read) never write.

### 2.2 `src/config.mjs` (Slice 1) — the env contract (ADR-RID-001)

`loadConfig` gains, all strictly opt-in, all validated fail-closed with
`ConfigError` (integer ms keys use the existing `parsePositiveInt`
discipline; `0` is a legal value meaning "disabled" and is NOT rejected):

```js
inboundInboxDir      AGENT_LARK_INBOUND_INBOX_DIR   (string path; absent = null)
inboundCoalesceMs    AGENT_LARK_INBOUND_COALESCE_MS          default: null
inboundAckTimeoutMs  AGENT_LARK_INBOUND_ACK_TIMEOUT_MS        default: 60_000
inboundMaxRetries    AGENT_LARK_INBOUND_MAX_RETRIES           default: 5
inboundSweepMs       AGENT_LARK_INBOUND_SWEEP_MS              default: 60_000
inboundRetentionMs   AGENT_LARK_INBOUND_RETENTION_MS          default: 86_400_000
```

Defaults are applied ONLY when the inbox is enabled:
`inboundCoalesceMs` is `1500` when `inboundInboxDir` is set and unset
otherwise; `inboundSweepMs` is `60_000` when the inbox is set and unset
otherwise; the other three defaults apply whenever their key is absent
(they are inert without the inbox). `describeConfig` gains the six keys
(never a secret — they are all paths/numbers). `AGENT_LARK_INBOUND_*` keys
are additive; no existing key changes meaning.

### 2.3 `src/bridge.mjs` (Slice 1) — persist-first handler + dispatcher (ADR-RID-004/005/006/008)

`startBridge` constructs the inbox when `config.inboundInboxDir` is set and
hands it to `createIncomingHandler` as `inbox` (absent = today's path).
The handler, when `inbox` is present, runs the gates exactly as today and
then:

```
1. persist the inbound record atomically (enqueue, idempotent)
2. return { status: 'persisted', record } immediately   (<50ms fast ACK)
3. [coalescing] if inboundCoalesceMs > 0: await the per-chat window
4. dispatcher (single-flight per chat_id):
     - collect this chat's records in state 'received'
     - build the batch payload (top-level first-message fields + messages[])
     - markDispatched(ids, {batchId})
     - forwardWebhook(batch payload)            // existing transport
     - on 2xx: records are 'dispatched', NOT acked
     - schedule retry when records stay 'dispatched' past ackTimeoutMs
```

- The batch payload (both adapters): top-level keeps
  `sender_open_id` / `chat_id` / `message_id` (first message) / `root_id` /
  `message_type` / `text` (first message) / `received_at` (earliest), plus
  `messages: [{ message_id, chat_id, sender_open_id, message_type, text,
  received_at, root_id }]` — one entry per record, same field names the
  top level already uses.
- Single-flight: `Map<chatId, Promise>`; a batch already in flight for a
  chat chains behind it (its records are included in the SAME batch when the
  window re-opens, never double-sent — `enqueue` idempotence +
  `markDispatched` CAS make a double-send impossible).
- Retry: after `ackTimeoutMs` a batch whose records are still
  `dispatched` is re-forwarded (same `batch_id`, same
  `Idempotency-Key`), `attempts` advancing, capped backoff
  (`ackTimeoutMs * 2^(attempt-1)`, capped at `maxRetries` total attempts),
  then `dead_letter` with the scrubbed error.
- Sweep wiring: `startBridge` starts the sweep when `inboundSweepMs > 0`
  and the inbox is set — on `onReconnected` (immediate) and every
  `inboundSweepMs` interval; the sweep calls `im.message.list` read-only
  per allowlisted chat and re-enters through the SAME gate sequence
  (sender → chat → mention → dedup → enqueue).

### 2.4 `src/reply.mjs` + `bin/agent-lark-reply.mjs` (Slice 1) — the ACK surfaces (ADR-RID-007)

- `parseReplyArgs` gains `--ack-message-id <om_...>` (VALUE flag; shape-
  validated like `--message-id` via `assertTargetShape('message', …)`).
- `main(argv, io)`: with `--ack-message-id` and no `--text`/`--chat-id`
  requirement, the CLI loads config, requires `inboundInboxDir` to be set
  (else exit 2 with a clear message), acks the record(s) via
  `ackInboundMessages`, prints `{ ok, acked: [...], unknown: [...] }` and
  exits 0. With `--message-id` AND the inbox configured AND a successful
  delivery, `main` auto-acks that exact `message_id` after the send
  succeeds (best-effort: an ack failure is logged and never fails the
  reply; `--dry-run` never acks). Usage text documents the flag.
- `bin/agent-lark-reply.mjs` is an 8-line shim over `main` — NO edit.

### 2.5 `src/ui-composer.mjs` (Slice 1) — `capBlocksAtSchemaLimit` P2 cleanup (ADR-RID-010)

```
capBlocksAtSchemaLimit(blocks, maxMarkdown):
  actions block pulled out FIRST (always preserved, always last)
  markdown blocks → merged tail collapsible ONLY when the tail has markdown
  non-markdown blocks (image/table/metric_row/review_bug_matrix/checklist/
  diff_summary) in the overflow → appended VERBATIM after the merged tail
  final count ≤ MAX_BLOCKS (64); validateBlocks stays true
```

Concretely: `keep = markdownBlocks.slice(0, MAX_BLOCKS - 1 - nonMarkdownCount)`
where `nonMarkdownCount` is the overflow's non-markdown block count; the
overflow splits into `[...verbatimNonMarkdown, mergedCollapsible?]`; then
`actions` last. An overflow with zero markdown emits no merged collapsible
at all.

### 2.6 `src/index.mjs` (Slice 1) — public barrel (additive)

Re-exports `createInboundInbox`, `ackInboundMessages`,
`InboundInboxError`, `INBOUND_MAX_RECORD_BYTES` from
`src/inbound-inbox.mjs`. Every existing export stays byte-for-byte
unchanged.

## 3. Data flow (configured bridge)

```
Feishu WS event
  → gates (unchanged: sender, chat, mention, dedup)
  → enqueue(record) atomic write            ← durability point
  → handler returns <50ms                   ← fast ACK to Feishu
        │
        ├─ coalesce window (per chat) ──────┐
        │                                   ▼
        │                        dispatcher (single-flight/chat)
        │                          batch payload (top-level + messages[])
        │                          markDispatched → forwardWebhook
        │                          2xx ⇒ 'dispatched' (NOT acked)
        │                                   │
        │                          ackTimeoutMs passes?
        │                          retry w/ capped backoff → dead_letter
        │
  agent replies (agent-lark-reply --message-id …)
        → auto-ack(message_id) ⇒ 'acked'      ← E2E ACK
  ── or ──
  agent calls ackInboundMessages(ids) / --ack-message-id

  sweep (startup / reconnect / interval)
    → im.message.list (read-only, cursor-bounded)
    → gates (identical sequence) → enqueue
    → watermark advances after enqueues succeed
```

## 4. Error codes (locked)

| Code | Raised by | Meaning |
|---|---|---|
| `INBOX_INVALID_TRANSITION` | inbox | illegal state-machine transition |
| `INBOX_RECORD_NOT_FOUND` | inbox | message_id has no record |
| `INBOX_RECORD_TOO_LARGE` | inbox | record over `INBOUND_MAX_RECORD_BYTES` |
| `INBOX_CAS_CONFLICT` | inbox | post-write re-read disagrees (concurrent writer) |
| `INBOX_CORRUPT` | inbox | unreadable/invalid record file (fail closed) |
| `INBOX_NOT_CONFIGURED` | reply CLI | `--ack-message-id` without the inbox enabled (exit 2) |

Inbox `last_error` / dead-letter reasons are scrubbed with the configured
service secrets before persistence; webhook URL / app credentials never
appear in any inbox file.

## 5. Security & hygiene invariants

- The sweep passes the identical gates — no security exception exists for
  reconciliation (one code path, two entry points).
- Persisted errors are scrubbed at the write path; `check-leaks.mjs` stays
  at 0 findings.
- Records are `0600` under a `0700` directory; no record carries the
  webhook URL.
- `specs/` stays out of the npm tarball; zero new runtime dependencies.
- Unconfigured behavior is byte-for-byte unchanged (the 1 207-test floor).
- Retention is bounded by config; dead letters outlive acks.
