# 03 — Tasks

- **Feature**: `reliability-audit-and-governance`
- **Base**: `a2f70ae65bc5ec3f5db97086c500698b7e225b65` (`v0.7.1`)
- **Method**: TDD — every task writes RED tests first, confirms they fail,
  then implements GREEN, then verifies. Slice 2 must not start before
  Slice 1 tasks `S1-T1`..`S1-T5` are complete and green.
- **Revision**: Round 1 (2026-12-18) — traceability corrected (NB-1), new
  concurrency/crash/reconciliation test requirements added per BLOCK-2/4/5.
- **Revision**: Round 2 (2026-12-18) — closes residual blockers B-01..B-06
  + NB-1/NB-2: Slice 1 scope gains `test/outbox-concurrency.test.mjs` +
  `test/config.test.mjs` (B-01); poison bound locked at BOTH recovery
  points with a 3-consecutive-crash test (B-02); `closed_loop_rate` set
  formula + audit rotation reader semantics (B-03); strictly opt-in audit
  policy across ALL entrypoints (B-04); 4-condition priority bypass with
  per-input tests (B-05); additive optional `allowed_approvers` on the MCP
  schema + corrected execution order (B-06).
- **Revision**: Round 3 (2026-12-18) — doc-sync pass closing BLOCK-A/B/C +
  3 notes: evidence counts corrected to 34 unique scopes (18 + 21 − 5);
  `02-design.md` §3.5/§3.6 synced to REQ-RA-011 verbatim (8 MCP tool
  schemas unchanged, one additive optional `allowed_approvers` property,
  order compile → attach/validate → render → Feishu send → persist →
  enforcement); audit reader order locked oldest-to-newest top-to-bottom;
  feed-guard compaction publishes a full `type: 'snapshot'` revision
  before unlinking (dual-process race test).

## Slice 1 — Persistent Outbox Compensation Queue + Structured Decision Audit & Metrics

### S1-T1 — `src/outbox-store.mjs` versioned revision-CAS queue

- **Depends on**: nothing (new module).
- [ ] **RED — write** `test/outbox-store.test.mjs` covering:
  - versioned layout: entries persist as `o-<64hex>-r000001.json` revision
    files; every state transition publishes `r(k+1)`; zero `renameSync`
    in the module (source-level assertion); zero lock files after any
    sequence;
  - construction hardening: `O_NOFOLLOW` on every path open; every read is
    `lstatSync` + `fstatSync().isFile()` + bounded (`OUTBOX_MAX_ENTRY_BYTES
    = 256_000`); oversized/non-regular files quarantine into
    `status().corrupt`, never parse;
  - `enqueueUnique` idempotency on the canonical tuple: webhook
    `['webhook','req:foo',null]` and `['webhook','req','foo']` hash
    differently (no collision); card_patch
    `['card_patch','req_1','om_1','resolved','rev9']` is its own entry — a
    later `['card_patch','req_1','om_1','applied','rev10']` enqueues a
    SECOND entry (never collapsed);
  - `claimNext` increments `attempts` ON CLAIM and publishes `in_flight`
    with `lease_id` + bumped `generation`; a second `claimNext` before
    lease expiry returns `null`;
  - `markDelivered`/`markFailed` lease fencing: completing with a stale
    `lease_id` (or after the entry is terminal) is rejected
    `STALE_LEASE` / `ALREADY_TERMINAL` fail-closed; a delivered entry can
    never be resurrected;
  - poison bound: an entry whose delivery crashes every attempt reaches
    `dead_letter` at `attempts >= max_attempts` (attempts counted on
    claim);
  - `reclaimExpiredLease` returns an expired-lease `in_flight` entry to
    `pending` with attempts intact;
  - compaction publishes a `compacted` tombstone revision FIRST (a
    concurrent completion gets EEXIST and aborts cleanly), then unlinks
    only exact enumerated `r000001..r<k>` filenames;
  - **Scrub**: an entry enqueued with a payload containing a configured
    secret persists with the secret replaced by `[REDACTED]`.
- [ ] **RED — confirm** the tests fail (module does not exist).
- [ ] **GREEN — implement** `src/outbox-store.mjs` per §2.1 of
  `02-design.md`.
- [ ] **Verify**: `node --test test/outbox-store.test.mjs` green.

### S1-T2 — `src/outbox-worker.mjs` state machine + drain loop

- **Depends on**: S1-T1.
- [ ] **RED — write** `test/outbox-worker.test.mjs` covering:
  - deterministic backoff: `baseBackoffMs=100`, `maxBackoffMs=1000`,
    injected `now` — attempt 1 delay 100, attempt 2 delay 200, attempt 3
    delay 400, attempt 4 delay 800, attempt 5 delay 1000 (capped) — no
    `Math.random` in the module;
  - `drainOnce()` with a `deliver` stub failing twice then succeeding:
    entry ends `delivered`, attempts = 3, outcomes in order;
  - `drainAll()` stops when nothing is claimable; future-dated
    `next_attempt_at` entries are not claimed (injected `now`);
  - `max_attempts` reached → `dead_letter`; a further `drainAll()` claims
    nothing;
  - crash mid-delivery: an `in_flight` entry with expired lease is claimed
    again after `recover()`.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** `src/outbox-worker.mjs` per §2.2: pure
  orchestration, injectable `deliver`, cancellable `drain({ signal })`.
- [ ] **Verify**: green; no wall-clock dependence.

### S1-T3 — Concurrency & crash suite (BLOCK-2 locked requirements)

- **Depends on**: S1-T1, S1-T2.
- [ ] **RED — write** `test/outbox-concurrency.test.mjs` covering ALL of:
  - **dual drainer claim race**: two `claimNext` calls for the same entry —
    exactly one wins the CAS, the other re-reads and sees `in_flight`;
  - **expired-lease takeover**: A claims, lease expires, B claims and
    delivers; A's late completion is rejected `STALE_LEASE`;
  - **slow stale completion rejection**: a `delivered` entry cannot be
    resurrected by any later `markFailed`;
  - **crash at each write point** (temp write / linkSync / completion /
    compaction): recovery leaves a consistent, non-lost queue;
  - **compaction fence race**: a concurrent completion during compaction
    gets EEXIST and aborts cleanly — zero lost receipts; the tombstone
    fences lagging writers;
  - **B-02 poison bound — 3 consecutive crashes**: an entry that crashes
    delivery on every attempt is claimed, crashes, is reclaimed, crashes
    again, reclaimed, crashes a third time — `attempts` reaches
    `max_attempts` and the bound fires at BOTH recovery points:
    `recover()` on an expired-lease entry at `attempts >= max_attempts`
    transitions directly to `dead_letter` (reason
    `max_attempts_exceeded_after_crash`, never back to `pending`);
    `claimNext()` on a still-`pending` entry already at `attempts >=
    max_attempts` transitions to `dead_letter` BEFORE claiming (zero
    further delivery attempt is made).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** any store/worker gaps the suite exposes.
- [ ] **Verify**: green.

### S1-T4 — `src/audit-metrics.mjs` append-only log + `computeDecisionMetrics` + `reconcileFromStore`

- **Depends on**: nothing (new module).
- [ ] **RED — write** `test/audit-metrics.test.mjs` covering:
  - `record()` appends one JSON object per line; reading back yields events
    in order; a torn FINAL line is ignored;
  - **mid-file corrupt line**: a corrupt JSON line inserted between two
    valid events is skipped (not just trailing), metrics do not crash, and
    `corrupt_lines_skipped` counts it;
  - locked top-level fields present on every event (`event_ts`,
    `request_id`, `subject_id`, `execution_id`, `created_at`, `resolved_at`,
    `reported_at`, `outcome`, `actor_hash`);
  - every string field scrubbed: an event whose `data.error` contains a
    configured secret persists `[REDACTED]`;
  - `actor_hash` is HMAC-SHA256 (not plain SHA-256), keyed from
    `AGENT_LARK_AUDIT_SALT` or the `0600` salt file; raw `open_id` never
    persisted;
  - `computeDecisionMetrics` on an empty event list: all counts `0`,
    `closed_loop_rate` `0`, latency objects all `null`;
  - **dedup (B-03 set formula)**: replayed receipt events for one
    `request_id` contribute at most once to resolved/applied/failed
    (latest outcome wins); the locked set formula is
    `eligible_resolved_set = { unique request_id | decision_resolved OR
    post-resolution terminal }`,
    `closed_loop_rate = resolved_count === 0 ? null :
    (applied_count + failed_count) / resolved_count` — worked
    truth-table examples: `resolved→applied` = `1.0`,
    `resolved→failed` = `1.0`, duplicate receipts = `1.0`,
    `resolved` only = `0.0`, `applied→failed` conflict (latest wins) =
    `1.0`, no events = `null`; rate stays within `[0, 1]`;
  - **exact percentiles**: p50/p95 use `S[Math.ceil(p*N)-1]` — a sample
    set with an even N pins the exact index, no "middle" ambiguity;
  - outbox counts injected via `outboxStatus`; `unauthorized_attempts`
    counted; unmatched latency samples skipped;
  - `reconcileFromStore({ store, auditLog, now })` backfills a missing
    terminal event from the store idempotently (a second run appends
    nothing).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** `src/audit-metrics.mjs` per §2.3.
- [ ] **Verify**: green.

### S1-T5 — Callback + bridge + CLI integration (outbox & audit wiring)

- **Depends on**: S1-T1, S1-T2, S1-T3, S1-T4.
- [ ] **RED — write** `test/outbox-integration.test.mjs` covering:
  - `createCardActionHandler` WITHOUT `outboxStore`/`auditLog`:
    behavior identical to today — webhook failure rolls back to `pending`,
    repaints the retry card, and NO outbox file is created (backward
    compatibility lock);
  - WITH `outboxStore`: a failing webhook enqueues `kind:'webhook'`; the
    request still rolls back to `pending`; a later `drainAll()` with a
    succeeding `deliver` marks the entry `delivered`;
  - a failing `patchCard` with `outboxStore` configured enqueues
    `kind:'card_patch'` with `{ messageId, card, targetState, cardRevision }`;
  - WITH `auditLog`: a resolved decision emits `decision_resolved`; an
    applied receipt emits `decision_applied`; expired/cancelled/
    invalidated emit their events; every event is scrubbed and carries the
    locked top-level fields;
  - CLI `--outbox-status` prints the store counts as JSON, exit 0, zero
    writes beyond reading; `--outbox-drain` drains with an injected
    deliver stub; `--metrics` prints `computeDecisionMetrics` JSON;
    `--metrics --reconcile` reconciles from the store (the only write);
  - flag exclusions: `--outbox-status` combined with `--request` (or
    `--status`, `--apply`, ...) throws `UsageError` exactly like
    `--status` does today;
  - `src/bridge.mjs` wires the real outbox/audit when `config.outboxPath` /
    `config.auditPath` are set, and constructs nothing when unset
    (backward compatibility).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** the integration per §3.1/§3.2/§3.3: optional
  injectables on `createCardActionHandler`, bridge wiring, new CLI flags,
  usage text.
- [ ] **Verify**: `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` both
  full green (830 baseline + new tests); `npm run check:leaks` 0 findings.

### S1-T6 — Slice 1 verification & review gate

- **Depends on**: S1-T1..S1-T5.
- [ ] RED tests confirmed failing before each implementation (evidence in
  `05-evidence.md`).
- [ ] `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green.
- [ ] `npm run check:leaks` 0 findings.
- [ ] `npm pack --dry-run --json` 0 `specs/` entries.
- [ ] `loopx-flow doctor` exit 0; `loopx-flow pre-review --l0-only --json`
  exit 0, 0 violations.
- [ ] `~/.loopx/registry.global.json` SHA-256 unchanged.
- [ ] Code review approved before merge. Slice 1 must not touch
  authorization/feed surfaces (Slice 2 scope).

## Slice 2 — Direction B Governance + Final Sync

### S2-T1 — `allowed_approvers` protocol field + card rendering

- **Depends on**: Slice 1 green.
- [ ] **RED — write** `test/allowed-approvers.test.mjs` covering:
  - omitted field: `validateDecisionRequest` output carries no
    `allowed_approvers` (backward compatible) and existing fixtures stay
    byte-identical;
  - `[]`: `INVALID_REQUEST` at `$.allowed_approvers` (fail-closed);
  - non-array: `INVALID_TYPE`; holes: density error; invalid item (not
    `^ou_...$`, too long, control chars): `INVALID_CONTENT` at
    `$.allowed_approvers[i]`; count > 32: length error; duplicates
    deduplicated (trimmed) in the normalized request;
  - `renderDecisionCard` with `allowed_approvers: ['ou_xxx']` renders the
    fixed indicator line `🔒 限指定审批人操作` and contains NO raw `ou_`
    string anywhere in the card JSON.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** `src/hitl-protocol.mjs` (`REQUEST_FIELDS` +
  validation per §3.2 of the contract) and `src/hitl-card.mjs`
  (indicator). The 8 built-in template schemas stay untouched (diff
  shows zero template-schema changes).
- [ ] **Verify**: green.

### S2-T2 — Fail-closed authorization in `createCardActionHandler`

- **Depends on**: S2-T1.
- [ ] **RED — write** authorization tests (`test/authorization.test.mjs`):
  - actor in `allowed_approvers`: decision resolves normally, full flow;
  - actor NOT in `allowed_approvers`: returns
    `toast('warning', '仅指定审批人可操作此决策')`; store revision count
    unchanged (zero writes); no patch call; no webhook forward; dedupe
    cache untouched; exactly one `unauthorized_attempt` audit append;
  - actor missing (`open_id` absent): same rejection;
  - request without `allowed_approvers`: any allowlisted actor proceeds
    (backward compatibility);
  - WITH `auditLog`: the rejection emits exactly one `unauthorized_attempt`
    event carrying `actor_hash` (never raw) and the request id;
  - rejection on an already-resolved card also fails closed (the check
    precedes terminal-state reads).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** handler step 2.5 per §5.1 of `02-design.md`.
- [ ] **Verify**: green; existing callback tests unchanged and passing.

### S2-T3 — `src/feed-dedup.mjs` guard (BLOCK-5 semantics)

- **Depends on**: Slice 1 green (shares the audit log).
- [ ] **RED — write** `test/feed-dedup.test.mjs` covering ALL of:
  - decide order: priority bypass fires FIRST — the locked 4-condition
    predicate
    `priority === 'approval' || priority === 'critical' ||
    urgency === 'critical' || eventType === 'approval'` always returns
    `{ action:'send', reason:'priority_bypass' }` even inside cooldown and
    past the burst cap, and does NOT count against the non-priority burst
    cap (B-05 lock; tests cover EACH of the 4 inputs independently, not
    just one);
  - canonical key normalization: trim + NFC + case-sensitive — `ou_A` and
    `ou_a` are different keys; empty/control/over-length rejected;
  - first `decide()` for a key returns `send` (`within_burst_budget`) and
    records `last_sent_at`;
  - second `decide()` within `cooldownMs` returns `suppress` /
    `cooldown_active` with `next_allowed_at`; the window does not advance
    on suppression;
  - after `cooldownMs` (injected clock) returns `send` again;
  - burst cap: chat-wide sends within the SEPARATE `burstWindowMs` >=
    `burstCapPerWindow` → `coalesce` / `burst_cap_exceeded` with
    `suppressed_count` > 0; `burstWindowMs < cooldownMs` throws at
    construction;
  - file-backed: a second `createFeedDedup` on the same path sees the
    recorded window (survives restart); concurrent instances cannot
    double-send (CAS reservation);
  - **dual-process compaction race (Round 3 note)**: two
    `createFeedDedup` instances compacting the same path — compaction
    publishes `r(k+1)` carrying the full active-window snapshot
    (`type: 'snapshot'`) via `linkSync` CAS before unlinking `r1..rk`;
    exactly one snapshot revision survives, the loser hits EEXIST and
    re-reads it — zero lost cooldown/burst state;
  - `coalesce` is returned (never silent) and the caller emits
    `feed_suppressed` + a `FEED_COALESCED` warning; `suppress` yields
    `FEED_SUPPRESSED`.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** `src/feed-dedup.mjs` per §2.4.
- [ ] **Verify**: green; no wall-clock dependence.

### S2-T4 — `warnings[]` integration in `src/reply.mjs` + `src/decision-send.mjs`

- **Depends on**: S2-T3.
- [ ] **RED — write** tests (extend `test/reply-card-consistency.test.mjs`
  / `test/reply.test.mjs` and `test/decision-send.test.mjs`): a
  suppress/coalesce decision surfaces `{ code: 'FEED_SUPPRESSED' |
  'FEED_COALESCED', reason, suppressed_count, next_allowed_at }` in the
  caller's `warnings[]`; priority bypass produces no warning.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** the optional `feedDedup` injectable on both
  senders and the warnings integration per §3.4.
- [ ] **Verify**: green.

### S2-T5 — Orthogonal `allowed_approvers` attach for template cards (BLOCK-6)

- **Depends on**: S2-T1, S2-T2.
- [ ] **RED — write** tests: `sendDecisionRequest({ ...,
  allowedApprovers: ['ou_a'] })` attaches and validates the field
  post-compilation onto a compiled template request; CLI
  `--allowed-approvers ou_a,ou_b` does the same; MCP
  `send_decision_card` accepts the ADDITIVE OPTIONAL top-level
  `allowed_approvers` on the template branch — the frozen 8 template
  schemas stay untouched (reference JSON deep-equal unchanged; the
  schema gains exactly one additive optional property, nothing else
  changes);
- [ ] supersede semantics: a superseding card that omits the field reverts
  to open-chat approval (no silent inheritance); a superseding card that
  sets the field may tighten or widen; both restricted→restricted and
  explicit-change behavior verified.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** the orthogonal attach per §3.6 (contract
  REQ-RA-011).
- [ ] **Verify**: green.

### S2-T6 — Final CLI / MCP / docs / SKILL / CHANGELOG sync

- **Depends on**: S2-T1..S2-T5; Slice 1 green.
- [ ] `src/index.mjs` re-exports the new public API under distinct names
  (no duplicate bindings).
- [ ] `src/mcp-server.mjs` gains read-only `get_decision_metrics`
  (`additionalProperties: false`, `{ store_path?, since?, reconcile? }`);
  `test/mcp-server.test.mjs` updated from the 9-name to the 10-name sorted
  tool list — the ONLY intentional expectation-list update in this
  feature.
- [ ] `src/decision-send.mjs` usage text documents `--outbox-status`,
  `--outbox-drain`, `--metrics`, `--metrics --reconcile`,
  `--allowed-approvers`.
- [ ] `README.md`, `docs/protocol.md` document outbox flags, metrics,
  `allowed_approvers` (including the orthogonal attach and supersede
  semantics), and the feed guard.
- [ ] `skills/agent-lark-ui/SKILL.md` gains route rows while staying within
  35–50 lines and the existing drift-lock token set
  (`test/skill-drift.test.mjs` green).
- [ ] `CHANGELOG.md [Unreleased]` records Slice 1 and Slice 2.
- [ ] **RED — confirm** the sync tests (drift tokens, tool list, docs
  tokens) fail before the sync, pass after.
- [ ] **Verify**: full suite green in both timezones.

### S2-T7 — Slice 2 verification & review gate

- **Depends on**: S2-T1..S2-T6.
- [ ] `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green.
- [ ] `npm run check:leaks` 0 findings.
- [ ] `npm pack --dry-run --json` 0 `specs/` entries.
- [ ] `loopx-flow doctor` exit 0; `loopx-flow pre-review --l0-only --json`
  exit 0, 0 violations.
- [ ] `~/.loopx/registry.global.json` SHA-256 unchanged.
- [ ] `git diff --name-only origin/main...HEAD` lists exactly the
  Slice 2 write scope (no Slice 1 files re-touched).
- [ ] Code review approved before merge.

## Task → requirement traceability (corrected, NB-1)

| Task | Requirement | Acceptance criteria |
|---|---|---|
| S1-T1 | REQ-RA-001, REQ-RA-003 | AC-01, AC-02, AC-03 |
| S1-T2 | REQ-RA-002 | AC-03, AC-04 |
| S1-T3 | REQ-RA-001 | AC-04, AC-05 |
| S1-T4 | REQ-RA-005, REQ-RA-006 | AC-07, AC-08, AC-09, AC-12 |
| S1-T5 | REQ-RA-004, REQ-RA-006, REQ-RA-007 | AC-06, AC-10, AC-11, AC-13 |
| S1-T6 | REQ-RA-014 | AC-14 |
| S2-T1 | REQ-RA-008, REQ-RA-010 | AC-15, AC-17 |
| S2-T2 | REQ-RA-009 | AC-16 |
| S2-T3 | REQ-RA-012 | AC-18, AC-19 |
| S2-T4 | REQ-RA-012 | AC-19 |
| S2-T5 | REQ-RA-011 | AC-20 |
| S2-T6 | REQ-RA-013 | AC-21, AC-22 |
| S2-T7 | REQ-RA-014 | AC-23 |
