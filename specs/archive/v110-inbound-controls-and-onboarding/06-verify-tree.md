# 06 — VerifyTree & AcceptanceTree (Phase 0 DRAFT)

- **Feature**: `v110-inbound-controls-and-onboarding`
- **Status**: DRAFT — proposed verification structure for Gate 1 and Phase 1; no leaf is claimed verified in Phase 0 except baseline checks recorded in `05-evidence.md`.
- **Contract**: pinned `04-contract.md` (SHA-256 in `05-evidence.md`).
- **Method**: LoopX VerifyTree L1 mapping: Outcome (`00-context.md` / requirements in `04-contract.md`) → Constraint (negative invariants, fail-closed rules, closed write scope) → Insight & Counterexample (concrete failure scenarios and tests) → Versioned Evidence (`05-evidence.md` receipts, Phase 1 test files, live-tenant checklist). AcceptanceTree mirrors the same outcomes as checkable leaves.

## 1. VerifyTree (four layers)

```text
L1 OUTCOME (why v1.1.0 exists — REQ-V11-001..014)
├── O1 Recall is observable and irreversible-in-flight (INB-001 / REQ-V11-001, 002, 004)
├── O2 Follow-ups are linked immutably without fake edit support (INB-002 / REQ-V11-005)
├── O3 Steer interrupts accelerate without preempting immutable batches (INB-003 + S2 / REQ-V11-003, 006, 007, 008)
├── O4 One card send closes reaction + inbox; ACK is strictly last and visible (Layer ② / REQ-V11-009..012)
├── O5 Onboarding QR is honest, bounded, secret-safe (REQ-V11-013)
└── O6 Additive compatibility + evidence discipline hold at v1.1.0 (REQ-V11-014)

L2 CONSTRAINTS (hard failure conditions — must be enforced in every leaf)
├── C-NI1 Recall integrity (00-context §0, 04-contract §0)
├── C-NI2 ACK last / fail-closed before / visible degrade after
├── C-NI3 Immutable batches, no preemption / no re-key
├── C-NI4 Gates and frozen v1.0.0 surfaces intact (one-way record compatibility + documented downgrade)
├── C-NI5 No invented Feishu capability, no duplicate surface, no secret echo
├── C-SCOPE Closed write scope (04-contract §3); Phase 0 docs-only
└── C-EVIDENCE Actual observed outputs + contract SHA-256; no fabricated PASS

L3 INSIGHT & COUNTEREXAMPLE (what would break; mapped leaves below)
├── I-1 Recall racing every state: received / in_flight / dispatched / acked / dead_letter / repeat
├── I-2 Lease fencing vs ACK-less auto-ack and post-send ACK race
├── I-3 Batch identity under append/requeue/recall-abort/priority claim
├── I-4 QR addons public-config boundary vs sensitive config/publish
└── I-5 Legacy record/payload/flag compatibility when new fields absent

L4 VERSIONED EVIDENCE (receipts)
├── E-0 Phase 0: `05-evidence.md` baseline tests/guards + contract SHA-256 + review rounds
├── E-1 Phase 1 unit/integration tests per task (03-tasks.md)
├── E-2 Phase 1 guards: dual TZ tests, leaks/docs/version/tarball/links/pack
└── E-3 Owner-assisted live-tenant checklist receipts (recall event, delete permission, QR onboarding addons, thread callbacks)
```

## 2. AcceptanceTree (outcomes → leaves → evidence)

Each leaf lists: id, requirement, constraint(s), counterexample that must fail it, planned Phase 1 test/evidence, and Phase 0 status (`DRAFT — not implemented`).

| Leaf | Outcome / REQ | Constraint(s) | Counterexample (must be impossible after Phase 1) | Planned test / evidence | Phase 0 status |
| --- | --- | --- | --- | --- | --- |
| AC-01 | O1 / REQ-001 | NI-1, NI-4 | Recall event forwarded as inbound content or handler never registered | `bridge-recall.test.mjs` (register + valid event) | DRAFT |
| AC-02 | O1 / REQ-001 | NI-1, NI-4 | Unknown/malformed/other-chat recall writes state or crashes bridge; no-inbox deployment touched | `bridge-recall.test.mjs` (no-op/malformed/no inbox) | DRAFT |
| AC-03 | O1 / REQ-002 | NI-1 | Recall deletes record file; repeat event adds unlimited revisions; `dispatched` stays retryable | `inbound-recall.test.mjs` transition matrix | DRAFT |
| AC-04 | O1 / REQ-002 | NI-1 | Claim/peek/requeue/ACK-timeout/enrichment/sweep resurrects recalled record | `inbound-recall.test.mjs`, `bridge-inbox.test.mjs` | DRAFT |
| AC-05 | O1 / REQ-002 | NI-1, NI-3 | Claimed batch containing newly recalled member forwards partially, re-keys a delivered/in-flight batch, recall during webhook POST releases peers/re-sends after 2xx, stale/expired lease releases newer records, or pre-send `markDispatched` finalizes recalled after 2xx | `inbound-recall.test.mjs`, `bridge-recall.test.mjs` (`assertDispatchable` read-only pre-POST; lease-fenced `releaseClaim(...,{leaseId})`; default `markDispatched` `afterDelivery:false` throws `INBOX_RECALLED`; POST 2xx `afterDelivery:true` recalled-annotated→recalled `recalled_after_dispatch=true` peers dispatched; POST non-2xx recalled→recalled peers received; stale-claimant untouched; persisted-batch-id re-derive) | DRAFT |
| AC-06 | O1 / REQ-002 | NI-1, NI-4 | Late ACK marks recalled record `acked` or returns generic error; `reclaimExpiredLease` maps recalled-annotated to received; GC drops early | `inbound-inbox.test.mjs`, `inbound-recall.test.mjs` (`recalled` bucket terminal, status/GC, reclaim) | DRAFT |
| AC-07 | O1 / REQ-002 | NI-1, NI-4 | CAS conflict corrupts/overwrites; legacy v1.0.0 record unreadable by v1.1; v1.0 reader given v1.1 recalled record is claimed compatible | `inbound-recall.test.mjs` (conflict/legacy), `05-evidence.md`/docs downgrade procedure check | DRAFT |
| AC-08 | O1 / REQ-004 | NI-1, NI-5 | Calls `im.message.update`, retries ambiguous failure, or leaks raw SDK error | `recall-cli.test.mjs` | DRAFT |
| AC-09 | O1 / REQ-004 | NI-4, NI-5 | `recall` mutates pending decision store or echoes credential; wrong exit codes | `recall-cli.test.mjs`, `cli-unified.test.mjs` | DRAFT |
| AC-10 | O2 / REQ-005 | NI-3, NI-4 | Follow-up changes existing pending order/batch id/idempotency key | existing `inbound-inbox`/`inbound-topic-batch` tests | DRAFT |
| AC-11 | O2 / REQ-005 | NI-3, NI-4 | `append_of` computed across roots, from recalled batch, or targets a different/multiple prior batch; adapter drops `append_of`/`context_hint` when present or changes output when absent | `inbound-append.test.mjs`, `orca-inbound-batch.test.mjs` | DRAFT |
| AC-12 | O2 / REQ-005 | NI-3, NI-4 | Requeue drops or fabricates append relation; disabled flag still emits `append_of` | `inbound-append.test.mjs` | DRAFT |
| AC-13 | O2 / REQ-005 | NI-5 | Code subscribes to undocumented `im.message.updated_v1` or claims edit support | static search + bridge registration test | DRAFT |
| AC-14 | O3 / REQ-006 | NI-4 | Missing `delivery_intent` means steer; `normalizeContextHint` returns 3 or 5 keys changing legacy shapes | `context-hint.test.mjs` | DRAFT |
| AC-15 | O3 / REQ-006 | NI-4 | `/steering` or uppercase `/STOP` classified steer; control chars throw; explicit mention classified queue | `context-hint.test.mjs` classification matrix | DRAFT |
| AC-16 | O3 / REQ-003/007 | NI-4 | Steer still waits coalesce; queue flushes immediately; env false ignored; status leaks config | `bridge-inbox.test.mjs`, `config.test.mjs` | DRAFT |
| AC-17 | O3 / REQ-007 | NI-3, NI-4 | Early Flush starts concurrent dispatch, cancels open queue window, drains queue-only fresh groups whose window is still open (including enrichment-done plain text), skips enrichment, or aborts in-flight webhook; overpromises that same-root/empty-root ride-along is prevented | `bridge-inbox.test.mjs`, `bridge-reliability.test.mjs` (`steerOnly:true` leaves queue-only ranks 2/3 `received`; same chat-wide/same-root/empty-root ride-along tests in both batchByRoot modes) | DRAFT |
| AC-18 | O3 / REQ-008 | NI-3 | Fresh queue claimed before steer; ties nondeterministic; partial lease claim; preview/claim disagree; `steerOnly` leaks queue ranks into Early Flush; batch split/re-keyed (except pre-delivery recall re-derive) | `inbound-priority.test.mjs`, `inbox-consumer.test.mjs` | DRAFT |
| AC-19 | O3 / REQ-008 | NI-3, NI-4 | Payload top-level `context_hint` (including nested `context_hint.delivery_intent`) changes from first-record semantics or `messages[]`/Idempotency-Key order changes | `bridge-inbox.test.mjs` | DRAFT |
| AC-20 | O4 / REQ-009 | NI-2, NI-4 | `--ack-message-id --dry-run` or lifecycle mode silently ACKs/sends; lease flag alone accepted | `send-ack.test.mjs`, `decision-send.test.mjs` | DRAFT |
| AC-21 | O4 / REQ-009/011 | NI-1, NI-2 | Preflight failure still sends card or ACKs unknown/recalled/received/in_flight without valid lease/dead_letter; preflight creates inbox dir (`ensureDir:true`/wrong option `ensure:false` ignored) or evaluates lease expiry with ISO clock; `in_flight` unleased send does not bounded-wait or wait exceeds bound | `send-ack.test.mjs`, `inbound-ack.test.mjs` | DRAFT |
| AC-22 | O4 / REQ-009 | NI-2, NI-5 | ACK happens before card persist/readback; reaction runs on failure; in_flight ignores lease; retry on `acked` sends a duplicate card instead of idempotent no-op | `send-ack.test.mjs` order assertions, `decision-send.test.mjs` (acknowledged retry) | DRAFT |
| AC-23 | O4 / REQ-009 | NI-2 | Send/persist/orphan failure ACKs or adds DONE reaction | `send-ack.test.mjs`, `decision-send.test.mjs` | DRAFT |
| AC-24 | O4 / REQ-009 | NI-2, NI-4 | Feed-suppressed send ACKs; flag-absent invocation output changes | `send-ack.test.mjs`, `feed-dedup.test.mjs` | DRAFT |
| AC-25 | O4 / REQ-009 | NI-2 | Post-send ACK failure swallowed or triggers duplicate card retry/recall; terminal race remap wrong | `send-ack.test.mjs` | DRAFT |
| AC-26 | O4 / REQ-010 | NI-2, NI-4 | MCP accepts extra/unknown keys or lease id >128, sends before preflight, does not short-circuit idempotent `acked`, does not fail `dead_letter`, leaks secret, or adds 15th tool | `mcp-server.test.mjs`, `send-ack.test.mjs` | DRAFT |
| AC-27 (D3-conditional) | O4 / REQ-012 | NI-2, NI-4 | `--lease-id` accepted without ack target or breaks existing dispatched auto-ack | `reply-ack.test.mjs` | DRAFT |
| AC-28 (reply part D3-conditional) | O4 / REQ-011/012 | NI-2 | Reply replies then silently logs in_flight ACK failure; bounded wait hangs/unbounded or exits nonzero after delivery; recall annotation during wait keeps polling/times out instead of terminal recalled (send/MCP bounded preflight wait unconditional via AC-21) | `reply-ack.test.mjs` (fake timing), `inbound-ack.test.mjs` | DRAFT |
| AC-29 | O5 / REQ-013 | NI-5 | Capsule claims one QR configures sensitive/publish settings or cites an unverified event | research matrix review + static diff check | DRAFT |
| AC-30 (conditional D2) | O5 / REQ-013 | NI-5 | If D2 opts in: `onboard --dry-run` opens network/reads credentials/writes env or prints secret; if D2 research-only, onboarding modules/tests/docs must be absent | `onboard.test.mjs` (only if D2 opts in), scope diff check | DRAFT |
| AC-31 (conditional D2) | O5 / REQ-013 | NI-4, NI-5 | If D2 opts in: addons omit recall event/full scopes; overwrite env without `--force` after QR; QR rendered into `--json`; wrong permissions | `onboard.test.mjs`, `qr.test.mjs` | DRAFT |
| AC-32 (conditional D2) | O5 / REQ-013 | NI-5 | If D2 opts in: `client_secret` appears in stdout/stderr/JSON/log; residual checklist missing; SDK error raw | `onboard.test.mjs` | DRAFT |
| AC-33 | O6 / REQ-004/013/014 | NI-4, NI-5 | docs omit recall event, envs, flags, one-way downgrade note or onboarding research boundary, advertise `onboard` under research-only D2, or weaken onboarding guard | docs guard tests, link guard, dual-TZ suite | DRAFT |
| AC-34 | O6 / REQ-014 | NI-4, NI-5 | Removed flag/bin/tool/new runtime dep, S1/S3/`reply_to` field shipped, v1.1 cannot read v1.0 record, legacy error reporting changed, existing behavior test removed/weakened, or planned additive shape updates exceed additive field expectations | full suite + guard tests + `package.json`/MCP tool count checks + diff review | DRAFT |
| AC-35 | O6 / REQ-014 | C-SCOPE, C-EVIDENCE | version bumped without docs/tarball exclusion; evidence lacks actual output/hash | release-prep diff + `05-evidence.md` | DRAFT |

## 3. Negative-invariant counterexample ledger (Gate 1 quick view)

| NI | Most dangerous Phase 1 regression test | If that test fails |
| --- | --- | --- |
| NI-1 | Recall arrives after claim before forward; assert zero webhook calls, recalled member `recalled`, peers released `received`; then recall during `dispatched` and run tick/requeue/ACK assertions | Blocks Phase 1 merge; contract/design defect review required |
| NI-2 | Order spy: `sendDecisionRequest` → persist/readback → `commitInboundAck` → `completeMessageReaction`; plus failure/suppression/preflight cases assert zero ACK and zero reaction | Blocks Phase 1 merge |
| NI-3 | Capture `batch_id` + captured webhook body + `Idempotency-Key` of an in-flight batch while steer arrives and follow-up arrives; assert bytes unchanged and no process signal/abort | Blocks Phase 1 merge |
| NI-4 | Run full v1.0.0 behavior tests (only planned additive exact-shape updates allowed); assert 7 bins, 14 MCP tools, no new runtime dep, v1.1 reads v1.0 records, no write when new env unset; one-way downgrade procedure documented (quiesce → drain/archive/delete → v1.0 clean inbox) | Blocks Phase 1 merge |
| NI-5 | Tenant-secret redaction sweep across `onboard` stdout/stderr/JSON/logs/env error text; static assertion no `im.message.updated_v1` subscription and no `im.message.update` usage; single-card recipe test | Blocks Phase 1 merge |

## 4. Phase 0 evidence mapping

- Baseline command outputs, contract SHA-256, PR/review round matrix, and any unavailable-tool notes are recorded in `05-evidence.md` only as actually observed.
- Phase 0 leaves above stay `DRAFT`; Phase 1 must replace planned tests with real file names/assertions and attach actual outputs. Live-tenant items (`E-3`) are explicitly owner-assisted and must not be marked complete without receipts.
