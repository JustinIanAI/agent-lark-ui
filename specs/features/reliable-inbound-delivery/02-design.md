# 02 — Design

- **Feature**: `reliable-inbound-delivery`
- **Base**: `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc` (`v0.9.0`)
- **Slices**: Slice 1 only (durable inbox + batching + single-flight + E2E
  ACK + sweep + composer P2 cleanup)
- **Revision**: Round 5 review closure (Codex REQUEST_CHANGES — 0 P0 + 2 P1 +
  0 P2, all closed inside the capsule; see `05-evidence.md` §0)

## 1. Architecture overview

One new module, six integration surfaces, one opt-in gate:

```
src/inbound-inbox.mjs      durable local inbox (hash-named immutable
                           revisions + linkSync CAS + per-chat cursors)
                           + createInboundInbox / ackInboundMessages / sweep

integration surfaces:
  src/config.mjs           AGENT_LARK_INBOUND_* keys → config.inbound*
  src/bridge.mjs           persist-first handler path + background
                           enrichment + coalescing + single-flight
                           dispatcher + sweep wiring
  src/reply.mjs            --ack-message-id flag + auto-ack on --message-id
  bin/agent-lark-reply.mjs thin shim over src/reply.mjs main (no edit)
  src/index.mjs            additive re-exports for the inbox API
  src/ui-composer.mjs      capBlocksAtSchemaLimit P2 cleanup
  src/adapters/orca-inbound.mjs  carries the full batch (messages[])
  test/inbound-inbox.test.mjs, test/bridge-inbox.test.mjs,
  test/reply-ack.test.mjs, test/ui-composer-cap.test.mjs,
  test/orca-inbound-batch.test.mjs                              (new tests)
  test/bridge.test.mjs, test/config.test.mjs, test/reply.test.mjs,
  test/ui-composer.test.mjs                                  (appended cases)
```

Everything is additive. With `AGENT_LARK_INBOUND_INBOX_DIR` unset the shipped
bridge, payload shape, webhook call pattern and all 1 207 tests behave
byte-for-byte as today.

## 2. Module responsibilities

### 2.1 `src/inbound-inbox.mjs` (Slice 1) — durable local inbox
(ADR-RID-002/003/008/009/010)

- `createInboundInbox({ dir, now, scrubber, maxRetries = 5,
  ackTimeoutMs = 60_000, coalesceMs = 1_500, retentionMs = 86_400_000,
  deadLetterRetentionMs = retentionMs * 7, readFileSync, writeFileSync,
  mkdirSync, readdirSync, unlinkSync, statSync, linkSync } = {})` →
  inbox handle. `dir` is resolved absolute; the directory is created `0700`
  on first write; every record file is written `0600`. The `scrubber` is
  REQUIRED — absent it throws `InboundInboxError` (`INBOX_SCRUBBER_REQUIRED`)
  at construction; there is no silent no-op default.
- **Record file name (P0-1/P2-1)**: `<sha256_hex(canonicalJSON([message_id]))>.r<NNNNNN>.json`
  — one IMMUTABLE revision file per state change. `message_id` is
  shape-validated before hashing (non-empty string, ≤ 256 chars, no control
  characters → else `INBOX_INVALID_MESSAGE_ID`). Because names are hashes of
  canonical JSON, distinct ids can never collide and no id can ever reach a
  reserved name (`watermark.json`, `watermarks/`, `.tmp-*`).
- **Watermark cursors (P1-3)**: `<inboxDir>/watermarks/<sha256_hex(chat_id)>.json`
  — ONE cursor per chat (not a single shared scalar).
- Record envelope:

```js
{
  inbox_version: 1,
  message_id, chat_id, chat_type, sender_open_id, message_type,
  text, root_id, parent_id,
  received_at,            // ms epoch, from the injected now()
  state,                 // 'received' | 'in_flight' | 'dispatched'
                        // | 'acked' | 'dead_letter'
  attempts, max_retries,
  state_version,         // revision counter; revision N is IMMUTABLE
  batch_id,              // set by claimBatch (derived; see §2.3)
  lease_id, lease_expires_at,   // present while in_flight
  dispatched_at, acked_at, dead_letter_at,
  last_error,            // scrubbed before write, null when clean
  enrichment,            // 'pending' | 'claimed' | 'done' | 'failed'
                        // (ADR-RID-009; claimed = enrichment lease)
  enrichment_lease_id, enrichment_lease_expires_at,  // present while claimed
  enrichment_attempts,   // enrichment attempts so far, bounded by max_retries
  attachments,           // [] until enrichment completes
  enriched_at, enrichment_error   // enrichment_error scrubbed
}
```

- **Atomic write (P0-1 — the repo's real CAS, mirroring
  `src/outbox-store.mjs:388-433`)**: `mkdirSync(dir, { recursive: true,
  mode: 0o700 })` → `openSync(temp, 'wx', 0o600)` → `writeFileSync` →
  `fsyncSync` → `linkSync(temp, target)` — `linkSync` is the
  kernel-atomic primitive: if the target exists the call fails with `EEXIST`
  and NOTHING is clobbered, so two concurrent writers can never overwrite
  each other. The writer then re-reads the highest revision (mandatory
  post-link re-scan) and returns `{ ok: false, conflict: true }` when the
  on-disk state is not what it intended. `renameSync` is NOT used anywhere:
  rename is an unconditional replace, so two writers that both read v1 both
  rename v2 and the later writer silently clobbers the earlier one —
  last-writer-wins masquerading as CAS.
- **Secret scrubbing (P1-5)**: the scrubber is applied to the ENTIRE
  serialized envelope before write — `scrubber(JSON.stringify(record))` →
  parse back — so EVERY string field (`text`, `sender_open_id`,
  `last_error`, `enrichment_error`, …) is scrubbed with the configured
  service secret triple (`webhookUrl`, `appSecret`, `appId`). No value
  derived from repo configuration or platform errors ever lands in an inbox
  file.
- Oversized records (`> INBOUND_MAX_RECORD_BYTES = 256_000`) are rejected
  with `INBOX_RECORD_TOO_LARGE` before any write.
- API surface:

```
enqueue(record)             idempotent by message_id; returns the record
claimBatch(chatId, {at})    received → in_flight (claim + lease) — the
                            group lock (P1-1): claims ONLY the members of
                            an existing batch_id together, never mixing
                            in newly arrived messages
markDispatched(messageIds, {batchId, at})   in_flight → dispatched
                            ONLY after the webhook POST returns 2xx
releaseClaim(messageIds, {at})    in_flight → received (non-2xx / crash)
reclaimExpiredLease({at})  in_flight → received (lease expired)
requeueUnacked(messageIds, {at})  dispatched → received (ACK timeout;
                            re-derives the batch_id of its EXACT remaining
                            unacked membership — a full-batch retry keeps
                            the same key; a partially-ACKed batch derives a
                            fresh one, P0-1; the group lock is kept)
ack(messageIds, {at})       dispatched → acked (CAS); idempotent on acked
markDeadLetter(messageIds, {error, at})    terminal dead_letter
claimEnrichment(messageId, {at})  enrichment pending → claimed (lease)
completeEnrichment(messageId, {text, attachments, at})  claimed → done
failEnrichment(messageId, {error, at})  claimed → pending while
                            enrichment_attempts < max_retries (transient,
                            re-queued for retry); claimed → failed when
                            enrichment_attempts >= max_retries (terminal)
listByChat(chatId)          PURE read: the chat's records, newest first
                            (never writes; the dispatcher's enumeration
                            surface for pending enrichment + chat records)
sweepCursor(chatId, {at})  read/write the per-chat watermark cursor
gc({at})                    retention GC + orphan .tmp-* reclamation
status()                    { received, in_flight, dispatched, acked,
                             dead_letter, corrupt, total } counts
```

- Illegal transitions throw `InboundInboxError` with a stable code
  (`INBOX_INVALID_TRANSITION`, `INBOX_RECORD_NOT_FOUND`,
  `INBOX_RECORD_TOO_LARGE`, `INBOX_CAS_CONFLICT`, `INBOX_CORRUPT`,
  `INBOX_INVALID_MESSAGE_ID`, `INBOX_SCRUBBER_REQUIRED`).
- A record is NEVER marked `dispatched` before its webhook POST returns 2xx —
  the crash window between claim and POST leaves the record `in_flight`
  (recoverable via lease expiry), never a false "sent".
- Pure reads (`listByChat`, `status`, `sweepCursor` read) never write.
  `listByChat(chatId)` is the dispatcher's enumeration surface: it lists a
  chat's records (newest first) without any write, so the dispatcher can
  enumerate pending enrichment and chat records through the locked API
  surface rather than an undeclared read.

### 2.2 `src/config.mjs` (Slice 1) — the env contract (ADR-RID-001/005)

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
inboundSweepBootstrapMs AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS  default: 86_400_000
inboundSweepMaxPages AGENT_LARK_INBOUND_SWEEP_MAX_PAGES       default: 20
```

Per-key exact semantics (P2-2 — `0` and "unset" are distinct everywhere):

| Key | Unset | Default (inbox enabled) | `0` means |
|---|---|---|---|
| `inboundInboxDir` | `null` (feature OFF) | — | n/a (path key) |
| `inboundCoalesceMs` | `null` | `1500` | coalescing OFF — per-message dispatch |
| `inboundAckTimeoutMs` | `null` | `60_000` | no ack-timeout retry — single attempt |
| `inboundMaxRetries` | `null` | `5` | one attempt total, no retries |
| `inboundSweepMs` | `null` | `60_000` | sweep OFF — zero `im.message.list` calls |
| `inboundRetentionMs` | `null` | `86_400_000` | GC OFF — retain everything |
| `inboundSweepBootstrapMs` | `null` | `86_400_000` | no bootstrap look-back — first sweep reads only newer-than-start |
| `inboundSweepMaxPages` | `null` | `20` | unbounded paging — the operator's explicit choice |

- When `AGENT_LARK_INBOUND_INBOX_DIR` is unset, ALL eight keys are `null`
  in `describeConfig` — the inbox is off and none of the numeric keys are
  "configured with value 0"; they are absent.
- When the inbox is enabled, each numeric key defaults independently; `0`
  disables that specific mechanism while the inbox itself stays on.
- Boundary tests pin both rows of the table (`0` behaves as disabled when
  the inbox is on; unset behaves as absent when the inbox is off).
- `describeConfig` exposes the eight keys and no secret. `AGENT_LARK_INBOUND_*`
  keys are additive; no existing key changes meaning.

### 2.3 `src/bridge.mjs` (Slice 1) — persist-first handler + dispatcher
(ADR-RID-004/005/006/008/009)

`startBridge` constructs the inbox when `config.inboundInboxDir` is set and
hands it to `createIncomingHandler` as `inbox` (absent = today's path).
The handler, when `inbox` is present, runs the gates exactly as today and
then:

```
1. persist the RAW event atomically (enqueue, enrichment: 'pending')
2. return { status: 'persisted', record } immediately   (<50ms fast ACK,
   NO network call inside the handler)
3. background enrichment task (per record, retryable, P1-2):
     claimEnrichment → claimed (enrichment lease; crash → re-claim on tick;
       enrichment_attempts incremented)
     merge_forward expansion / image download — rebuilt from raw_content
     completeEnrichment → 'done' + text + attachments
     → transient failure (enrichment_attempts < max_retries):
       failEnrichment → 'pending' + enrichment_error (re-queued for retry,
       re-claimed on the next tick — never dispatched early)
     → terminal failure (enrichment_attempts >= max_retries):
       failEnrichment → 'failed' + enrichment_error
       (record STILL dispatches with the raw text + failure note)
4. [coalescing] if inboundCoalesceMs > 0: await the per-chat window
5. dispatcher (single-flight per chat_id):
     - claimBatch(received records with enrichment done|failed) → in_flight
       (P1-1 group lock: records sharing a batch_id claim TOGETHER under
       that batch_id; new arrivals form their own batches — never mixed)
     - build the batch payload (top-level first-message fields + messages[])
     - forwardWebhook(batch payload)            // existing transport
     - 2xx → markDispatched → 'dispatched' (NOT acked)
     - non-2xx → releaseClaim → 'received' (attempts++)
     - lease expiry → reclaimExpiredLease → 'received'
     - ack timeout → requeueUnacked → 'received' (the re-queued subset
       re-derives ITS OWN batch_id from its EXACT membership — a full-batch
       retry keeps the same key; a partially-ACKed batch derives a fresh
       one, P0-1), attempts++; bound exceeded → dead_letter
     - a batch still 'dispatched' past ackTimeoutMs retries under the key
       of its exact remaining membership, capped backoff, then dead_letter
```

- The handler NEVER makes a network call before persisting (P1-2):
  merge_forward expansion and image download are background enrichment, so
  the `<50ms` fast ACK and AC-06 hold even for merge_forward / image events.
- The dispatcher only dispatches records whose `enrichment` is `done` or
  `failed` — a `pending`/`claimed` record waits for its enrichment slot;
  crash recovery re-claims claimed enrichments (lease expiry) on the next
  dispatcher tick; a transiently-failed `pending` enrichment is re-claimed
  by the background enrichment task on the next tick.
- **Batch payload (both adapters)**: top-level keeps
  `sender_open_id` / `chat_id` / `message_id` (first message) / `root_id` /
  `message_type` / `text` (first message) / `received_at` (earliest), plus
  `messages: [{ message_id, chat_id, sender_open_id, message_type, text,
  received_at, root_id, attachments, enrichment }]` — one entry per record,
  same field names the top level already uses.
- **Adapter carry-through (P0-2)**: `src/adapters/webhook.mjs` (`generic`)
  passes `messages` through unchanged. `src/adapters/orca-inbound.mjs`
  (`orca-inbound`) is EDITED in Slice 1 because today's
  `formatOrcaInboundPayload` (`src/adapters/orca-inbound.mjs:34-49`)
  rebuilds the payload field-by-field and would silently drop `messages[]`.
  The edit copies `messages` through alongside every existing field — the
  exact serialization is pinned in `04-contract.md` REQ-RID-007 / AC-08.
- Single-flight: `Map<chatId, Promise>`; a batch already in flight for a
  chat chains behind it. Per-chat, not global — chat B is never
  head-of-line blocked by chat A's slow webhook.
- `batch_id = sha256Hex(canonicalJSON([chat_id, ...sorted message_ids]))`
  — derived from the EXACT dispatched members, never caller-supplied, so
  the webhook carries a STABLE `Idempotency-Key` (`inbound:<batch_id>`) for
  that one payload on every attempt (P0-1: a full-batch retry re-derives
  the same key — its `message_ids` are unchanged; a partially-ACKed batch
  re-queues only its remaining unacked subset, whose smaller payload
  derives a FRESH key — a key is never reused for a changed payload).
- Sweep wiring: `startBridge` starts the sweep when `inboundSweepMs > 0`
  and the inbox is set — on startup, on `onReconnected` (immediate) and
  every `inboundSweepMs` interval. **First-cursor bootstrap (P1-3):** a
  chat with no persisted cursor is swept ONCE with a bounded bootstrap
  window (`start_time = now − inboundSweepBootstrapMs`, default 24 h;
  `0` disables the look-back) — never the whole account history — after
  which the chat's cursor exists and later sweeps are strictly
  newer-than-cursor. Chat discovery is the UNION of
  `config.allowedChatIds` (when non-empty) and every `chat_id` appearing
  in a persisted inbox record; a chat in NEITHER source is not swept at
  all. For each discovered chat the sweep pages read-only
  `im.message.list`
  (`container_id_type: 'chat'`, `start_time: <cursor>`,
  `sort_type: 'ByCreateTimeAsc'`, `page_size: 50`) — **bounded (P2-2):**
  at most `inboundSweepMaxPages` pages per chat per sweep (default 20),
  a repeated `page_token` aborts that chat's sweep without advancing its
  cursor, and a page read failure likewise aborts — never a hang —
  normalizes each item (including its real `mentions` — the SDK list item
  carries `mentions`, `types/index.d.ts:264068-264073`) to the WS-event
  shape, and re-enters through the IDENTICAL shared gate sequence:
  (1) `sender.sender_type === 'user'` (bot self-filter), (2) empty
  `allowedOpenIds` rejects fail-closed, (3) sender allowlist, (4) chat
  allowlist, (5) group-mention requirement via the real `mentions`
  evidence and the same `hasBotMention` check the WS path uses — a
  sweep-recovered GROUP message WITH mention evidence is enqueued, one
  WITHOUT is DROPPED fail-closed, (6) `message_id` dedup. The per-chat
  cursor advances to the newest `create_time` seen ONLY after that
  chat's enqueues succeed.

### 2.4 `src/reply.mjs` + `bin/agent-lark-reply.mjs` (Slice 1) — the ACK
surfaces (ADR-RID-007)

- `parseReplyArgs` gains `--ack-message-id <om_...>` (VALUE flag; shape-
  validated like `--message-id` via `assertTargetShape('message', …)`).
- The locked ACK envelope (P2-3):

```js
ackInboundMessages({ inbox, messageIds, now })
  → { ok: true,
      acked:         string[],   // dispatched → acked this call
      already_acked: string[],   // already acked before this call
      received:      string[],   // still received/in_flight — not acked,
                                 // not rejected
      dead_letter:   string[],   // terminal dead_letter — acking them is
                                 // a successful no-op
      unknown:       string[],   // no record for this message_id
      errors:        { message_id, code }[] }  // per-record failures
```

  Terminal semantics (P2-1): `ack` on `dead_letter` → `dead_letter` bucket
  (successful no-op, never `acked` or `errors`); on `acked` →
  `already_acked`; on `received`/`in_flight` → `received`. Every id lands
  in exactly one bucket. Idempotent-success `ok` semantics (P2-1): `ok`
  is true iff no unexpected failure occurred — a fully-idempotent call
  (everything already `acked` or `dead_letter`) is `ok: true` and the CLI
  exits 0; CAS failures land in `errors` and force `ok: false`.

  Partial success is the aggregate of per-record outcomes; each record
  transition is its own atomic CAS; a record that fails CAS is reported in
  `errors` and left untouched.
- `main(argv, io)`: with `--ack-message-id` and no `--text`/`--chat-id`
  requirement, the CLI loads config, requires `inboundInboxDir` to be set
  (else exit 2 with a clear message), acks the record(s) via
  `ackInboundMessages`, prints the full envelope and exits 0. CLI conflict
  rules (locked): `--ack-message-id` is mutually exclusive with
  `--message-id`, `--chat-id`, `--text`, `--text-file` and `--dry-run`;
  any combination exits 2 (`USAGE`) BEFORE any Feishu call.
- With `--message-id` AND the inbox configured AND a successful delivery,
  `main` auto-acks that exact `message_id` after the send succeeds
  (best-effort: an ack failure is logged and never fails the reply;
  `--dry-run` never acks). Usage text documents the flag.
- `bin/agent-lark-reply.mjs` is an 8-line shim over `main` — NO edit.

### 2.5 `src/ui-composer.mjs` (Slice 1) — `capBlocksAtSchemaLimit` P2
cleanup (ADR-RID-012, P1-4)

```
capBlocksAtSchemaLimit(blocks, maxMarkdown):
  actions block pulled out FIRST (always preserved, always last)
  markdown blocks        → kept prefix + merged tail collapsible
  otherBlocks = EVERY non-markdown block of the input, in input order
    (P1-4 — early checks table / metric_row / review_bug_matrix blocks
    are included; they precede the evidence markdown in the core,
    src/ui-composer.mjs:562-588)
  slots reserved for BOTH the merged collapsible AND actions:
    keep = markdownBlocks.slice(0, Math.max(0, MAX_BLOCKS - 2 - otherBlocks.length))
  fail-closed: otherBlocks.length > MAX_BLOCKS - 2 →
    throw ComposerError(CAP_OVERFLOW_NON_MARKDOWN)
  order: kept markdown → verbatim non-markdown (input order) →
         merged collapsible (only when the overflow has markdown) → actions last
  final count ≤ MAX_BLOCKS (64); validateBlocks stays true
```

Concretely: `otherBlocks` is the FULL non-markdown set (not just the
overflow's), because the core emits non-markdown blocks before the evidence
markdown — defining it as "the overflow's" would silently delete those early
blocks. A block is in exactly one of `markdownBlocks` / `otherBlocks`, so
nothing can be dropped by mis-classification. The overflow splits into
`[...verbatimNonMarkdown, mergedCollapsible?]`; then `actions` last. An
overflow with zero markdown emits no merged collapsible at all; a
pure-non-markdown overflow emits the verbatim blocks with no collapsible; a
mixed overflow keeps both. If the non-markdown set alone exceeds
`MAX_BLOCKS - 2` slots, the profile cannot fit its own mandatory blocks and
`capBlocksAtSchemaLimit` throws `ComposerError`
(`CAP_OVERFLOW_NON_MARKDOWN`) instead of silently truncating evidence. The
count is provably ≤ 64 otherwise: `keep.length + otherBlocks.length +
(overflowMd ? 1 : 0) + 1 ≤ (MAX_BLOCKS − 2 − otherBlocks.length) +
otherBlocks.length + 2 = MAX_BLOCKS`.

### 2.6 `src/index.mjs` (Slice 1) — public barrel (additive)

Re-exports `createInboundInbox`, `ackInboundMessages`,
`InboundInboxError`, `INBOUND_MAX_RECORD_BYTES` from
`src/inbound-inbox.mjs`. Every existing export stays byte-for-byte
unchanged.

## 3. Data flow (configured bridge)

```
Feishu WS event
  → gates (unchanged: sender_type, sender, chat, mention, dedup)
  → enqueue(RAW record, enrichment:'pending') atomic write   ← durability
  → handler returns <50ms                                    ← fast ACK
        │
        ├─ background enrichment (merge_forward / image) ──┐
        │   CAS update enrichment:'done' + attachments     │
        │   (exhausted → enrichment:'failed', still ships) │
        │                                                   ▼
        ├─ coalesce window (per chat) ────────────────┐
        │                                              ▼
        │                          dispatcher (single-flight/chat)
        │                            claimBatch → in_flight + lease
        │                            batch payload (top-level + messages[])
        │                            forwardWebhook
        │                            2xx ⇒ markDispatched ⇒ 'dispatched'
        │                            (NOT acked)     ← P1-1 crash window
        │                            non-2xx ⇒ releaseClaim ⇒ 'received'
        │                            lease expiry ⇒ reclaimExpiredLease
        │                            ackTimeoutMs passes?
        │                            retry w/ capped backoff → dead_letter
        │
  agent replies (agent-lark-reply --message-id …)
        → auto-ack(message_id) ⇒ 'acked'      ← E2E ACK
  ── or ──
  agent calls ackInboundMessages(ids) / --ack-message-id

  sweep (startup / reconnect / interval)
    → chat discovery (allowlist ∪ persisted inbox chat_ids)
    → im.message.list (read-only, per-chat cursor, has_more paging)
    → normalize list item → WS shape
    → gates (identical sequence: sender_type user → openId →
             sender → chat → mention → dedup)
    → enqueue → cursor advances AFTER enqueues succeed
```

## 4. Error codes (locked)

| Code | Raised by | Meaning |
|---|---|---|
| `INBOX_INVALID_TRANSITION` | inbox | illegal state-machine transition |
| `INBOX_RECORD_NOT_FOUND` | inbox | message_id has no record |
| `INBOX_RECORD_TOO_LARGE` | inbox | record over `INBOUND_MAX_RECORD_BYTES` |
| `INBOX_CAS_CONFLICT` | inbox | concurrent writer won the CAS (EEXIST / stale revision) |
| `INBOX_CORRUPT` | inbox | unreadable/invalid record file (fail closed) |
| `INBOX_INVALID_MESSAGE_ID` | inbox | message_id fails shape validation before hashing |
| `INBOX_SCRUBBER_REQUIRED` | inbox | `createInboundInbox` called without a scrubber |
| `INBOX_NOT_CONFIGURED` | reply CLI | `--ack-message-id` without the inbox enabled (exit 2) |
| `CAP_OVERFLOW_NON_MARKDOWN` | composer | a profile's non-markdown blocks alone exceed the 64-block budget (`capBlocksAtSchemaLimit` throws instead of truncating) |

Inbox `last_error` / `enrichment_error` / every other string field are
scrubbed with the configured service secrets before persistence; no value
derived from repo configuration or platform errors ever appears in any
inbox file (P1-5).

## 5. Security & hygiene invariants

- The sweep passes the identical gates — no security exception exists for
  reconciliation (one shared gate function, two entry points: WS event and
  sweep record). A sweep-recovered GROUP message without mention evidence
  is dropped fail-closed.
- Persisted strings are scrubbed at the write path over the whole envelope;
  `check-leaks.mjs` stays at 0 findings.
- Records are `0600` under a `0700` directory; no record carries the
  webhook URL or app credentials.
- `specs/` stays out of the npm tarball; zero new runtime dependencies.
- Unconfigured behavior is byte-for-byte unchanged (the 1 207-test floor).
- Retention is bounded by config; dead letters outlive acks.
