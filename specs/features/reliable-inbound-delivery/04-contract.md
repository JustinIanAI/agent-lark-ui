# 04 — Feature Contract

- **Contract-Status**: DRAFT (pending human Gate 1 approval; NOT self-approved)
- **Feature**: `reliable-inbound-delivery`
- **Feature Branch**: `feat/v091-reliable-inbound-spec` (Phase 0 spec
  PR); implementation branches derived from approved Gate 1 contract per
  LoopX workflow
- **LoopX Goal**: `PENDING-GATE1-REGISTRATION`
- **Base Commit**: `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc` (`origin/main`,
  `v0.9.0`)
- **Protocol Versions**: inbound event `im.message.receive_v1` (unchanged);
  webhook payload gains an additive `messages[]` batch array when the durable
  inbox is configured
- **Spec Anchors**: `specs/features/reliable-inbound-delivery/00-context.md`,
  `01-decisions.md` (ADR-RID-001..010), `02-design.md`, `03-tasks.md`,
  `05-evidence.md`
- **Revision**: Phase 0 initial draft (2026-12-20)
- **Freeze Rule**: This contract is DRAFT and non-binding for implementation
  until a human reviewer approves Gate 1. After approval, any change to
  requirements, acceptance criteria, public error codes/shapes, limits,
  security invariants, scope, or allowed write scope requires an explicit
  contract revision and fresh approval. Implementation must not self-approve
  Gate 1, write to `~/.loopx/registry.global.json`, merge, or release.

## 1. Summary & Technical Requirement

Deliver `agent-lark-ui` `v0.9.1` reliable inbound delivery as ONE
implementation slice on top of `v0.9.0`:

1. **Zero-Dependency Durable Local Inbound Inbox**
   (`src/inbound-inbox.mjs`): no SQLite, no native dependencies, no new npm
   package. Reuses the proven `v0.6.1`/`v0.8.0` atomic per-file discipline
   (`<inboxDir>/<safe_msg_id>.json` + `<inboxDir>/watermark.json`, directory
   `0700` / files `0600`, temp + rename + lockless `state_version` CAS).
   State machine `received` → `dispatched` → `acked` (plus `dead_letter`
   after `max_retries`); idempotent `enqueue` by `message_id`; bounded
   retention GC of old `acked` files; secret-scrubbed error persistence.
2. **Coalesced Batching + Single-Flight Dispatch + End-to-End ACK**
   (`src/bridge.mjs`, `src/config.mjs`, `src/reply.mjs`,
   `bin/agent-lark-reply.mjs`, `src/index.mjs`): **100% backward compatible
   when unconfigured** — with `AGENT_LARK_INBOUND_INBOX_DIR` unset the
   existing direct-forward behavior is byte-for-byte preserved so all
   existing 1 207 tests remain green without breaking callers. When the
   durable inbox is configured: the Feishu WS handler persists the inbound
   event atomically to disk and returns immediately (`<50ms` fast ACK to
   Feishu WS); a short coalescing window
   (`AGENT_LARK_INBOUND_COALESCE_MS`, default `1500` ms when the inbox is
   enabled, `0` disables coalescing) merges rapid bursts in the same chat
   into a single batch webhook payload (`messages: [...]` alongside the
   backward-compatible top-level summary/first-message fields); single-flight
   per-chat dispatch NEVER marks `acked` on bare HTTP 200 and awaits the
   explicit E2E ACK (`ackInboundMessages` library API,
   `agent-lark-reply.mjs` auto-ack when `--message-id` succeeds and the
   inbox is set, plus standalone `--ack-message-id` flag); unacked batches
   are retried after `AGENT_LARK_INBOUND_ACK_TIMEOUT_MS` (default `60000`
   ms) with capped backoff up to `AGENT_LARK_INBOUND_MAX_RETRIES`.
   **Watermark Reconciliation Sweep**: optional
   `AGENT_LARK_INBOUND_SWEEP_MS` (default `60000` ms when the inbox is
   enabled and the sweep is enabled, `0` disables) calling read-only
   `im.message.list` on startup/reconnect/interval to recover any WS-missed
   messages newer than `watermark.json` — strictly routed through ALL
   existing inbound security gates (`allowedChatIds`, `allowedOpenIds`,
   bot self-filter, `message_id` dedup).
3. **PR #24 Non-Blocking P2 Cleanup** (`src/ui-composer.mjs`):
   `capBlocksAtSchemaLimit` preserves non-markdown `image`/`table` blocks
   cleanly on extreme tiny-profile (`>64`-block) overflow (matching its
   comment) while keeping `validateBlocks === true` and `actions` preserved.

This is a **Technical Requirement** contract (zero user stories).
Implementation is gated by this document and the ADRs in `01-decisions.md`;
all work is TDD as specified in `03-tasks.md`.

## 2. Structured Requirements (`REQ-RID-*`)

### REQ-RID-001 — Durable local inbox module (`src/inbound-inbox.mjs`)

Provide `createInboundInbox({ dir, now, scrubber, maxRetries = 5,
ackTimeoutMs = 60_000, retentionMs = 86_400_000, deadLetterRetentionMs =
604_800_000, readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync,
unlinkSync, statSync } = {})`:

- **Zero dependencies**: imports only `node:fs`, `node:path`,
  `node:crypto`. No SQLite, no native module, no package.json change.
- **Layout**: `<inboxDir>/<safe_msg_id>.json` (one record per message,
  mode `0600`) plus `<inboxDir>/watermark.json`, under a directory created
  `0700`. `safe_msg_id` replaces every character outside
  `[A-Za-z0-9._:-]` in `message_id` with `_`; the names `watermark.json`
  and `.tmp-*` are reserved and unreachable from any Feishu id shape.
- **Record envelope** (locked): `{ inbox_version: 1, message_id, chat_id,
  chat_type, sender_open_id, message_type, text, root_id, parent_id,
  received_at, state, attempts, max_retries, state_version,
  dispatched_at, acked_at, dead_letter_at, last_error, batch_id }` where
  `state ∈ received | dispatched | acked | dead_letter`.
- **Atomic write**: `openSync(temp, 'wx', 0o600)` → `writeFileSync` →
  `renameSync(temp, target)` → mandatory post-write re-read comparing
  `state_version`; a mismatch returns `{ ok: false, conflict: true }`
  (never a silent success). Oversized records
  (`> INBOUND_MAX_RECORD_BYTES = 256_000`) throw
  `INBOX_RECORD_TOO_LARGE` before any write.
- **API**: `enqueue(record)`, `listByChat(chatId, { state })`
  (oldest-first), `markDispatched(messageIds, { batchId, at })`,
  `ack(messageIds, { at })`, `markDeadLetter(messageIds, { error, at })`,
  `sweepWatermark({ at })`, `gc({ at })`, `status()`.
- **Purity**: `listByChat`, `status` and the watermark read never write to
  disk; `now` is injected for every timestamp (zero wall-clock reads —
  source-level assertion in tests).
- **Fail-closed errors**: `InboundInboxError` with codes
  `INBOX_INVALID_TRANSITION`, `INBOX_RECORD_NOT_FOUND`,
  `INBOX_RECORD_TOO_LARGE`, `INBOX_CAS_CONFLICT`, `INBOX_CORRUPT`.

### REQ-RID-002 — State machine, idempotent enqueue, dead-letter bound

- `enqueue` is idempotent by `message_id`: a second enqueue of the same id
  returns the EXISTING record and leaves exactly one record file.
- Transitions are fail-closed: `markDispatched` requires
  `state === 'received'`; `ack` requires `state === 'dispatched'`;
  `markDeadLetter` requires `state ∈ received | dispatched`; any other
  transition throws `INBOX_INVALID_TRANSITION`.
- `ack` is idempotent: an already-`acked` record is returned, not rejected;
  an unknown `message_id` is reported (not thrown) by
  `ackInboundMessages` and thrown as `INBOX_RECORD_NOT_FOUND` by the
  single-record `ack`.
- A record whose `attempts >= max_retries` is moved to `dead_letter`
  (terminal, with `dead_letter_at` and the scrubbed final error) and is
  never re-dispatched.

### REQ-RID-003 — Secret-scrubbed persistence

- Every error string persisted into a record (`last_error`,
  dead-letter reason) is scrubbed with the configured service secrets
  (`webhookUrl`, `appSecret`, `appId` — the same triple the outbox store
  scrubs) before write; the webhook URL never appears in any inbox file.
- The scrubber is injected (`scrubber`), so tests can assert the on-disk
  file, not just the return value.

### REQ-RID-004 — Inbound env contract (`src/config.mjs`)

`loadConfig` gains, all strictly opt-in, all validated fail-closed
(`ConfigError`; integer-ms keys use the existing `parsePositiveInt`
discipline; `0` is legal = disabled):

| Config key | Env var | Default |
|---|---|---|
| `inboundInboxDir` | `AGENT_LARK_INBOUND_INBOX_DIR` | `null` (absent = feature off) |
| `inboundCoalesceMs` | `AGENT_LARK_INBOUND_COALESCE_MS` | `1500` when the inbox is set, else `null` |
| `inboundAckTimeoutMs` | `AGENT_LARK_INBOUND_ACK_TIMEOUT_MS` | `60_000` |
| `inboundMaxRetries` | `AGENT_LARK_INBOUND_MAX_RETRIES` | `5` |
| `inboundSweepMs` | `AGENT_LARK_INBOUND_SWEEP_MS` | `60_000` when the inbox is set, else `null` |
| `inboundRetentionMs` | `AGENT_LARK_INBOUND_RETENTION_MS` | `86_400_000` |

- Non-integer / negative / whitespace-padded values throw `ConfigError`;
  `0` is accepted and means disabled.
- `describeConfig` exposes the six keys (paths/numbers only — never a
  secret). No existing key changes meaning.

### REQ-RID-005 — Backward compatibility when unconfigured

- With `AGENT_LARK_INBOUND_INBOX_DIR` unset: `inboundInboxDir === null`,
  `createIncomingHandler` skips every inbox call, and the handler body is
  today's sequence unchanged (gates → merge_forward → media → ack reaction
  → `buildIncomingMessagePayload` → `forwardWebhook` → result). The webhook
  payload shape, call pattern and timing are byte-for-byte unchanged.
- All existing 1 207 tests pass without a single edit — that is the
  backward-compatibility proof.

### REQ-RID-006 — Persist-first handler + fast ACK

- When the inbox is configured, the handler persists the inbound record
  atomically (after every existing gate) and returns
  `{ status: 'persisted', record }` immediately — no webhook call inside
  the handler; the handler resolves in well under 50 ms (injectable
  `now`/`sleep`; asserted in tests).
- Re-delivering the same event is idempotent (one record file).

### REQ-RID-007 — Coalesced batching + batch payload shape

- `AGENT_LARK_INBOUND_COALESCE_MS > 0`: the handler waits for the per-chat
  coalescing window to close (injectable `sleep`) before the dispatcher
  forms the batch; every `received` record for the same `chat_id` inside
  the window becomes one `messages[]` entry.
- The batch payload is a SUPERSET of today's shape: the existing top-level
  fields (`sender_open_id`, `chat_id`, `message_id` (first message),
  `root_id`, `message_type`, `text` (first message), `received_at`
  (earliest)) keep their meaning, and a new `messages: [{ message_id,
  chat_id, sender_open_id, message_type, text, received_at, root_id }]`
  array carries every batched record with the same field names.
- Both `generic` and `orca-inbound` adapters receive the batch shape
  unchanged through their existing `format(payload, context)` seam.
- Windows are per-chat; `coalesceMs = 0` ships one webhook call per message
  (one-element `messages[]` batch shape still present).

### REQ-RID-008 — Single-flight dispatch; HTTP 200 never marks `acked`

- One in-flight dispatch per `chat_id` at any instant; a second batch for
  the same chat chains behind the first (its records join the same batch —
  never double-sent; `enqueue` idempotence + `markDispatched` CAS make a
  double-send impossible).
- Dispatch marks records `dispatched` only AFTER the webhook POST returns
  2xx — and never `acked` on that basis.
- A batch whose records stay `dispatched` past `AGENT_LARK_INBOUND_ACK_TIMEOUT_MS`
  is retried with the same `batch_id` and the same stable
  `Idempotency-Key`, `attempts` advancing, capped backoff
  (`ackTimeoutMs * 2^(attempt-1)`), up to `AGENT_LARK_INBOUND_MAX_RETRIES`
  total attempts; exhaustion moves the records to `dead_letter` with the
  scrubbed error.
- A chat's slow batch never blocks another chat's batch (per-chat
  single-flight, not a global lock).

### REQ-RID-009 — End-to-end ACK surfaces

- `ackInboundMessages({ inbox, messageIds, now })` is exported from
  `src/inbound-inbox.mjs` and re-exported from `src/index.mjs`: moves the
  named records `dispatched` → `acked` idempotently (already-`acked` /
  `received` records are reported, not rejected; unknown ids are reported
  as unknown).
- `bin/agent-lark-reply.mjs` (via `src/reply.mjs` `main`): when
  `--message-id <om_...>` succeeds AND the inbox is configured, the CLI
  auto-acks that exact inbound record after a successful delivery
  (best-effort — an ack failure never fails the reply; `--dry-run` never
  acks).
- `--ack-message-id <om_...>` is a standalone flag (shape-validated like
  `--message-id`): acks without sending; requires the inbox to be
  configured, else exits 2 with `INBOX_NOT_CONFIGURED`.
- Usage text documents `--ack-message-id`.
- No webhook receiver contract changes.

### REQ-RID-010 — Watermark reconciliation sweep

- `AGENT_LARK_INBOUND_SWEEP_MS > 0` (and the inbox configured) drives a
  sweep on startup, on WS `onReconnected`, and every interval: read-only
  `client.im.message.list({ params: { container_id_type: 'chat',
  container_id: <chat_id>, start_time: <watermark>, sort_type:
  'ByCreateTimeAsc', page_size: 50 } })` per allowlisted chat, paging
  until `has_more` is false.
- Recovered messages are re-enqueued ONLY after passing the identical
  inbound gate sequence (sender allowlist, chat allowlist, group-mention
  requirement, `message_id` dedup) — the sweep is a delivery path, not a
  security exception.
- The watermark advances to the newest `create_time` seen ONLY after the
  sweep's enqueues succeed, so a crashed sweep re-reads the same window
  (at-least-once; idempotent enqueue makes that safe).
- `sweepMs = 0` or the inbox unset → zero `im.message.list` calls.

### REQ-RID-011 — Composer cap P2 cleanup (`src/ui-composer.mjs`)

- `capBlocksAtSchemaLimit` preserves non-markdown blocks
  (`image`, `table`, `metric_row`, `review_bug_matrix`, `checklist`,
  `diff_summary`) in the overflow tail VERBATIM — none silently dropped —
  while keeping the final count ≤ `MAX_BLOCKS` (64), `validateBlocks`
  `true`, and `actions` last.
- The merged markdown tail collapsible is emitted only when the overflow
  actually contains markdown; a pure-non-markdown overflow emits no merged
  collapsible at all.
- An overflow with both markdown and non-markdown keeps both.

### REQ-RID-012 — Packaging, hygiene & Phase 0 discipline

- No new runtime dependency; `package.json` stays `0.9.0`;
  `MCP_SERVER_VERSION` stays `0.9.0` until the separate release-prep
  commit.
- `specs/` excluded from the npm tarball (`npm pack --dry-run --json`
  shows 0 `specs/` entries); leak scan 0 findings.
- Records are `0600` under a `0700` directory; no record carries the
  webhook URL.
- Phase 0 adds exactly the six capsule files under
  `specs/features/reliable-inbound-delivery/` and touches none of `src/`,
  `bin/`, `test/`, `package.json`, `package-lock.json`, `README.md`,
  `CHANGELOG.md`, `skills/`, or `~/.loopx/registry.global.json`.

## 3. Acceptance Criteria (AC matrix / Feature-level AC)

| AC | Criterion | Slice |
|---|---|---|
| AC-01 | `createInboundInbox` enforces `0700` dir / `0600` files; atomic temp+rename write with mandatory post-write re-read; oversized records rejected pre-write; corrupt records counted, never thrown | 1 |
| AC-02 | State machine: `received` → `dispatched` → `acked` + terminal `dead_letter`; illegal transitions fail closed; `enqueue` idempotent by `message_id` (one file); `ack` idempotent on `acked` | 1 |
| AC-03 | CAS conflict returns `{ ok: false, conflict: true }` (never silent success); injected `now` used for every timestamp (zero wall-clock reads); pure reads never write | 1 |
| AC-04 | All six `AGENT_LARK_INBOUND_*` keys validated fail-closed; `0` legal = disabled; defaults applied only when the inbox is enabled; `describeConfig` exposes the six keys, no secret | 1 |
| AC-05 | Unconfigured bridge: webhook body, call sequence and timing byte-identical to today (the 1 207-test regression floor) | 1 |
| AC-06 | Configured handler persists atomically after every gate and returns `{ status: 'persisted' }` without a webhook call, well under 50 ms; re-delivery idempotent | 1 |
| AC-07 | Coalescing: same-chat burst inside the window → ONE webhook call with `messages[]` + backward-compatible top-level fields; per-chat windows; `coalesceMs = 0` → one call per message | 1 |
| AC-08 | Both `generic` and `orca-inbound` adapters carry the batch shape unchanged through the existing adapter seam | 1 |
| AC-09 | HTTP 200 leaves records `dispatched`, NEVER `acked`; per-chat single-flight chains (no double-send); a slow chat never blocks another chat | 1 |
| AC-10 | Unacked batches retry after `ackTimeoutMs` with the same `Idempotency-Key` and advancing `attempts`, capped backoff, then `dead_letter` with a scrubbed error | 1 |
| AC-11 | `ackInboundMessages` acks idempotently and reports unknown ids; `--ack-message-id` acks without sending (exit 0); without the inbox configured it exits 2 `INBOX_NOT_CONFIGURED` | 1 |
| AC-12 | `--message-id` + inbox configured + successful delivery → auto-ack writes `acked_at` (best-effort, never fails the reply); `--dry-run` never acks; usage documents the flag | 1 |
| AC-13 | Sweep: `im.message.list` read-only, cursor-bounded paging; recovered messages pass the identical gate sequence (a gated-out message is never enqueued); watermark advances only after enqueues succeed | 1 |
| AC-14 | Sweep fires on startup + WS reconnect + interval; `sweepMs = 0` or inbox unset → zero `im.message.list` calls | 1 |
| AC-15 | `capBlocksAtSchemaLimit` preserves `image`/`table`/`metric_row`/`review_bug_matrix`/`checklist`/`diff_summary` verbatim on >64-block overflow; `validateBlocks` true; count ≤ 64; `actions` last | 1 |
| AC-16 | Pure-markdown overflow still merges into the collapsible tail (today's behavior preserved); mixed overflow keeps both; merged tail ≤ `maxMarkdown` | 1 |
| AC-17 | `src/index.mjs` re-exports `createInboundInbox` / `ackInboundMessages` / `InboundInboxError` / `INBOUND_MAX_RECORD_BYTES` additively; every existing export unchanged | 1 |
| AC-18 | Both timezone runs green (1 207 baseline + new tests); leak scan 0; pack 0 `specs/`; doctor exit 0; pre-review 0 violations; registry SHA-256 unchanged | 1 |
| AC-19 | Slice 1 write scope matches §5 exactly (verifier-clean) | 1 |
| AC-20 | Phase 0 discipline: exactly six capsule files; nothing else moves; versions stay `0.9.0` | 0 |

## 4. Scope & Non-goals

- **In scope**: the durable inbox module; the six inbound env keys;
  persist-first handler path; coalescing + batch payload; single-flight
  dispatcher + retry/dead-letter; `ackInboundMessages` + the two CLI ACK
  surfaces; watermark sweep; composer cap cleanup; the barrel re-exports;
  the tests named in §5.
- **Out of scope**: any durable-store engine beyond the local file inbox
  (no SQLite / Redis / native module); outbound-side semantics (outbox,
  audit, feed-dedup, HITL store, card rendering, `ComposerAdapter` seam);
  multi-process clustering / network replication; gateway-level delivery
  retries; any webhook receiver contract change beyond the additive
  `messages[]` batch shape; version bumps inside the slice; LoopX registry
  mutation; Gate 1 / Gate 2 self-approval; merge / release in Phase 0.

Pre-reading note for §5 (not scope entries): the three bridge/config/reply
test files and ui-composer.test.mjs only ever GAIN appended cases — every
existing assertion stays green without edit (that is the backward-
compatibility proof). ui-composer.test.mjs's existing 64-block /
actions-preserved assertions are the regression floor for the cap cleanup.
All new surfaces live in NEW test files. bin/agent-lark-reply.mjs needs NO
edit (it is a thin shim over main in src/reply.mjs).
src/adapters/webhook.mjs and src/adapters/orca-inbound.mjs need NO edit —
the batch shape flows through their existing adapter format seam unchanged.
package.json, package-lock.json, CHANGELOG.md, skills/,
test/ui-composer-adapter.test.mjs, test/webhook.test.mjs and
test/blocks-new-types.test.mjs are out of scope.

## 5. Allowed write scope (implementation slices)

- **Slice 1**:
  - `src/inbound-inbox.mjs`
  - `src/config.mjs`
  - `src/bridge.mjs`
  - `src/reply.mjs`
  - `src/index.mjs`
  - `src/ui-composer.mjs`
  - `test/inbound-inbox.test.mjs`
  - `test/bridge-inbox.test.mjs`
  - `test/reply-ack.test.mjs`
  - `test/ui-composer-cap.test.mjs`
  - `test/bridge.test.mjs`
  - `test/config.test.mjs`
  - `test/reply.test.mjs`
  - `test/ui-composer.test.mjs`
  - `.env.example`
  - `README.md`
  - `docs/protocol.md`

## 6. Verification plan

Each slice, before merge:

1. RED tests written and confirmed failing before implementation,
   including: the state-machine matrix (every legal + illegal transition),
   the CAS-conflict case, the scrubber-on-disk case, the unconfigured
   byte-identity case, the coalescing one-call-per-burst case, the
   HTTP-200-never-acks case, the dead-letter bound, the sweep gate
   bypass attempt, and the composer overflow-preservation case.
2. `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green
   (1 207 baseline + new tests).
3. `npm run check:leaks` 0 findings.
4. `npm pack --dry-run --json` 0 `specs/` entries.
5. `loopx-flow doctor` exit 0.
6. `loopx-flow pre-review --l0-only --json` exit 0, 0 violations.
7. `~/.loopx/registry.global.json` SHA-256 unchanged
   (`9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`).
8. Code review approval.

Phase 0 additionally runs, on the final committed tree:

- `contract-spec.js verify` on this `04-contract.md` → `ok: true`,
  `0 errors`, every write-scope entry a real file path.
- Character hygiene scan of all six capsule files: zero `U+FFFD`,
  zero raw NUL/C0/C1 control bytes other than `\n`/`\t`.
- `shasum -a 256` of this `04-contract.md` recorded in `05-evidence.md`
  and the PR body.
- `git diff --name-only origin/main...HEAD` → exactly the six capsule
  files.

## 7. Dependency order

Gate 1 approval → S1-T1 → S1-T2 → S1-T3 → S1-T4 → S1-T5 → S1-T6 →
S1-T7 → S1-T8 → S1-T9 (Slice 1 gate). One slice; Slice 2 does not exist.

## 8. Risks & review points

- **Write-scope completeness**: every file the slice will touch is
  enumerated in §5 — including `.env.example`, `README.md` and
  `docs/protocol.md` (the operator/documentation surface for six new env
  keys and one new CLI flag). Any further file an implementation slice must
  touch requires a contract revision before the slice starts.
- **Backward compatibility (hard invariant)**: review must confirm the
  unconfigured path is byte-identical (the 1 207-test floor) and that the
  batch payload is a strict superset of today's shape.
- **Security inheritance**: review must confirm the sweep routes through
  the identical gates — no reconciliation exception — and that a gated-out
  sweep message is never persisted.
- **Secrets at rest**: review must confirm scrubbing happens at the write
  path (assert the on-disk file) and that no record carries the webhook URL.
- **E2E ACK semantics**: review must confirm HTTP 200 never writes `acked`
  and that the only `acked` writers are `ackInboundMessages` /
  `--ack-message-id` / the auto-ack branch.
- **Single-flight correctness**: review must confirm per-chat chaining
  (not a global lock) and that a double-send is impossible
  (`enqueue` idempotence + `markDispatched` CAS).
- **Composer cap**: review must confirm non-markdown overflow blocks are
  preserved verbatim, `validateBlocks` stays true, and today's
  markdown-merge behavior is preserved.
- **Phase 0 discipline**: exactly six capsule files; nothing else moves.
