# 02 — Design

- **Feature**: `reliability-audit-and-governance`
- **Base**: `a2f70ae65bc5ec3f5db97086c500698b7e225b65` (`v0.7.1`)
- **Slices**: Slice 1 (outbox + audit/metrics), Slice 2 (authorization + feed guard + final sync)

## 1. Architecture overview

Four new modules, two integration points, one read-only surface:

```
src/outbox-store.mjs     file-backed outbox queue state (lock-free CAS)
src/outbox-worker.mjs    state machine, backoff, drain loop, dead-letter
src/audit-metrics.mjs   append-only JSONL audit log + computeDecisionMetrics
src/feed-dedup.mjs       outbound feed dedup/coalescing guard (Slice 2)

integration points:
  src/hitl-callback.mjs   optional outboxStore + auditLog injectables
  src/decision-send.mjs   optional outboxStore + auditLog + feedDedup wiring
  src/mcp-server.mjs     one new read-only tool: get_decision_metrics
  src/hitl-protocol.mjs  one new optional field: allowed_approvers
  src/hitl-card.mjs      optional authorization indicator
```

Everything is additive and injectable. Nothing existing changes behavior
when the new dependencies are absent.

## 2. Module responsibilities

### 2.1 `src/outbox-store.mjs` (Slice 1)

File-backed queue with the exact `v0.6.1` storage pattern from
`src/hitl-store.mjs`:

- store dir `<outboxPath>.d/` created `0o700`; entries are immutable
  append-only files `o-<sha256_hex(outbox_id)>.json`; each write is a
  complete `wx` temp file at `0o600` published via `fs.linkSync` (EEXIST =
  idempotent no-op for the same logical delivery) or `fs.renameSync`.
- **Zero lock files.** Concurrency is resolved by CAS, not by locking.
- Entry shape (persisted, scrubbed):

```js
{
  outbox_id: 'cb:req_1',              // kind + ':' + request_id (or exec suffix)
  kind: 'webhook' | 'card_patch',
  request_id: 'req_1',
  execution_id: null,                 // card_patch may carry execution context
  state: 'pending' | 'in_flight' | 'delivered' | 'dead_letter',
  attempts: 0,
  max_attempts: 8,
  next_attempt_at: '<ISO-8601>',       // backoff schedule
  lease_expires_at: null,              // set while in_flight
  created_at: '<ISO-8601>',
  updated_at: '<ISO-8601>',
  payload: { ... },                   // webhook payload OR { messageId, card }
  error: null,                        // scrubbed string, never raw tokens
}
```

- API surface: `createOutboxStore({ filePath, now, scrubber })` with
  `enqueue(entry)`, `enqueueUnique(kind, requestId, executionId, payload)`
  (idempotent on `(kind, request_id, execution_id)`), `claimNext(now)`
  (returns one `pending` entry past its backoff, flips it `in_flight` with a
  lease, CAS-published), `markDelivered(outboxId)`, `markFailed(outboxId,
  error)` (scrubbed; increments attempts; schedules next attempt or
  dead-letters at `max_attempts`), `recover()` (on open: `in_flight` entries
  whose lease expired return to `pending`; corrupt files fail closed and are
  quarantined, never silently dropped), `status()` (counts by state),
  `list({ state, limit })` (pure read), `drain({ deliver, now, onAttempt })`.

### 2.2 `src/outbox-worker.mjs` (Slice 1)

The state machine and drain loop. Pure orchestration over the store:

- `createOutboxWorker({ store, deliver, now, maxAttempts, baseBackoffMs,
  maxBackoffMs })` where `deliver(entry)` is the injected Feishu call
  (webhook forward or card patch) returning `{ ok: true }` or
  `{ ok: false, error }`.
- Bounded exponential backoff: `delay = min(maxBackoffMs,
  baseBackoffMs * 2^(attempts-1))` with jitter-free determinism (tests
  inject `now`; no `Math.random`).
- `drainOnce()` claims one entry, delivers, marks outcome; `drainAll()`
  repeats until no claimable entry remains; `drain({ signal })` is
  cancellable.
- Dead-lettering is terminal and visible: `status().dead_letter` is a first-class metric and CLI/MCP-visible count.

### 2.3 `src/audit-metrics.mjs` (Slice 1)

Append-only JSONL audit log + pure aggregation:

- `createAuditLog({ filePath, now, scrubber })` with
  `record(event)` — one JSON object per line, appended with a single
  `fs.appendFileSync` after scrubbing every string field through the
  configured secret list (plus built-in Bearer/assignment redaction).
  Events are never mutated or deleted; a torn final line is ignored on
  read, not repaired.
- Event kinds (locked): `decision_sent`, `decision_resolved`,
  `decision_applied`, `decision_failed`, `decision_expired`,
  `decision_cancelled`, `decision_invalidated`, `unauthorized_attempt`,
  `outbox_enqueued`, `outbox_delivered`, `outbox_dead_letter`,
  `feed_suppressed`.
- Event shape:

```js
{
  event: 'decision_resolved',
  at: '<ISO-8601 UTC>',
  request_id: 'req_1',
  subject_id: null | 'release:proj@v1',
  execution_id: null | 'exec-1',
  actor_open_id_hash: '<salted sha256 hex>' | null,  // never raw open_id
  actor_open_id_display: 'ou_****abcd' | null,      // bounded redacted form
  kind: 'approval' | ...,
  choice_id: 'approve_release' | null,
  data: { ... },                                    // scrubbed context
}
```

- `computeDecisionMetrics({ events, outboxStatus, now })` — pure function,
  no I/O: `counts_by_state` (sent/resolved/applied/failed/expired/
  cancelled/invalidated), `closed_loop_rate = (applied + failed) / resolved`
  guarded to `0` when `resolved === 0`, `response_latency_ms`
  (`created_at → resolved_at`: p50/p95/avg), `execution_latency_ms`
  (`resolved_at → reported_at`: p50/p95/avg), `outbox` (`pending`,
  `in_flight`, `delivered`, `dead_letter`, `backlog = pending + in_flight`),
  `unauthorized_attempts`. Latency samples come from event pairs matched by
  `request_id`; unmatched samples are skipped, never guessed.

### 2.4 `src/feed-dedup.mjs` (Slice 2)

- `createFeedDedup({ filePath, now, cooldownMs, burstCapPerWindow })`
  with `decide({ chatId, dedupKey, priority, urgency, subjectId, eventType,
  at })` returning the locked decision shape:

```js
{ action: 'send' | 'suppress' | 'coalesce',
  reason: 'within_cooldown' | 'burst_cap_reached' | 'priority_bypass',
  suppressed_count: 0,
  next_allowed_at: '<ISO-8601>' | null }
```

- Keyed by `(chat_id, dedup_key)`; `dedup_key` defaults to
  `(subject_id, event_type)` when not supplied. A `send` records
  `last_sent_at`; a `suppress`/`coalesce` does not advance the window
  (so a burst cannot be extended by its own suppressions).
- **Priority bypass (locked)**: `priority === 'approval'` OR
  `urgency === 'critical'` always returns `{ action: 'send',
  reason: 'priority_bypass' }` — human-actionable decisions are never
  silently suppressed.
- `coalesce` is returned (not silently dropped) when the same key was sent
  within the cooldown and the caller may merge content; the audit event
  `feed_suppressed` is emitted either way and the caller surfaces a
  non-blocking `warnings[]` entry.

## 3. Integration design

### 3.1 `src/hitl-callback.mjs` (both slices)

`createCardActionHandler` gains optional injectables (all default to
"off", preserving v0.7.1 behavior exactly):

- `outboxStore` — when webhook delivery fails in `deliverInBackground`,
  the entry is enqueued (`kind:'webhook'`) instead of only rolling back;
  the rollback-to-`pending` + repaint still happens (the user sees the
  retry card) and the outbox guarantees the delivery is retried later.
  Card-patch failures inside `safePatch` additionally enqueue
  `kind:'card_patch'` entries with `{ messageId, card }` when an
  `outboxStore` is configured.
- `auditLog` — emits `decision_sent` on register paths it can observe,
  `decision_resolved` on successful `commitResolved`, receipt outcomes on
  applied/failed, and (Slice 2) `unauthorized_attempt` on the new
  card-level authorization rejection.
- Slice 2 inserts the authorization check as handler step 2.5 (after the
  global allowlist, after protocol parse, **before** the store read for
  terminal states): if `record.request.allowed_approvers` is set and the
  actor is missing or not a member, return
  `toast('warning', '仅指定审批人可操作此决策')` immediately, emit
  `unauthorized_attempt`, and touch nothing else.

### 3.2 `src/hitl-protocol.mjs` (Slice 2)

`REQUEST_FIELDS` gains `'allowed_approvers'`. Validation, mirroring
`normalizeSubjectField` conventions:

- omitted/`undefined`: no error, request carries no field (backward
  compatible);
- `[]`: `INVALID_REQUEST` error `$.allowed_approvers` — "must not be
  empty; omit the field to allow open-chat approval" (fail-closed);
- non-array: `INVALID_TYPE`;
- items must be strings matching `^ou_[A-Za-z0-9_-]{6,64}$`, dense (no
  holes), deduplicated after trim, count ≤ 32, control-char free; invalid
  items produce `INVALID_CONTENT` at `$.allowed_approvers[i]`;
- on success the normalized request carries the deduped trimmed array.

### 3.3 `src/hitl-card.mjs` (Slice 2)

`renderDecisionCard` renders one extra markdown line when
`request.allowed_approvers?.length` is set: `🔒 限指定审批人操作`. Fixed
text, no ids, no counts. `normalizeDecisionRequest` passes the field
through unchanged.

### 3.4 `src/decision-send.mjs` (both slices)

- New read-only flags `--outbox-status`, `--outbox-drain`, `--metrics`
  (mutually exclusive with each other and with write modes, exactly like
  `--status`; `--outbox-drain` is the only one that writes, and only to
  the outbox store).
- Usage text documents the three flags and the new authorization field.
- When the store path is configured, the CLI constructs the outbox +
  audit log alongside `HitlRequestStore` and wires them into the handler;
  `--dry-run` never constructs them (zero credentials, zero disk writes).

### 3.5 `src/mcp-server.mjs` (Slice 2 final sync)

One new read-only tool `get_decision_metrics` (`{ store_path?, since? }`
input, `additionalProperties: false`) returning the
`computeDecisionMetrics` JSON. Existing 9 tools keep names and input
schemas. Tool count becomes 10 — the one existing test that deep-equals
the sorted 9-name list (`test/mcp-server.test.mjs`) is updated to the
10-name list (the only intentional built-in-list-style expectation
update in this feature).

### 3.6 Template compatibility (Slice 2)

`allowed_approvers` is protocol-level, not template-level. The 8 frozen
built-in template schemas are **untouched**; template compile outputs pass
the field through `validateDecisionRequest` untouched when a caller
supplies it in the raw-request path. No template gains, loses, or
re-shapes a field.

## 4. Slice 1 — task design detail

### 4.1 Outbox lifecycle (locked state machine)

```
enqueueUnique ──► pending ──claimNext──► in_flight ──deliver ok──► delivered
                    ▲                       │                        (terminal)
                    │                       └──deliver fail──► pending (attempts+1,
                    │                                          backoff scheduled)
                    │                            attempts >= max_attempts
                    └───────────────────────────► dead_letter (terminal, visible)
                    └─ recover(): in_flight with expired lease ─► pending
```

Crash safety: a process killed between `claimNext` and `markDelivered`
leaves an `in_flight` entry with a lease; the next open recovers it to
`pending`. A process killed between temp write and `linkSync` leaves only
a temp file, which orphan cleanup (bounded age, mirroring
`ORPHAN_TMP_MAX_AGE_MS` in the store) removes. No delivery is silently
lost: worst case it is retried after backoff, or dead-lettered visibly.

### 4.2 Audit event coverage matrix (Slice 1)

| Handler path | Event |
|---|---|
| request registered (send path) | `decision_sent` |
| `commitResolved` success | `decision_resolved` |
| applied receipt | `decision_applied` |
| failed receipt | `decision_failed` |
| expired (markExpired) | `decision_expired` |
| cancelled | `decision_cancelled` |
| invalidated | `decision_invalidated` |
| webhook enqueue | `outbox_enqueued` |
| delivery success | `outbox_delivered` |
| dead-letter | `outbox_dead_letter` |

Slice 2 adds `unauthorized_attempt` (authorization rejection) and
`feed_suppressed` (feed guard suppression) to the same log.

### 4.3 Metrics formula lock

- `closed_loop_rate = (applied + failed) / resolved`, `0` when
  `resolved === 0` (zero-division guard).
- Response latency samples: `resolved_at − created_at` ms, only for events
  having both; p50/p95 via sorted-sample index, avg via mean; empty sample
  set → all `null`.
- Execution latency samples: `reported_at − resolved_at` ms from
  `decision_applied`/`decision_failed` events carrying both timestamps;
  same percentile contract.
- Outbox counts from `store.status()`; backlog = `pending + in_flight`.
- Unauthorized attempts = count of `unauthorized_attempt` events.

## 5. Slice 2 — task design detail

### 5.1 Authorization flow (locked order)

```
card.action.trigger
  1. global allowlist (ALLOWED_USER_IDS)            [existing]
  2. protocol parse                                 [existing]
  2.5. card-level allowed_approvers check           [NEW, fail-closed]
       - read stored request; if allowed_approvers set and actor
         missing/not member → toast + unauthorized_attempt, RETURN
  3. terminal-state reads (receipts)                [existing]
  ... (unchanged)
```

The check reads the store (pure read) but performs zero writes when it
rejects: no `beginProcessing`, no revision publish, no dedupe registration,
no patch, no webhook.

### 5.2 Feed guard integration

Outbound reply/card senders (`src/reply.mjs` deliver path and
`src/decision-send.mjs` send path) consult `feedDedup.decide(...)` before
sending when a guard is configured. `send` proceeds; `suppress`/`coalesce`
returns the structured decision to the caller, which records
`feed_suppressed` and appends a non-blocking `warnings[]` entry of the shape
`{ code: 'FEED_SUPPRESSED', reason, suppressed_count, next_allowed_at }`.
Priority bypass guarantees approvals always send.

### 5.3 Final sync surface (Slice 2)

`src/index.mjs` re-exports `createOutboxStore`, `createOutboxWorker`,
`createAuditLog`, `computeDecisionMetrics`, `createFeedDedup`,
`OutboxStoreError`, `AuditLogError`, `FeedDedupError` under distinct names.
`README.md` / `docs/protocol.md` document the outbox flags, metrics, and
`allowed_approvers`. `skills/agent-lark-ui/SKILL.md` gains the new route
rows while staying within 35–50 lines and its drift-lock token set.
`CHANGELOG.md [Unreleased]` records both slices.

## 6. Security & hygiene invariants

- Zero raw secrets on disk: outbox `error`/`payload` and every audit event
  field pass the scrubber before write; leak scan stays 0 findings.
- Zero raw `open_id` in audit: `actor_open_id_hash` (salted SHA-256) +
  bounded `actor_open_id_display` only.
- Zero lock files anywhere in the feature.
- Fail-closed everywhere: empty `allowed_approvers` array, unauthorized
  actor, corrupt outbox file, torn audit line — all refuse or quarantine,
  never silently proceed.
- `specs/` excluded from the npm tarball; no new runtime dependency.
