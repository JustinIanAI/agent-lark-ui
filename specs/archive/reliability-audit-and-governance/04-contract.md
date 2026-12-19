# 04 — Feature Contract

- **Contract-Status**: DRAFT (pending human Gate 1 approval; NOT self-approved)
- **Feature**: `reliability-audit-and-governance`
- **Feature Branch**: `feat/v080-reliability-audit-governance-spec` (Phase 0 spec
  PR, Round 1 revision closing Codex blockers BLOCK-1..6 + NB-1..3); implementation
  branches derived from approved Gate 1 contract per LoopX workflow
- **LoopX Goal**: `PENDING-GATE1-REGISTRATION`
- **Base Commit**: `a2f70ae65bc5ec3f5db97086c500698b7e225b65` (`origin/main`,
  `v0.7.1`)
- **Protocol Versions**: `agent_hitl_v1` (legacy alias `orca_hitl_v1`
  unchanged); Card schema `2.0`; safe blocks IR v1
- **Spec Anchors**: `specs/features/reliability-audit-and-governance/00-context.md`,
  `01-decisions.md` (ADR-RA-001..012), `02-design.md`, `03-tasks.md`,
  `05-evidence.md`
- **Revision**: Phase 0 initial draft (2026-12-18); Round 1 revision
  (2026-12-18) closing Codex findings BLOCK-1 (write scope completeness),
  BLOCK-2 (versioned CAS protocol + lease fencing + poison bound),
  BLOCK-3 (canonical tuple identity + card-patch version key),
  BLOCK-4 (auditable metrics fields, dedup, percentile formula,
  corrupt-line resilience, store reconciliation, injection across
  entrypoints), BLOCK-5 (feed guard semantics, atomic reservation,
  warnings[] integration), BLOCK-6 (orthogonal template-card
  authorization path + supersede semantics), NB-1 (traceability and
  doc consistency), NB-2 (security hardening in spec), NB-3
  (REQ-RA-008 wording) with locked deterministic choices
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
   Audit & Metrics**: file-backed lock-free outbox using a versioned
   immutable revision-file CAS protocol (`pending` → `in_flight` with
   lease fencing → `delivered` | `dead_letter`) enqueuing failed webhook
   deliveries and failed Feishu card patches so zero callbacks or card
   patches are silently lost across process restarts; plus an append-only
   JSONL audit log and pure read-side `computeDecisionMetrics` aggregation
   with store reconciliation, all scrubbed and fail-closed.
2. **Slice 2 — Direction B Governance + Final Sync**: card-level
   `allowed_approvers` authorization enforced fail-closed before any state
   mutation, card patch, or webhook dispatch — including an orthogonal
   post-compilation attach path for frozen-template sends; a deterministic
   file-backed feed dedup/coalescing guard with mandatory priority bypass
   and atomic cross-process reservation; and the final CLI / MCP / docs /
   `SKILL.md` / `CHANGELOG.md [Unreleased]` sync.

This is a **Technical Requirement** contract (zero user stories).
Implementation is gated by this document and the ADRs in `01-decisions.md`;
all work is TDD as specified in `03-tasks.md`.

## 2. Structured Requirements (`REQ-RA-*`)

### REQ-RA-001 — File-backed lock-free outbox store with versioned
immutable revision-file CAS protocol (`src/outbox-store.mjs`)

Provide `src/outbox-store.mjs` exporting `createOutboxStore`,
`OutboxStoreError`, and the locked revision protocol:

- Store directory `<outboxPath>.d/` created with mode `0o700` via
  `O_NOFOLLOW`-safe directory creation; entries live as **immutable
  revision files** `o-<sha256_hex(outbox_id)>-r<6-digit-rev>.json`
  (mirroring `HitlRequestStore`'s `r-<hash>.rNNNNNN.json` v2 layout).
- **Every write** is a complete temp file opened `wx` with mode `0o600`
  and `O_NOFOLLOW`, fully written, `fsync`ed, then published via
  `fs.linkSync(temp, target)`; `EEXIST` is a CAS conflict — the writer
  re-reads the current highest revision and reconciles. The temp is
  unlinked after publish. There are no mutable files: no `renameSync`
  overwrite anywhere in the module.
- **Zero lock files**: no `.lock`, `.claim`, or `.reclaim` files or
  helpers; concurrency is resolved purely by revision CAS.
- **Delivery identity** is a canonical JSON array tuple hashed with
  SHA-256 (BLOCK-3 lock, see REQ-RA-003): `outbox_id =
  'o-' + sha256Hex(JSON.stringify(tuple))` where the tuple is
  kind-specific (webhook vs card_patch) and unambiguous.
- Revision envelope shape (persisted, all string fields scrubbed):

```js
{
  store_version: 1,
  revision: 3,                    // 6-digit zero-padded in filename
  outbox_id: 'o-<64hex>',
  kind: 'webhook' | 'card_patch',
  state: 'pending' | 'in_flight' | 'delivered' | 'dead_letter' | 'compacted',
  attempts: 0,                    // incremented ON CLAIM (BLOCK-2)
  max_attempts: 8,
  lease_id: null | '<uuid>',      // fencing token set at claim
  generation: 0,                  // bumped per claim round
  next_attempt_at: '<ISO-8601>',
  lease_expires_at: null,
  created_at: '<ISO-8601>',
  updated_at: '<ISO-8601>',
  payload: { ... },              // webhook payload OR { messageId, card, targetState, cardRevision }
  error: null | '<scrubbed string>',
}
```

- `enqueueUnique(kind, ...identity)` derives the canonical tuple, computes
  `outbox_id`, and publishes `r000001` (`pending`) — a repeat call for the
  same tuple resolves to the same id and never creates a second entry.
- `claimNext(now)` returns one `pending` entry past its `next_attempt_at`,
  publishes `r(k+1)` with `state:'in_flight'`, a fresh `lease_id` (uuid),
  `generation` incremented, `attempts` incremented **on claim** (BLOCK-2:
  a poison entry that crashes mid-delivery on every attempt reliably
  reaches `max_attempts`), and `lease_expires_at = now + leaseMs`
  (default 120000). Returns `null` when nothing is claimable.
  **Poison-entry bound (B-02 lock)**: before claiming a `pending` entry,
  if `entry.attempts >= entry.max_attempts`, `claimNext` does NOT claim —
  it publishes `r(k+1)` with `state:'dead_letter'` and
  `error:'max_attempts_exceeded_before_claim'` (terminal) and returns
  `null`. An entry that has exhausted its bound can never be delivered
  again, no matter how many times it crashes.
- `markDelivered(outboxId, leaseId)` and `markFailed(outboxId, leaseId,
  error)` are **lease-fenced** (BLOCK-2): both MUST verify the CAS target
  is the current active `in_flight` revision for that `outbox_id` AND that
  its `lease_id` matches the caller's — a stale or mismatched completion
  is rejected fail-closed with `STALE_LEASE` (lease expired or replaced)
  or `ALREADY_TERMINAL` (already `delivered`/`dead_letter`/`compacted`).
  A slow drainer can NEVER resurrect a delivered or dead-lettered entry.
  `markFailed` scrubs `error`, and when `attempts >= max_attempts` lands
  the entry in terminal `dead_letter`; otherwise it schedules
  `next_attempt_at = now + backoff(attempts)` and returns to `pending`.
- **Compaction with tombstone fence** (mirroring `HitlRequestStore`
  v2): once an entry is terminal (`delivered`/`dead_letter`) and older
  than `OUTBOX_COMPACT_AFTER_MS` (default 86_400_000), compaction
  publishes `r(k+1)` with `state:'compacted'` via `linkSync` FIRST
  (EEXIST from a concurrent completion aborts cleanly, zero lost
  receipts); success fences lagging writers; then unlinks ONLY exact
  enumerated `r000001..r<k>` filenames (never wildcard), retaining the
  small tombstone.
- `recover()` runs on open: `in_flight` revisions whose lease expired
  return to `pending` via `r(k+1)` (attempts intact, `generation`
  unchanged) — **except when `attempts >= max_attempts`**: recovery then
  publishes `r(k+1)` directly with `state:'dead_letter'` and
  `error:'max_attempts_exceeded_after_crash'` (terminal), because a
  crash-before-completion at the attempt bound must not re-arm delivery.
  The bound is enforced at BOTH recovery points (B-02 lock).
- **Path hardening (NB-2)**: every path opening under the store dir uses
  `O_NOFOLLOW`; every read is `lstatSync` + `fstatSync().isFile()` +
  bounded size cap (`OUTBOX_MAX_ENTRY_BYTES = 256_000`) before
  `JSON.parse`; oversized or non-regular files quarantine, never parse.
- Pure reads `status()` (counts by state plus `corrupt`) and
  `list({ state, limit })` perform zero writes.

### REQ-RA-002 — Outbox worker state machine (`src/outbox-worker.mjs`)

Provide `src/outbox-worker.mjs` exporting `createOutboxWorker` and
`OutboxWorkerError`:

- `createOutboxWorker({ store, deliver, now, maxAttempts = 8,
  baseBackoffMs = 1000, maxBackoffMs = 60_000, leaseMs })`; `deliver(entry)`
  returns `{ ok: true }` or `{ ok: false, error }`.
- Backoff is deterministic and jitter-free: `delay = min(maxBackoffMs,
  baseBackoffMs * 2^(attempts-1))` — no `Math.random`, no wall-clock
  reads outside the injected `now`.
- `drainOnce()` claims at most one entry, delivers, marks the outcome;
  `drainAll()` repeats until no claimable entry remains; `drain({ signal })`
  is cancellable between attempts.
- Terminal states are `delivered`, `dead_letter`, and `compacted`;
  dead-lettered entries are never claimed again and are always visible
  via `status()`.

### REQ-RA-003 — Canonical delivery identity tuples (BLOCK-3 lock)

Delivery identity is a **canonical JSON array encoding + SHA-256**, never
delimiter-concatenation:

```
identity = sha256Hex(JSON.stringify(tuple))
outbox_id = 'o-' + identity
```

- `webhook` tuple: `['webhook', request_id, execution_id ?? null]` —
  `request_id` and `execution_id` are protocol-validated
  (`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`), so `('req:foo', null)` and
  `('req', 'foo')` hash to different tuples and NEVER collide.
- `card_patch` tuple: `['card_patch', request_id, message_id,
  target_state, card_revision]` — the separate version key means
  processing / retry / resolved / applied / failed / invalidated /
  cancelled patches for the SAME `request_id` each get their own entry
  (never collapsed, never silently dropped as "idempotent"). `message_id`
  is `om_*`-validated; `target_state` is one of `processing|retry|
  resolved|applied|failed|invalidated|cancelled`; `card_revision` is the
  card content hash the patch targets.
- The two kinds never share an identity namespace: a webhook delivery and
  a card patch for the same request are separate outbox entries by
  construction.

### REQ-RA-004 — Callback + bridge integration: failed webhook and card
patch enqueue

- `createCardActionHandler` gains an optional `outboxStore` injectable.
  When configured:
  - a webhook delivery failure inside `deliverInBackground` still rolls
    the request back to `pending` and repaints the retry card (unchanged
    UX), AND enqueues `kind:'webhook'` with the exact payload that failed;
  - a card-patch failure inside `safePatch` enqueues `kind:'card_patch'`
    with `{ messageId, card, targetState, cardRevision }`;
  - when `outboxStore` is NOT configured, behavior is byte-for-byte the
    current `v0.7.1` behavior and no outbox file is created.
- **`src/bridge.mjs` wires the real outbox** (BLOCK-1): alongside
  `HitlRequestStore({ filePath: config.hitlStorePath ?? null })`, the
  bridge constructs `createOutboxStore({ filePath:
  config.outboxPath ?? null })` and `createAuditLog({ filePath:
  config.auditPath ?? null })` when the corresponding config keys are
  set, and passes both into `createCardActionHandler`. When the config
  keys are unset, the bridge constructs nothing and behavior is exactly
  today's.
- Enqueue is best-effort and non-fatal: an outbox write failure never
  breaks the callback response.

### REQ-RA-005 — Append-only audit log with locked event shape and
injection across ALL entrypoints (`src/audit-metrics.mjs`)

Provide `src/audit-metrics.mjs` exporting `createAuditLog`,
`computeDecisionMetrics`, `reconcileFromStore`, and `AuditLogError`:

- `createAuditLog({ filePath = null, now, scrubber, salt })`; `record(event)`
  appends exactly one JSON object per line (single write buffer `<=
  4096` bytes, `O_APPEND`, optional `fsync` via `flush: true`) after
  scrubbing every string field. Events are never mutated or deleted.
- **Locked audit event top-level fields (BLOCK-4)** — every event
  carries these explicitly; nothing is hidden in free-form `data` that
  metrics must guess:

```js
{
  event: '<kind>',                 // locked kind set, see below
  event_ts: '<ISO-8601 UTC>',       // when the event happened
  request_id: null | 'req_1',
  subject_id: null | 'release:proj@v1',
  execution_id: null | 'exec-1',
  created_at: null | '<ISO-8601>',  // decision creation (from store)
  resolved_at: null | '<ISO-8601>', // resolution timestamp
  reported_at: null | '<ISO-8601>', // execution receipt timestamp
  outcome: null | 'resolved|applied|failed|expired|cancelled|invalidated',
  actor_hash: null | '<HMAC-SHA256 hex>',  // NEVER raw open_id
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
- **Multi-writer durability & corrupt-line resilience (BLOCK-4)**: the
  log is append-only across processes; reading skips ANY malformed or
  corrupt JSON line **anywhere in the file** (mid-file or trailing —
  never crashes metrics), and the reader increments `corrupt_lines_skipped`
  which is surfaced in metrics output. A torn write from a crashed
  writer is one corrupt line, not file-wide damage.
- **Rotation (B-03 lock)**: the active log is
  `<auditPath>`; when it exceeds `AUDIT_MAX_FILE_BYTES` (50 MB) the
  writer rotates: the active file is renamed to `.1` (or `.1` → `.2`
  when `.1` exists), and a fresh active file is created — **single
  writer per path** (the rotating writer is the only process that
  renames; concurrent writers fail closed on rotation and retry against
  the new active file). `AuditStore.readEvents()` reads `[.2, .1,
  current]` **strictly oldest-to-newest** (`.2` is the oldest generation,
  `current` the newest) and processes lines **top-to-bottom**, so
  later-read terminal outcomes overwrite earlier ones for the same
  `request_id` — skipping any missing rotated file and any corrupt line,
  metrics span all three generations.
- **Strictly opt-in audit policy across ALL entrypoints (B-04 lock)** —
  ONE uniform policy for `bridge`, CLI, MCP, `sendDecisionRequest`,
  `updateDecisionExecution`, `updateDecisionLifecycle`, and
  `createCardActionHandler`: audit persistence is enabled ONLY when an
  audit store is explicitly configured — `auditStore` injectable,
  `auditPath` option, or `AGENT_LARK_AUDIT_PATH` env. When none is
  configured, ZERO new audit files are created on disk and no event is
  written (100% backward-compatible with `v0.7.1` — no implicit
  `<storePath>.audit.jsonl` derivation anywhere). Each entrypoint:
  - `createCardActionHandler` — optional `auditLog` injectable only;
  - `sendDecisionRequest` — optional `auditPath` / `auditStore`; records
    `decision_sent` only when configured;
  - `updateDecisionExecution` — optional `auditPath` / `auditStore`;
    records `decision_applied` / `decision_failed` only when configured;
  - `updateDecisionLifecycle` — optional `auditPath` / `auditStore`;
    records `decision_cancelled` / `decision_invalidated` only when
    configured;
  - CLI (`src/decision-send.mjs`) — `--audit-path <path>` flag (or env)
    enables recording; absent, nothing is written;
  - MCP (`src/mcp-server.mjs`) — tools accept `audit_path`; absent, no
    audit file is created;
  - `src/bridge.mjs` — constructs the log once at startup only when
    `config.auditPath` (or env) is set; unset means no audit file.
  When not configured, recording is skipped silently (audit is
  observability, never a failure mode for the decision itself).
- **actor_hash key source (NB-2)**: `actor_hash = HMAC-SHA256(salt,
  actor_open_id)` where the salt comes from env `AGENT_LARK_AUDIT_SALT`
  (preferred) or a `0600` persisted salt file `.audit-salt` inside the
  audit directory (created with `0600` on first use). Salt rotation:
  a new salt changes hashes (old events keep their old hashes —
  metrics match on event content, not hash stability). Salt file loss:
  the next write re-creates it (new salt); existing events remain
  readable. The raw `open_id` is never persisted: only `actor_hash` and
  the bounded `actor_open_id_display`.

### REQ-RA-006 — Read-only metrics aggregation with deduplication,
exact percentile formula, and store reconciliation (BLOCK-4)

- `computeDecisionMetrics({ events, outboxStatus, now })` is a pure
  function with zero I/O beyond its arguments.
- **Per-`request_id` unique terminal-state deduplication (BLOCK-4)**:
  each `request_id` contributes at most ONCE to `resolved_count`,
  `applied_count`, and `failed_count` — terminal events are collapsed by
  `request_id` (latest `outcome` wins), so replayed or duplicate receipt
  events can never inflate counts. See the set formula below (B-03).
- **`closed_loop_rate` set formula (B-03 lock)** — set-theoretic,
  mathematically guaranteed within `[0, 1]`:

```
eligible_resolved_set = { unique request_id | event.decision_resolved
                                             OR post-resolution terminal
                                             (decision_applied | decision_failed) }
resolved_count     = |eligible_resolved_set|        // includes requests that
                                                    // subsequently applied/failed
applied_count      = |{ r in eligible_resolved_set | latest outcome of r is applied }|
failed_count       = |{ r in eligible_resolved_set | latest outcome of r is failed }|
closed_loop_rate   = resolved_count === 0 ? null
                     : (applied_count + failed_count) / resolved_count
```

  Worked truth-table examples (locked expectations):

  | Event sequence for one `request_id` | resolved | applied | failed | rate |
  |---|---|---|---|---|
  | `resolved` → `applied` | 1 | 1 | 0 | `1/1 = 1.0` |
  | `resolved` → `failed` | 1 | 0 | 1 | `1/1 = 1.0` |
  | `resolved` → duplicate `applied` receipts | 1 | 1 | 0 | `1/1 = 1.0` |
  | `resolved` only (no receipt) | 1 | 0 | 0 | `0/1 = 0.0` |
  | `applied` → `failed` conflict (latest wins) | 1 | 0 | 1 | `1/1 = 1.0` |
  | no events | 0 | 0 | 0 | `null` (zero-denominator guard) |
- Output shape (locked):

```js
{
  counts_by_state: { sent, resolved, applied, failed, expired, cancelled, invalidated, unauthorized_attempts },
  closed_loop_rate: 0..1,
  response_latency_ms: { p50, p95, avg, samples },   // created_at -> resolved_at
  execution_latency_ms: { p50, p95, avg, samples },  // resolved_at -> reported_at
  outbox: { pending, in_flight, delivered, dead_letter, compacted, backlog, corrupt, corrupt_lines_skipped },
  unauthorized_attempts: <count>,
}
```

- **Exact percentile formula (BLOCK-4)**: for sorted samples `S` of
  length `N`, `percentile(S, p) = S[Math.ceil(p * N) - 1]` — the
  nearest-rank formula, applied identically to `p50` (`p = 0.50`) and
  `p95` (`p = 0.95`); `N === 0` → `null`. No "middle of two" ambiguity.
- Response-latency samples require both `created_at` and `resolved_at`;
  execution-latency samples require `resolved_at` and `reported_at`;
  unmatched samples are skipped, never guessed; empty sample sets yield
  `null` percentiles/avg and `0` samples.
- **Store reconciliation (BLOCK-4)**: `HitlRequestStore` is the
  authoritative state source. `reconcileFromStore({ store, auditLog,
  now })` reads the store's current records and backfills any missing
  terminal events (`decision_resolved` / `decision_applied` /
  `decision_failed` / `decision_expired` / `decision_cancelled` /
  `decision_invalidated`) into the audit log, so closed-loop metrics
  remain verifiable even when an audit append crashed after a store
  commit. `--metrics` uses audit events alone; `--metrics
  --reconcile` (or MCP `get_decision_metrics { reconcile: true }`)
  runs `reconcileFromStore` first. Reconciliation is idempotent: an
  event that already exists is never re-appended.

### REQ-RA-007 — CLI read-only outbox/metrics surface (`src/decision-send.mjs`)

- New flags `--outbox-status`, `--outbox-drain`, `--metrics` on
  `parseDecisionSendArgs`, structurally identical to the existing
  `--status` flag: mutually exclusive with each other and with write
  modes (`--request`, `--invalidate`, `--cancel`, `--apply`, `--fail`,
  `--template`, `--schema`, `--list-templates`, `--blocks-schema`),
  violating combinations throwing `UsageError` with the same style of
  message as today's `--status` exclusions.
- `--outbox-status` prints `store.status()` as JSON, exit 0, zero writes
  beyond reading. `--metrics` prints `computeDecisionMetrics` JSON
  (events read from the audit file, outbox from the store), exit 0,
  zero writes; `--metrics --reconcile` also reconciles from the store
  (the only write, to the audit log). `--outbox-drain` is the one new
  flag that writes to the outbox store, draining with the real deliver
  path and printing the outcome summary.
- `--dry-run` never constructs outbox/audit stores (zero credentials,
  zero disk writes).
- Usage text documents all three flags (and `--metrics --reconcile`).

### REQ-RA-008 — `allowed_approvers` protocol field (`src/hitl-protocol.mjs`)

- `REQUEST_FIELDS` gains exactly `'allowed_approvers'`; the normalized
  request carries the field only when supplied.
- Validation: omitted/`undefined` → no error, no field (backward
  compatible); `[]` → `INVALID_REQUEST` at `$.allowed_approvers` —
  "must not be empty; omit the field to allow open-chat approval"
  (fail-closed); non-array → `INVALID_TYPE`; sparse array → density
  error; each item must be a string matching
  `^ou_[A-Za-z0-9_-]{6,64}$`, control-char free; invalid items →
  `INVALID_CONTENT` at `$.allowed_approvers[i]`; count > 32 → length
  error; the normalized value is the trimmed, deduplicated array
  (order of first occurrence preserved).

### REQ-RA-009 — Fail-closed card-level authorization (`src/hitl-callback.mjs`)

- The handler gains the check as step 2.5 — after the global
  `ALLOWED_USER_IDS` allowlist and protocol parse, **before** any store
  mutation, card patch, or webhook dispatch:
  - read the stored request (pure read);
  - if `request.allowed_approvers` is set (non-empty array) and the
    clicking actor's `open_id` is missing or not a member → return
    `{ toast: { type: 'warning', content: '仅指定审批人可操作此决策' } }`
    immediately;
  - **NB-3 wording lock**: the rejection performs **zero HITL-store /
    card-patch / dedupe / webhook writes; exactly one
    `unauthorized_attempt` audit event append** (when an `auditLog` is
    configured — and only that one);
  - the toast never echoes the allowlist contents, ids, or count;
  - the rejection emits exactly one `unauthorized_attempt` audit event
    carrying `actor_hash` and the request id — never the raw actor id.
- Requests without `allowed_approvers` keep the exact current behavior
  for every allowlisted actor.

### REQ-RA-010 — Card rendering indicator (`src/hitl-card.mjs`)

- `renderDecisionCard` renders one extra markdown line
  `🔒 限指定审批人操作` when `request.allowed_approvers?.length` is set.
- The indicator is fixed text; the rendered card contains no `ou_` raw
  id anywhere (locked leak test).

### REQ-RA-011 — Orthogonal `allowed_approvers` attach for template cards
(BLOCK-6 lock)

The 8 frozen built-in template schemas remain **untouched** (all 8
`skills/agent-lark-ui/references/*.json` unchanged). Instead,
`allowed_approvers` attaches **post-compilation**, orthogonally:

- `sendDecisionRequest({ ..., allowedApprovers })` — after
  `renderDecisionCard` / template compile produces the
  `DecisionRequest`, the orthogonal `allowedApprovers` array is
  validated with the REQ-RA-008 rules and attached onto the request
  **before** card rendering and persistence;
- CLI `--allowed-approvers ou_a,ou_b` — parsed, validated, attached the
  same way on the request path;
- MCP `send_decision_card` — an optional `allowed_approvers` array as ONE
  additive top-level property on `SEND_DECISION_CARD_SCHEMA` (the other 8
  existing MCP tool schemas remain unchanged; all 8 frozen built-in
  template schemas in `skills/agent-lark-ui/references/*.json` remain
  byte-identical), attached post-compilation on the template branch and
  validated on the raw branch;
- locked execution order matching the real `sendDecisionRequest`
  flow: **compile template → attach & validate orthogonal
  `allowed_approvers` → render Card 2.0 → send to Feishu (obtain
  `message_id`) → persist in `HitlRequestStore` → enforce fail-closed
  in `hitl-callback` → audit `unauthorized_attempt`**;
- **Supersede semantics (BLOCK-6 lock)**: every new `DecisionRequest`
  revision declares its OWN `allowed_approvers` — a superseding card
  that omits the field does NOT inherit the old card's restrictions
  (it reverts to open-chat approval); a superseding card that sets the
  field may tighten OR widen it. Tests verify both
  restricted→restricted and explicit-change behavior, plus
  restricted→omitted reverting to open-chat.

### REQ-RA-012 — Feed dedup/coalescing guard with deterministic
semantics and atomic reservation (`src/feed-dedup.mjs`, BLOCK-5 lock)

Provide `src/feed-dedup.mjs` exporting `createFeedDedup` and
`FeedDedupError`:

- `createFeedDedup({ filePath = null, now, cooldownMs = 30_000,
  burstWindowMs = 300_000, burstCapPerWindow = 5 })` —
  `burstWindowMs >= cooldownMs` is enforced at construction.
- `decide({ chatId, dedupKey, priority, urgency, subjectId, eventType,
  at })` evaluates in this EXACT order:
  1. **Priority bypass (B-05 lock)**: whenever ANY of
     `priority === 'approval' || priority === 'critical' ||
     urgency === 'critical' || eventType === 'approval'` → `{ action:
     'send', reason: 'priority_bypass', suppressed_count: 0,
     next_allowed_at: null }` — ALWAYS sends,
     never suppressed or coalesced. **Locked**: priority-bypassed sends
     do NOT count against the non-priority burst cap (they are human
     decisions; the cap exists for noise, not for them).
  2. **Canonical key normalization**: `chatId` and `dedupKey` are
     trimmed, Unicode NFC-normalized, rejected when empty / control
     chars / over-length (`FEED_CHAT_ID_MAX = 128`,
     `FEED_DEDUP_KEY_MAX = 512`), case-sensitive (no case folding —
     `ou_A` and `ou_a` are different senders' keys by design); the
     canonical record key is `sha256Hex(JSON.stringify([chatId,
     dedupKey]))`.
  3. **Cooldown**: within `cooldownMs` of the last send for the SAME
     canonical key → `{ action: 'suppress', reason: 'cooldown_active',
     suppressed_count: <count in window>, next_allowed_at: <ISO> }`.
  4. **Burst cap**: past `cooldownMs` but the chat-wide send count
     within `burstWindowMs` >= `burstCapPerWindow` → `{ action:
     'coalesce', reason: 'burst_cap_exceeded', suppressed_count: <n>,
     next_allowed_at: <ISO> }` — the caller coalesces into a digest or
     suppresses with the `FEED_COALESCED` warning (caller's choice,
     both are non-blocking).
  5. Otherwise `{ action: 'send', reason: 'within_burst_budget',
     suppressed_count: 0, next_allowed_at: null }` and the send is
     recorded.
- **Atomic cross-process reservation (BLOCK-5)**: the record of
  `(canonical_key → last_sent_at, window_count)` lives in a versioned
  revision file `f-<hash>-r<6-digit-rev>.json` published with the same
  `wx` temp + `fsync` + `linkSync` CAS protocol as the outbox — two
  concurrent processes cannot both read stale window state and
  double-send; the loser of the CAS re-reads and sees the winner's
  window.
- **Compaction (Round 3 note)**: compaction publishes revision `r(k+1)`
  carrying the **full active-window snapshot** (`type: 'snapshot'`)
  via the same `linkSync` CAS **before** unlinking `r1..rk`; any
  concurrent reservation racing compaction hits EEXIST, re-reads
  `r(k+1)`, and never loses active cooldown/burst state. A
  dual-process compaction race test pins this: two `createFeedDedup`
  instances compacting the same path — exactly one snapshot revision
  survives, the loser re-reads it.
- Every `suppress`/`coalesce` decision causes the caller to emit one
  `feed_suppressed` audit event and to surface a non-blocking
  `warnings[]` entry: `suppress` → `{ code: 'FEED_SUPPRESSED', reason,
  suppressed_count, next_allowed_at }`; `coalesce` → `{ code:
  'FEED_COALESCED', reason, suppressed_count, next_allowed_at }`.
- **`warnings[]` integration (BLOCK-5)**: `src/reply.mjs`
  `deliverReply` and `src/decision-send.mjs` send paths accept an
  optional `feedDedup` injectable; when a decision is
  suppress/coalesce, the caller returns the structured decision with
  the `warnings[]` entry appended to the existing non-blocking warnings
  surface (reply already carries `warnings`; decision-send gains the
  same array on its result envelope). Priority bypass never produces a
  warning.

### REQ-RA-013 — Final CLI / MCP / docs / SKILL / CHANGELOG sync (Slice 2)

- `src/index.mjs` re-exports `createOutboxStore`, `createOutboxWorker`,
  `createAuditLog`, `computeDecisionMetrics`, `reconcileFromStore`,
  `createFeedDedup`, `OutboxStoreError`, `OutboxWorkerError`,
  `AuditLogError`, `FeedDedupError` under distinct names (no duplicate
  bindings).
- `src/mcp-server.mjs` gains exactly one new read-only tool
  `get_decision_metrics` with `additionalProperties: false` input
  schema (`{ store_path?: string, since?: string, reconcile?: boolean }`);
  the 8 other existing MCP tools keep identical names and input schemas
  (deep-equal verified), while `send_decision_card`
  (`SEND_DECISION_CARD_SCHEMA`) adds only one backward-compatible
  optional top-level `allowed_approvers` property with `required`
  unchanged; the tool list becomes 10.
- `README.md`, `docs/protocol.md`, `skills/agent-lark-ui/SKILL.md`
  (within its 35–50 line bound and existing drift-lock token set), and
  `CHANGELOG.md [Unreleased]` document the outbox flags, metrics,
  `allowed_approvers` (including the template-card orthogonal attach and
  supersede semantics), and the feed guard.
- Template compatibility (locked): the 8 frozen built-in template
  schemas are untouched; `allowed_approvers` attaches orthogonally
  post-compilation per REQ-RA-011.

### REQ-RA-014 — Backward compatibility, packaging & Phase 0 discipline

- `createCardActionHandler` without the new injectables behaves
  byte-for-byte as `v0.7.1`; raw `agent_hitl_v1` requests without
  `allowed_approvers` validate and render exactly as today.
- Store/lifecycle/receipt semantics, callback protocol, Card 2.0
  renderer, table renderer, reaction lifecycle, and the 8 built-in
  template schemas are untouched.
- No new runtime dependency; no package version bump inside the feature
  slices (`MCP_SERVER_VERSION` and `package.json` stay `0.7.1` until the
  separate release-prep commit, mirroring `v0.7.1`).
- **Retention & compaction policy (NB-2 / B-03 lock)**: outbox
  terminal entries compact after `OUTBOX_COMPACT_AFTER_MS` (default 24h)
  with the tombstone fence; the audit log rotates at
  `AUDIT_MAX_FILE_BYTES = 50_000_000` (active → `.1`, `.1` → `.2`,
  older generations pruned) and `AuditStore.readEvents()` processes
  `[.2, .1, current]` strictly oldest-to-newest, top-to-bottom (later-
  read terminal outcomes overwrite earlier ones); feed-guard revision
  files compact by publishing a full active-window `type: 'snapshot'`
  revision `r(k+1)` via `linkSync` CAS before unlinking `r1..rk`, so a
  concurrent reservation racing compaction hits EEXIST and re-reads
  `r(k+1)` without ever losing active cooldown/burst state. Nothing grows
  unbounded.
- `specs/` excluded from the npm tarball (`npm pack --dry-run --json`
  shows 0 `specs/` entries); leak scan 0 findings.
- Phase 0 adds exactly the six capsule files under
  `specs/features/reliability-audit-and-governance/` and touches none of
  `src/`, `bin/`, `test/`, `package.json`, `package-lock.json`, or
  `~/.loopx/registry.global.json`.

## 3. Acceptance Criteria (AC 矩阵 / Feature-level AC)

| AC | Criterion | Slice |
|---|---|---|
| AC-01 | Outbox persists via versioned immutable revision files (`o-<hash>-rNNNNNN.json`) published by `wx` temp + `fsync` + `linkSync` CAS; zero lock files; zero `renameSync`; `O_NOFOLLOW` + regular-file + bounded-read hardening on every path | 1 |
| AC-02 | `enqueueUnique` is idempotent on the canonical SHA-256 tuple identity; webhook and card_patch tuples are kind-separated and never collide (`('req:foo',null)` vs `('req','foo')` distinct) | 1 |
| AC-03 | `claimNext` increments `attempts` ON CLAIM, publishes `in_flight` with `lease_id` + bumped `generation`, and dead-letters a `pending` entry already at `max_attempts` before claiming; `recover()` dead-letters an expired-lease entry already at `max_attempts`; a 3-consecutive-crash poison entry (never calling `markFailed`) transitions straight to `dead_letter` with zero 4th delivery | 1 |
| AC-04 | `markDelivered`/`markFailed` are lease-fenced: stale completion is rejected `STALE_LEASE`/`ALREADY_TERMINAL` fail-closed; a slow drainer can never resurrect a delivered/dead-lettered entry | 1 |
| AC-05 | Compaction publishes a `compacted` tombstone revision via `linkSync` FIRST (concurrent completion aborts cleanly), then unlinks only exact enumerated revisions; expired-lease `in_flight` recovers to `pending` with attempts intact | 1 |
| AC-06 | Every persisted outbox string field is scrubbed — configured secrets never reach disk in raw form | 1 |
| AC-07 | Audit log appends one `<= 4KB` JSON line per event with locked top-level fields (`event_ts`, `request_id`, `subject_id`, `execution_id`, `created_at`, `resolved_at`, `reported_at`, `outcome`, `actor_hash`); torn/corrupt lines anywhere are skipped, never crashing; `corrupt_lines_skipped` is surfaced | 1 |
| AC-08 | Audit events never persist raw `open_id` — `actor_hash` is HMAC-SHA256 keyed from `AGENT_LARK_AUDIT_SALT` or a `0600` persisted salt file; all string fields scrubbed at write | 1 |
| AC-09 | `computeDecisionMetrics` dedups terminal states per `request_id` using the locked set formula (`eligible_resolved_set` includes resolved-or-later; latest outcome wins per request), so `closed_loop_rate` is mathematically within `[0, 1]` with `null` on zero denominator; percentiles use the exact nearest-rank formula `S[Math.ceil(p*N)-1]` for both p50 and p95; empty samples → `null` | 1 |
| AC-10 | Callback + bridge integration: webhook failure enqueues `kind:'webhook'` AND keeps rollback-to-`pending` + repaint; card-patch failure enqueues `kind:'card_patch'` with `{ messageId, card, targetState, cardRevision }`; `src/bridge.mjs` wires the real outbox/audit when config keys are set; unconfigured paths create no outbox file and behave as v0.7.1 | 1 |
| AC-11 | Audit persistence is strictly opt-in across ALL entrypoints (`createCardActionHandler`, `sendDecisionRequest`, `updateDecisionExecution`, `updateDecisionLifecycle`, CLI, MCP, bridge) — enabled only by `auditStore` / `auditPath` / `AGENT_LARK_AUDIT_PATH`; omitted means ZERO new audit files on disk (100% v0.7.1 backward compatible, no implicit path derivation) | 1 |
| AC-12 | `reconcileFromStore` backfills missing terminal events from `HitlRequestStore` (the authoritative source) idempotently; `--metrics --reconcile` and MCP `reconcile:true` use it; closed-loop metrics remain verifiable after an audit crash | 1 |
| AC-13 | CLI `--outbox-status` / `--metrics` are read-only JSON with exit 0; `--metrics --reconcile` writes only to the audit log; exclusions throw `UsageError` exactly like `--status`; `--dry-run` constructs no stores | 1 |
| AC-14 | Slice 1 verification: both timezone runs green; leak scan 0; pack 0 `specs/`; doctor exit 0; pre-review 0 violations; registry SHA-256 unchanged; Slice 1 touches no authorization/feed surfaces | 1 |
| AC-15 | `allowed_approvers` validation matches REQ-RA-008 exactly: `[]` fail-closed `INVALID_REQUEST`, strict `ou_` item pattern, count ≤ 32, deduplicated normalization, omitted field fully backward compatible | 2 |
| AC-16 | Unauthorized actor (missing or non-member) gets the localized toast with zero HITL-store / card-patch / dedupe / webhook writes and exactly one `unauthorized_attempt` audit append; the check precedes ALL mutations so resolved cards also fail closed | 2 |
| AC-17 | Card renders the fixed `🔒 限指定审批人操作` indicator and contains no raw `ou_` id anywhere | 2 |
| AC-18 | Feed guard evaluates in the locked order (priority bypass → canonical key → cooldown → burst cap → send); priority bypass fires on ANY of `priority:'approval'`, `priority:'critical'`, `urgency:'critical'`, `eventType:'approval'` — always sends, never counts against the burst cap; `burstWindowMs >= cooldownMs` enforced; canonical keys are NFC + case-sensitive + bounded | 2 |
| AC-19 | Feed guard reservation is atomic across processes (versioned revision CAS); suppression never advances the window; every suppression/coalesce yields `feed_suppressed` + a `FEED_SUPPRESSED`/`FEED_COALESCED` non-blocking `warnings[]` entry surfaced by `src/reply.mjs` and `src/decision-send.mjs` | 2 |
| AC-20 | `allowed_approvers` attaches orthogonally post-compilation on `sendDecisionRequest`, CLI `--allowed-approvers`, and MCP `send_decision_card`; the 8 frozen template schemas stay untouched; supersede semantics verified (restricted→restricted, explicit change, restricted→omitted reverts to open-chat) | 2 |
| AC-21 | MCP gains exactly one read-only `get_decision_metrics` tool (with `reconcile`); the 8 other existing MCP tool schemas remain unchanged; `send_decision_card` gains only one additive backward-compatible top-level `allowed_approvers` property; all 8 frozen built-in template schemas (`skills/agent-lark-ui/references/*.json`) remain byte-identical; the one test deep-equaling the sorted tool list is updated to 10 names — the only intentional expectation-list update | 2 |
| AC-22 | `src/index.mjs` re-exports the new API under distinct names; `README.md`, `docs/protocol.md`, `SKILL.md` (35–50 lines, drift tokens intact), and `CHANGELOG.md [Unreleased]` document the full new surface | 2 |
| AC-23 | Slice 2 verification: both timezone runs green; leak scan 0; pack 0 `specs/`; doctor exit 0; pre-review 0 violations; registry SHA-256 unchanged; `git diff` lists exactly the Slice 2 write scope | 2 |

## 4. Scope & Non-goals

- **In scope**: the four new modules; callback/bridge/CLI/MCP integration
  points; the `allowed_approvers` protocol field, card indicator, and
  orthogonal template-card attach; the feed guard; the final docs/SKILL/
  CHANGELOG sync; the tests named in §5.
- **Out of scope**: changes to existing built-in template schemas, block
  types, or the external declarative loader format; store/lifecycle/
  receipt semantics changes beyond the additive integration points; a
  general message broker or queue daemon; webhook adapter protocol
  changes; global `ALLOWED_USER_IDS` semantics changes; version bumps
  inside the slices; LoopX registry mutation; Gate 1/Gate 2
  self-approval; merge/release in Phase 0.

## 5. Allowed write scope (implementation slices)

> Note on existing test files: `test/mcp-server.test.mjs`,
> `test/decision-send.test.mjs`, `test/hitl-protocol.test.mjs`, and
> `test/reply.test.mjs` interact with this scope. The first grows its
> sorted tool-list assertion from 9 names to 10 names in Slice 2. The
> second, third, and fourth only ever gain appended test cases.

- Slice 1: `src/outbox-store.mjs`, `src/outbox-worker.mjs`,
  `src/audit-metrics.mjs`, `src/hitl-callback.mjs`, `src/bridge.mjs`,
  `src/decision-send.mjs`, `src/reply.mjs`, `src/config.mjs`,
  `src/index.mjs`, `test/outbox-store.test.mjs`,
  `test/outbox-worker.test.mjs`, `test/audit-metrics.test.mjs`,
  `test/outbox-integration.test.mjs`, `test/outbox-concurrency.test.mjs`,
  `test/bridge.test.mjs`, `test/config.test.mjs`,
  `test/reply-card-consistency.test.mjs`, `test/decision-send.test.mjs`.
- Slice 2: `src/hitl-protocol.mjs`, `src/hitl-card.mjs`,
  `src/hitl-callback.mjs`, `src/feed-dedup.mjs`, `src/mcp-server.mjs`,
  `src/decision-send.mjs`, `src/reply.mjs`, `src/config.mjs`,
  `src/index.mjs`, `README.md`, `docs/protocol.md`,
  `skills/agent-lark-ui/SKILL.md`, `CHANGELOG.md`,
  `test/allowed-approvers.test.mjs`, `test/authorization.test.mjs`,
  `test/feed-dedup.test.mjs`, `test/hitl-protocol.test.mjs`,
  `test/hitl-card.test.mjs`, `test/mcp-server.test.mjs`,
  `test/skill-drift.test.mjs`, `test/reply.test.mjs`,

## 6. Verification plan

Each slice, before merge:

1. RED tests written and confirmed failing before implementation,
   including the BLOCK-2 concurrency suite (dual drainer claim race,
   expired-lease takeover, slow stale completion rejection, crash at
   each write point, compaction fence race) and the BLOCK-4 corrupt-line
   and reconciliation tests.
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
- Character hygiene scan of all six capsule files: zero `U+FFA7`,
  zero raw NUL/C0/C1 control bytes other than `\n`/`\t`.
- `shasum -a 256` of this `04-contract.md` recorded in `05-evidence.md`
  and the PR body.
- `git diff --name-only origin/main...HEAD` → exactly the six capsule
  files.

## 7. Dependency order

Gate 1 approval → S1-T1 → S1-T2 → S1-T3 → S1-T4 → S1-T5 (Slice 1 gate) →
S2-T1 → S2-T2 → S2-T3 → S2-T4 → S2-T5 (Slice 2 gate). Slice 2 must not
start before Slice 1 is green.

## 8. Risks & review points

- **Write scope completeness (BLOCK-1)**: `src/bridge.mjs`,
  `src/reply.mjs`, `src/config.mjs` and their tests are now enumerated;
  any further file an implementation slice must touch requires a
  contract revision before the slice starts.
- **CAS protocol soundness (BLOCK-2)**: the outbox must publish only
  immutable revision files via `linkSync`; review must confirm zero
  `renameSync`, lease fencing on every completion, attempts-on-claim,
  and the compaction tombstone fence.
- **Identity ambiguity (BLOCK-3)**: tuple identity is canonical-JSON +
  SHA-256; review must confirm no delimiter-concatenated key remains and
  card patches carry their version key.
- **Metrics well-definedness (BLOCK-4)**: dedup, nearest-rank percentiles,
  corrupt-line skipping, and store reconciliation are locked; review
  must confirm `closed_loop_rate` cannot exceed 1 and metrics cannot
  crash on a corrupt audit file.
- **Feed determinism (BLOCK-5)**: decide order, burst window separation,
  atomic reservation, and canonical keys are locked; review must confirm
  priority bypass never suppresses and never counts against the cap.
- **Template-card authorization (BLOCK-6)**: the orthogonal attach path
  and supersede semantics are locked; review must confirm the 8 frozen
  schemas are untouched and a superseding card cannot silently inherit
  restrictions.
- **Security hardening (NB-2)**: `O_NOFOLLOW`, regular-file validation,
  bounded reads, retention/compaction, and the HMAC salt source are
  specified; review must confirm no unbounded growth and no raw PII.
- **Backward compatibility**: unconfigured injectables must reproduce
  `v0.7.1` exactly; the 830-test baseline is the regression floor.
- **Phase 0 discipline**: exactly six capsule files; nothing else moves.
