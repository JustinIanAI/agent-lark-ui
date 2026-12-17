# 03 — Tasks & Slice Plan

- **Feature**: `tri-state-receipt-and-per-request-store`
- **Status**: PLANNED (implementation blocked on Gate 1 approval of `04-contract.md`)
- **Branch base**: `ffb251f80716eb9cbd67b5674bf31ce92fcb1eaf` (`v0.6.0`)
- **Phase 0 scope**: this capsule only; all tasks below are **unchecked / not started**.

## 0. Delivery slices

| Slice | Goal | Entry criteria | Exit criteria |
|---|---|---|---|
| **Slice 1** | Per-request atomic store, lock/`.reclaim` removal, legacy lazy migration, supersede scan, compaction/cleanup | Gate 1 approved; Phase 0 spec merged | All 480 baseline behaviours preserved (layout tests updated intentionally); new per-request/migration/concurrency/crash tests green; no `.lock`/`.reclaim` in source or runtime artifacts; leak scan 0; pack 52 files; L0 pre-review clean |
| **Slice 2** | Tri-state `resolved → applied \| failed` lifecycle, execution receipt, second card patch, CLI + MCP tools + read-only status, docs/SKILL sync | Slice 1 merged or stacked on Slice 1 branch | All Slice 1 + baseline tests green; new receipt/CLI/MCP/card/scrub tests green; leak scan 0; pack 52 files; L0 pre-review clean |

Hard rule for both slices: **TDD first** — add failing tests for the AC
behaviour before implementation; each task lists its red test before its green
implementation. Every test assertion written for `v0.6.0` baseline behavior
must be preserved unless the storage layout (Slice 1) or MCP tool count
(Slice 2) intentionally changed, in which case the behavioral intent stays and
only the physical expectation changes.

---

## Slice 1 — Per-Request Atomic Store + Legacy Migration + Lock Removal

### S1-T1 — Locking tests first: per-request files and absence of shared locks

- [ ] **S1-T1.1 (RED)** Add tests in `test/hitl-store.test.mjs` /
  `test/hitl-store-v2.test.mjs` that:
  - register two requests (`req_a`, `req_b`) on the same store path and assert
    two distinct files under `<filePath>.d/` with canonical `r-<base64url>.json`
    names, each `store_version: 2`, `revision: 1`;
  - assert no `*.lock` or `*.reclaim` file exists after register/resolve/
    invalidate/cancel sequences;
  - assert `get(req_a)` reads only `req_a`'s file and that mutating `req_a` does
    not change `req_b`'s file mtime/content (proves disjoint cards);
  - assert `get`/`list` return the same public record shape as v0.6.0.
- [ ] **S1-T1.2 (GREEN)** Implement storage path derivation, base64url filename
  encoding/decoding with canonical round-trip validation, envelope read/write,
  and per-request cache. Keep `HitlRequestStore` constructor signature and
  public methods unchanged.

### S1-T2 — Core existing operations over per-request files

- [ ] **S1-T2.1 (RED)** Port/adapt existing store test scenarios to assert
  behavior over the new layout: `register` idempotency, `resolve` state rules,
  `beginProcessing` single-winner + `already_processing`, `commitResolved`
  lease fencing, `rollbackPending`, `markExpired`, `invalidate`, `cancel`,
  `isExpired`, `isProcessingStale`, `reclaimStaleProcessing`, in-memory
  (`filePath: null`) mode.
- [ ] **S1-T2.2 (GREEN)** Implement CAS mutation helper (retry up to 5,
  fail-closed `HitlStoreError` on exhausted conflict), atomic temp+rename
  writes, no-clobber create via temp + `linkSync`, mode `0600` files /
  `0700` directory.
- [ ] **S1-T2.3** Update existing tests that asserted a literal single
  `requests.json` file to assert the per-request layout while retaining every
  behavioral assertion (`register`/`resolve`/lease semantics).

### S1-T3 — Processing claim without `.lock` / `.reclaim`

- [ ] **S1-T3.1 (RED)** Tests:
  - two processes/instances calling `beginProcessing(req)` sequentially: first
    `ok:true`, second `already_processing`; claim file shape validated;
  - crash simulation: orphan claim file left behind; after lease expiry, a new
    `beginProcessing` replaces it and succeeds; stale `commitResolved` from old
    `lease_id` returns `lease_mismatch`;
  - `rollbackPending`/`commitResolved` release behavior; no `.reclaim` file
    ever created; no `Atomics.wait` / lock artifacts in store source (static
    source assertion test);
  - corrupt/partial claim content is tolerated as stale after threshold, never
    parsed into a false active lease.
- [ ] **S1-T3.2 (GREEN)** Implement claim publish via temp + `linkSync` (`wx`
  temp), read-back verification, stale replacement via atomic rename, and
  lease-bound commit/rollback. Delete `#tryCreateLockFile`,
  `#acquireReclaimLock`, `#releaseFileLock`, `#withWriteLock` lock behavior and
  `.reclaim` handling from the shared-file path.

### S1-T4 — Legacy lazy one-shot migration + rolling coexistence

- [ ] **S1-T4.1 (RED)** Tests using a v1 `hitl-requests.json` fixture:
  - opening a v2 store imports all legacy records exactly once into
    `.d/r-*.json` with `execution: null` and preserves unknown fields/statuses;
  - re-opening/re-running migration is idempotent (no duplicate files, no
    overwrite of newer per-request record);
  - legacy file content and mtime/inode are unchanged after migration and
    after v2 writes;
  - an old writer updates the legacy file after migration (simulate rewrite):
    new v2 store adopts newer/terminal legacy record by merge rules, while a
    v2 `applied` receipt is never downgraded by a legacy record;
  - crash between import steps (simulate by deleting marker/partial dir)
    re-runs safely without data loss;
  - corrupt legacy file fails closed with `HitlStoreError` `/corrupt/i` before
    any write or partial import.
- [ ] **S1-T4.2 (GREEN)** Implement read-only legacy parse gated by stat
  fingerprint, idempotent temp+`linkSync` import, reconciliation merge rules,
  `.migration-v2.json` marker (non-authoritative), and corrupt fail-closed
  handling.

### S1-T5 — Subject supersede across per-request files

- [ ] **S1-T5.1 (RED)** Tests:
  - sending a newer revision (`subject_id` + different `subject_revision`)
    invalidates all older pending/processing files for that subject (across
    multiple files) and leaves other subjects untouched;
  - supersede skips records already `resolved` / `applied` / `failed` /
    `invalidated` / `cancelled` / `expired`;
  - crash mid-scan (simulate by pre-creating new request file with old pending
    files) converges on retry without duplicating or losing records;
  - supersede scan merges legacy pending records not yet imported.
- [ ] **S1-T5.2 (GREEN)** Implement scan-based `invalidateSuperseded` /
  `registerAndSupersede` flow: create new request first, then per-record CAS
  invalidation with full result list for existing card-patch loop in
  `decision-send.mjs`.

### S1-T6 — Compaction, cleanup, corruption, and permissions

- [ ] **S1-T6.1 (RED)** Tests:
  - > 2000 terminal records trigger compaction deleting oldest terminal
    records; newest 2000 remain; pending/processing records never deleted;
  - orphan `.tmp-*` older than threshold removed; fresh temps retained;
    orphan stale claims removed only when safe;
  - corrupted per-request file throws `HitlStoreError` `/corrupt/i` on
    `get`/mutation/`list`; unrelated healthy records remain intact on disk and
    are never overwritten;
  - file mode `0600` and directory mode `0700` on POSIX (skip mode assertions
    on platforms where not applicable).
- [ ] **S1-T6.2 (GREEN)** Implement compaction/cleanup pass, fail-closed
  corrupt handling, and mode enforcement (`mkdirSync(..., {mode:0o700})`,
  `openSync(...,'wx',0o600)`).

### S1-T7 — Multi-process and crash-safety tests

- [ ] **S1-T7.1 (RED)** Spawn real child Node processes against a temp store:
  - N children concurrently register/resolve different request ids → every
    update preserved, zero lost updates (would previously contend on one lock);
  - K children concurrently click/`beginProcessing` the **same** request →
    exactly one gets `ok:true`, all others get `already_processing`/conflict;
  - concurrent `applied` vs `failed` reports (after Slice 2 method exists or
    via store fixture + CAS helper in Slice 1) → exactly one terminal receipt
    wins, other gets conflict;
  - kill a child mid-write (or simulate orphan temp) → store reopens clean and
    reads previous complete record;
  - assert store directory contains zero `*.lock` / `*.reclaim` artifacts after
    all runs.
- [ ] **S1-T7.2 (GREEN)** Harden any races surfaced; cap retries; ensure
  errors are `HitlStoreError` and do not corrupt unrelated records.

### S1-T8 — Slice 1 integration and docs

- [ ] **S1-T8.1** Update `src/index.mjs` exports (`isDecisionResolved` if added
  in Slice 1; STORE_VERSION handling: export value `2` or keep constant and
  document envelope version — decide and test; legacy fixture parsing must not
  break existing exports).
- [ ] **S1-T8.2** Verify `src/bridge.mjs`, `src/hitl-callback.mjs`,
  `src/decision-send.mjs`, `src/mcp-server.mjs` work unchanged against new
  store (existing tests remain green; no receipt features in Slice 1).
- [ ] **S1-T8.3** Update `docs/protocol.md` §3 store section (layout, atomic
  writes, no lockfile, migration, compaction, record shape), `README.md`
  architecture/state lines, and add a `CHANGELOG.md` entry. Keep wording free
  of operational identifiers banned by `scripts/check-leaks.mjs`.
- [ ] **S1-T8.4** Verification gate: `npm test` (baseline + new tests all
  pass), `npm run check:leaks` (0 findings), `npm pack --dry-run --json`
  (expected 52 files, no `specs/`), `loopx-flow pre-review --l0-only --json`
  (exit 0, 0 violations), and a simulated zero-downtime migration check on a
  temp copy of a v1 store (no real runtime state touched).

---

## Slice 2 — Tri-State Receipt, Second Card Patch, CLI + MCP + Docs

### S2-T1 — State machine tests first

- [ ] **S2-T1.1 (RED)** Add `test/hitl-receipt.test.mjs` covering the full
  matrix in `02-design.md` §4.3:
  - `resolved → applied`, `resolved → failed`;
  - idempotent same outcome (same/absent `execution_id`) → `ok:true,
    idempotent:true`, no revision bump/no write;
  - same outcome different `execution_id` → `already_applied` /
    `already_failed`;
  - opposite outcome → conflict, existing receipt untouched;
  - `pending`/`processing`/`expired`/`invalidated`/`cancelled` → `not_resolved`;
  - unknown id → `not_found`;
  - `invalidate`/`cancel`/`markExpired`/`beginProcessing`/`commitResolved`
    after `applied`/`failed` never overwrite;
  - legacy record without `execution` reads as `execution: null` and can be
    marked applied;
  - validation failures (overlong summary, control chars/newlines, bad
    `execution_id`, bad types) → `invalid_execution`, no write.
- [ ] **S2-T1.2 (GREEN)** Implement `recordExecution`, `markApplied`,
  `markFailed`, `recordExecutionPatch`, `getStatus`, `isDecisionResolved`,
  extended `TERMINAL_STATUSES` / status checks in `src/hitl-store.mjs`.

### S2-T2 — Card renderers

- [ ] **S2-T2.1 (RED)** Extend `test/hitl-card.test.mjs`:
  - `renderAppliedDecisionCard`: title prefix `[已执行 · <bot>] `, locked
    (no buttons/form), contains `✅ 已执行`, escaped summary/choice, timestamp;
  - `renderFailedDecisionCard`: title prefix `[执行失败 · <bot>] `, locked,
    contains `⚠️ 执行失败`, default fallback text when summary absent, escaped
    summary, red styling;
  - markdown injection attempts (`**`, `<at>`, links, raw HTML) are escaped;
  - summary > 500 chars truncated safely; no stack traces present.
- [ ] **S2-T2.2 (GREEN)** Implement both renderers in `src/hitl-card.mjs`,
  reusing existing base card/metadata/escape helpers; export from
  `src/index.mjs`.

### S2-T3 — Callback handler receipt awareness

- [ ] **S2-T3.1 (RED)** Extend `test/hitl-callback.test.mjs`:
  - clicking a card whose record is already `applied` returns locked applied
    card + toast without store write, webhook forward, or dedupe side effects;
  - same for `failed`;
  - late background `commitResolved` refusal when record became `applied`/
    `failed` renders the receipt card, not the resolved card;
  - existing duplicate-click `resolved`, invalidated, cancelled, expired,
    revision mismatch, processing lease tests unchanged.
- [ ] **S2-T3.2 (GREEN)** Update `src/hitl-callback.mjs` terminal branches and
  commit-refusal rendering.

### S2-T4 — Shared service layer for execution receipt + scrubbing

- [ ] **S2-T4.1 (RED)** Add tests in `test/decision-send.test.mjs`:
  - `updateDecisionExecution` transitions resolved record, patches card
    best-effort, returns scrubbed patch errors, records
    `card_patched_at`/`card_patch_error`;
  - dry-run previews card/execution without credentials, store mutation, or
    network;
  - idempotent retry with prior patch failure attempts repatch; successful
    prior patch does not re-patch;
  - secrets in summary/patch error are scrubbed (`[REDACTED]`) in store,
    result JSON, and card; multiline error reduced to single line;
  - `getDecisionStatus` read-only projection for all statuses, missing record
    not-found envelope, no credential/sdk usage.
- [ ] **S2-T4.2 (GREEN)** Implement `updateDecisionExecution` and
  `getDecisionStatus` in `src/decision-send.mjs`; reuse/extend existing
  `scrubSecrets` / `patchDecisionCard` helpers.

### S2-T5 — CLI flags (`--apply`, `--fail`, `--status`, `--summary`)

- [ ] **S2-T5.1 (RED)** Extend `test/decision-send.test.mjs` CLI tests:
  - argument parsing for new flags, mutual exclusion matrix with
    `--request`/`--template`/`--invalidate`/`--cancel`/`--schema`,
    `--summary`/`--execution-id`/`--reported-by` only with `--apply`/`--fail`;
  - validation: blank/overlong/control-char summary, invalid execution id,
    invalid request id → exit 2;
  - `--apply`/`--fail` live JSON output success/idempotent/conflict/not-found/
    not-resolved exit codes;
  - `--dry-run` mark returns preview card and no store mutation;
  - `--status` JSON/human output, found/not-found exits, no env/credentials
    load (assert injected loader not called);
  - `DECISION_SEND_USAGE` includes new flags.
- [ ] **S2-T5.2 (GREEN)** Implement parsing/validation/main branches in
  `src/decision-send.mjs`; update `DECISION_SEND_USAGE`.

### S2-T6 — MCP tools (`mark_decision_applied`, `mark_decision_failed`, `get_decision_status`)

- [ ] **S2-T6.1 (RED)** Extend `test/mcp-server.test.mjs`:
  - tools/list returns 9 tools including exact new names and schemas with
    `additionalProperties:false` and required `request_id`;
  - mark applied/failed success, idempotent, conflict, not-resolved, not-found
    envelopes with `tool` name and scrubbed single-line messages;
  - `dry_run:true` credential-free preview;
  - validation rejects extra fields, bad summary, bad execution_id;
  - `get_decision_status` works with no credentials, reports all statuses,
    not-found error envelope;
  - secret scrubbing in summary and patch errors across JSON-RPC response and
    persisted store.
- [ ] **S2-T6.2 (GREEN)** Implement schemas, `MCP_TOOLS` entries, handler
  wiring, error mapping, and updated `initialize` instructions in
  `src/mcp-server.mjs`; update `MCP_SERVER_VERSION` only if required by
  existing convention/tests (no version bump in spec phase).

### S2-T7 — Docs, Skill, and drift sync

- [ ] **S2-T7.1** Update `docs/protocol.md`: receipt lifecycle section, state
  enum, `execution` shape, duplicate-click behavior, CLI flags, MCP tools,
  scrubbing rules, read-only query.
- [ ] **S2-T7.2** Update `README.md` (feature bullets, CLI examples, MCP tool
  list/table, states, env/store notes) and `CHANGELOG.md` (new release entry
  pending version bump at release time; if unreleased, use `Unreleased` section
  per existing convention).
- [ ] **S2-T7.3** Update `skills/agent-lark-ui/SKILL.md` progressive-disclosure
  routing for receipt reporting/query; ensure `test/skill-drift.test.mjs`
  passes and any generated references remain in sync.
- [ ] **S2-T7.4** Ensure `scripts/check-leaks.mjs` remains at 0 findings and
  docs contain no banned operational identifiers.

### S2-T8 — Slice 2 integration verification

- [ ] **S2-T8.1** Full regression + new tests: `npm test` (all tests pass;
  report exact count and diff from 480 baseline).
- [ ] **S2-T8.2** `npm run check:leaks` → 0 findings.
- [ ] **S2-T8.3** `npm pack --dry-run --json` → 52 files, zero `specs/` paths
  (unless a future release intentionally adds docs; still zero `specs/`).
- [ ] **S2-T8.4** `loopx-flow doctor` exit 0 and
  `loopx-flow pre-review --l0-only --json` exit 0, 0 violations on the slice
  branch.
- [ ] **S2-T8.5** Manual/automated end-to-end smoke in a temp store:
  send card → simulated click → webhook 2xx → resolved → `--fail`/`--apply`
  → second card patch rendered; verify no `.lock`/`.reclaim` artifacts.

---

## Dependency order (within and across slices)

```
Slice 0 (this Phase 0 PR): 00..05 spec capsule (no production code)
Slice 1:
  S1-T1 → S1-T2 → S1-T3 → S1-T5
            └────→ S1-T4
  S1-T3/S1-T4/S1-T5 → S1-T6 → S1-T7 → S1-T8
Slice 2 (after Slice 1):
  S2-T1 → S2-T2 → S2-T3
  S2-T1 → S2-T4 → S2-T5
  S2-T4 → S2-T6
  S2-T2/S2-T5/S2-T6 → S2-T7 → S2-T8
```

## Allowed write scopes per task (for LoopX slice declarations)

Slice 1:
`specs/features/tri-state-receipt-and-per-request-store/**`, `src/hitl-store.mjs`,
`src/index.mjs`, `src/bridge.mjs`, `src/hitl-callback.mjs`, `test/**`,
`docs/protocol.md`, `README.md`, `CHANGELOG.md`

Slice 2:
`specs/features/tri-state-receipt-and-per-request-store/**`, `src/hitl-store.mjs`,
`src/hitl-card.mjs`, `src/hitl-callback.mjs`, `src/decision-send.mjs`,
`src/mcp-server.mjs`, `src/index.mjs`, `bin/agent-lark-send.mjs`,
`test/**`, `docs/**`, `skills/**`, `README.md`, `CHANGELOG.md`

(Per-feature contract Allowed Write Scope in `04-contract.md` is the union of
the above and remains the authoritative Gate 1 check.)

## Phase 0 checklist (this PR)

- [x] Created branch `feat/tri-state-receipt-per-request-store-spec` from
  `origin/main` (`ffb251f`).
- [x] Wrote the 6-file capsule under
  `specs/features/tri-state-receipt-and-per-request-store/`.
- [x] Zero production code changes (`src/`, `bin/`, `test/`, `package.json`,
  `skills/`, `README.md` untouched).
- [x] No registry, version, Gate approval, or merge side effects.
- [ ] Human Gate 1 review and approval (pending — not self-approved).
