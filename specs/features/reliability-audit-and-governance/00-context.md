# 00 — Context & Problem Framing

- **Feature**: `reliability-audit-and-governance`
- **Repository**: `JustinIanAI/agent-lark-ui`
- **Base commit**: `a2f70ae65bc5ec3f5db97086c500698b7e225b65` (`origin/main`, `v0.7.1`)
- **Spec branch**: `feat/v080-reliability-audit-governance-spec`
- **Phase**: Phase 0 — Spec Anchor (DRAFT; Gate 1 human approval pending)
- **Date**: 2026-12-18
- **Direction**: Direction B — reliability hardening (`v0.8.0`): a persistent
  lock-free outbox compensation queue + structured decision audit log &
  metrics (Slice 1), and card-level `allowed_approvers` authorization +
  multi-agent feed noise reduction with final CLI/MCP/docs/SKILL sync
  (Slice 2), on top of the shipped `v0.7.1` HITL protocol, lock-free
  `HitlRequestStore`, fast-ACK callback handler, and Card 2.0 renderer.

> **Phase 0 boundary.** This capsule is specification only. It ships zero
> production code changes, does not bump the package version (`MCP_SERVER_VERSION`
> stays `0.7.1`), does not register or mutate LoopX goals, does not touch the
> live registry file, and does not self-approve Gate 1 or Gate 2. Exactly six
> files under `specs/features/reliability-audit-and-governance/` are added.

## 1. Why this feature exists

`agent-lark-ui` `v0.7.1` already ships a hardened HITL decision loop:

- the `agent_hitl_v1` protocol (`src/hitl-protocol.mjs`) with strict field
  validation, `subject_id`/`subject_revision` binding, `allow_input` Path 1
  defaults, and 9 MCP tools;
- a lock-free, crash-safe `HitlRequestStore` (`src/hitl-store.mjs`) publishing
  immutable per-request revisions via `wx` temp file + `fs.linkSync` CAS with
  `0o700`/`0o600` permissions, a `processing` lease with crash recovery, and a
  compaction tombstone fence — zero lock files;
- a fast-ACK `card.action.trigger` handler (`src/hitl-callback.mjs`) that
  allowlists the operator, atomically reserves `processing`, then delivers the
  webhook in the background;
- Card 2.0 rendering (`src/hitl-card.mjs`), a shared domain-separated
  sanitizer (`src/templates/sanitize.mjs`) with configured-first secret
  scrubbing, and eight built-in scene templates.

What is missing is **operational reliability and governance** — the parts of
the system that must not silently lose work or silently admit the wrong
actor:

1. **Outbound delivery is best-effort and lossy today.** A failed webhook
   delivery rolls the request back to `pending` and the user is asked to click
   again; a failed card patch (`im.message.patch`) is logged and dropped.
   When the process exits between a webhook attempt and its retry, or when
   Feishu returns a transient `99991400`/`rate limited`/5xx storm, those
   deliveries are simply gone. There is no durable retry journal anywhere in
   the tree today (verified: zero `outbox`/`Outbox` references in `src/`,
   `bin/`, or `test/`).
2. **There is no decision audit trail.** Decisions are stored as state
   records, but there is no append-only event log capturing *who* resolved
   *what*, *when*, *with what latency*, or *how many unauthorized click
   attempts* a card saw. Operators cannot answer "did this decision actually
   reach the agent?", "what is our closed-loop rate?", or "who clicked
   outside the allowlist?" without reading raw store files by hand.
3. **Authorization is process-level, not card-level.** `ALLOWED_USER_IDS`
   (`src/config.mjs`, enforced in `src/hitl-callback.mjs` step 1) is a single
   global list shared by every card in the deployment. A decision that must be
   approvable by exactly two named humans — a release gating decision, a
   risk authorization — cannot express that: any allowlisted user in the
   deployment can click any card. Worse, the main send path is template-driven
   (`send_decision_card` compiles a frozen-template input), so a per-card
   allowlist has no orthogonal supply path today.
4. **Multi-agent feeds are noisy.** When several agents share one Feishu chat
   and each emits notifications/replies, the same subject gets repeated
   cards, duplicate replies, and burst storms. Today `src/dedupe.mjs` only
   suppresses *inbound* Feishu event redelivery; there is no outbound
   dedup/coalescing guard (verified: zero `coalesce`/`burst`/`feed` logic in
   `src/*.mjs`).

### 1.1 The four gaps (grounded in the current tree)

1. **Silent delivery loss** — `deliverInBackground` in
   `src/hitl-callback.mjs` catches webhook failure, rolls back to `pending`,
   and repaints a "please retry" card; nothing survives a process restart.
   `safePatch` swallows card-patch errors entirely.
2. **No audit/metrics surface** — no `audit`/`metrics` module exists; the
   only "metrics" string in `src/` is an example filename inside
   `src/table-send.mjs`.
3. **Global-only authorization** — `allowlistFor(config)` in
   `src/hitl-callback.mjs` reads `config.allowedSenderOpenIds` /
   `config.allowedOpenIds`; there is no per-request approver set, and
   `REQUEST_FIELDS` in `src/hitl-protocol.mjs` has no `allowed_approvers`
   field.
4. **No outbound feed guard** — `src/dedupe.mjs` is an inbound TTL+LRU cache
   keyed by Feishu event id; outbound replies/cards go straight through
   `src/reply.mjs` / `src/decision-send.mjs` with no coalescing.

## 2. What v0.8.0 delivers

Two independently reviewable vertical slices, each TDD, each gated by this
contract:

1. **Slice 1 — Persistent Outbox Compensation Queue + Structured Decision
   Audit & Metrics.** A lock-free file-backed outbox (`pending` → `in_flight`
   with crash-recovery lease → `delivered` | `dead_letter`) that enqueues
   failed webhook deliveries and failed card patches when inline retries
   exhaust, so zero callbacks or card patches are silently lost across
   process restarts; plus an append-only JSONL audit log and read-only
   `computeDecisionMetrics` aggregation (closed-loop rate, p50/p95/avg
   latencies, backlog/dead-letter counts, unauthorized-attempt counts) with
   mandatory secret scrubbing on every persisted event.
2. **Slice 1 — Persistent Outbox Compensation Queue + Structured Decision
   Audit & Metrics.** A lock-free file-backed outbox using a versioned
   immutable revision-file CAS protocol (`pending` → `in_flight` with
   lease fencing → `delivered` | `dead_letter`) that enqueues failed webhook
   deliveries and failed card patches when inline retries exhaust, so zero
   callbacks or card patches are silently lost across process restarts; plus
   an append-only JSONL audit log and read-only `computeDecisionMetrics`
   aggregation (closed-loop rate, p50/p95/avg latencies, backlog/dead-letter
   counts, unauthorized-attempt counts) with store reconciliation, mandatory
   secret scrubbing, and corrupt-line resilience on every persisted event.
3. **Slice 2 — Direction B Governance.** Card-level `allowed_approvers`
   authorization (`string[]` of Feishu `open_id`s) enforced fail-closed in
   `src/hitl-callback.mjs` **before** any state mutation, card patch, or
   webhook dispatch, with a localized toast that never echoes the allowlist;
   an orthogonal post-compilation attach path so the field works on the
   frozen-template main send path; plus a deterministic file-backed feed
   dedup/coalescing guard (`src/feed-dedup.mjs`) with mandatory priority
   bypass and atomic cross-process reservation; plus the final CLI / MCP /
   `README.md` / `docs/protocol.md` / `skills/agent-lark-ui/SKILL.md` /
   `CHANGELOG.md [Unreleased]` sync.

## 3. Constraints carried from v0.6.1 / v0.7.1 (locked, non-negotiable)

- **Lock-free atomic storage.** Outbox persistence MUST reuse the exact
  `v0.6.1` pattern proven in `src/hitl-store.mjs`: complete `wx` temp file
  (`0o600`) + `fs.linkSync`/`fs.renameSync` CAS into place, `0o700` store
  dir, ZERO `.lock`/`.claim`/`.reclaim` files, crash-safe recovery by
  re-scanning state on open. No lockfiles may be introduced by this feature.
- **Secret scrubbing everywhere.** Every persisted outbox error message,
  header, and payload, and every audit event, passes
  `scrubConfiguredSecrets` / `sanitize` before it touches disk. Raw tokens
  are never stored on disk.
- **Backward compatibility.** `createCardActionHandler` gains optional
  injectable dependencies (`outboxStore`, `auditLog`, `feedDedup`); when not
  configured, behavior is byte-for-byte the current `v0.7.1` behavior. Raw
  `agent_hitl_v1` requests, store/lifecycle/receipt tools, callback protocol,
  Card 2.0 renderer, and the 8 frozen built-in template schemas are
  untouched.
- **No new runtime dependency; no version bump inside the slices.**
  `specs/` stays out of the npm tarball; leak scan stays at 0 findings.

## 4. Out of scope

- Any change to existing built-in template schemas, block types, or the
  external declarative loader format.
- Store/lifecycle/receipt semantics changes beyond additive outbox/audit
  integration points.
- A general-purpose message broker, queue daemon, or network retry library.
- Webhook adapter protocol changes; `ALLOWED_USER_IDS` global allowlist
  semantics stay exactly as shipped (card-level field is additive).
- Gate 1/Gate 2 self-approval, LoopX registry mutation, merge, or release in
  Phase 0.
