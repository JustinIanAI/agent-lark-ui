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
  `01-decisions.md` (ADR-RID-001..012), `02-design.md`, `03-tasks.md`,
  `05-evidence.md`
- **Revision**: Round 1 review closure (Codex REQUEST_CHANGES — 2 P0 + 5 P1 +
  4 P2, all closed inside the capsule; see `05-evidence.md` §0)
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
   (immutable hash-named revision files
   `<sha256_hex(canonicalJSON([message_id]))>.r<NNNNNN>.json` +
   per-chat `watermarks/<sha256_hex(chat_id)>.json` cursors, directory
   `0700` / files `0600`, temp + `linkSync` CAS with mandatory post-link
   re-scan — the exact primitive `src/outbox-store.mjs:388-433` proves;
   `renameSync` is NOT used because it is an unconditional replace, not CAS).
   State machine `received` → `in_flight` → `dispatched` → `acked` (plus
   terminal `dead_letter` after the retry bound); idempotent `enqueue` by
   `message_id`; persist-first RAW event + background enrichment; bounded
   retention GC of old `acked` files; whole-envelope secret scrubbing at the
   write path.
2. **Coalesced Batching + Single-Flight Dispatch + End-to-End ACK**
   (`src/bridge.mjs`, `src/config.mjs`, `src/reply.mjs`,
   `bin/agent-lark-reply.mjs`, `src/index.mjs`,
   `src/adapters/orca-inbound.mjs`): **100% backward compatible when
   unconfigured** — with `AGENT_LARK_INBOUND_INBOX_DIR` unset the existing
   direct-forward behavior is byte-for-byte preserved so all existing 1 207
   tests remain green without breaking callers. When the durable inbox is
   configured: the Feishu WS handler persists the RAW inbound event
   atomically to disk and returns immediately (`<50ms` fast ACK to Feishu
   WS, no network call in the handler); a short coalescing window
   (`AGENT_LARK_INBOUND_COALESCE_MS`, default `1500` ms when the inbox is
   enabled, `0` disables coalescing) merges rapid bursts in the same chat
   into a single batch webhook payload (`messages: [...]` alongside the
   backward-compatible top-level summary/first-message fields); single-flight
   per-chat dispatch with persisted leases NEVER marks `acked` on bare HTTP
   200 and awaits the explicit E2E ACK (`ackInboundMessages` library API,
   `agent-lark-reply.mjs` auto-ack when `--message-id` succeeds and the
   inbox is set, plus standalone `--ack-message-id` flag); unacked batches
   are retried after `AGENT_LARK_INBOUND_ACK_TIMEOUT_MS` (default `60000`
   ms) with capped backoff up to `AGENT_LARK_INBOUND_MAX_RETRIES`.
   **Watermark Reconciliation Sweep**: optional
   `AGENT_LARK_INBOUND_SWEEP_MS` (default `60000` ms when the inbox is
   enabled and the sweep is enabled, `0` disables) calling read-only
   `im.message.list` on startup/reconnect/interval with per-chat cursors to
   recover any WS-missed messages newer than the cursor — strictly routed
   through ALL existing inbound security gates (sender_type bot self-filter,
   `allowedChatIds`, `allowedOpenIds`, group-mention requirement,
   `message_id` dedup).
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
ackTimeoutMs = 60_000, coalesceMs = 1_500, retentionMs = 86_400_000,
deadLetterRetentionMs = retentionMs * 7, readFileSync, writeFileSync,
mkdirSync, readdirSync, unlinkSync, statSync, linkSync } = {})`:

- **Zero dependencies**: imports only `node:fs`, `node:path`,
  `node:crypto`. No SQLite, no native module, no package.json change.
- **Layout (P0-1/P2-1)**: `<inboxDir>/i-<sha256_hex(canonicalJSON([message_id]))>.r<NNNNNN>.json`
  — one IMMUTABLE revision file per state change (readers read the highest
  existing revision) — plus `<inboxDir>/watermarks/<sha256_hex(chat_id)>.json`
  per-chat sweep cursors, under a directory created `0700`. Every record
  file is written `0600`. `message_id` is shape-validated BEFORE hashing
  (non-empty string, ≤ 256 chars, no control characters → else
  `INBOX_INVALID_MESSAGE_ID`); because names are hashes of canonical JSON,
  distinct ids can never collide and no id can reach a reserved name
  (`watermark.json`, `watermarks/`, `.tmp-*`).
- **Atomic write (P0-1 — the repo's real CAS)**: `mkdirSync(dir, {
  recursive: true, mode: 0o700 })` → `openSync(temp, 'wx', 0o600)` →
  `writeFileSync` → `fsyncSync` → `linkSync(temp, target)` — `linkSync` is
  the kernel-atomic claim: if the target exists the call fails with `EEXIST`
  and NOTHING is clobbered, so two concurrent writers can never overwrite
  each other. The writer then re-reads the highest revision (MANDATORY
  post-link re-scan, exactly like the outbox store) and returns
  `{ ok: false, conflict: true }` when the on-disk state is not what it
  intended. A state transition is: read highest revision → validate the
  expected pre-state → build revision N+1 → `linkSync` → re-read. A stale
  writer loses the race, never a silent overwrite. `renameSync` is NOT used
  anywhere in the inbox: rename is an unconditional replace, so two writers
  that both read v1 both rename v2 and the later writer silently clobbers
  the earlier one — last-writer-wins masquerading as CAS.
- **Record envelope** (locked): `{ inbox_version: 1, message_id, chat_id,
  chat_type, sender_open_id, message_type, text, root_id, parent_id,
  received_at, state, attempts, max_retries, state_version, batch_id,
  lease_id, lease_expires_at, dispatched_at, acked_at, dead_letter_at,
  last_error, enrichment, attachments, enriched_at, enrichment_error }`
  where `state ∈ received | in_flight | dispatched | acked | dead_letter`
  and `enrichment ∈ pending | done | failed`.
- **API**: `enqueue(record)`, `claimBatch(chatId, { at })`,
  `markDispatched(messageIds, { batchId, at })`,
  `releaseClaim(messageIds, { at })`, `reclaimExpiredLease({ at })`,
  `ack(messageIds, { at })`, `markDeadLetter(messageIds, { error, at })`,
  `sweepCursor(chatId, { at })`, `gc({ at })`, `status()`.
- **Purity**: `listByChat`, `status` and the cursor read never write to
  disk; `now` is injected for every timestamp (zero wall-clock reads —
  source-level assertion in tests).
- **Fail-closed errors**: `InboundInboxError` with codes
  `INBOX_INVALID_TRANSITION`, `INBOX_RECORD_NOT_FOUND`,
  `INBOX_RECORD_TOO_LARGE`, `INBOX_CAS_CONFLICT`, `INBOX_CORRUPT`,
  `INBOX_INVALID_MESSAGE_ID`, `INBOX_SCRUBBER_REQUIRED`.

### REQ-RID-002 — State machine with leases; idempotent enqueue; dead-letter bound

- `enqueue` is idempotent by `message_id`: a second enqueue of the same id
  returns the EXISTING record and leaves exactly one record file.
- The locked migration matrix (every row is a CAS-published revision;
  illegal transitions throw `INBOX_INVALID_TRANSITION`):

```
enqueue            (none)        → received
claimBatch         received      → in_flight      claim + lease
markDispatched     in_flight     → dispatched     ONLY after POST 2xx
releaseClaim       in_flight     → received       non-2xx / crash recovery
reclaimExpiredLease in_flight    → received       lease expired
ack                dispatched    → acked          explicit E2E ACK
markDeadLetter     received|in_flight|dispatched → dead_letter   bound exhausted
gc                 acked|dead_letter  (file removed)            retention
```

- A record is NEVER marked `dispatched` before its webhook POST returns
  2xx — the crash window between claim and POST leaves the record
  `in_flight` (recoverable via lease expiry), never a false "sent".
- `attempts` counts POST attempts; `max_retries` counts ADDITIONAL attempts
  after the first (repo convention: `maxRetries = 0` means one attempt, no
  retries — matching `DEFAULT_WEBHOOK_MAX_RETRIES` semantics).
- `ack` is idempotent: an already-`acked` record is returned, not rejected;
  an unknown `message_id` is reported (not thrown) by
  `ackInboundMessages` and thrown as `INBOX_RECORD_NOT_FOUND` by the
  single-record `ack`.
- A record whose retries are exhausted (`attempts > max_retries`) is moved
  to `dead_letter` (terminal, with `dead_letter_at` and the scrubbed final
  error) and is never re-dispatched.

### REQ-RID-003 — Whole-envelope secret scrubbing (P1-5)

- `createInboundInbox` REQUIRES a `scrubber`; absent it throws
  `InboundInboxError` (`INBOX_SCRUBBER_REQUIRED`) — no silent no-op default.
- The scrubber is applied to the ENTIRE serialized envelope before write
  (`scrubber(JSON.stringify(record))` → parse back), so EVERY string field
  (`text`, `sender_open_id`, `last_error`, `enrichment_error`, …) is
  scrubbed with the configured service secrets (`webhookUrl`, `appSecret`,
  `appId` — the same triple the outbox store scrubs). No value derived from
  repo configuration or platform errors ever appears in any inbox file.
- Tests assert the file ON DISK, not just the return value.

### REQ-RID-004 — Inbound env contract (`src/config.mjs`) (P2-2)

`loadConfig` gains, all strictly opt-in, all validated fail-closed
(`ConfigError`; integer-ms keys use the existing `parsePositiveInt`
discipline; `0` is legal = disabled):

| Config key | Env var | Unset | Default (inbox enabled) | `0` means |
|---|---|---|---|---|
| `inboundInboxDir` | `AGENT_LARK_INBOUND_INBOX_DIR` | `null` (feature off) | — | n/a (path key) |
| `inboundCoalesceMs` | `AGENT_LARK_INBOUND_COALESCE_MS` | `null` | `1500` | coalescing off — per-message dispatch |
| `inboundAckTimeoutMs` | `AGENT_LARK_INBOUND_ACK_TIMEOUT_MS` | `null` | `60_000` | no ack-timeout retry — single attempt |
| `inboundMaxRetries` | `AGENT_LARK_INBOUND_MAX_RETRIES` | `null` | `5` | one attempt total, no retries |
| `inboundSweepMs` | `AGENT_LARK_INBOUND_SWEEP_MS` | `null` | `60_000` | sweep off — zero `im.message.list` calls |
| `inboundRetentionMs` | `AGENT_LARK_INBOUND_RETENTION_MS` | `null` | `86_400_000` | GC off — retain everything |

- `0` and "unset" are distinct everywhere: when the inbox dir is unset ALL
  six keys are `null` in `describeConfig` (absent, not `0`); when the inbox
  is enabled each `0` disables ONLY its own mechanism.
- Non-integer / negative / whitespace-padded values throw `ConfigError`.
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

### REQ-RID-006 — Persist-first RAW event + background enrichment (P1-2)

- When the inbox is configured, the handler persists the RAW inbound event
  atomically (after every existing gate) with `enrichment: 'pending'` and
  returns `{ status: 'persisted', record }` immediately — NO webhook call
  and NO network call inside the handler; the handler resolves in well
  under 50 ms (injectable `now`/`sleep`; asserted in tests, including for
  merge_forward and image events).
- Enrichment (merge_forward expansion, image download) runs as a BACKGROUND,
  retryable step per record: it CAS-updates the record
  (`enrichment: 'done'`, expanded `text`, `attachments`, `enriched_at`); a
  failed enrichment retries until `max_retries`, then persists
  `enrichment: 'failed'` with the scrubbed `enrichment_error` — and the
  record STILL dispatches with the raw text plus an explicit failure note
  (fail-graceful, matching today's `expandMergeForward` fallback posture).
- The dispatcher only dispatches records whose `enrichment` is `done` or
  `failed` — never `pending` (a pending record waits for its enrichment
  slot; crash recovery re-claims pending enrichments on the next tick).
- Re-delivering the same event is idempotent (one record file).

### REQ-RID-007 — Coalesced batching + batch payload through BOTH adapters
(P0-2)

- `AGENT_LARK_INBOUND_COALESCE_MS > 0`: the handler waits for the per-chat
  coalescing window to close (injectable `sleep`) before the dispatcher
  forms the batch; every `received` record for the same `chat_id` inside
  the window becomes one `messages[]` entry. Windows are per-chat; a burst
  in chat A never delays chat B's batch.
- The batch payload is a SUPERSET of today's shape: the existing top-level
  fields (`sender_open_id`, `chat_id`, `message_id` (first message),
  `root_id`, `message_type`, `text` (first message), `received_at`
  (earliest)) keep their meaning, and a new `messages: [{ message_id,
  chat_id, sender_open_id, message_type, text, received_at, root_id,
  attachments, enrichment }]` array carries every batched record with the
  same field names the top level already uses.
- The `generic` adapter (`src/adapters/webhook.mjs`) is an identity
  formatter and carries `messages` through with NO edit.
- The `orca-inbound` adapter (`src/adapters/orca-inbound.mjs`) IS EDITED in
  Slice 1 (P0-2): today's `formatOrcaInboundPayload`
  (`src/adapters/orca-inbound.mjs:34-49`) rebuilds the payload
  field-by-field and silently drops `messages[]`. The locked serialization
  for `event_type === 'im.message.receive_v1'` with a batch: the returned
  object carries `chat_id`, `chat_type`, `message_id`, `root_id`,
  `parent_id`, `sender_open_id`, `message_type`, `text`, `received_at`
  copied from the payload (first message), `attachments` when the payload
  has a non-empty array, AND `messages` carried through verbatim (same
  array reference content as the input payload's `messages`). A non-batched
  payload keeps today's exact output (no regression).
- `coalesceMs = 0` ships one webhook call per message (one-element
  `messages[]` batch shape still present, so the receiver's parse path
  never changes).

### REQ-RID-008 — Single-flight dispatch with leases; HTTP 200 never marks `acked` (P1-1)

- One in-flight dispatch per `chat_id` at any instant (a `Map<chatId,
  Promise>` inside the dispatcher); a second batch for the same chat
  chains behind the first rather than racing it. Per-chat, not global —
  a chat's slow batch never blocks another chat's batch.
- Dispatch is `claimBatch` (`received` → `in_flight`, persisted lease with
  `lease_id` + `lease_expires_at`) → webhook POST →
  `markDispatched` (`in_flight` → `dispatched`) ONLY on 2xx; a non-2xx
  `releaseClaim`s (`in_flight` → `received`, `attempts` advanced); a crash
  between claim and POST leaves the records `in_flight` and lease expiry
  reclaims them (`reclaimExpiredLease` → `received`). `acked` is written
  ONLY by the explicit E2E ACK path.
- `batch_id = sha256Hex(canonicalJSON([chat_id, ...sorted message_ids]))`
  — derived, never caller-supplied, so a retry re-derives the SAME identity
  and the webhook carries the SAME stable `Idempotency-Key`
  (`inbound:<batch_id>`) on every attempt, letting receivers deduplicate.
- A batch whose records stay `dispatched` past
  `AGENT_LARK_INBOUND_ACK_TIMEOUT_MS` is retried with capped exponential
  backoff (`ackTimeoutMs` × 2^(attempt−1), capped at
  `AGENT_LARK_INBOUND_MAX_RETRIES` ADDITIONAL attempts, default `5`;
  `maxRetries = 0` = one attempt total); exhaustion moves the records to
  `dead_letter` with the scrubbed error.

### REQ-RID-009 — End-to-end ACK surfaces (P2-3)

- `ackInboundMessages({ inbox, messageIds, now })` is exported from
  `src/inbound-inbox.mjs` and re-exported from `src/index.mjs`. The locked
  return envelope:

```
{ ok: true,
  acked:         string[],    // dispatched → acked this call
  already_acked: string[],    // already acked before this call
  received:      string[],    // still received/in_flight — not acked,
                              // not rejected
  unknown:       string[],    // no record for this message_id
  errors:        { message_id, code }[] }   // per-record CAS failures
```

  Partial success is the aggregate of per-record outcomes; each record
  transition is its own atomic CAS; a record that fails CAS is reported in
  `errors` and left untouched. `ok` is true iff at least one record moved
  and no unexpected failure occurred.
- `bin/agent-lark-reply.mjs` (via `src/reply.mjs` `main`): when
  `--message-id <om_...>` succeeds AND the inbox is configured, the CLI
  auto-acks that exact inbound record after a successful delivery
  (best-effort — an ack failure never fails the reply; `--dry-run` never
  acks).
- `--ack-message-id <om_...>` is a standalone flag (shape-validated like
  `--message-id`): acks without sending; requires the inbox to be
  configured, else exits 2 with `INBOX_NOT_CONFIGURED`. CLI conflict rules
  (locked): `--ack-message-id` is mutually exclusive with `--message-id`,
  `--chat-id`, `--text`, `--text-file` and `--dry-run`; any combination
  exits 2 (`USAGE`) BEFORE any Feishu call.
- Usage text documents `--ack-message-id`.
- No webhook receiver contract changes.

### REQ-RID-010 — Watermark reconciliation sweep (P1-3)

- `AGENT_LARK_INBOUND_SWEEP_MS > 0` (and the inbox configured) drives a
  sweep on startup, on WS `onReconnected`, and every interval. Chat
  discovery is the UNION of `config.allowedChatIds` (when non-empty) and
  every `chat_id` appearing in a persisted inbox record; a chat with NO
  persisted cursor is NOT swept (nothing was ever seen for it, so nothing
  can be "missed"; the cursor is created by the first WS-delivered or
  sweep-recovered message for that chat).
- For each discovered chat the sweep pages read-only
  `client.im.message.list({ params: { container_id_type: 'chat',
  container_id: <chat_id>, start_time: <cursor>, sort_type:
  'ByCreateTimeAsc', page_size: 50 } })` until `has_more` is false,
  normalizes each item (`msg_type` / `body.content` / `sender.id` /
  `sender.sender_type` / `create_time` → the WS-event shape), and
  re-enqueues any message newer than the cursor that passes the IDENTICAL
  shared gate sequence: (1) `sender.sender_type === 'user'` (bot
  self-filter), (2) empty `allowedOpenIds` rejects fail-closed, (3)
  sender allowlist via `sender.id`, (4) chat allowlist, (5) group-mention
  requirement (list items carry no `mentions`, so a sweep-recovered GROUP
  message cannot prove a bot mention and is DROPPED — fail-closed), (6)
  `message_id` dedup against the inbox. One shared gate function, two
  entry points (WS event and sweep record) — no reconciliation exception.
- The per-chat cursor advances to the newest `create_time` seen ONLY after
  that chat's enqueues succeed, so a crashed sweep re-reads the same window
  (at-least-once; idempotent enqueue + hash-named files make that safe).
- `sweepMs = 0` or the inbox unset → zero `im.message.list` calls.

### REQ-RID-011 — Composer cap P2 cleanup (`src/ui-composer.mjs`) (P1-4)

- `capBlocksAtSchemaLimit` preserves non-markdown blocks
  (`image`, `table`, `metric_row`, `review_bug_matrix`, `checklist`,
  `diff_summary`) in the overflow tail VERBATIM — none silently dropped —
  while keeping the final count ≤ `MAX_BLOCKS` (64), `validateBlocks`
  `true`, and `actions` last.
- The locked budget formula reserves TWO slots (for the merged collapsible
  AND `actions`) before decrementing by the verbatim non-markdown count:
  `keep = markdownBlocks.slice(0, MAX_BLOCKS - 2 - otherBlocks.length)`;
  `output = [...keep, ...otherBlocks, overflowMd?, actionsBlock]`; the
  count is provably ≤ 64.
- The order is fixed: kept markdown → verbatim non-markdown → merged
  markdown collapsible (only when the overflow has markdown) → `actions`
  last. A pure-markdown overflow emits only the merged collapsible; a
  pure-non-markdown overflow emits the verbatim blocks with no collapsible;
  a mixed overflow keeps both.
- The merged markdown tail collapsible is emitted only when the overflow
  actually contains markdown; the merged tail never exceeds `maxMarkdown`.

### REQ-RID-012 — Public barrel re-exports (`src/index.mjs`)

- `src/index.mjs` re-exports `createInboundInbox`,
  `ackInboundMessages`, `InboundInboxError`,
  `INBOUND_MAX_RECORD_BYTES` from `src/inbound-inbox.mjs`.
- Every existing export stays byte-for-byte unchanged; the diff is purely
  additive.

### REQ-RID-013 — Verification gates (slice gate)

- `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green
  (1 207 baseline + new tests).
- `npm run check:leaks` 0 findings; `npm pack --dry-run --json` 0
  `specs/` entries.
- `loopx-flow doctor` exit 0; `loopx-flow pre-review --l0-only --json`
  exit 0, 0 violations.
- `~/.loopx/registry.global.json` SHA-256 unchanged
  (`9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`).
- Code review approval before merge.

### REQ-RID-014 — Phase 0 discipline

- Phase 0 adds exactly the six capsule files under
  `specs/features/reliable-inbound-delivery/` and touches none of `src/`,
  `bin/`, `test/`, `package.json`, `package-lock.json`, `README.md`,
  `CHANGELOG.md`, `skills/`, or `~/.loopx/registry.global.json`.
- No new runtime dependency; `package.json` stays `0.9.0`;
  `MCP_SERVER_VERSION` stays `0.9.0` until the separate release-prep
  commit.
- Character hygiene: zero `U+FFFD`, zero raw NUL/C0/C1 control bytes other
  than `\n`/`\t` across all six capsule files.

## 3. Acceptance Criteria (AC matrix / Feature-level AC)

| AC | Criterion | Slice |
|---|---|---|
| AC-01 | `createInboundInbox` without a scrubber throws `INBOX_SCRUBBER_REQUIRED`; enforces `0700` dir / `0600` files; `linkSync` CAS write with mandatory post-link re-scan; oversized records rejected pre-write; corrupt records counted, never thrown | 1 |
| AC-02 | Record files are hash-named immutable revisions; `message_id` shape validation throws `INBOX_INVALID_MESSAGE_ID` pre-hash; no id can reach a reserved name; two real concurrent writers leave exactly one revision, the loser gets `{ ok: false, conflict: true }` | 1 |
| AC-03 | State machine: the full migration matrix (`received` → `in_flight` → `dispatched` → `acked` + terminal `dead_letter`); a record is never `dispatched` before its POST returns 2xx; illegal transitions fail closed; `enqueue` idempotent by `message_id` (one file); `ack` idempotent on `acked`; non-2xx `releaseClaim`s; lease expiry reclaims | 1 |
| AC-04 | `markDeadLetter` is terminal; the retry bound (`attempts > max_retries`) moves records to `dead_letter` with a scrubbed error; unknown `message_id` reported by `ackInboundMessages`, thrown by single-record `ack` | 1 |
| AC-05 | Whole-envelope scrubbing: every string field scrubbed before write (assert the file on disk); no record carries the webhook URL or app credentials; injected `now` for every timestamp (zero wall-clock reads); pure reads never write | 1 |
| AC-06 | All six `AGENT_LARK_INBOUND_*` keys validated fail-closed; per-key exact `0` semantics (each `0` disables only its own mechanism); unset = `null` when the inbox is off; defaults applied only when the inbox is enabled; `describeConfig` exposes the six keys, no secret | 1 |
| AC-07 | Unconfigured bridge: webhook body, call sequence and timing byte-identical to today (the 1 207-test regression floor) | 1 |
| AC-08 | Configured handler persists the RAW record (`enrichment: 'pending'`) after every gate and returns `{ status: 'persisted' }` without any network call, well under 50 ms even for merge_forward / image events; background enrichment lands `done` + `attachments` or `failed` + scrubbed error; re-delivery idempotent | 1 |
| AC-09 | Coalescing: same-chat burst inside the window → ONE webhook call with `messages[]` + backward-compatible top-level fields; per-chat windows; `coalesceMs = 0` → one call per message with one-element `messages[]` | 1 |
| AC-10 | The `generic` adapter carries the batch through its identity seam with no edit; the batch payload is a strict superset of today's shape (top-level first-message fields keep their meaning) | 1 |
| AC-11 | The `orca-inbound` adapter carries the exact locked serialization: every existing pick field copied from the first message, `attachments` when present, AND `messages` verbatim (today's field-by-field rebuild silently drops `messages[]` — this AC pins the fix); non-batched payload output unchanged | 1 |
| AC-12 | HTTP 200 leaves records `dispatched`, NEVER `acked`; per-chat single-flight chains (no double-send); a slow chat never blocks another chat; non-2xx `releaseClaim`s back to `received` with `attempts` advanced; a crash between claim and POST leaves `in_flight`, lease expiry reclaims | 1 |
| AC-13 | Unacked batches retry after `ackTimeoutMs` with the same derived `batch_id` and the SAME `Idempotency-Key` (`inbound:<batch_id>`), `attempts` advancing, capped backoff, then `dead_letter` with a scrubbed error | 1 |
| AC-14 | `ackInboundMessages` returns the FULL envelope (`acked` / `already_acked` / `received` / `unknown` / `errors`), partial success as the aggregate of per-record CAS outcomes; `--ack-message-id` acks without sending (exit 0); without the inbox configured it exits 2 `INBOX_NOT_CONFIGURED`; conflict combinations exit 2 `USAGE` before any Feishu call | 1 |
| AC-15 | `--message-id` + inbox configured + successful delivery → auto-ack writes `acked_at` (best-effort, never fails the reply); `--dry-run` never acks; usage documents the flag | 1 |
| AC-16 | Sweep: per-chat cursors (`watermarks/<sha256(chat_id)>.json`), chat discovery (allowlist ∪ persisted inbox chat_ids; no cursor → no sweep), list-item normalization to the WS shape, cursor-bounded `has_more` paging; cursor advances only after that chat's enqueues succeed | 1 |
| AC-17 | Sweep gates: recovered messages pass the identical shared gate sequence — `sender_type === 'user'` bot self-filter, empty-`allowedOpenIds` fail-closed, sender allowlist, chat allowlist, group-mention requirement (a GROUP message recovered from the list carries no `mentions` and is dropped fail-closed), `message_id` dedup; a gated-out message is never persisted; sweep fires on startup + WS reconnect + interval; `sweepMs = 0` or inbox unset → zero `im.message.list` calls | 1 |
| AC-18 | `capBlocksAtSchemaLimit` preserves `image`/`table`/`metric_row`/`review_bug_matrix`/`checklist`/`diff_summary` verbatim on >64-block overflow; the `MAX_BLOCKS - 2 - otherBlocks` budget keeps the total ≤ 64 even with both a merged collapsible and verbatim blocks; `validateBlocks` true; `actions` last | 1 |
| AC-19 | Composer order locked (kept markdown → verbatim non-markdown → merged collapsible → actions); pure-markdown overflow still merges into the collapsible tail (today's behavior preserved); pure-non-markdown overflow emits verbatim blocks with no collapsible; merged tail ≤ `maxMarkdown` | 1 |
| AC-20 | `src/index.mjs` re-exports `createInboundInbox` / `ackInboundMessages` / `InboundInboxError` / `INBOUND_MAX_RECORD_BYTES` additively; every existing export unchanged | 1 |
| AC-21 | Both timezone runs green (1 207 baseline + new tests); leak scan 0; pack 0 `specs/`; doctor exit 0; pre-review 0 violations; registry SHA-256 unchanged | 1 |
| AC-22 | Slice 1 write scope matches §5 exactly (verifier-clean: every backtick scope entry is a real repo path) | 1 |
| AC-23 | Phase 0 discipline: exactly six capsule files; nothing else moves; versions stay `0.9.0` | 0 |

## 4. Scope & Non-goals

- **In scope**: the durable inbox module; the six inbound env keys;
  persist-first handler path + background enrichment; coalescing + batch
  payload; single-flight dispatcher with leases + retry/dead-letter;
  `ackInboundMessages` + the two CLI ACK surfaces; watermark sweep; the
  `orca-inbound` adapter batch carry-through; composer cap cleanup; the
  barrel re-exports; the tests named in §5.
- **Out of scope**: any durable-store engine beyond the local file inbox
  (no SQLite / Redis / native module); outbound-side semantics (outbox,
  audit, feed-dedup, HITL store, card rendering, `ComposerAdapter` seam);
  multi-process clustering / network replication; gateway-level delivery
  retries; any webhook receiver contract change beyond the additive
  `messages[]` batch shape; version bumps inside the slice; LoopX registry
  mutation; Gate 1 / Gate 2 self-approval; merge / release in Phase 0.

Pre-reading note for §5 (prose, not scope entries): the four bridge/config/
reply test files and ui-composer.test.mjs only ever GAIN appended cases —
every existing assertion stays green without edit (that is the backward-
compatibility proof); ui-composer.test.mjs's existing 64-block /
actions-preserved assertions are the regression floor for the cap cleanup.
All new surfaces live in NEW test files. bin/agent-lark-reply.mjs needs NO
edit (it is a thin shim over main in src/reply.mjs). src/adapters/webhook.mjs
needs NO edit — the `generic` adapter is an identity formatter and carries
`messages` through unchanged. package.json, package-lock.json,
CHANGELOG.md, skills/, test/ui-composer-adapter.test.mjs, test/webhook.test.mjs
and test/blocks-new-types.test.mjs are out of scope.

## 5. Allowed write scope (implementation slices)

> Slice 1 may create or edit exactly these 19 files. Every entry is a real
> repo path; the four new source/test files are created by the slice, the
> rest already exist on disk.

- `src/inbound-inbox.mjs`
- `src/config.mjs`
- `src/bridge.mjs`
- `src/reply.mjs`
- `src/index.mjs`
- `src/ui-composer.mjs`
- `src/adapters/orca-inbound.mjs`
- `test/inbound-inbox.test.mjs`
- `test/bridge-inbox.test.mjs`
- `test/reply-ack.test.mjs`
- `test/ui-composer-cap.test.mjs`
- `test/orca-inbound-batch.test.mjs`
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
   including: the full migration matrix (every legal + illegal transition),
   the two-real-concurrent-writers CAS case, the scrubber-on-disk case,
   the message_id shape-validation case, the unconfigured byte-identity
   case, the coalescing one-call-per-burst case, the HTTP-200-never-acks
   case, the non-2xx releaseClaim case, the lease-expiry recovery case,
   the dead-letter bound, the sweep gate bypass attempt, the
   orca-inbound batch-carry-through case, and the composer overflow-
   preservation case.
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
  `0 errors`, every write-scope entry a real file path (19 entries).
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

- **Write-scope completeness (P0-2)**: every file the slice will touch is
  enumerated in §5 — including `src/adapters/orca-inbound.mjs` (the adapter
  that today silently drops `messages[]`) and its new test file. Any
  further file an implementation slice must touch requires a contract
  revision before the slice starts.
- **CAS correctness (P0-1)**: review must confirm the inbox publishes
  immutable revisions with `linkSync` (EEXIST = conflict + mandatory
  re-scan) and that `renameSync` appears nowhere in the module — the
  two-real-concurrent-writers RED test must interleave two real handles,
  not a sequentially constructed "external v2".
- **Backward compatibility (hard invariant)**: review must confirm the
  unconfigured path is byte-identical (the 1 207-test floor) and that the
  batch payload is a strict superset of today's shape in BOTH formats.
- **Security inheritance**: review must confirm the sweep routes through
  the identical shared gates — including the `sender_type === 'user'`
  bot self-filter and the group-mention fail-closed drop — and that a
  gated-out sweep message is never persisted.
- **Secrets at rest (P1-5)**: review must confirm scrubbing happens at the
  write path over the WHOLE envelope (assert the on-disk file) and that no
  record carries the webhook URL or app credentials.
- **E2E ACK semantics**: review must confirm HTTP 200 never writes `acked`,
  that `markDispatched` happens only after a 2xx, and that the only `acked`
  writers are `ackInboundMessages` / `--ack-message-id` / the auto-ack
  branch.
- **Lease correctness (P1-1)**: review must confirm a crash between claim
  and POST leaves `in_flight` (never a false `dispatched`), that non-2xx
  and lease expiry both return the records to `received`, and that
  retries carry the same derived `batch_id` / `Idempotency-Key`.
- **Composer cap (P1-4)**: review must confirm the `MAX_BLOCKS - 2 -
  otherBlocks` budget keeps the total ≤ 64 with BOTH a merged collapsible
  and verbatim blocks present, that non-markdown overflow blocks are
  preserved verbatim, and that today's markdown-merge behavior is
  preserved.
- **Phase 0 discipline**: exactly six capsule files; nothing else moves.
