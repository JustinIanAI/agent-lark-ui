# 03 — Tasks

- **Feature**: `reliable-inbound-delivery`
- **Base**: `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc` (`v0.9.0`)
- **Method**: TDD — every task writes RED tests first, confirms they fail,
  then implements GREEN, then verifies.
- **Revision**: Round 5 review closure (Codex REQUEST_CHANGES — 0 P0 + 2 P1 +
  0 P2, all closed inside the capsule; see `05-evidence.md` §0)

## Slice 1 — Durable Inbound Inbox + Coalesced Batching + Single-Flight +
  E2E ACK + Sweep + Composer P2 Cleanup

Every file this slice may create or edit is listed in §5 Allowed Write Scope
of `04-contract.md`. No other file is touched.

### S1-T1 — `src/inbound-inbox.mjs` durable local inbox (P0-1, P1-1, P1-5, P2-1)

- **Depends on**: nothing (new module).
- [ ] **RED — write** `test/inbound-inbox.test.mjs` covering:
  - `createInboundInbox` without a `scrubber` throws
    `INBOX_SCRUBBER_REQUIRED` (no silent no-op default);
  - `createInboundInbox` creates the dir `0700` and writes records `0600`
    (assert modes via `statSync`);
  - `enqueue` writes ONE file named
    `<sha256_hex(canonicalJSON([message_id]))>.r000001.json` and returns the
    record with `state: 'received'`; a second `enqueue` with the same
    `message_id` returns the SAME record (idempotent — one file, no
    duplicate, no second revision);
  - `message_id` shape validation: empty string, >256 chars, or control
    characters throw `INBOX_INVALID_MESSAGE_ID` before any file is written;
    no id can ever produce a reserved name (`watermark.json`, `watermarks/`,
    `.tmp-*`);
  - **the full migration matrix (P1-1)**: `claimBatch` (`received` →
    `in_flight`, lease set), `markDispatched` (`in_flight` → `dispatched`),
    `releaseClaim` (`in_flight` → `received`, `attempts` advanced),
    `reclaimExpiredLease` (`in_flight` → `received` on lease expiry),
    `ack` (`dispatched` → `acked`), `markDeadLetter`
    (`received`/`in_flight`/`dispatched` → `dead_letter`); every illegal
    transition throws `INBOX_INVALID_TRANSITION` (e.g. `markDispatched` on a
    `received` record without a claim — a record is NEVER marked
    `dispatched` before its POST returns 2xx; `ack` on a `received`
    record; `markDeadLetter` on an `acked` record);
  - `ack` is idempotent on an already-`acked` record (returns it, no throw);
    unknown `message_id` throws `INBOX_RECORD_NOT_FOUND`;
  - **two REAL concurrent writers (P0-1)**: two inbox handles on the SAME
    dir, both `enqueue` the same `message_id` racing through injected
    interleaving — exactly one revision file survives, the loser gets
    `{ ok: false, conflict: true }`, and the winner's record is intact
    (never a silent overwrite, never a torn file);
  - **the unacked retry transition (P1-1)**: `requeueUnacked` moves
    `dispatched` → `received` deriving the `batch_id` of its EXACT
    re-queued membership (a FULL-batch retry keeps the SAME derived
    `Idempotency-Key`; a PARTIALLY-ACKed batch re-queues only its
    remaining unacked subset, which derives a FRESH key — see the
    per-payload rule below); it throws `INBOX_INVALID_TRANSITION` on
    `acked`/`received`/`in_flight`/`dead_letter`; with `maxRetries = 0`
    a failed first dispatch goes straight to `dead_letter` (one
    attempt total);
  - **the group lock keeps a requeued batch's membership fixed (P1-1)**:
    requeue `[m1, m2]` (batch B), then enqueue a NEW message `m3` while
    the batch is unacked; `claimBatch` claims B's members `[m1, m2]`
    TOGETHER under batch B (the SAME `Idempotency-Key`), and `m3` forms
    its own NEW batch — the requeued batch never gains a member and its
    key never changes (assert both keys and both memberships);
  - **partial ACK re-derives the retry batch's identity (P0-1)**: dispatch
    `[m1, m2]` as batch B; `ack` ONLY `m1` (a partial ACK — m1 is
    terminal `acked`, m2 stays `dispatched`); `requeueUnacked([m2])`
    re-queues the remaining unacked subset, which derives a FRESH
    `batch_id` / `Idempotency-Key` for the strictly smaller payload
    `[m2]` (assert the key differs from B's key and equals
    `inbound:<sha256([chat_id, m2])>`); a FULL-batch retry (no partial
    ACK) re-derives the SAME key — a key is never reused for a changed
    payload;
  - **the enrichment three-step CAS API (P1-2)**: `claimEnrichment`
    (`enrichment` pending → claimed — the lease fenced by
    `enrichment_lease_id` + `enrichment_lease_expires_at`, incrementing
    `enrichment_attempts`), `completeEnrichment` (`claimed` → `done`,
    CAS-updates `text`/`attachments`); `failEnrichment` transitions
    conditionally (see the transient/terminal bullet below — a failure
    below the bound re-queues, only at the bound does it become
    terminal `failed`); a claimed enrichment whose lease expires
    re-claims; enrichment attempts are bounded by `max_retries`; the
    dispatcher never dispatches a `pending`/`claimed` record;
    `raw_content` + `mentions` are captured once at enqueue and never
    rewritten (assert a persisted image record carries the raw
    `image_key` inside `raw_content`);
  - **enrichment transient vs terminal failure (P1-1)**: with
    `enrichment_attempts < max_retries`, `failEnrichment` transitions
    `claimed` → `pending` (re-queued for retry, `enrichment_attempts`
    incremented, scrubbed `enrichment_error` persisted) and the record is
    NOT dispatchable until enrichment completes; with
    `enrichment_attempts >= max_retries`, `failEnrichment` transitions
    `claimed` → `failed` (terminal) and the record becomes dispatchable
    with the raw text + failure note (assert both transitions and the
    dispatch condition); `maxRetries = 0` makes the first enrichment
    failure terminal `failed` immediately (one enrichment attempt total,
    then the record dispatches with the raw text + failure note);
  - a record over `INBOUND_MAX_RECORD_BYTES` throws `INBOX_RECORD_TOO_LARGE`
    before any file is written;
  - a corrupt record file (invalid JSON) makes `status()` count it under
    `corrupt` and never throw;
  - `sweepCursor` reads/writes the per-chat cursor
    `watermarks/<sha256_hex(chat_id)>.json`; `gc` removes `acked` records
    older than `retentionMs`, keeps `dead_letter` until
    `deadLetterRetentionMs`, and reclaims `.tmp-*` files older than 10 min;
  - injected `now` is used for every timestamp (zero wall-clock reads in
    the module — source-level assertion like the composer tests);
  - **whole-envelope scrubbing (P1-5)**: a record whose `text` /
    `sender_open_id` contains the webhook URL / app secret / app id has
    EVERY string field scrubbed before write — assert the file ON DISK,
    not just the return value;
  - purity: `listByChat` / `status` / `sweepCursor` read never write
    (mtime unchanged).
- [ ] **RED — confirm** the tests fail (module does not exist).
- [ ] **GREEN — implement** `src/inbound-inbox.mjs` per §2.1 of
  `02-design.md` — immutable revision files published with
  `openSync(temp,'wx')` + fsync + `linkSync` (EEXIST = conflict) +
  mandatory post-link re-scan, exactly mirroring
  `src/outbox-store.mjs:388-433`. `renameSync` is not used.
- [ ] **Verify**: `node --test test/inbound-inbox.test.mjs` green.

### S1-T2 — `src/config.mjs` inbound env keys (P2-2)

- **Depends on**: nothing.
- [ ] **RED — write** appended cases in `test/config.test.mjs` covering:
  - all eight `AGENT_LARK_INBOUND_*` keys absent → `inboundInboxDir === null`,
    `inboundCoalesceMs === null`, `inboundSweepMs === null` — unconfigured
    is inert (absent, not `0`);
  - `AGENT_LARK_INBOUND_INBOX_DIR` set → `inboundInboxDir` resolved
    absolute, `inboundCoalesceMs` defaults to `1500`,
    `inboundSweepMs` defaults to `60_000`;
  - **per-key `0` semantics (P2-2)**: with the inbox ENABLED,
    `AGENT_LARK_INBOUND_COALESCE_MS=0` → coalescing off (per-message
    dispatch); `AGENT_LARK_INBOUND_ACK_TIMEOUT_MS=0` → no ack-timeout
    retry; `AGENT_LARK_INBOUND_MAX_RETRIES=0` → one attempt total;
    `AGENT_LARK_INBOUND_RETENTION_MS=0` → GC off;
    `AGENT_LARK_INBOUND_SWEEP_MS=0` → sweep off;
    `AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS=0` → no bootstrap look-back —
    the first sweep reads only messages newer than process start;
    `AGENT_LARK_INBOUND_SWEEP_MAX_PAGES=0` → unbounded paging — the
    operator's explicit choice — each `0` disables ONLY its own
    mechanism;
  - **the two new sweep keys' boundaries (P2-1)**: `AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS`
    unset → default `86_400_000` (24 h bootstrap window); set to a
    positive integer → used verbatim; non-integer / negative /
    whitespace-padded throws `ConfigError`; `AGENT_LARK_INBOUND_SWEEP_MAX_PAGES`
    unset → default `20`; set to `0` → unbounded; non-integer / negative
    throws `ConfigError`;
  - each numeric key parses; non-integer / negative / whitespace-padded
    throws `ConfigError`;
  - `describeConfig` exposes all eight keys and no secret.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** per §2.2.
- [ ] **Verify**: green; existing config tests unchanged.

### S1-T3 — Persist-first RAW event + background enrichment (`src/bridge.mjs`)
(P1-2)

- **Depends on**: S1-T1, S1-T2.
- [ ] **RED — write** appended cases in `test/bridge.test.mjs` covering:
  - inbox absent (today's config) → the handler's webhook body and call
    sequence are byte-identical to the existing tests (the regression
    floor — no new call, same payload);
  - inbox present → the handler persists the RAW record
    (`enrichment: 'pending'`, raw `message_type`/`text`/content fields)
    and returns `{ status: 'persisted' }` WITHOUT calling the webhook
    (assert no webhook call, and the record file exists with
    `state: 'received'`, `enrichment: 'pending'`);
  - the handler returns in well under 50 ms even for a merge_forward /
    image event (injectable `now`/`sleep`, assert no network call happens
    inside the handler — enrichment moved to background);
  - a merge_forward event's expansion and an image's download land in
    the record via the background enrichment task (`enrichment: 'done'`,
    expanded `text`, `attachments`);
  - enrichment exhaustion leaves `enrichment: 'failed'` with a scrubbed
    `enrichment_error` and the record still dispatchable;
  - re-delivering the same event is idempotent (one record file).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** the persist-first branch + background enrichment
  per §2.3.
- [ ] **Verify**: green; every pre-existing bridge test unchanged.

### S1-T4 — Coalesced batching + batch payload through BOTH adapters
(`src/bridge.mjs`, `src/adapters/orca-inbound.mjs`) (P0-2, P2-4)

- **Depends on**: S1-T3.
- [ ] **RED — write** appended cases in `test/bridge.test.mjs` covering:
  - three events in one chat inside the coalesce window (injectable
    `sleep`) → exactly ONE webhook call whose body carries
    `messages.length === 3` plus the backward-compatible top-level
    first-message fields;
  - two chats bursting concurrently → two independent batches (per-chat
    windows, no cross-chat delay);
  - `inboundCoalesceMs = 0` → one webhook call per message (batch shape
    still present, one-element `messages[]`).
- [ ] **RED — write** `test/orca-inbound-batch.test.mjs` covering (P0-2):
  - `formatOrcaInboundPayload` with a batched payload
    (`event_type: 'im.message.receive_v1'` + `messages: [...]`) returns
    the exact serialized shape pinned in REQ-RID-007: every existing pick
    field (`chat_id`, `chat_type`, `message_id`, `root_id`, `parent_id`,
    `sender_open_id`, `message_type`, `text`, `received_at`) copied from
    the first message, `attachments` when present, AND `messages` carried
    through verbatim — today's field-by-field rebuild silently drops
    `messages[]`, which is the bug this test pins;
  - a non-batched payload keeps today's exact output (no regression).
- [ ] **RED — confirm** both files fail.
- [ ] **GREEN — implement** the coalescing window + batch builder per §2.3,
  plus the `orca-inbound` adapter edit (copy `messages` through alongside
  every existing field). The `generic` adapter is an identity formatter and
  needs NO edit.
- [ ] **Verify**: green.

### S1-T5 — Single-flight dispatch + lease + retry/dead-letter
(`src/bridge.mjs`) (P1-1)

- **Depends on**: S1-T4.
- [ ] **RED — write** appended cases in `test/bridge.test.mjs` covering:
  - HTTP 200 from the webhook leaves records `dispatched` and NEVER
    `acked` (assert the on-disk state after the call resolves);
  - two batches for the same chat chain behind the single-flight map (the
    second webhook call happens after the first resolves — assert call
    order with an injectable sleep);
  - a chat's slow batch never blocks another chat's batch (per-chat
    single-flight, not global);
  - a non-2xx response `releaseClaim`s the batch back to `received` with
    `attempts` advanced — the records are retried, never left
    `in_flight`;
  - a crash between claim and POST leaves the records `in_flight`; lease
    expiry reclaims them to `received` (recovery path);
  - a batch still `dispatched` after `ackTimeoutMs` is retried under the
    key derived from its EXACT remaining membership (a full-batch retry
    keeps the same `batch_id` / `Idempotency-Key`; a partially-ACKed batch
    derives a fresh one, P0-1), `attempts` advancing; after `maxRetries`
    the records are `dead_letter` with a scrubbed `last_error`.
  - the retry goes through the explicit `requeueUnacked` transition
    (`dispatched` → `received`, re-deriving the batch_id of its EXACT
    remaining membership — a full-batch retry keeps the same key; a
    partially-ACKed batch derives a fresh one, P0-1), `attempts`
    advancing on re-dispatch); `requeueUnacked` on a non-`dispatched`
    record throws `INBOX_INVALID_TRANSITION`; with `maxRetries = 0` the
    first failed dispatch is terminal (`dead_letter`, no second attempt).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** the dispatcher per §2.3 (claim → POST →
  markDispatched only on 2xx; release/reclaim on failure/expiry).
- [ ] **Verify**: green.

### S1-T6 — E2E ACK surfaces (`src/reply.mjs`, `bin/agent-lark-reply.mjs`)
(P2-3)

- **Depends on**: S1-T1.
- [ ] **RED — write** `test/reply-ack.test.mjs` covering:
  - `ackInboundMessages({ inbox, messageIds })` returns the FULL envelope
    `{ ok, acked, already_acked, received, dead_letter, unknown, errors }`:
    dispatched records move to `acked`; already-`acked` records land in
    `already_acked`; a record still `received`/`in_flight` lands in
    `received`; a `dead_letter` record lands in `dead_letter` (a
    successful no-op — never `acked`, never `errors`); an unknown id
    lands in `unknown`; a per-record CAS failure lands in `errors` and
    leaves the record untouched (partial success is the aggregate of
    per-record outcomes); a fully-idempotent call (all already-acked or
    all dead-letter) is `ok: true` and the CLI exits 0;
  - `--ack-message-id om_x` with the inbox configured acks the record and
    prints the full envelope (exit 0);
  - `--ack-message-id` WITHOUT the inbox configured exits 2 with
    `INBOX_NOT_CONFIGURED` (fail closed, no send attempted);
  - **CLI conflict rules**: `--ack-message-id` combined with any of
    `--message-id`, `--chat-id`, `--text`, `--text-file`, `--dry-run`
    exits 2 (`USAGE`) BEFORE any Feishu call;
  - `--message-id om_x` + inbox configured + successful delivery →
    auto-ack writes `acked_at` (best-effort: a failing ack never fails
    the reply); `--dry-run` never acks;
  - usage text documents `--ack-message-id`.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** per §2.4.
- [ ] **Verify**: green; existing reply tests unchanged.

### S1-T7 — Watermark reconciliation sweep (`src/bridge.mjs`) (P1-3)

- **Depends on**: S1-T3, S1-T5.
- [ ] **RED — write** appended cases in `test/bridge-inbox.test.mjs`
  covering (this task creates that file — P2-4):
  - `im.message.list` returns a message newer than the per-chat cursor →
    the sweep enqueues it (record file appears) and advances ONLY that
    chat's cursor after the enqueue succeeds;
  - **first-cursor bootstrap (P1-3)**: a chat with NO persisted cursor
    is swept once with the bounded bootstrap window
    (`start_time = now − inboundSweepBootstrapMs`); a chat in neither
    discovery source is never swept;
  - **real mentions evidence (P1-3)**: a sweep-recovered GROUP message
    whose list item carries bot-mention `mentions` IS enqueued (the gate
    runs the same `hasBotMention` check the WS path uses); one without
    mention evidence is dropped fail-closed;
  - **bounded paging (P2-2)**: more than `inboundSweepMaxPages` pages
    stops the sweep; a repeated `page_token` aborts that chat's sweep
    without advancing its cursor; a page read failure likewise aborts;
  - chat discovery: a chat present in a persisted inbox record but NOT
    in `allowedChatIds` IS swept (with the bounded first-cursor bootstrap
    window); a chat in NEITHER source is never swept at all;
  - **the shared gate sequence (P1-3)**: a sweep-recovered message fails
    ANY gate — `sender.sender_type !== 'user'` (bot self-filter), empty
    `allowedOpenIds`, sender allowlist, chat allowlist, group-mention
    requirement (a GROUP message recovered from the list WITH bot-mention
    `mentions` evidence IS enqueued; one WITHOUT is DROPPED
    fail-closed), `message_id` dedup — and is NOT enqueued (assert the
    file does not appear); no gate is bypassed by reconciliation;
  - list items are normalized to the WS-event shape before the gates
    (`msg_type`/`body.content`/`sender.id`/`sender.sender_type`/
    `create_time`/`mentions`);
  - paging: `has_more` with a `page_token` reads the next page; the sweep
    stops at the cursor boundary;
  - sweep disabled (`inboundSweepMs = 0`) → zero `im.message.list` calls;
  - the sweep fires on startup and on WS reconnect (injectable clock).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** per §2.3 sweep wiring (per-chat cursors,
  discovery, normalization, shared gates).
- [ ] **Verify**: green.

### S1-T8 — `capBlocksAtSchemaLimit` P2 cleanup (`src/ui-composer.mjs`)
(P1-4)

- **Depends on**: nothing.
- [ ] **RED — write** `test/ui-composer-cap.test.mjs` covering:
  - a tiny profile (`max_block_markdown: 100`) with >64 blocks where
    EARLY non-markdown blocks (checks table / `metric_row` /
    `review_bug_matrix`, which the core emits before the evidence
    markdown) plus overflow `image` / `table` blocks all appear
    VERBATIM in the output (none silently dropped — `otherBlocks` is
    the FULL non-markdown set in input order), `validateBlocks` stays
    `true`, count ≤ 64, and `actions` is last;
  - **fail-closed bound (P1-4)**: a profile whose non-markdown blocks
    alone exceed `MAX_BLOCKS - 2` makes `capBlocksAtSchemaLimit` throw
    `ComposerError` (`CAP_OVERFLOW_NON_MARKDOWN`) instead of truncating;
  - the budget reserves TWO slots: an overflow with BOTH markdown and
    non-markdown blocks still totals ≤ 64 (the old
    `MAX_BLOCKS - 1 - n` formula produced 65);
  - an overflow of pure markdown still merges into the collapsible tail
    (today's behavior preserved);
  - an overflow with ONLY non-markdown blocks emits them verbatim with no
    collapsible at all;
  - the merged tail markdown never exceeds `maxMarkdown`.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** per §2.5.
- [ ] **Verify**: green; existing `test/ui-composer.test.mjs` 64-block /
  actions assertions unchanged.

### S1-T9 — Public barrel re-exports (`src/index.mjs`)

- **Depends on**: S1-T1.
- [ ] **RED — confirm** a test importing `createInboundInbox` /
  `ackInboundMessages` / `InboundInboxError` from `src/index.mjs` fails
  before the edit, passes after.
- [ ] **GREEN — implement** the additive re-export block per §2.6.
- [ ] **Verify**: green; `git diff src/index.mjs` purely additive.

### S1-T10 — Slice 1 verification & review gate

- **Depends on**: S1-T1..S1-T9.
- [ ] RED tests confirmed failing before each implementation (evidence in
  `05-evidence.md`).
- [ ] `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green
  (1 207 baseline + new tests).
- [ ] `npm run check:leaks` 0 findings.
- [ ] `npm pack --dry-run --json` 0 `specs/` entries.
- [ ] `loopx-flow doctor` exit 0; `loopx-flow pre-review --l0-only --json`
  exit 0, 0 violations.
- [ ] `~/.loopx/registry.global.json` SHA-256 unchanged.
- [ ] Code review approved before merge.

## Task → requirement traceability

| Task | Requirement | Acceptance criteria |
|---|---|---|
| S1-T1 | REQ-RID-001, REQ-RID-002, REQ-RID-003 | AC-01, AC-02, AC-03, AC-04, AC-05 |
| S1-T2 | REQ-RID-004 | AC-06 |
| S1-T3 | REQ-RID-005, REQ-RID-006 | AC-07, AC-08 |
| S1-T4 | REQ-RID-007 | AC-09, AC-10, AC-11 |
| S1-T5 | REQ-RID-008 | AC-12, AC-13 |
| S1-T6 | REQ-RID-009 | AC-14, AC-15 |
| S1-T7 | REQ-RID-010 | AC-16, AC-17 |
| S1-T8 | REQ-RID-011 | AC-18, AC-19 |
| S1-T9 | REQ-RID-012 | AC-20 |
| S1-T10 | REQ-RID-013, REQ-RID-014 | AC-21, AC-22, AC-23 |
