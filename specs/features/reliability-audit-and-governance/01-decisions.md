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

## ADR-RA-002 — The outbox is a new cohesive module pair using a versioned immutable revision-file CAS protocol, not an extension of HitlRequestStore

**Decision.** New modules `src/outbox-store.mjs` (file-backed queue state) and
`src/outbox-worker.mjs` (state machine + drain loop) live beside
`src/hitl-store.mjs`. They reuse its v2 primitives exactly: entries are
**immutable revision files** `o-<sha256_hex(outbox_id)>-r<6-digit-rev>.json`,
every write is a complete `wx` temp file at `0o600` (with `O_NOFOLLOW`),
`fsync`ed, then published via `fs.linkSync` (EEXIST = CAS conflict, the
writer re-reads and reconciles) — **zero `renameSync` anywhere** — into a
`0o700` directory, zero lock files, crash recovery by revision re-scan on
open, and a compaction tombstone fence.

**Rejected.** (a) A single mutable `o-<hash>.json` file updated with
`renameSync`: `linkSync`'s EEXIST can only fire once, and `renameSync` is
an unconditional overwrite, not a compare — two drainers could both claim,
and a slow drainer could resurrect a delivered entry. (b) Extending
`HitlRequestStore` with an outbox collection: its revision-CAS model is
per-`request_id` immutable records; outbox entries are independently
retryable units with their own lifecycle, and mixing them would corrupt
the store's revision/compaction invariants. (c) An in-memory queue plus a
periodic flush: fails the "zero callbacks silently lost across process
restarts" requirement outright.

**Consequence.** The store keeps its exact semantics; the outbox is a
separate, independently testable persistence domain with its own revision
layout, and every completion is lease-fenced.

## ADR-RA-003 — Outbox identity is a canonical JSON array tuple + SHA-256, and the state machine is `pending` → `in_flight` (lease-fenced) → `delivered` | `dead_letter`, with attempts counted on claim

**Decision.** Every enqueue produces an entry whose `outbox_id` is
`'o-' + sha256Hex(JSON.stringify(tuple))` — never a delimiter-concatenated
string, so `('req:foo', null)` and `('req', 'foo')` hash to different
tuples and never collide. The tuple is kind-separated: webhook uses
`['webhook', request_id, execution_id ?? null]`; card_patch uses
`['card_patch', request_id, message_id, target_state, card_revision]` so
processing/resolved/applied/failed/invalidated patches for the same
request never collapse. Attempts are bounded (`max_attempts`), backoff is
exponential with a cap, `attempts` increments **on claim** (so a poison
entry that crashes mid-delivery every attempt reliably dead-letters), and
every completion (`markDelivered`/`markFailed`) is fenced on
`(outbox_id, lease_id, generation)` — a stale completion is rejected
fail-closed, so a slow drainer can never resurrect a delivered or
dead-lettered entry. **Poison-entry bound (B-02 lock)**: the bound is
enforced at BOTH recovery points — `recover()` on an expired-lease
`in_flight` entry whose `attempts >= max_attempts` publishes terminal
`dead_letter` with `reason: 'max_attempts_exceeded_after_crash'` directly
(rather than re-arming `pending`), and `claimNext()` refuses to claim a
`pending` entry already at `max_attempts`, dead-lettering it first
(`reason: 'max_attempts_exceeded_before_claim'`). An entry that has
exhausted its bound can never be delivered again, no matter how many
times it crashes before completing.

**Rejected.** (a) Fire-and-forget retry on every drain pass: thundering-herd
on a recovering Feishu endpoint. (b) Unbounded retry: a permanently
misconfigured webhook URL would retry forever and grow the file without
bound. (c) Delimiter-concatenated identity: protocol ids allow `:`, so
`req:foo` + null and `req` + `foo` collide. (d) Counting attempts only on
`markFailed`: a process that crashes mid-delivery on every attempt never
reaches `max_attempts` and retries forever. (e) Unfenced completions: a
slow drainer whose lease expired could overwrite a delivered entry back
to `pending`. (f) Recovering an at-bound entry to `pending`: the next
claim would re-deliver a delivery that already exhausted its budget —
the bound must be terminal at recovery, not advisory.

**Consequence.** Delivery is at-least-once with a hard dead-letter bound;
dedup at the consumer (webhook idempotency key `hitl:<request_id>`, already
in `src/hitl-callback.mjs`) absorbs the residual duplicate window.

## ADR-RA-004 — Outbox integration points are optional injectable dependencies; unconfigured behavior is byte-for-byte v0.7.1

**Decision.** `createCardActionHandler` gains optional `outboxStore` and
`auditLog` injectables. When `outboxStore` is not configured, webhook failure
keeps the exact current rollback-to-`pending` + repaint behavior. When
`auditLog` is not configured, no audit event is written and no error is
thrown. `src/decision-send.mjs` gains `--outbox-status` and `--metrics`
(read-only, zero writes, structurally identical to today's `--status`) plus
`--outbox-drain` — the one new flag that WRITES (it drains the outbox with
the real deliver path) — and `--metrics --reconcile` (writes only to the
audit log). `--dry-run` constructs none of them.

**Rejected.** Hard-wiring the outbox into the callback handler: every
existing caller (bridge, CLI, MCP, tests) would change behavior whether it
opts in or not, breaking the shipped 830/830 suite and the frozen
backward-compatibility contract.

**Consequence.** The bridge wires the real outbox; tests that do not inject
it keep passing unchanged; the feature is strictly additive.

## ADR-RA-005 — Audit log is append-only JSONL with locked event fields, secret scrubbing at write time, corrupt-line resilience, and HMAC-hashed identity

**Decision.** `src/audit-metrics.mjs` writes one JSON object per line (single
buffer `<= 4096` bytes, `O_APPEND`, optional `fsync`) to an append-only file.
Every event carries the locked top-level fields (`event_ts`, `request_id`,
`subject_id`, `execution_id`, `created_at`, `resolved_at`, `reported_at`,
`outcome`, `actor_hash`) — metrics never guesses from free-form `data`. Every
string field is scrubbed through the configured secret list (and built-in
Bearer/assignment patterns) before the line is written. `actor_hash` is
HMAC-SHA256 keyed from `AGENT_LARK_AUDIT_SALT` or a `0600` persisted salt
file, plus a bounded redacted display form — never the raw `open_id`. Any
malformed line anywhere in the file (mid-file or trailing) is skipped, never
crashing metrics, and `corrupt_lines_skipped` is surfaced. **Rotation (B-03
lock)**: at `AUDIT_MAX_FILE_BYTES` (50 MB) the single rotating writer moves
the active file to `.1` (and `.1` to `.2` when it exists), and readers span
`[.2, .1, current]` in chronological order. **Strictly opt-in (B-04 lock)**:
audit persistence is enabled ONLY by an explicit `auditStore` / `auditPath` /
`AGENT_LARK_AUDIT_PATH`; omitted means ZERO new audit files on disk and 100%
`v0.7.1` backward compatibility — no implicit `<storePath>.audit.jsonl`
derivation anywhere.

**Rejected.** (a) Storing raw `open_id`s: the audit file would become a PII
store requiring its own retention policy, and `check:leaks` semantics would
need renegotiation. (b) Scrubbing at read time only: a crash between write
and read would persist a raw secret, violating the never-store-raw
invariant. (c) Plain SHA-256 for the actor hash: unsalted hashes of
low-entropy `open_id`s are rainbow-table recoverable; HMAC with a
persisted secret is the minimum bar. (d) Failing the whole metrics read on
one corrupt line: a crashed writer's torn line would blind operability
entirely instead of degrading one record. (e) Implicit audit derivation from
the store path: every existing CLI/MCP/send call would silently start
writing new files, breaking the v0.7.1 no-surprise-disk contract.

**Consequence.** The log is write-once, corrupt-line resilient, and safe to
expose via `--metrics` JSON; `HitlRequestStore` remains the authoritative
source and `reconcileFromStore` can rebuild missing terminal events.

## ADR-RA-006 — `computeDecisionMetrics` is a pure read-side aggregation with per-request dedup, exact nearest-rank percentiles, and store reconciliation

**Decision.** Metrics are computed from the audit log (and, for outbox
backlog, from the outbox store) by a pure function with no I/O of its own
beyond the injectable readers: counts by decision state with **per-
`request_id` unique terminal-state dedup** and the locked set formula
(B-03): `eligible_resolved_set` = unique request ids having `decision_resolved`
OR a post-resolution terminal (`decision_applied`/`decision_failed`);
`resolved_count = |eligible_resolved_set|` (includes requests that
subsequently applied/failed); per request, the latest terminal outcome
wins for `applied_count`/`failed_count`; `closed_loop_rate =
resolved_count === 0 ? null : (applied_count + failed_count) /
resolved_count` — mathematically within `[0, 1]` (worked truth table in
REQ-RA-006). Response latency `created_at → resolved_at` and execution
latency `resolved_at → reported_at` use the exact nearest-rank formula
`S[Math.ceil(p * N) - 1]` for both p50 (`p = 0.50`) and p95
(`p = 0.95`). When a store commit succeeded but the audit append crashed,
`reconcileFromStore({ store, auditLog, now })` backfills the missing
terminal events idempotently so closed-loop metrics stay verifiable.

**Rejected.** Computing metrics from `HitlRequestStore` records alone:
`unauthorized_attempt` and `outbox_*` events live outside the store, and
latency percentiles need the event history, not the current state. (b)
Counting every replayed receipt event: duplicate receipts would inflate
`applied`/`failed` and push `closed_loop_rate` above 1. (c) "Middle of the
two middle samples" for p50: ambiguous for even N; nearest-rank is exact and
matches p95's formula.

**Consequence.** Metrics are deterministic, dedup-safe, crash-recoverable,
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
immediately: **zero HITL-store / card-patch / dedupe / webhook writes; exactly
one `unauthorized_attempt` audit event append** — and the toast is a localized
"仅指定审批人可操作此决策" that never echoes the allowlist contents.

**Rejected.** (a) Enforcing after `beginProcessing` and rolling back: the
store would be mutated (a revision published) for an unauthorized click,
polluting state and audit history. (b) Echoing "you are not in
[ou_a, ou_b]" in the toast: hands the allowlist to an unauthorized actor
for enumeration. (c) Zero writes AND zero audit: operators would be blind
to enumeration attempts against restricted cards.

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

## ADR-RA-010 — Feed dedup is a deterministic file-backed guard with locked decide order, separate cooldown/burst windows, canonical keys, and atomic cross-process reservation

**Decision.** `src/feed-dedup.mjs` decides, per outbound notification, in
this EXACT order: (1) **priority bypass (B-05 lock)** — whenever ANY of
`priority === 'approval'`, `priority === 'critical'`,
`urgency === 'critical'`, or `eventType === 'approval'` always returns
`send` with reason `priority_bypass`, never suppressed or coalesced (even
under cooldown and even past the burst cap), and does NOT count against
the non-priority burst cap (human decisions are not noise); (2)
**canonical key normalization** — `chatId`/`dedupKey` trimmed, Unicode
NFC, rejected when empty/control/over-length, case-sensitive (no folding),
keyed by `sha256Hex(JSON.stringify([chatId, dedupKey]))`; (3) **cooldown** —
within `cooldownMs` of the last send for the same canonical key →
`suppress` / `cooldown_active`; (4) **burst cap** — past cooldown but
chat-wide send count within a SEPARATE `burstWindowMs` (>= cooldownMs,
default 300s, cap 5) >= `burstCapPerWindow` → `coalesce` /
`burst_cap_exceeded` (caller coalesces into a digest or suppresses with
`FEED_COALESCED`); (5) otherwise `send` / `within_burst_budget`. The
window record lives in a versioned revision file published with the same
`wx` temp + `fsync` + `linkSync` CAS protocol as the outbox, so two
concurrent processes cannot both read stale state and double-send.
Suppressed/coalesced events emit `feed_suppressed` audit events and surface
as non-blocking `warnings[]` entries (`FEED_SUPPRESSED` / `FEED_COALESCED`)
on the caller's result — `src/reply.mjs` already carries `warnings`, and
`src/decision-send.mjs` gains the same array on its result envelope.

**Rejected.** (a) In-memory only: a multi-process agent fleet would each
suppress independently and the guard would not hold across restarts. (b)
Suppressing approvals to cut noise: silent loss of a human decision is
worse than a noisy chat. (c) One window for both cooldown and burst cap:
within cooldown the key is already suppressed, so the cap would be
unreachable. (d) Check-then-write reservation: two processes read the same
stale window and both send. (e) Case-folding keys: `ou_A` and `ou_a`
become the same key, letting a variant sender bypass the guard.

**Consequence.** The guard is deterministic, atomic across processes,
cannot lose an approval, and its warnings integrate into both senders'
existing non-blocking surfaces.

## ADR-RA-011 — `allowed_approvers` attaches orthogonally post-compilation for template cards, with explicit supersede semantics; the final sync touches exactly the documented surfaces

**Decision.** The 8 frozen built-in template schemas stay untouched. The
orthogonal `allowed_approvers` attaches **post-compilation**: `sendDecisionRequest`,
CLI `--allowed-approvers ou_a,ou_b`, and MCP `send_decision_card` accept it
as a separate parameter, validate it with the REQ-RA-008 rules, and attach
it onto the compiled `DecisionRequest` — locked execution order matching
the real `sendDecisionRequest` flow: compile template → attach & validate
orthogonal `allowed_approvers` → render Card 2.0 → send to Feishu (obtain
`message_id`) → persist in `HitlRequestStore` → enforce fail-closed in
`hitl-callback` → audit `unauthorized_attempt`. MCP attaches it as ONE
additive top-level property on `SEND_DECISION_CARD_SCHEMA`; the other 8 tool
schemas stay unchanged and the 8 frozen template reference JSONs stay
byte-identical. Supersede semantics are explicit: every new revision declares its OWN
`allowed_approvers`; a superseding card that omits the field does NOT
inherit the old restrictions (it reverts to open-chat approval), and one
that sets it may tighten or widen. Slice 2's final sync updates
`src/index.mjs` (new public exports), `src/decision-send.mjs` (usage text +
new flags + `--allowed-approvers`), `src/mcp-server.mjs` (one new
read-only `get_decision_metrics` tool), `src/reply.mjs` and
`src/bridge.mjs` (feed-guard and outbox wiring), `README.md`,
`docs/protocol.md`, `skills/agent-lark-ui/SKILL.md` (within its 35–50 line
bound and drift-lock tokens), and `CHANGELOG.md [Unreleased]`.
`MCP_SERVER_VERSION` stays `0.7.1` inside the slices.

**Rejected.** (a) Adding `allowed_approvers` to each of the 8 template
schemas: breaks the frozen-schema freeze and forces 8 schema edits for one
protocol-level field. (b) Claiming the field "passes through template
compilation" without an attach path: template compile only accepts
schema-shaped input, so the claim would be unfounded — the orthogonal
attach is the real supply path. (c) Implicit inheritance on supersede: a
superseding card silently inheriting restrictions (or silently losing
them) is an authorization regression either way. (d) Bumping the version
inside the slices (release-prep is a separate commit, as in `v0.7.1`).

**Consequence.** Card-level authorization works on the template-card main
path without touching a frozen schema, supersede behavior is explicit and
tested, and the diff is reviewable surface-by-surface.

## ADR-RA-012 — Phase 0 is a pure six-file spec anchor; implementation slices preserve backward compatibility, packaging, retention policy, and registry discipline

**Decision.** Phase 0 adds exactly the six capsule files under
`specs/features/reliability-audit-and-governance/` and touches none of
`src/`, `bin/`, `test/`, `package.json`, `package-lock.json`,
`MCP_SERVER_VERSION`, `README.md`, `CHANGELOG.md`, `skills/` (beyond the
Slice 2 final sync), or `~/.loopx/registry.global.json`. Implementation
slices keep `npm pack --dry-run --json` at 0 `specs/` entries, leak scan at
0 findings, both timezone test runs green, and the registry SHA-256
unchanged. Retention is bounded: outbox terminal entries compact after
24h behind a tombstone fence, the audit log rotates beyond
`AUDIT_MAX_FILE_BYTES` (50 MB), and feed-guard revisions compact the same
way — nothing grows unbounded (NB-2).

**Rejected.** Touching production code during Phase 0 (specs must be
reviewable before implementation exists), mutating the registry from any
slice (Gate 1 human approval gates registration), and unbounded retention
(a persistent queue/audit/guard trio without compaction grows forever and
turns a reliability feature into a disk-filling one).

**Consequence.** The contract verifier, character hygiene, and hash
evidence in `05-evidence.md` are the Phase 0 acceptance surface.
