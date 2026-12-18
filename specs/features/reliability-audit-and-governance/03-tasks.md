# 03 — Tasks

- **Feature**: `reliability-audit-and-governance`
- **Base**: `a2f70ae65bc5ec3f5db97086c500698b7e225b65` (`v0.7.1`)
- **Method**: TDD — every task writes RED tests first, confirms they fail,
  then implements GREEN, then verifies. Slice 2 must not start before
  Slice 1 tasks `S1-T1`..`S1-T5` are complete and green.

## Slice 1 — Persistent Outbox Compensation Queue + Structured Decision Audit & Metrics

### S1-T1 — `src/outbox-store.mjs` file-backed lock-free queue

- **Depends on**: nothing (new module).
- [ ] **RED — write** `test/outbox-store.test.mjs` covering:
  - `createOutboxStore({ filePath: null })` keeps an in-memory queue;
    `createOutboxStore({ filePath })` creates `<path>.d/` at `0o700`.
  - `enqueueUnique('webhook', 'req_1', null, payload)` then the same call
    again returns the same `outbox_id` (`cb:req_1`) with ONE persisted entry
    — idempotent dedup on `(kind, request_id, execution_id)`.
  - `claimNext(now)` flips a `pending` entry to `in_flight` with
    `lease_expires_at` and returns it; a second `claimNext` before lease
    expiry returns `null`.
  - `markDelivered` / `markFailed` transition states; `markFailed` at
    `max_attempts` lands in `dead_letter` (terminal, visible).
  - `recover()` returns an expired-lease `in_flight` entry to `pending`
    with attempts intact; a corrupt entry file quarantines the entry and
    never drops it silently.
  - **Zero lock files**: after any sequence, `fs.readdirSync(dir)`
    contains no entry matching `/\.lock$/` or `.claim`/`.reclaim`.
  - **Permissions**: entry files are `0o600`, dir `0o700`.
  - **Scrub**: an entry enqueued with a payload containing a configured
    secret persists with the secret replaced by `[REDACTED]` — never raw.
- [ ] **RED — confirm** the tests fail (module does not exist).
- [ ] **GREEN — implement** `src/outbox-store.mjs` per §2.1 of
  `02-design.md`: `wx` temp at `0o600` + `fs.linkSync` CAS, `0o700` dir,
  zero lock files, `recover()` on open, pure-read `status()`/`list()`.
- [ ] **Verify**: `node --test test/outbox-store.test.mjs` green.

### S1-T2 — `src/outbox-worker.mjs` state machine + drain loop

- **Depends on**: S1-T1.
- [ ] **RED — write** `test/outbox-worker.test.mjs` covering:
  - deterministic backoff: `baseBackoffMs=100`, `maxBackoffMs=1000`,
    injected `now` — attempt 1 delay 100, attempt 2 delay 200, attempt 3
    delay 400, attempt 4 delay 800, attempt 5 delay 1000 (capped) — no
    `Math.random` anywhere in the module.
  - `drainOnce()` with a `deliver` stub failing twice then succeeding:
    entry ends `delivered`, attempts = 3, audit-visible outcomes in order.
  - `drainAll()` stops when no claimable entry remains; entries whose
    `next_attempt_at` is in the future are not claimed (injected `now`).
  - `max_attempts` reached → `dead_letter`, and a further `drainAll()`
    claims nothing.
  - crash mid-delivery: an `in_flight` entry with expired lease is claimed
    again after `recover()`.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** `src/outbox-worker.mjs` per §2.2: pure
  orchestration, injectable `deliver`, cancellable `drain({ signal })`.
- [ ] **Verify**: green; no wall-clock dependence (all clocks injected).

### S1-T3 — `src/audit-metrics.mjs` append-only log + `computeDecisionMetrics`

- **Depends on**: nothing (new module).
- [ ] **RED — write** `test/audit-metrics.test.mjs` covering:
  - `record()` appends one JSON object per line; reading back yields events
    in order; a torn final line is ignored, not repaired.
  - every string field scrubbed: an event whose `data.error` contains a
    configured secret persists `[REDACTED]`, never the raw secret.
  - `actor_open_id` is never persisted raw: only `actor_open_id_hash`
    (salted SHA-256 hex) and bounded `actor_open_id_display`.
  - `computeDecisionMetrics` on an empty event list: all counts `0`,
    `closed_loop_rate` `0`, latency objects all `null` (zero-division and
    empty-sample guards).
  - with samples: `closed_loop_rate = (applied + failed) / resolved`; a
    resolved decision with no receipt contributes to response latency but
    not execution latency; p50/p95/avg computed from injected timestamps.
  - outbox counts injected via `outboxStatus`; `unauthorized_attempts`
    counted from events.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** `src/audit-metrics.mjs` per §2.3: append-only
  JSONL, scrub-at-write, pure `computeDecisionMetrics`.
- [ ] **Verify**: green.

### S1-T4 — Callback + CLI integration (outbox & audit wiring)

- **Depends on**: S1-T1, S1-T2, S1-T3.
- [ ] **RED — write** `test/outbox-integration.test.mjs` covering:
  - `createCardActionHandler` WITHOUT `outboxStore`/`auditLog`:
    behavior identical to today — webhook failure rolls back to `pending`,
    repaints the retry card, and NO outbox file is created (backward
    compatibility lock).
  - WITH `outboxStore`: a failing webhook enqueues
    `kind:'webhook'` for the `request_id`; the request still rolls back to
    `pending`; a later `drainAll()` with a succeeding `deliver` marks the
    entry `delivered`.
  - a failing `patchCard` with `outboxStore` configured enqueues
    `kind:'card_patch'` with `{ messageId, card }`.
  - WITH `auditLog`: a resolved decision emits `decision_resolved`; an
    applied receipt emits `decision_applied`; expired/cancelled/
    invalidated emit their events; every event is scrubbed.
  - CLI `--outbox-status` prints the store counts as JSON, exit 0, zero
    writes beyond reading; `--outbox-drain` drains with an injected
    deliver stub; `--metrics` prints `computeDecisionMetrics` JSON.
  - flag exclusions: `--outbox-status` combined with `--request` (or
    `--status`, `--apply`, ...) throws `UsageError` exactly like
    `--status` does today.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** the integration per §3.1/§3.4: optional
  injectables on `createCardActionHandler`, new read-only flags on
  `parseDecisionSendArgs` + the runner, usage text updated.
- [ ] **Verify**: `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` both
  full green (830 baseline + new tests); `npm run check:leaks` 0 findings.

### S1-T5 — Slice 1 verification & review gate

- **Depends on**: S1-T1..S1-T4.
- [ ] RED tests confirmed failing before each implementation (evidence in
  `05-evidence.md`).
- [ ] `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green.
- [ ] `npm run check:leaks` 0 findings.
- [ ] `npm pack --dry-run --json` 0 `specs/` entries.
- [ ] `loopx-flow doctor` exit 0; `loopx-flow pre-review --l0-only --json`
  exit 0, 0 violations.
- [ ] `~/.loopx/registry.global.json` SHA-256 unchanged.
- [ ] Code review approved before merge. Slice 1 must not touch
  `allowed_approvers` / feed guard surfaces (Slice 2 scope).

## Slice 2 — Direction B Governance + Final Sync

### S2-T1 — `allowed_approvers` protocol field + card rendering

- **Depends on**: Slice 1 green.
- [ ] **RED — write** `test/allowed-approvers.test.mjs` covering:
  - omitted field: `validateDecisionRequest` output carries no
    `allowed_approvers` (backward compatible) and existing fixtures stay
    byte-identical.
  - `[]`: `INVALID_REQUEST` at `$.allowed_approvers` (fail-closed).
  - non-array: `INVALID_TYPE`; holes: `SPARSE_ARRAY`-style error;
    invalid item (not `^ou_...$`, too long, control chars): `INVALID_CONTENT`
    at `$.allowed_approvers[i]`; count > 32: length error; duplicates
    deduplicated (trimmed) in the normalized request.
  - `renderDecisionCard` with `allowed_approvers: ['ou_xxx']` renders the
    fixed indicator line `🔒 限指定审批人操作` and contains NO raw `ou_`
    string anywhere in the card JSON.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** `src/hitl-protocol.mjs` (`REQUEST_FIELDS` +
  validation per §3.2) and `src/hitl-card.mjs` (indicator per §3.3).
- [ ] **Verify**: green; the 8 built-in template schemas unchanged
  (diff shows zero template-schema changes).

### S2-T2 — Fail-closed authorization in `createCardActionHandler`

- **Depends on**: S2-T1.
- [ ] **RED — write** authorization tests (extend
  `test/hitl-callback.test.mjs` or new `test/authorization.test.mjs`):
  - actor in `allowed_approvers`: decision resolves normally, full flow.
  - actor NOT in `allowed_approvers`: returns
    `toast('warning', '仅指定审批人可操作此决策')`; store revision count
    unchanged (zero writes); no patch call; no webhook forward; dedupe
    cache untouched.
  - actor missing (`open_id` absent): same rejection.
  - request without `allowed_approvers`: any allowlisted actor proceeds
    (backward compatibility).
  - WITH `auditLog`: the rejection emits exactly one `unauthorized_attempt`
    event carrying `actor_open_id_hash` (never raw) and the request id.
  - rejection on an already-resolved card also fails closed (the check
    precedes terminal-state reads).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** handler step 2.5 per §5.1.
- [ ] **Verify**: green; existing callback tests unchanged and passing.

### S2-T3 — `src/feed-dedup.mjs` guard

- **Depends on**: Slice 1 green (shares the audit log).
- [ ] **RED — write** `test/feed-dedup.test.mjs` covering:
  - first `decide()` for a key returns `send` and records `last_sent_at`.
  - second `decide()` within `cooldownMs` returns `suppress` with
    `reason: 'within_cooldown'` and `next_allowed_at`; the window does not
    advance on suppression.
  - after `cooldownMs` (injected clock) returns `send` again.
  - burst cap: `burstCapPerWindow` exceeded within the window returns
    `suppress` with `reason: 'burst_cap_reached'` and
    `suppressed_count` > 0.
  - **priority bypass**: `priority: 'approval'` (and `urgency:
    'critical'`) ALWAYS returns `send` with `reason: 'priority_bypass'`,
    even inside cooldown and even past the burst cap.
  - file-backed: a second `createFeedDedup` on the same path sees the
    recorded window (survives restart).
  - `coalesce` is returned (never silent) and the caller emits
    `feed_suppressed` + a `warnings[]` entry.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** `src/feed-dedup.mjs` per §2.4.
- [ ] **Verify**: green; no wall-clock dependence.

### S2-T4 — Final CLI / MCP / docs / SKILL / CHANGELOG sync

- **Depends on**: S2-T1, S2-T2, S2-T3; Slice 1 green.
- [ ] `src/index.mjs` re-exports the new public API under distinct names
  (no duplicate bindings).
- [ ] `src/mcp-server.mjs` gains read-only `get_decision_metrics`
  (`additionalProperties: false`); `test/mcp-server.test.mjs` updated
  from the 9-name to the 10-name sorted tool list — the ONLY intentional
  expectation-list update in this feature.
- [ ] `src/decision-send.mjs` usage text documents `--outbox-status`,
  `--outbox-drain`, `--metrics`, and `allowed_approvers`.
- [ ] `README.md`, `docs/protocol.md` document outbox flags, metrics, and
  card-level authorization.
- [ ] `skills/agent-lark-ui/SKILL.md` gains route rows for the new flags
  and the authorization field while staying within 35–50 lines and the
  existing drift-lock token set (`test/skill-drift.test.mjs` green).
- [ ] `CHANGELOG.md [Unreleased]` records Slice 1 and Slice 2.
- [ ] **RED — confirm** the sync tests (drift tokens, tool list, docs
  tokens) fail before the sync, pass after.
- [ ] **Verify**: full suite green in both timezones.

### S2-T5 — Slice 2 verification & review gate

- **Depends on**: S2-T1..S2-T4.
- [ ] `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green.
- [ ] `npm run check:leaks` 0 findings.
- [ ] `npm pack --dry-run --json` 0 `specs/` entries.
- [ ] `loopx-flow doctor` exit 0; `loopx-flow pre-review --l0-only --json`
  exit 0, 0 violations.
- [ ] `~/.loopx/registry.global.json` SHA-256 unchanged.
- [ ] `git diff --name-only origin/main...HEAD` lists exactly the
  Slice 2 write scope (no Slice 1 files re-touched).
- [ ] Code review approved before merge.

## Task → requirement traceability

| Task | Requirement | Acceptance criteria |
|---|---|---|
| S1-T1 | REQ-RA-001, REQ-RA-003 | AC-01, AC-02, AC-06 |
| S1-T2 | REQ-RA-003 | AC-03, AC-07 |
| S1-T3 | REQ-RA-005, REQ-RA-006 | AC-04, AC-05, AC-08 |
| S1-T4 | REQ-RA-004 | AC-09, AC-10, AC-13 |
| S1-T5 | REQ-RA-012 | AC-11, AC-14 |
| S2-T1 | REQ-RA-007 | AC-15, AC-16 |
| S2-T2 | REQ-RA-008 | AC-17, AC-18 |
| S2-T3 | REQ-RA-010 | AC-19, AC-20 |
| S2-T4 | REQ-RA-011 | AC-21, AC-22, AC-23 |
| S2-T5 | REQ-RA-012 | AC-24, AC-25 |
