# 02 — Design

- **Feature**: `reliability-audit-and-governance`
- **Base**: `a2f70ae65bc5ec3f5db97086c500698b7e225b65` (`v0.7.1`)
- **Slices**: Slice 1 (outbox + audit/metrics), Slice 2 (authorization + feed guard + final sync)
- **Revision**: Round 3 (2026-12-18) closing Codex Round 3 findings
  BLOCK-A/B/C + 3 non-blocking notes (doc-sync pass)

## 1. Architecture overview

Four new modules, five integration points, one read-only surface:

```
src/outbox-store.mjs     file-backed outbox queue state (versioned revision CAS)
src/outbox-worker.mjs    state machine, backoff, drain loop, dead-letter
src/audit-metrics.mjs    append-only JSONL audit log + computeDecisionMetrics + reconcileFromStore
src/feed-dedup.mjs       outbound feed dedup/coalescing guard (Slice 2)

integration points:
  src/hitl-callback.mjs   optional outboxStore + auditLog injectables
  src/bridge.mjs          constructs + wires the real outbox/audit (config keys)
  src/decision-send.mjs   sendDecisionRequest / updateDecisionExecution /
                          updateDecisionLifecycle audit injection; CLI flags
  src/reply.mjs           optional feedDedup injectable + warnings[] surface
  src/mcp-server.mjs      one new read-only tool: get_decision_metrics
  src/hitl-protocol.mjs   one new optional field: allowed_approvers
  src/hitl-card.mjs       optional authorization indicator
```

Everything is additive and injectable. Nothing existing changes behavior
when the new dependencies are absent.

## 2. Module responsibilities

### 2.1 `src/outbox-store.mjs` (Slice 1) — versioned revision CAS (BLOCK-2)

File-backed queue with the exact `v0.6.1`/`v0.6.2` storage pattern from
`src/hitl-store.mjs`, upgraded to a **versioned immutable revision-file
CAS protocol**:

- store dir `<outboxPath>.d/` created `0o700` (`O_NOFOLLOW`-safe);
  entries are immutable revision files
  `o-<sha256_hex(outbox_id)>-r<6-digit-rev>.json`; each write is a
  complete temp file opened `wx` at `0o600` with `O_NOFOLLOW`, fully
  written, `fsync`ed, then published via `fs.linkSync(temp, target)`;
  `EEXIST` is a CAS conflict (re-read + reconcile); the temp is unlinked
  after publish. **Zero `renameSync`, zero lock files.**
- Entry revision envelope (persisted, scrubbed):

```js
{
  store_version: 1,
  revision: 3,
  outbox_id: 'o-<64hex>',
  kind: 'webhook' | 'card_patch',
  state: 'pending' | 'in_flight' | 'delivered' | 'dead_letter' | 'compacted',
  attempts: 0,                 // incremented ON CLAIM
  max_attempts: 8,
  lease_id: null | '<uuid>',   // fencing token, set at claim
  generation: 0,               // bumped per claim round
  next_attempt_at: '<ISO-8601>',
  lease_expires_at: null,
  created_at: '<ISO-8601>',
  updated_at: '<ISO-8601>',
  payload: { ... },           // webhook payload OR { messageId, card, targetState, cardRevision }
  error: null | '<scrubbed string>',
}
```

- API: `createOutboxStore({ filePath, now, scrubber })` with
  `enqueueUnique(kind, ...identity)` (canonical tuple → idempotent on
  `(kind, tuple)`), `claimNext(now)` (flips to `in_flight`, fresh
  `lease_id`, bumped `generation`, **attempts +1**, lease set),
  `markDelivered(outboxId, leaseId)` and `markFailed(outboxId, leaseId,
  error)` (both lease-fenced), `reclaimExpiredLease(outboxId, now)`
  (recovery), `compact()` (tombstone fence), `recover()` (on open),
  `status()`, `list({ state, limit })` (pure reads).

### 2.2 `src/outbox-worker.mjs` (Slice 1)

The state machine and drain loop. Pure orchestration over the store:

- `createOutboxWorker({ store, deliver, now, maxAttempts, baseBackoffMs,
  maxBackoffMs, leaseMs })` where `deliver(entry)` is the injected Feishu
  call returning `{ ok: true }` or `{ ok: false, error }`.
- Bounded exponential backoff: `delay = min(maxBackoffMs,
  baseBackoffMs * 2^(attempts-1))` with jitter-free determinism.
- `drainOnce()` claims one entry, delivers, marks outcome; `drainAll()`
  repeats until no claimable entry remains; `drain({ signal })` is
  cancellable.

### 2.3 `src/audit-metrics.mjs` (Slice 1) — locked event shape (BLOCK-4)

Append-only JSONL audit log + pure aggregation:

- `createAuditLog({ filePath = null, now, scrubber, salt })`;
  `record(event)` appends one JSON object per line (single write buffer
  `<= 4096` bytes, `O_APPEND`, optional `fsync` via `flush: true`) after
  scrubbing every string field. Events are never mutated or deleted.
- **Locked event shape** (top-level fields are the metrics contract —
  nothing is hidden in `data`):

```js
{
  event: 'decision_resolved',       // locked kind set
  event_ts: '<ISO-8601 UTC>',
  request_id: 'req_1',
  subject_id: null | 'release:proj@v1',
  execution_id: null | 'exec-1',
  created_at: null | '<ISO-8601>',
  resolved_at: null | '<ISO-8601>',
  reported_at: null | '<ISO-8601>',
  outcome: null | 'resolved|applied|failed|expired|cancelled|invalidated',
  actor_hash: null | '<HMAC-SHA256 hex>',   // NEVER raw open_id
  actor_open_id_display: null | 'ou_****abcd',
  kind: null | 'approval',
  choice_id: null | 'approve_release',
  data: { ...scrubbed extras... },
}
```

- Locked event kinds: `decision_sent`, `decision_resolved`,
  `decision_applied`, `decision_failed`, `decision_expired`,
  `decision_cancelled`, `decision_invalidated`, `unauthorized_attempt`,
  `outbox_enqueued`, `outbox_delivered`, `outbox_dead_letter`,
  `feed_suppressed`.
- **Corrupt-line resilience**: reading skips ANY malformed JSON line
  anywhere in the file (mid-file or trailing) and increments
  `corrupt_lines_skipped`; metrics never crash on a torn write.
- **Rotation (B-03 lock)**: at `AUDIT_MAX_FILE_BYTES` (50 MB) the single
  rotating writer moves the active file to `.1` (and `.1` → `.2` when
  `.1` exists); readers read `[.2, .1, current]` in chronological order,
  skipping missing rotated files and corrupt lines — metrics span all
  three generations.
- **actor_hash**: `HMAC-SHA256(salt, actor_open_id)`; salt from env
  `AGENT_LARK_AUDIT_SALT` or a `0600` persisted `.audit-salt` file in
  the audit dir (rotation changes hashes; loss re-creates the file).
- **Strictly opt-in injection across ALL entrypoints (B-04 lock)**:
  audit persistence is enabled ONLY by an explicit `auditStore` /
  `auditPath` / `AGENT_LARK_AUDIT_PATH` — `createCardActionHandler`
  (`auditLog` injectable), `sendDecisionRequest`,
  `updateDecisionExecution`, `updateDecisionLifecycle`, CLI
  (`--audit-path`), MCP (`audit_path`), and `src/bridge.mjs`
  (`config.auditPath`). Omitted means ZERO new audit files on disk —
  100% `v0.7.1` backward compatible, no implicit path derivation.
- `computeDecisionMetrics({ events, outboxStatus, now })` — pure
  function, per-`request_id` terminal dedup with the locked set formula
  (see §4.3), nearest-rank percentiles.
- `reconcileFromStore({ store, auditLog, now })` — `HitlRequestStore`
  is authoritative; backfills missing terminal events idempotently.

### 2.4 `src/feed-dedup.mjs` (Slice 2) — locked decide order (BLOCK-5)

- `createFeedDedup({ filePath = null, now, cooldownMs = 30_000,
  burstWindowMs = 300_000, burstCapPerWindow = 5 })` —
  `burstWindowMs >= cooldownMs` enforced at construction.
- `decide({ chatId, dedupKey, priority, urgency, subjectId, eventType,
  at })` evaluates in this EXACT order and returns:

```js
{ action: 'send' | 'suppress' | 'coalesce',
  reason: 'priority_bypass' | 'cooldown_active' | 'burst_cap_exceeded' | 'within_burst_budget',
  suppressed_count: <number>,
  next_allowed_at: '<ISO-8601>' | null }
```

  1. **Priority bypass (B-05 lock)**: whenever ANY of
     `priority === 'approval'`, `priority === 'critical'`,
     `urgency === 'critical'`, or `eventType === 'approval'` →
     `{ action: 'send', reason: 'priority_bypass', suppressed_count: 0,
     next_allowed_at: null }` — always sends, and does NOT count against
     the non-priority burst cap (locked).
  2. **Canonical key normalization**: `chatId`/`dedupKey` trimmed, NFC,
     rejected empty/control/over-length (`FEED_CHAT_ID_MAX = 128`,
     `FEED_DEDUP_KEY_MAX = 512`), case-sensitive; canonical record key
     `sha256Hex(JSON.stringify([chatId, dedupKey]))`.
  3. **Cooldown**: within `cooldownMs` of last send for the same
     canonical key → `{ action: 'suppress', reason: 'cooldown_active',
     suppressed_count, next_allowed_at }`.
  4. **Burst cap**: past cooldown, chat-wide send count within
     `burstWindowMs` >= `burstCapPerWindow` → `{ action: 'coalesce',
     reason: 'burst_cap_exceeded', suppressed_count, next_allowed_at }`
     (caller coalesces into a digest or suppresses with `FEED_COALESCED`).
  5. Otherwise `{ action: 'send', reason: 'within_burst_budget',
     suppressed_count: 0, next_allowed_at: null }` and the send is
     recorded.
- **Atomic cross-process reservation**: the window record lives in a
  versioned revision file `f-<hash>-r<6-digit-rev>.json` published with the
  same `wx` temp + `fsync` + `linkSync` CAS protocol as the outbox —
  concurrent processes cannot double-send.
- **Compaction (Round 3 note)**: compaction publishes revision `r(k+1)`
  carrying the FULL active-window snapshot (`type: 'snapshot'`) via the
  same `linkSync` CAS **before** unlinking `r1..rk`; any concurrent
  reservation racing compaction hits EEXIST, re-reads `r(k+1)`, and never
  loses active cooldown/burst state. A dual-process compaction race test
  pins this (two `createFeedDedup` instances compacting the same path —
  exactly one snapshot revision survives, the loser re-reads it).
- Suppression/coalesce → one `feed_suppressed` audit event + a
  non-blocking `warnings[]` entry (`FEED_SUPPRESSED` for suppress,
  `FEED_COALESCED` for coalesce).

## 3. Integration design

### 3.1 `src/hitl-callback.mjs` (both slices)

`createCardActionHandler` gains optional injectables (all default to
"off", preserving v0.7.1 behavior exactly):

- `outboxStore` — when webhook delivery fails in `deliverInBackground`,
  the entry is enqueued (`kind:'webhook'`) instead of only rolling back;
  the rollback-to-`pending` + repaint still happens (the user sees the
  retry card) and the outbox guarantees the delivery is retried later.
  Card-patch failures inside `safePatch` additionally enqueue
  `kind:'card_patch'` entries with `{ messageId, card, targetState,
  cardRevision }` when an `outboxStore` is configured.
- `auditLog` — emits `decision_sent` on register paths it can observe,
  `decision_resolved` on successful `commitResolved`, receipt outcomes on
  applied/failed, and (Slice 2) `unauthorized_attempt` on the new
  card-level authorization rejection.
- Slice 2 inserts the authorization check as handler step 2.5 (after the
  global allowlist, after protocol parse, **before** the store read for
  terminal states): if `record.request.allowed_approvers` is set and the
  actor is missing or not a member, return
  `toast('warning', '仅指定审批人可操作此决策')` immediately, emit
  `unauthorized_attempt`, and touch nothing else — **zero HITL-store /
  card-patch / dedupe / webhook writes; exactly one audit append**.

### 3.2 `src/bridge.mjs` (Slice 1, BLOCK-1)

Alongside `HitlRequestStore({ filePath: config.hitlStorePath ?? null })`,
the bridge constructs `createOutboxStore({ filePath:
config.outboxPath ?? null })` and `createAuditLog({ filePath:
config.auditPath ?? null })` when the config keys are set, and passes both
into `createCardActionHandler`. When unset, the bridge constructs nothing
and behavior is exactly today's. New config keys (`outboxPath`,
`auditPath`) are read in `src/config.mjs` alongside the existing keys.

### 3.3 `src/decision-send.mjs` (both slices)

- New read-only flags `--outbox-status`, `--metrics` (with
  `--metrics --reconcile`), and the writing flag `--outbox-drain`
  (mutually exclusive with each other and with write modes, exactly like
  `--status`; `--metrics --reconcile` writes only to the audit log).
- Usage text documents the flags and the new `--allowed-approvers` flag.
- `sendDecisionRequest`, `updateDecisionExecution`, and
  `updateDecisionLifecycle` accept an optional `auditPath` / `auditStore`
  and record their events ONLY when explicitly configured (B-04 lock) —
  no implicit path derivation, 100% backward compatible.
- `--allowed-approvers ou_a,ou_b` (Slice 2) attaches and validates the
  orthogonal field post-compilation per REQ-RA-011.
- `--audit-path <path>` (or env `AGENT_LARK_AUDIT_PATH`) enables audit
  recording; absent, nothing is written.
- When the store path is configured, the CLI constructs the outbox
  alongside `HitlRequestStore` and wires it into the handler;
  `--dry-run` never constructs them (zero credentials, zero disk writes).

### 3.4 `src/reply.mjs` (Slice 2, BLOCK-1 + BLOCK-5)

`deliverReply` and the send paths accept an optional `feedDedup`
injectable. When a decision is suppress/coalesce, the structured decision
is returned with the `warnings[]` entry appended to the existing
non-blocking warnings surface (`FEED_SUPPRESSED` / `FEED_COALESCED`).
Priority bypass never produces a warning.

### 3.5 `src/mcp-server.mjs` (Slice 2 final sync)

One new read-only tool `get_decision_metrics` (`{ store_path?, since?,
reconcile? }` input, `additionalProperties: false`) returning the
`computeDecisionMetrics` JSON. The 8 other existing MCP tools keep
identical names and input schemas (deep-equal verified), while
`send_decision_card` (`SEND_DECISION_CARD_SCHEMA`) adds only one
backward-compatible optional top-level `allowed_approvers` property
with `required` unchanged. Tool count becomes 10 — the one existing
test that deep-equals the sorted 9-name list (`test/mcp-server.test.mjs`)
is updated to the 10-name list.

### 3.6 Template compatibility (Slice 2, BLOCK-6 / B-06 lock)

`allowed_approvers` is protocol-level, not template-level. The 8 frozen
built-in template schemas are **untouched**; the orthogonal attach happens
post-compilation: `sendDecisionRequest`, CLI `--allowed-approvers`, and
MCP `send_decision_card` accept the array separately, validate it with
the REQ-RA-008 rules, and attach it onto the compiled
`DecisionRequest` **before** rendering and persistence. On the MCP path
`SEND_DECISION_CARD_SCHEMA` gains exactly ONE additive OPTIONAL
top-level `allowed_approvers` property (additionalProperties: false
elsewhere unchanged) while the other 8 existing MCP tool schemas remain
unchanged; verification asserts the 8 frozen built-in template schemas
in `skills/agent-lark-ui/references/*.json` stay deep-equal (byte-
identical). Locked execution order matching the real
`sendDecisionRequest` flow: **compile template → attach & validate
orthogonal `allowed_approvers` → render Card 2.0 → send to Feishu
(obtain `message_id`) → persist in `HitlRequestStore` → enforce
fail-closed in `hitl-callback` → audit `unauthorized_attempt`**. Supersede
semantics: every revision declares its own field; omitted on a
superseding card means open-chat approval (no silent inheritance).

## 4. Slice 1 — task design detail

### 4.1 Outbox lifecycle (locked state machine, BLOCK-2)

```
enqueueUnique ──► pending (r1)
   claimNext ──► in_flight (r2: attempts+1, lease_id, generation+1)
      deliver ok ──► delivered (r3, lease-fenced)          [terminal]
      deliver fail ──► pending (r3: attempts intact, backoff)  OR
                       dead_letter (r3, attempts >= max)      [terminal]
   reclaimExpiredLease ──► pending (r(k+1), attempts intact)
                        OR dead_letter (r(k+1), attempts >= max,
                           reason 'max_attempts_exceeded_after_crash')
   claimNext at bound ──► dead_letter (r(k+1), reason
                           'max_attempts_exceeded_before_claim') —
                           never claims an entry already at max
compact ──► compacted tombstone (r(k+1)) then unlink r1..rk
```

Crash safety: a process killed between `claimNext` and the completion
leaves an `in_flight` revision with a lease; the next open recovers it to
`pending` — unless it is already at `max_attempts`, in which case recovery
publishes terminal `dead_letter` directly (B-02 lock: a crash-before-
completion at the attempt bound must not re-arm delivery). A process killed
between temp write and `linkSync` leaves only a temp file, which orphan
cleanup (bounded age) removes. A slow drainer whose lease expired cannot
complete: `markDelivered`/`markFailed` verify
`(outbox_id, lease_id, generation)` against the current active revision
and reject stale completions `STALE_LEASE` / `ALREADY_TERMINAL`.
Poison entries (crash mid-delivery every attempt, never reaching
`markFailed`) increment attempts on claim and dead-letter at the bound —
enforced at BOTH recovery points, so a 3-consecutive-crash entry with
`max_attempts = 3` transitions straight to `dead_letter` with zero 4th
delivery.

### 4.2 Concurrency & crash test requirements (BLOCK-2, locked)

- dual drainer claim race: two `claimNext` calls for the same entry —
  exactly one wins the CAS, the other re-reads and sees `in_flight`;
- expired-lease takeover: A claims, lease expires, B claims and delivers;
  A's late completion is rejected `STALE_LEASE`;
- slow stale completion rejection: delivered entry cannot be resurrected
  by any later `markFailed`;
- crash at each write point (temp write / linkSync / completion /
  compaction): recovery leaves a consistent, non-lost queue;
- compaction fence race: a concurrent completion during compaction gets
  `EEXIST` and aborts cleanly (zero lost receipts); the tombstone fences
  lagging writers.

### 4.3 Metrics formula lock (BLOCK-4 / B-03)

- **`closed_loop_rate` set formula (B-03 lock)**:

```
eligible_resolved_set = { unique request_id | decision_resolved
                                             OR post-resolution terminal
                                             (decision_applied | decision_failed) }
resolved_count = |eligible_resolved_set|      // includes requests that
                                             // subsequently applied/failed
applied_count  = |{ r in eligible_resolved_set | latest outcome of r is applied }|
failed_count   = |{ r in eligible_resolved_set | latest outcome of r is failed }|
closed_loop_rate = resolved_count === 0 ? null
                   : (applied_count + failed_count) / resolved_count
```

  Worked truth-table examples (locked): `resolved→applied` = `1/1 = 1.0`;
  `resolved→failed` = `1/1 = 1.0`; duplicate receipts = `1/1 = 1.0`;
  `resolved` only = `0/1 = 0.0`; `applied→failed` conflict (latest wins) =
  `1/1 = 1.0`; no events = `null`. Mathematically within `[0, 1]`.
- Percentiles: sorted samples `S`, length `N`:
  `percentile(S, p) = S[Math.ceil(p * N) - 1]` — nearest-rank, identical
  for p50 (`p = 0.50`) and p95 (`p = 0.95`); `N === 0` → `null`.
- Response latency samples: `resolved_at − created_at` ms; execution
  latency samples: `reported_at − resolved_at` ms; unmatched samples
  skipped, never guessed.
- Outbox counts from `store.status()`; backlog = `pending + in_flight`;
  `corrupt_lines_skipped` from the audit reader.
- Store reconciliation: `reconcileFromStore` backfills missing terminal
  events from `HitlRequestStore` idempotently; `--metrics --reconcile`
  and MCP `reconcile: true` use it.

## 5. Slice 2 — task design detail

### 5.1 Authorization flow (locked order)

```
card.action.trigger
  1. global allowlist (ALLOWED_USER_IDS)            [existing]
  2. protocol parse                                 [existing]
  2.5. card-level allowed_approvers check           [NEW, fail-closed]
       - read stored request; if allowed_approvers set and actor
         missing/not member → toast + unauthorized_attempt, RETURN
       - zero HITL-store / card-patch / dedupe / webhook writes;
         exactly one audit append
  3. terminal-state reads (receipts)                [existing]
  ... (unchanged)
```

### 5.2 Feed guard integration (BLOCK-5)

Outbound reply/card senders consult `feedDedup.decide(...)` before
sending when a guard is configured. `send` proceeds; `suppress`/
`coalesce` returns the structured decision to the caller, which records
`feed_suppressed` and appends a non-blocking `warnings[]` entry
(`FEED_SUPPRESSED` / `FEED_COALESCED`). Priority bypass guarantees
approvals always send.

### 5.3 Final sync surface (Slice 2)

`src/index.mjs` re-exports `createOutboxStore`, `createOutboxWorker`,
`createAuditLog`, `computeDecisionMetrics`, `reconcileFromStore`,
`createFeedDedup`, and the four error classes under distinct names.
`README.md` / `docs/protocol.md` document the outbox flags, metrics,
`allowed_approvers` (including the orthogonal attach and supersede
semantics), and the feed guard. `skills/agent-lark-ui/SKILL.md` gains the
new route rows while staying within 35–50 lines and its drift-lock token
set. `CHANGELOG.md [Unreleased]` records both slices.

## 6. Security & hygiene invariants

- Zero raw secrets on disk: outbox `error`/`payload` and every audit event
  field pass the scrubber before write; leak scan stays 0 findings.
- Zero raw `open_id` in audit: `actor_hash` (HMAC-SHA256, salted) +
  bounded `actor_open_id_display` only.
- Zero lock files anywhere in the feature; `O_NOFOLLOW` + regular-file +
  bounded-read hardening on every store path (NB-2).
- Retention bounded: outbox compaction (24h tombstone fence), audit
  rotation (50 MB), feed-guard revision compaction (NB-2).
- Fail-closed everywhere: empty `allowed_approvers` array, unauthorized
  actor, stale lease, corrupt outbox file, torn audit line — all refuse
  or quarantine, never silently proceed.
- `specs/` excluded from the npm tarball; no new runtime dependency.
