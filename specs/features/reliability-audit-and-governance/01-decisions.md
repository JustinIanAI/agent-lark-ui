# 01 — Architecture Decisions (ADR-RA-001..ADR-RA-012)

- **Feature**: `reliability-audit-and-governance`
- **Status**: DRAFT (pending human Gate 1 approval; NOT self-approved)
- **Base**: `a2f70ae65bc5ec3f5db97086c500698b7e225b65` (`v0.7.1`)

Every decision below is locked with a deterministic choice and the reason it
was chosen over the rejected alternative. No unresolved alternatives remain.

## ADR-RA-001 — Split v0.8.0 into two cohesive vertical slices: reliability first, governance second

**Decision.** Slice 1 delivers the persistent outbox compensation queue +
structured decision audit log & metrics. Slice 2 delivers card-level
`allowed_approvers` authorization + multi-agent feed noise reduction, and
performs the final CLI/MCP/docs/SKILL/CHANGELOG sync for both slices.

**Rejected.** A single slice mixing queue, audit, authorization, and feed
guard: review would be unanchored (four unrelated subsystems in one diff),
the audit log needed by Slice 2's `unauthorized_attempt` event would not
exist yet, and a governance defect found late would block already-shipped
reliability work.

**Consequence.** Slice 2 depends on Slice 1's `auditLog` (it emits
`unauthorized_attempt` and `feed_suppressed` events through the same
append-only log). Slice 2 must not start before Slice 1 is green.

## ADR-RA-002 — The outbox is a new cohesive module pair reusing the v0.6.1 lock-free storage pattern, not an extension of HitlRequestStore

**Decision.** New modules `src/outbox-store.mjs` (file-backed queue state) and
`src/outbox-worker.mjs` (state machine + drain loop) live beside
`src/hitl-store.mjs`. They reuse its proven primitives exactly: `wx` temp
file at `0o600`, `fs.linkSync`/`fs.renameSync` CAS publish into a `0o700`
directory, zero lock files, crash recovery by state re-scan on open.

**Rejected.** (a) Extending `HitlRequestStore` with an outbox collection:
its revision-CAS model is per-`request_id` immutable records; outbox entries
are independently retryable units with their own lifecycle, and mixing them
would corrupt the store's revision/compaction invariants. (b) An in-memory
queue plus a periodic flush: fails the "zero callbacks silently lost across
process restarts" requirement outright.

**Consequence.** The store keeps its exact semantics; the outbox is a
separate, independently testable persistence domain with its own file
layout.

## ADR-RA-003 — Outbox state machine is `pending` → `in_flight` (crash-recovery lease) → `delivered` | `dead_letter`, with bounded exponential backoff and an idempotent dedup key

**Decision.** Every enqueue produces an entry with a deterministic
`outbox_id` derived from `(kind, request_id, execution_id)` — the same
logical delivery attempted twice (a retry click after rollback, a
re-delivery after a crash mid-`in_flight`) resolves to the same entry and
never enqueues a duplicate. Attempts are bounded (`max_attempts`), backoff
is exponential with a cap, and an entry whose lease expired while
`in_flight` is recovered on open by returning it to `pending` with attempt
count intact.

**Rejected.** (a) Fire-and-forget retry on every drain pass: thundering-herd
on a recovering Feishu endpoint. (b) Unbounded retry: a permanently
misconfigured webhook URL would retry forever and grow the file without
bound. (c) UUID-only entry ids: the same logical delivery retried after a
crash would enqueue a second entry, double-delivering the webhook.

**Consequence.** Delivery is at-least-once with a hard dead-letter bound;
dedup at the consumer (webhook idempotency key `hitl:<request_id>`, already
in `src/hitl-callback.mjs`) absorbs the residual duplicate window.

## ADR-RA-004 — Outbox integration points are optional injectable dependencies; unconfigured behavior is byte-for-byte v0.7.1

**Decision.** `createCardActionHandler` gains optional `outboxStore` and
`auditLog` injectables. When `outboxStore` is not configured, webhook failure
keeps the exact current rollback-to-`pending` + repaint behavior. When
`auditLog` is not configured, no audit event is written and no error is
thrown. `src/decision-send.mjs` gains `--outbox-status` / `--outbox-drain`
/ `--metrics` flags that are no-ops structurally identical to today's
`--status` (pure read, zero writes when there is nothing to drain).

**Rejected.** Hard-wiring the outbox into the callback handler: every
existing caller (bridge, CLI, MCP, tests) would change behavior whether it
opts in or not, breaking the shipped 830/830 suite and the frozen
backward-compatibility contract.

**Consequence.** The bridge wires the real outbox; tests that do not inject
it keep passing unchanged; the feature is strictly additive.

## ADR-RA-005 — Audit log is append-only JSONL with secret scrubbing at write time, and identity fields are hashed, not raw

**Decision.** `src/audit-metrics.mjs` writes one JSON object per line to an
append-only file. Every string field — error messages, headers, payload
snippets — is scrubbed through the configured secret list (and built-in
Bearer/assignment patterns) before the line is written. `actor_open_id` is
stored as a salted SHA-256 hex digest (`actor_open_id_hash`) plus a bounded
redacted display form, never the raw `open_id`, so the log is safe to keep
long-term and safe to ship in diagnostics.

**Rejected.** (a) Storing raw `open_id`s: the audit file would become a
PII store requiring its own retention policy, and `check:leaks` semantics
would need renegotiation. (b) Scrubbing at read time only: a crash between
write and read would persist a raw secret, violating the never-store-raw
invariant.

**Consequence.** The log is write-once, read-scrubbed-as-written, and safe
to expose via `--metrics` JSON.

## ADR-RA-006 — `computeDecisionMetrics` is a pure read-side aggregation with a locked formula set and zero-division guards

**Decision.** Metrics are computed from the audit log (and, for outbox
backlog, from the outbox store) by a pure function with no I/O of its own
beyond the injectable readers: counts by decision state, `closed_loop_rate =
(applied + failed) / resolved` guarded to `0` when `resolved === 0`,
response latency `created_at → resolved_at` as p50/p95/avg ms, execution
latency `resolved_at → reported_at`, outbox backlog/dead-letter counts, and
unauthorized-attempt count.

**Rejected.** Computing metrics from `HitlRequestStore` records alone:
`unauthorized_attempt` and `outbox_*` events live outside the store, and
latency percentiles need the event history, not the current state.

**Consequence.** Metrics are deterministic, testable with injected events,
and never mutate anything.

## ADR-RA-007 — `allowed_approvers` is an optional `string[]` on DecisionRequest, validated strictly, with `[]` rejected fail-closed

**Decision.** A new optional `allowed_approvers` field on
`DecisionRequest`: a dense array of Feishu `open_id`s matching
`^ou_[A-Za-z0-9_-]{6,64}$` (bounded count, deduplicated, control-char
free). Omitted/`undefined` means today's open-chat approval (backward
compatible). An explicit empty array `[]` is rejected as `INVALID_REQUEST`
— fail-closed, because an empty allowlist must never silently mean
"everyone".

**Rejected.** (a) Treating `[]` as "no restriction": silently widens
authorization on a field that exists to narrow it. (b) Unbounded array:
a caller could paste a whole chat member list as a DoS-shaped request.

**Consequence.** `REQUEST_FIELDS` in `src/hitl-protocol.mjs` gains exactly
one field; every existing request without it validates exactly as today.

## ADR-RA-008 — Card-level authorization is enforced in `createCardActionHandler` BEFORE any state mutation, card patch, or webhook dispatch, with a non-echoing toast

**Decision.** After the existing global allowlist step and protocol parse,
the handler reads the stored request's `allowed_approvers`. If set and the
clicking actor's `open_id` is missing or not in the set, it returns
immediately: no `beginProcessing`, no `commitResolved`, no `safePatch`, no
`forwardToWebhook`, no dedupe registration — and the toast is a localized
"仅指定审批人可操作此决策" that never echoes the allowlist contents.

**Rejected.** (a) Enforcing after `beginProcessing` and rolling back: the
store would be mutated (a revision published) for an unauthorized click,
polluting state and audit history. (b) Echoing "you are not in
[ou_a, ou_b]" in the toast: hands the allowlist to an unauthorized actor
for enumeration.

**Consequence.** The check is step 2.5 of the handler, before the
terminal-state reads, so an unauthorized click on a resolved card also
fails closed rather than leaking the resolution.

## ADR-RA-009 — Card rendering shows a concise localized indicator, never raw `open_id`s

**Decision.** `src/hitl-card.mjs` renders an optional one-line indicator
(e.g. `🔒 限指定审批人操作`) when `request.allowed_approvers` is set. The
indicator text is fixed and carries no ids, counts, or names.

**Rejected.** Rendering the count or the ids: the card is a public Feishu
artifact visible to the whole chat; ids there are an enumeration surface.

**Consequence.** The card communicates *that* authorization is restricted
without disclosing *who* is authorized.

## ADR-RA-010 — Feed dedup is a deterministic file-backed guard keyed by `(chat_id, dedup_key)` with configurable cooldown, burst cap, and mandatory priority bypass

**Decision.** `src/feed-dedup.mjs` decides, per outbound notification, one
of `send` / `suppress` / `coalesce` from a file-backed record of
`(chat_id, dedup_key) → last_sent_at` with a `cooldown_ms` window and a
burst cap per window. Any event whose `priority` is `approval` (or
`critical` urgency per the locked bypass set) ALWAYS returns `send` —
human-actionable decisions are never silently suppressed. Suppressed events
emit `feed_suppressed` audit events and surface as non-blocking
`warnings[]` entries on the caller's result.

**Rejected.** (a) In-memory only: a multi-process agent fleet would each
suppress independently and the guard would not hold across restarts. (b)
Suppressing approvals to cut noise: silent loss of a human decision is
worse than a noisy chat.

**Consequence.** The guard is testable with an injectable clock and store,
deterministic, and cannot lose an approval.

## ADR-RA-011 — The final sync touches exactly the documented surfaces and keeps the frozen template schemas untouched

**Decision.** Slice 2's final sync updates `src/index.mjs` (new public
exports), `src/decision-send.mjs` (usage text + new read-only flags),
`src/mcp-server.mjs` (one new read-only `get_decision_metrics` tool),
`README.md`, `docs/protocol.md`, `skills/agent-lark-ui/SKILL.md` (staying
within its 35–50 line bound and drift-lock tokens), and
`CHANGELOG.md [Unreleased]`. The 8 built-in template schemas, block types,
and external loader format are untouched; `MCP_SERVER_VERSION` stays
`0.7.1` inside the slices.

**Rejected.** Bumping the version inside the slices (release-prep is a
separate commit, as in `v0.7.1`), and editing template schemas to carry
`allowed_approvers` (the field is protocol-level, not template-level —
templates pass it through untouched, which is the documented contract).

**Consequence.** The diff is reviewable surface-by-surface; nothing frozen
moves.

## ADR-RA-012 — Phase 0 is a pure six-file spec anchor; implementation slices preserve backward compatibility, packaging, and registry discipline

**Decision.** Phase 0 adds exactly the six capsule files under
`specs/features/reliability-audit-and-governance/` and touches none of
`src/`, `bin/`, `test/`, `package.json`, `package-lock.json`,
`MCP_SERVER_VERSION`, `README.md`, `CHANGELOG.md`, `skills/` (beyond the
Slice 2 final sync), or `~/.loopx/registry.global.json`. Implementation
slices keep `npm pack --dry-run --json` at 0 `specs/` entries, leak scan at
0 findings, both timezone test runs green, and the registry SHA-256
unchanged.

**Rejected.** Touching production code during Phase 0 (specs must be
reviewable before implementation exists), and mutating the registry from
any slice (Gate 1 human approval gates registration).

**Consequence.** The contract verifier, character hygiene, and hash
evidence in `05-evidence.md` are the Phase 0 acceptance surface.
