# 04 — Feature Contract

- **Contract-Status**: DRAFT (pending human Gate 1 approval; NOT self-approved)
- **Feature**: `reliability-audit-and-governance`
- **Feature Branch**: `feat/v080-reliability-audit-governance-spec` (Phase 0 spec
  PR); implementation branches derived from approved Gate 1 contract per
  LoopX workflow
- **LoopX Goal**: `PENDING-GATE1-REGISTRATION`
- **Base Commit**: `a2f70ae65bc5ec3f5db97086c500698b7e225b65` (`origin/main`,
  `v0.7.1`)
- **Protocol Versions**: `agent_hitl_v1` (legacy alias `orca_hitl_v1`
  unchanged); Card schema `2.0`; safe blocks IR v1
- **Spec Anchors**: `specs/features/reliability-audit-and-governance/00-context.md`,
  `01-decisions.md` (ADR-RA-001..012), `02-design.md`, `03-tasks.md`,
  `05-evidence.md`
- **Revision**: Phase 0 initial draft (2026-12-18); grounded in the shipped
  `v0.7.1` tree (830/830 tests green at base commit), the archived
  `tri-state-receipt-and-per-request-store` and `remaining-scene-templates`
  capsules, and the local `loopx-workflow v1.2.4` `contract-spec.js` schema
- **Freeze Rule**: This contract is DRAFT and non-binding for implementation
  until a human reviewer approves Gate 1. After approval, any change to
  requirements, acceptance criteria, public error codes/shapes, limits,
  security invariants, scope, or allowed write scope requires an explicit
  contract revision and fresh approval. Implementation must not self-approve
  Gate 1, write to `~/.loopx/registry.global.json`, merge, or release.

## 1. Summary & Technical Requirement

Deliver `agent-lark-ui` `v0.8.0` reliability hardening and governance in
two independently reviewable slices on top of `v0.7.1`:

1. **Slice 1 — Persistent Outbox Compensation Queue + Structured Decision
   Audit & Metrics**: file-backed lock-free outbox (`pending` → `in_flight`
   with crash-recovery lease → `delivered` | `dead_letter`) enqueuing failed
   webhook deliveries and failed Feishu card patches so zero callbacks or
   card patches are silently lost across process restarts; plus an
   append-only JSONL audit log and pure read-side `computeDecisionMetrics`
   aggregation, all scrubbed and fail-closed.
2. **Slice 2 — Direction B Governance + Final Sync**: card-level
   `allowed_approvers` authorization enforced fail-closed before any state
   mutation, card patch, or webhook dispatch; a deterministic file-backed
   feed dedup/coalescing guard with mandatory priority bypass; and the final
   CLI / MCP / docs / `SKILL.md` / `CHANGELOG.md [Unreleased]` sync.

This is a **Technical Requirement** contract (zero user stories).
Implementation is gated by this document and the ADRs in `01-decisions.md`;
all work is TDD as specified in `03-tasks.md`.

## 2. Structured Requirements (`REQ-RA-*`)

### REQ-RA-001 — File-backed lock-free outbox store (`src/outbox-store.mjs`)

Provide `src/outbox-store.mjs` exporting `createOutboxStore` and
`OutboxStoreError`, reusing the exact `v0.6.1` lock-free pattern proven in
`src/hitl-store.mjs`:

- Store directory `<outboxPath>.d/` created with mode `0o700`; entries are
  immutable files named `o-<sha256_hex(outbox_id)>.json`; every write is a
  complete temp file opened `wx` with mode `0o600`, fully written, then
  published via `fs.linkSync` (EEXIST = idempotent no-op for the same
  logical delivery) or `fs.renameSync`.
- **ZERO lock files**: no `.lock`, `.claim`, or `.reclaim` files or helpers
  anywhere in the module; concurrency is resolved purely by CAS.
- Entry shape (all string fields scrubbed before write):

```js
{
  outbox_id: 'cb:req_1',            // 'cb:' | 'cp:' + request_id (+ ':' + execution_id when set)
  kind: 'webhook' | 'card_patch',
  request_id: 'req_1',
  execution_id: null | 'exec-1',
  state: 'pending' | 'in_flight' | 'delivered' | 'dead_letter',
  attempts: 0,
  max_attempts: 8,
  next_attempt_at: '<ISO-8601>',
  lease_expires_at: null,
  created_at: '<ISO-8601>',
  updated_at: '<ISO-8601>',
  payload: { request?: object, messageId?: string, card?: object },
  error: null | '<scrubbed string>',
}
```

- `enqueue(entry)` publishes a new entry; `enqueueUnique(kind, requestId,
  executionId, payload)` derives `outbox_id` deterministically from
  `(kind, request_id, execution_id)` and is idempotent — a repeated logical
  delivery never creates a second entry.
- `claimNext(now)` returns one `pending` entry whose `next_attempt_at` has
  passed, flips it to `in_flight` with `lease_expires_at = now +
  LEASE_MS` (default 120000, mirroring `DEFAULT_PROCESSING_LEASE_MS`), and
  CAS-publishes; returns `null` when nothing is claimable (including while
  another entry is `in_flight` within its lease).
- `markDelivered(outboxId)` → `delivered` (terminal); `markFailed(outboxId,
  error)` scrubs `error`, increments `attempts`, and either schedules
  `next_attempt_at = now + backoff(attempts)` or, when `attempts >=
  max_attempts`, lands the entry in terminal `dead_letter`.
- `recover()` runs on open and after every claim: `in_flight` entries whose
  lease expired return to `pending` with attempts intact; a corrupt entry
  file is quarantined (recorded in `status().corrupt`), never silently
  dropped; orphan temp files older than 10 minutes are removed.
- Pure reads `status()` (counts by state plus `corrupt`) and `list({ state,
  limit })` perform zero writes.

### REQ-RA-002 — Outbox worker state machine (`src/outbox-worker.mjs`)

Provide `src/outbox-worker.mjs` exporting `createOutboxWorker` and
`OutboxWorkerError`:

- `createOutboxWorker({ store, deliver, now, maxAttempts = 8,
  baseBackoffMs = 1000, maxBackoffMs = 60_000, leaseMs })`; `deliver(entry)`
  is the injected Feishu call returning `{ ok: true }` or
  `{ ok: false, error }`.
- Backoff is deterministic and jitter-free: `delay = min(maxBackoffMs,
  baseBackoffMs * 2^(attempts-1))` — no `Math.random`, no wall-clock reads
  outside the injected `now`.
- `drainOnce()` claims at most one entry, delivers, marks the outcome;
  `drainAll()` repeats until no claimable entry remains; `drain({ signal })`
  is cancellable between attempts.
- Terminal states are `delivered` and `dead_letter`; dead-lettered entries
  are never claimed again and are always visible via `status()`.

### REQ-RA-003 — Callback integration: failed webhook + card patch enqueue

- `createCardActionHandler` gains an optional `outboxStore` injectable.
  When configured:
  - a webhook delivery failure inside `deliverInBackground` still rolls the
    request back to `pending` and repaints the retry card (unchanged UX),
    AND enqueues `kind:'webhook'` with the exact payload that failed;
  - a card-patch failure inside `safePatch` enqueues `kind:'card_patch'`
    with `{ messageId, card }`;
  - when `outboxStore` is NOT configured, behavior is byte-for-byte the
    current `v0.7.1` behavior and no outbox file is created.
- Enqueue is best-effort and non-fatal: an outbox write failure never
  breaks the callback response (the toast/card contract is preserved).

### REQ-RA-004 — Append-only audit log (`src/audit-metrics.mjs`)

Provide `src/audit-metrics.mjs` exporting `createAuditLog`,
`computeDecisionMetrics`, and `AuditLogError`:

- `createAuditLog({ filePath = null, now, scrubber })`; `record(event)`
  appends exactly one JSON object per line via a single append after
  scrubbing every string field (configured secrets first, then built-in
  Bearer/assignment redaction, then a final configured re-scrub). Events
  are never mutated or deleted; a torn final line is ignored on read.
- Locked event kinds: `decision_sent`, `decision_resolved`,
  `decision_applied`, `decision_failed`, `decision_expired`,
  `decision_cancelled`, `decision_invalidated`, `unauthorized_attempt`,
  `outbox_enqueued`, `outbox_delivered`, `outbox_dead_letter`,
  `feed_suppressed`.
- Event shape:

```js
{
  event: '<kind>',
  at: '<ISO-8601 UTC>',
  request_id: null | 'req_1',
  subject_id: null | 'release:proj@v1',
  execution_id: null | 'exec-1',
  actor_open_id_hash: null | '<salted sha256 hex>',   // NEVER raw open_id
  actor_open_id_display: null | 'ou_****abcd',        // bounded redacted form
  kind: null | 'approval',
  choice_id: null | 'approve_release',
  data: { ...scrubbed context... },
}
```

- `actor_open_id` raw values are never persisted: only the salted hash and
  the redacted display form. A caller that cannot hash (missing actor)
  records `null` for both.
- `record()` failures are non-fatal to the caller's primary operation
  (audit is observability, never a failure mode for the decision itself).

### REQ-RA-005 — Read-only metrics aggregation (`computeDecisionMetrics`)

- `computeDecisionMetrics({ events, outboxStatus, now })` is a pure
  function with zero I/O beyond its arguments.
- Output shape (locked):

```js
{
  counts_by_state: { sent, resolved, applied, failed, expired, cancelled, invalidated, unauthorized_attempts },
  closed_loop_rate: 0..1,        // (applied + failed) / resolved, 0 when resolved === 0
  response_latency_ms: { p50, p95, avg, samples },   // created_at -> resolved_at
  execution_latency_ms: { p50, p95, avg, samples },  // resolved_at -> reported_at
  outbox: { pending, in_flight, delivered, dead_letter, backlog, corrupt },
  unauthorized_attempts: <count>,
}
```

- Response-latency samples require both `created_at` and `resolved_at` on
  the same `request_id`; execution-latency samples require
  `resolved_at` and `reported_at` on applied/failed events; unmatched
  samples are skipped, never guessed; empty sample sets yield `null`
  percentiles/avg and `0` samples.
- Percentiles are computed from sorted samples (p50 = middle, p95 =
  nearest-rank on the sorted array); all arithmetic is integer-safe via
  Math.round on millisecond differences.

### REQ-RA-006 — CLI read-only outbox/metrics surface (`src/decision-send.mjs`)

- New flags `--outbox-status`, `--outbox-drain`, `--metrics` on
  `parseDecisionSendArgs`, structurally identical to the existing
  `--status` flag: value flags taking a store path where relevant, boolean
  flags otherwise, mutually exclusive with each other and with write modes
  (`--request`, `--invalidate`, `--cancel`, `--apply`, `--fail`,
  `--template`, `--schema`, `--list-templates`, `--blocks-schema`),
  violating combinations throwing `UsageError` with the same style of
  message as today's `--status` exclusions.
- `--outbox-status` prints `store.status()` as JSON, exit 0, zero writes
  beyond reading the store. `--metrics` prints `computeDecisionMetrics`
  JSON (events read from the audit file, outbox from the store), exit 0,
  zero writes. `--outbox-drain` is the only new flag that writes, and only
  to the outbox store; it drains with the real deliver path and prints the
  outcome summary.
- `--dry-run` never constructs outbox/audit stores (zero credentials,
  zero disk writes).
- Usage text documents all three flags.

### REQ-RA-007 — `allowed_approvers` protocol field (`src/hitl-protocol.mjs`)

- `REQUEST_FIELDS` gains exactly `'allowed_approvers'`; the normalized
  request carries the field only when supplied.
- Validation (mirroring `normalizeSubjectField` conventions):
  - omitted/`undefined` → no error, no field (backward compatible — every
    existing request validates byte-identically);
  - `[]` → `INVALID_REQUEST` at `$.allowed_approvers` — "must not be
    empty; omit the field to allow open-chat approval" (fail-closed: an
    empty allowlist never silently means everyone);
  - non-array → `INVALID_TYPE`; sparse array → array-density error;
  - each item must be a string matching `^ou_[A-Za-z0-9_-]{6,64}$`,
    control-char free; invalid items → `INVALID_CONTENT` at
    `$.allowed_approvers[i]`; count > 32 → length error;
  - the normalized value is the trimmed, deduplicated array (order of
    first occurrence preserved).
- Unknown-field rejection keeps covering all other keys exactly as today.

### REQ-RA-008 — Fail-closed card-level authorization (`src/hitl-callback.mjs`)

- The handler gains the check as step 2.5 — after the global
  `ALLOWED_USER_IDS` allowlist and protocol parse, **before** any store
  read that mutates, any terminal-state mutation, any card patch, and any
  webhook dispatch:
  - read the stored request (pure read);
  - if `request.allowed_approvers` is set (non-empty array) and the
    clicking actor's `open_id` is missing or not a member →
    return `{ toast: { type: 'warning', content: '仅指定审批人可操作此决策' } }`
    immediately;
  - the rejection performs ZERO writes: no `beginProcessing`, no revision
    publish, no `commitResolved`, no `safePatch`, no `forwardToWebhook`, no
    dedupe registration;
  - the toast never echoes the allowlist contents, ids, or count;
  - the rejection emits exactly one `unauthorized_attempt` audit event
    (when an `auditLog` is configured) carrying `actor_open_id_hash` and
    the request id — never the raw actor id.
- Requests without `allowed_approvers` keep the exact current behavior for
  every allowlisted actor.

### REQ-RA-009 — Card rendering indicator (`src/hitl-card.mjs`)

- `renderDecisionCard` renders one extra markdown line
  `🔒 限指定审批人操作` when `request.allowed_approvers?.length` is set.
- The indicator is fixed text; the rendered card contains no `ou_` raw id
  anywhere (locked leak test).

### REQ-RA-010 — Feed dedup/coalescing guard (`src/feed-dedup.mjs`)

Provide `src/feed-dedup.mjs` exporting `createFeedDedup` and
`FeedDedupError`:

- `createFeedDedup({ filePath = null, now, cooldownMs = 30_000,
  burstCapPerWindow = 10 })`; `decide({ chatId, dedupKey, priority,
  urgency, subjectId, eventType, at })` returns the locked shape:

```js
{ action: 'send' | 'suppress' | 'coalesce',
  reason: 'within_cooldown' | 'burst_cap_reached' | 'priority_bypass',
  suppressed_count: <number>,
  next_allowed_at: '<ISO-8601>' | null }
```

- Keyed by `(chat_id, dedup_key)`; `dedupKey` defaults to
  `subject_id + ':' + event_type` when not supplied. A `send` records
  `last_sent_at`; `suppress`/`coalesce` never advance the window.
- **Priority bypass (locked)**: `priority === 'approval'` OR
  `urgency === 'critical'` always returns `{ action: 'send',
  reason: 'priority_bypass' }` — even inside cooldown and even past the
  burst cap. Human-actionable decisions are never silently suppressed.
- Burst cap counts sends within the sliding window; exceeding it returns
  `suppress` with `reason: 'burst_cap_reached'` and
  `suppressed_count` > 0.
- File-backed: a second instance on the same path sees recorded windows
  (survives restart); corrupt records fail closed (treated as absent, the
  next send re-arms the window).
- Every `suppress`/`coalesce` decision causes the caller to emit one
  `feed_suppressed` audit event and to surface a non-blocking
  `warnings[]` entry `{ code: 'FEED_SUPPRESSED', reason,
  suppressed_count, next_allowed_at }`.

### REQ-RA-011 — Final CLI / MCP / docs / SKILL / CHANGELOG sync (Slice 2)

- `src/index.mjs` re-exports `createOutboxStore`, `createOutboxWorker`,
  `createAuditLog`, `computeDecisionMetrics`, `createFeedDedup`,
  `OutboxStoreError`, `OutboxWorkerError`, `AuditLogError`,
  `FeedDedupError` under distinct names (no duplicate bindings).
- `src/mcp-server.mjs` gains exactly one new read-only tool
  `get_decision_metrics` with `additionalProperties: false` input schema
  (`{ store_path?: string, since?: string }`); the 9 existing tools keep
  names and input schemas; the tool list becomes 10.
- `README.md`, `docs/protocol.md`, `skills/agent-lark-ui/SKILL.md` (within
  its 35–50 line bound and existing drift-lock token set), and
  `CHANGELOG.md [Unreleased]` document the outbox flags, metrics, and
  `allowed_approvers`.
- Template compatibility (locked): the 8 frozen built-in template schemas
  are untouched; `allowed_approvers` is protocol-level and passes through
  template compilation untouched when a caller supplies it on the raw
  request path. No template gains, loses, or reshapes a field.

### REQ-RA-012 — Backward compatibility, packaging & Phase 0 discipline

- `createCardActionHandler` without the new injectables behaves
  byte-for-byte as `v0.7.1`; raw `agent_hitl_v1` requests without
  `allowed_approvers` validate and render exactly as today.
- Store/lifecycle/receipt semantics, callback protocol, Card 2.0 renderer,
  table renderer, reaction lifecycle, and the 8 built-in template schemas
  are untouched.
- No new runtime dependency; no package version bump inside the feature
  slices (`MCP_SERVER_VERSION` and `package.json` stay `0.7.1` until the
  separate release-prep commit, mirroring `v0.7.1`).
- `specs/` excluded from the npm tarball (`npm pack --dry-run --json`
  shows 0 `specs/` entries); leak scan 0 findings.
- Phase 0 adds exactly the six capsule files under
  `specs/features/reliability-audit-and-governance/` and touches none of
  `src/`, `bin/`, `test/`, `skills/`, `docs/`, `README.md`,
  `CHANGELOG.md`, `package.json`, `package-lock.json`, or
  `~/.loopx/registry.global.json`.

## 3. Acceptance Criteria (AC 矩阵 / Feature-level AC)

| AC | Criterion | Slice |
|---|---|---|
| AC-01 | `createOutboxStore` persists via `wx` temp + `linkSync` CAS, `0o700` dir / `0o600` files, zero lock files, and `enqueueUnique` is idempotent on `(kind, request_id, execution_id)` | 1 |
| AC-02 | `claimNext`/`markDelivered`/`markFailed` implement the locked state machine; `max_attempts` lands entries in terminal `dead_letter`; expired-lease `in_flight` entries recover to `pending` with attempts intact | 1 |
| AC-03 | Corrupt outbox entries quarantine (visible in `status().corrupt`), never silently dropped; orphan temp cleanup is bounded; pure reads never write | 1 |
| AC-04 | Every persisted outbox string field is scrubbed — configured secrets never reach disk in raw form | 1 |
| AC-05 | Audit log appends one JSON object per line; torn final lines ignored; events never mutated or deleted | 1 |
| AC-06 | Audit events never persist raw `open_id` — only salted hash + bounded display form; all string fields scrubbed at write | 1 |
| AC-07 | `computeDecisionMetrics` is pure, returns the locked shape, guards zero-division and empty-sample sets, and computes p50/p95/avg from matched event pairs | 1 |
| AC-08 | Callback integration: webhook failure enqueues `kind:'webhook'` AND keeps rollback-to-`pending` + repaint; card-patch failure enqueues `kind:'card_patch'`; unconfigured handler creates no outbox file and behaves as v0.7.1 | 1 |
| AC-09 | CLI `--outbox-status` / `--metrics` are read-only JSON with exit 0; exclusions throw `UsageError` exactly like `--status`; `--dry-run` constructs no stores | 1 |
| AC-10 | `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green; `npm run check:leaks` 0 findings; `npm pack --dry-run --json` 0 `specs/` entries; registry SHA-256 unchanged | 1 |
| AC-11 | Slice 1 code review approved before merge; Slice 1 touches no authorization/feed surfaces | 1 |
| AC-12 | `allowed_approvers` validation matches REQ-RA-007 exactly: `[]` fail-closed `INVALID_REQUEST`, strict `ou_` item pattern, count ≤ 32, deduplicated normalization, omitted field fully backward compatible | 2 |
| AC-13 | Unauthorized actor (missing or non-member) gets the localized toast with zero store writes, zero patch, zero webhook, zero dedupe registration, and never echoes the allowlist | 2 |
| AC-14 | The rejection emits exactly one scrubbed `unauthorized_attempt` audit event carrying the actor hash; the check precedes terminal-state reads so resolved cards also fail closed | 2 |
| AC-15 | Card renders the fixed `🔒 限指定审批人操作` indicator and contains no raw `ou_` id anywhere | 2 |
| AC-16 | Feed guard returns the locked `{ action, reason, suppressed_count, next_allowed_at }` shape; priority bypass (`approval`/`critical`) always sends even inside cooldown and past burst cap | 2 |
| AC-17 | Feed guard is file-backed (windows survive restart), suppression never advances the window, and every suppression yields `feed_suppressed` + a non-blocking `warnings[]` entry | 2 |
| AC-18 | MCP gains exactly one read-only `get_decision_metrics` tool; existing 9 tools keep names and input schemas; the one test deep-equaling the sorted tool list is updated to 10 names — the only intentional expectation-list update | 2 |
| AC-19 | `src/index.mjs` re-exports the new API under distinct names; `README.md`, `docs/protocol.md`, `SKILL.md` (35–50 lines, drift tokens intact), and `CHANGELOG.md [Unreleased]` document the new surface | 2 |
| AC-20 | The 8 frozen built-in template schemas are untouched; `allowed_approvers` passes through template compilation unchanged | 2 |
| AC-21 | Slice 2 verification: both timezone runs green; leak scan 0; pack 0 `specs/`; doctor exit 0; pre-review 0 violations; registry SHA-256 unchanged | 2 |
| AC-22 | Slice 2 code review approved before merge; `git diff --name-only origin/main...HEAD` lists exactly the Slice 2 write scope | 2 |

## 4. Scope & Non-goals

- **In scope**: the four new modules; callback/CLI/MCP integration points;
  the `allowed_approvers` protocol field and card indicator; the feed guard;
  the final docs/SKILL/CHANGELOG sync; the tests named in §5.
- **Out of scope**: changes to existing built-in template schemas, block
  types, or the external declarative loader format; store/lifecycle/receipt
  semantics changes beyond the additive integration points; a general
  message broker or queue daemon; webhook adapter protocol changes; global
  `ALLOWED_USER_IDS` semantics changes; version bumps inside the slices;
  LoopX registry mutation; Gate 1/Gate 2 self-approval; merge/release in
  Phase 0.

## 5. Allowed write scope (implementation slices)

> Note on existing test files: four interact with this scope. The first grows
> its sorted tool-list assertion from 9 names to 10 names in Slice 2. The
> second and third only ever gain appended test cases. The fourth needs no
> change. No other existing test file changes expectations.

- Slice 1: `src/outbox-store.mjs`, `src/outbox-worker.mjs`,
  `src/audit-metrics.mjs`, `src/hitl-callback.mjs`,
  `src/decision-send.mjs`, `src/index.mjs`,
  `test/outbox-store.test.mjs`, `test/outbox-worker.test.mjs`,
  `test/audit-metrics.test.mjs`, `test/outbox-integration.test.mjs`,
  `test/decision-send.test.mjs`.
- Slice 2: `src/hitl-protocol.mjs`, `src/hitl-card.mjs`,
  `src/hitl-callback.mjs`, `src/feed-dedup.mjs`,
  `src/mcp-server.mjs`, `src/decision-send.mjs`, `src/index.mjs`,
  `README.md`, `docs/protocol.md`, `skills/agent-lark-ui/SKILL.md`,
  `CHANGELOG.md`, `test/allowed-approvers.test.mjs`,
  `test/authorization.test.mjs`, `test/feed-dedup.test.mjs`,
  `test/hitl-protocol.test.mjs`, `test/hitl-card.test.mjs`,
  `test/mcp-server.test.mjs`, `test/skill-drift.test.mjs`.

## 6. Verification plan

Each slice, before merge:

1. RED tests written and confirmed failing before implementation.
2. `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green.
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
- Character hygiene scan of all six capsule files: zero `U+FFA7`, zero raw
  NUL/C0/C1 control bytes other than `\n`/`\t`.
- `shasum -a 256` of this `04-contract.md` recorded in `05-evidence.md`
  and the PR body.
- `git diff --name-only origin/main...HEAD` → exactly the six capsule
  files.

## 7. Dependency order

Gate 1 approval → S1-T1 → S1-T2 → S1-T3 → S1-T4 → S1-T5 (Slice 1 gate) →
S2-T1 → S2-T2 → S2-T3 → S2-T4 → S2-T5 (Slice 2 gate). Slice 2 must not
start before Slice 1 is green.

## 8. Risks & review points

- **Expectation-list updates**: `test/mcp-server.test.mjs` changes
  intentionally (9 → 10 tool names); the update is limited to that
  sorted-list assertion and every other assertion in the file stays
  intact.
- **Zero-lock discipline**: the outbox must not reintroduce lockfiles;
  review must confirm `wx` + `linkSync` CAS is the only concurrency path.
- **Scrub coverage**: outbox `error`/`payload` and audit `data` are the
  widest secret-bearing surfaces in the feature; leak tests must cover
  both modules directly, not only through the callback.
- **Authorization ordering**: the check must precede ALL mutations
  (including terminal-state reads that mark expiry); a regression that
  moves it after `beginProcessing` would publish a revision for an
  unauthorized click.
- **Priority bypass correctness**: the feed guard's bypass set is locked
  (`approval` priority or `critical` urgency); widening or narrowing it
  silently loses or suppresses human decisions.
- **Card indicator leak**: the rendered card is a public artifact; the
  indicator must be fixed text with no ids, counts, or names.
- **Backward compatibility**: unconfigured injectables must reproduce
  `v0.7.1` exactly; the 830-test baseline is the regression floor.
- **Phase 0 discipline**: exactly six capsule files; nothing else moves.
