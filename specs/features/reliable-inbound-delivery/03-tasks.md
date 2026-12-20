# 03 — Tasks

- **Feature**: `reliable-inbound-delivery`
- **Base**: `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc` (`v0.9.0`)
- **Method**: TDD — every task writes RED tests first, confirms they fail,
  then implements GREEN, then verifies.
- **Revision**: Phase 0 initial draft (2026-12-20)

## Slice 1 — Durable Inbound Inbox + Coalesced Batching + Single-Flight +
  E2E ACK + Sweep + Composer P2 Cleanup

### S1-T1 — `src/inbound-inbox.mjs` durable local inbox

- **Depends on**: nothing (new module).
- [ ] **RED — write** `test/inbound-inbox.test.mjs` covering:
  - `createInboundInbox` creates the dir `0700` and writes records `0600`
    (assert modes via `statSync`);
  - `enqueue` writes `<safe_msg_id>.json` and returns the record with
    `state: 'received'`; a second `enqueue` with the same `message_id`
    returns the SAME record (idempotent — one file, no duplicate);
  - state machine: `markDispatched` (received → dispatched), `ack`
    (dispatched → acked), illegal transitions throw
    `INBOX_INVALID_TRANSITION` (`ack` a `received` record; `markDispatched`
    an `acked` record); unknown `message_id` throws
    `INBOX_RECORD_NOT_FOUND`;
  - `ack` is idempotent on an already-`acked` record (returns it, no throw);
  - `markDeadLetter` is terminal — a subsequent `markDispatched` fails
    closed;
  - CAS: a record written with `state_version` 1, then externally advanced to
    version 2, makes the stale writer's `markDispatched` return
    `{ ok: false, conflict: true }` (never a silent success);
  - a record over `INBOUND_MAX_RECORD_BYTES` throws `INBOX_RECORD_TOO_LARGE`
    before any file is written;
  - a corrupt record file (invalid JSON) makes `listByChat`/`status` count it
    under `corrupt` and never throw;
  - `sweepWatermark` reads/writes `watermark.json`; `gc` removes `acked`
    records older than `retentionMs`, keeps `dead_letter` until
    `deadLetterRetentionMs`, and reclaims `.tmp-*` files older than 10 min;
  - injected `now` is used for every timestamp (zero wall-clock reads in
    the module — source-level assertion like the composer tests);
  - scrubber: an error containing the webhook URL / app secret is scrubbed
    before it lands in `last_error` (assert the file on disk, not just the
    return value);
  - purity: `listByChat` / `status` never write (mtime unchanged).
- [ ] **RED — confirm** the tests fail (module does not exist).
- [ ] **GREEN — implement** `src/inbound-inbox.mjs` per §2.1 of
  `02-design.md`.
- [ ] **Verify**: `node --test test/inbound-inbox.test.mjs` green.

### S1-T2 — `src/config.mjs` inbound env keys

- **Depends on**: nothing.
- [ ] **RED — write** appended cases in `test/config.test.mjs` covering:
  - all six `AGENT_LARK_INBOUND_*` keys absent → `inboundInboxDir === null`,
    `inboundCoalesceMs === null`, `inboundSweepMs === null`, and the other
    three defaults (`60_000` / `5` / `86_400_000`) — unconfigured is inert;
  - `AGENT_LARK_INBOUND_INBOX_DIR` set → `inboundInboxDir` resolved absolute,
    `inboundCoalesceMs` defaults to `1500`, `inboundSweepMs` defaults to
    `60_000`;
  - each numeric key parses (`AGENT_LARK_INBOUND_COALESCE_MS=0` is legal =
    disabled; non-integer / negative / whitespace-padded throws `ConfigError`);
  - `describeConfig` exposes the six keys and no secret.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** per §2.2.
- [ ] **Verify**: green; existing config tests unchanged.

### S1-T3 — Persist-first handler path + fast ACK (`src/bridge.mjs`)

- **Depends on**: S1-T1, S1-T2.
- [ ] **RED — write** appended cases in `test/bridge.test.mjs` covering:
  - inbox absent (today's config) → the handler's webhook body and call
    sequence are byte-identical to the existing tests (the regression
    floor — no new call, same payload);
  - inbox present → the handler persists the record, returns
    `{ status: 'persisted' }` WITHOUT calling the webhook, and the record
    file exists with `state: 'received'`;
  - the handler returns in well under 50 ms with the inbox on (injectable
    `now`/`sleep`, assert no webhook call happens inside the handler);
  - re-delivering the same event is idempotent (one record file).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** the persist-first branch per §2.3.
- [ ] **Verify**: green; every pre-existing bridge test unchanged.

### S1-T4 — Coalesced batching + batch payload shape (`src/bridge.mjs`,
  `src/adapters/webhook.mjs`)

- **Depends on**: S1-T3.
- [ ] **RED — write** appended cases in `test/bridge.test.mjs` covering:
  - three events in one chat inside the coalesce window (injectable
    `sleep`) → exactly ONE webhook call whose body carries
    `messages.length === 3` plus the backward-compatible top-level
    first-message fields;
  - two chats bursting concurrently → two independent batches (per-chat
    windows, no cross-chat delay);
  - `inboundCoalesceMs = 0` → one webhook call per message (batch shape
    still present, one-element `messages[]`);
  - both `generic` and `orca-inbound` formats receive the batch shape
    unchanged through their existing adapter seam.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** the coalescing window + batch builder per §2.3.
- [ ] **Verify**: green.

### S1-T5 — Single-flight dispatch + retry/dead-letter (`src/bridge.mjs`)

- **Depends on**: S1-T4.
- [ ] **RED — write** appended cases in `test/bridge.test.mjs` covering:
  - HTTP 200 from the webhook leaves records `dispatched` and NEVER `acked`
    (assert the on-disk state after the call resolves);
  - two batches for the same chat chain behind the single-flight map (the
    second webhook call happens after the first resolves — assert call
    order with an injectable sleep);
  - a batch still `dispatched` after `ackTimeoutMs` is retried with the same
    `Idempotency-Key` and advancing `attempts`; after `maxRetries` the
    records are `dead_letter` with a scrubbed `last_error`;
  - a chat's slow batch never blocks another chat's batch (per-chat
    single-flight, not global).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** the dispatcher per §2.3.
- [ ] **Verify**: green.

### S1-T6 — E2E ACK surfaces (`src/reply.mjs`, `bin/agent-lark-reply.mjs`)

- **Depends on**: S1-T1.
- [ ] **RED — write** `test/reply-ack.test.mjs` covering:
  - `ackInboundMessages({ inbox, messageIds })` moves dispatched →
    `acked`; idempotent on `acked`; reports unknown ids without throwing;
  - `--ack-message-id om_x` with the inbox configured acks the record and
    prints `{ ok: true, acked: ['om_x'], unknown: [] }` (exit 0);
  - `--ack-message-id` WITHOUT the inbox configured exits 2 with
    `INBOX_NOT_CONFIGURED` (fail closed, no send attempted);
  - `--message-id om_x` + inbox configured + successful delivery →
    auto-ack writes `acked_at` (best-effort: a failing ack never fails the
    reply); `--dry-run` never acks;
  - usage text documents `--ack-message-id`.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** per §2.4.
- [ ] **Verify**: green; existing reply tests unchanged.

### S1-T7 — Watermark reconciliation sweep (`src/bridge.mjs`)

- **Depends on**: S1-T3, S1-T5.
- [ ] **RED — write** appended cases in `test/bridge.test.mjs` covering:
  - `im.message.list` returns a message newer than the watermark → the
    sweep enqueues it (record file appears) and advances the watermark only
    after the enqueue succeeds;
  - a sweep-recovered message that fails ANY gate (sender allowlist, chat
    allowlist, mention, dedup) is NOT enqueued — the sweep routes through
    the identical gate sequence (assert the file does not appear);
  - paging: `has_more` with a `page_token` reads the next page; the sweep
    stops at the watermark boundary;
  - sweep disabled (`inboundSweepMs = 0`) → zero `im.message.list` calls;
  - the sweep fires on startup and on WS reconnect (injectable clock).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** per §2.3 sweep wiring.
- [ ] **Verify**: green.

### S1-T8 — `capBlocksAtSchemaLimit` P2 cleanup (`src/ui-composer.mjs`)

- **Depends on**: nothing.
- [ ] **RED — write** `test/ui-composer-cap.test.mjs` covering:
  - a tiny profile (`max_block_markdown: 100`) with >64 blocks where the
    overflow tail contains `image` / `table` / `metric_row` /
    `review_bug_matrix` blocks → all of them appear VERBATIM in the output
    (none silently dropped), `validateBlocks` stays `true`, count ≤ 64, and
    `actions` is last;
  - an overflow of pure markdown still merges into the collapsible tail
    (today's behavior preserved);
  - an overflow with BOTH markdown and non-markdown keeps both (merged
    collapsible + verbatim non-markdown blocks);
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
| S1-T1 | REQ-RID-001, REQ-RID-002, REQ-RID-003 | AC-01, AC-02, AC-03 |
| S1-T2 | REQ-RID-004 | AC-04 |
| S1-T3 | REQ-RID-005 | AC-05, AC-06 |
| S1-T4 | REQ-RID-006 | AC-07, AC-08 |
| S1-T5 | REQ-RID-007 | AC-09, AC-10 |
| S1-T6 | REQ-RID-008 | AC-11, AC-12 |
| S1-T7 | REQ-RID-009 | AC-13, AC-14 |
| S1-T8 | REQ-RID-010 | AC-15, AC-16 |
| S1-T9 | REQ-RID-011 | AC-17 |
| S1-T10 | REQ-RID-012 | AC-18, AC-19, AC-20 |
