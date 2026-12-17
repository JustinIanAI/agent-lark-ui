# 03 — Tasks & Slice Plan

- **Feature**: `tri-state-receipt-and-per-request-store`
- **Status**: PLANNED (implementation blocked on Gate 1 approval of `04-contract.md`; Round 1 F1–F10 reflected)
- **Branch base**: `ffb251f80716eb9cbd67b5674bf31ce92fcb1eaf` (`v0.6.0`)
- **Phase 0 scope**: this capsule only; all tasks below are **unchecked / not started**.

## 0. Delivery slices

| Slice | Goal | Entry criteria | Exit criteria |
|---|---|---|---|
| **Slice 1** | Immutable monotonic per-request revision store, sha256 hex filenames, kernel-atomic `linkSync` CAS, subject generation supersede, clean-cutover import + pure-read path, reverified compaction, lock/`.reclaim` removal | Gate 1 approved; Phase 0 spec merged | All 480 baseline behaviours preserved (layout tests updated intentionally); new revision/CAS/barrier/subject-generation/pure-read/migration/compaction tests green; no `.lock`/`.reclaim`/`.claim` in source or runtime artifacts; leak scan 0; pack 52 files no `specs/`; L0 pre-review clean |
| **Slice 2** | Tri-state `resolved → applied \| failed` lifecycle, execution receipt (execution_id truth table), unified terminal guard order, second card patch, CLI + MCP tools + pure-read status, scrubbing boundary/order, docs/SKILL sync | Slice 1 merged or stacked on Slice 1 branch | All Slice 1 + baseline tests green; new receipt/guard-matrix/CLI/MCP/card/scrub tests green; leak scan 0; pack 52 files; L0 pre-review clean |

Rule for both slices: **TDD first** — add failing tests for each AC behaviour
before implementation. Baseline assertions from `v0.6.0` are preserved unless
the physical layout (Slice 1) or additive MCP tool count (Slice 2) intentionally
changes; behavioral intent must stay intact.

---

## Slice 1 — Immutable Per-Request Revision Store + Clean Cutover + Lock Removal

### S1-T1 — Revision-file layout, sha256 names, no locks (F1/F2/F3)

- [ ] **S1-T1.1 (RED)** Tests in `test/hitl-store-v2.test.mjs`:
  - register `req_a` / `req_b`: create `r-<sha256_hex>.r000001.json` per
    request (`store_version: 2`, `revision: 1`, unique `write_id`), distinct
    hash prefixes/files; mutating `req_a` never touches `req_b` files;
  - `STORE_VERSION === 2` exported and envelope clamped to 2;
  - filename regex `^r-[0-9a-f]{64}\.r\d{6}\.json$`; filename is lowercase hex
    only; readers verify `sha256(record.request_id)` matches prefix;
  - **case-folding pair test (F2)**: request ids `aaa` vs `aaG` (and
    `req_abc` vs `req_abC`) map to distinct files; a crafted file with
    mismatched `record.request_id` is rejected as `corrupt`;
  - after register/resolve/beginProcessing/commit/rollback/invalidate/cancel,
    store dir contains zero `*.lock`, `*.reclaim`, `*.claim`;
  - static source assertion: `src/hitl-store.mjs` contains no
    `tryCreateLockFile`, `acquireReclaimLock`, `releaseFileLock`, `.reclaim`,
    `Atomics.wait`, `renameSync` onto a revision path, or `.claim`.
- [ ] **S1-T1.2 (GREEN)** Implement path derivation (sha256 hex lower-case,
  6-digit padded rev), immutable revision envelope read/validate, temp `wx`
  write (`0600`), `fs.linkSync(temp, targetRev)` publish, best-effort temp
  unlink.

### S1-T2 — Kernel-atomic CAS over existing operations (F1/F3)

- [ ] **S1-T2.1 (RED)** Port existing store scenarios to new layout:
  `register` idempotency, `resolve` rules, `beginProcessing` single winner +
  `already_processing` + lease fields (`lease_id`, `started_at`,
  `lease_expires_at`), `commitResolved` / `rollbackPending` lease fencing,
  `markExpired`, `invalidate`, `cancel`, `isExpired`, `isProcessingStale`,
  `reclaimStaleProcessing`, in-memory (`filePath: null`) mode;
  - every transition produces rev `k+1` file; old revision files may be pruned
    only for `rev <= latest - 2` (latest and previous retained);
  - on `EEXIST` loser re-reads and returns state-derived result / `conflict`;
    it never overwrites and never reports `changed:true`.
- [ ] **S1-T2.2 (GREEN)** Implement `publishRevision` (temp+`linkSync`, no
  rename onto rev path), guard evaluation with single publish attempt, `EEXIST`
  re-read mapping, no retry loop, opportunistic old-rev pruning, `write_id`,
  temp `0600`/dir `0700`.
- [ ] **S1-T2.3** Update existing tests that asserted a literal single
  `requests.json` file to assert revision-file layout/count while keeping all
  behavioral assertions.

### S1-T3 — Processing lease without separate claim file (F1/F3)

- [ ] **S1-T3.1 (RED)** Tests:
  - marker-barrier child-process test: N children call `beginProcessing` on
    the same request simultaneously from a shared start signal (barrier);
    assert strictly 1 `ok:true` and N-1 `already_processing`; exactly one rev2
    `processing` file exists; zero `.claim`/`.lock`/`.reclaim`;
  - stale lease fixture (old `lease_expires_at`): new `beginProcessing` CAS
    rev `k+1` succeeds; old `lease_id` `commitResolved` returns
    `lease_mismatch`; no claim file involved;
  - crash simulation: orphan `.tmp-*` ignored by readers; rev file never
    partially parsed; reopen reads highest valid revision.
- [ ] **S1-T3.2 (GREEN)** Implement `beginProcessing`/`commitResolved`/
  `rollbackPending`/`reclaimStaleProcessing` purely as revision CAS with
  in-record `processing.lease_expires_at`; remove claim-path design and all
  lock/reclaim helpers.

### S1-T4 — Pure-read path vs write-path clean-cutover migration (F5/F7)

- [ ] **S1-T4.1 (RED)** Tests:
  - **zero-write reads**: constructor/get/list/getStatus/`--status`/MCP
    `get_decision_status` never create `<store>.d/`, never write temp/marker,
    never import legacy, never compact. Assert directory listing/mtimes and
    nonexistence of `.d`/marker before/after reads on (a) legacy-only store,
    (b) empty store path, (c) v2 store;
  - legacy v1 fixture read via pure reads returns records merged in memory
    with `execution:null`; no v2 files created;
  - write path (e.g. `register`/`recordExecution`) triggers lazy import of all
    missing legacy records to rev1 with `store_version:2`, preserving fields
    and not overwriting existing revision files; re-run idempotent;
  - explicit `migrate()` returns `{ok:true, imported, skipped, legacy_found}`
    and writes marker atomically (non-authoritative); pure reads ignore
    marker;
  - legacy file content, inode and mtime unchanged after import and v2 writes;
  - corrupt legacy file fails closed (`corrupt`) on read and write paths
    before any import/overwrite;
  - cutover doc fixture assertion: docs state clean cutover (stop/drain v0.6.0
    writers), no concurrent v1/v2 writer support, rollback/downgrade caveat.
- [ ] **S1-T4.2 (GREEN)** Split read/write paths: pure read merge (revision
  authoritative for same id, legacy-only read-only); `ensureMigratedForWrite()`
  + `migrate()`; marker writing only on write/migrate; zero disk writes on
  read/constructor.

### S1-T5 — Deterministic same-subject supersede via generations (F4)

- [ ] **S1-T5.1 (RED)** Tests:
  - subject generation files `s-<subject_sha256_hex>.g<6digit>.json` allocated
    atomically via `linkSync`; sequential sends get `G`, `G+1`; record carries
    `subject_generation`;
  - newer subject revision invalidates pending/processing records with
    `subject_generation < Gmax` only; never touches `>= Gmax`; legacy records
    treated as generation 0;
  - **barrier test (F4)**: two child processes concurrently send same
    `subject_id` with different revisions behind a start barrier; assert
    strictly one pending record (highest generation `G2`) and one invalidated
    record (`G1`, `superseded_by` = G2 request), never both invalidated, never
    both pending;
  - late-registering lower generation sees `Gmax > G` and self-invalidates;
  - crash mid-supersede (new req exists, old pending remain) converges on
    retry without duplication/loss.
- [ ] **S1-T5.2 (GREEN)** Implement generation allocation (bounded retry on
  `EEXIST`), `subject_generation` in record, self-supersede + scan-invalidate
  `generation < Gmax`, `superseded_by`/`invalidated_reason`/`invalidated_at`
  updates, result list for existing card patch loop.

### S1-T6 — Reverified compaction, cleanup, corruption, permissions (F10)

- [ ] **S1-T6.1 (RED)** Tests:
  - > 2000 terminal records trigger write-path compaction pruning oldest
    terminal records to 2000; pending/processing never deleted;
  - **grace window**: terminal record updated within `COMPACT_MIN_AGE_MS`
    (60s) is never pruned even if oldest;
  - **re-verify race (F10)**: between ranking and deletion, candidate is
    updated (new terminal rev) or becomes non-terminal via injected hook →
    compaction re-read detects changed highest rev/status/`updated_at` and
    skips unlink (zero over-pruning/resurrection);
  - revision files of pruned record removed; non-pruned latest revisions never
    removed;
  - orphan `.tmp-*` >10 min removed during write cleanup only (read path
    leaves them untouched); no `.claim` artifacts;
  - corrupt revision file throws `HitlStoreError` `/corrupt/i` on read/mutation/
    list; no fallback to lower rev;
  - POSIX modes: file `0600`, dir `0700`.
- [ ] **S1-T6.2 (GREEN)** Implement compaction snapshot → re-read verify
  (terminal, `updated_at` unchanged, highest rev unchanged) → unlink rev files,
  grace window, temp cleanup on write only, fail-closed corruption, modes.

### S1-T7 — Multi-process barriers, crash safety, no lock artifacts (F1/F3/F4)

- [ ] **S1-T7.1 (RED)** Spawn real child processes:
  - concurrent register/resolve on **different** request ids → all preserved,
    zero lost updates;
  - barrier concurrent `beginProcessing` on **same** id → exactly one winner;
  - barrier concurrent `applied` vs `failed` receipts (fixture/store helper if
    Slice 2 methods absent; or moved/duplicated in Slice 2) → exactly one
    terminal winner, loser `already_*`/`execution_conflict`/conflict;
  - kill child mid-publish / leave orphan temp → reopen reads previous or new
    complete rev, never corrupt/partial;
  - after all runs: store directory has zero `*.lock`, `*.reclaim`, `*.claim`.
- [ ] **S1-T7.2 (GREEN)** Harden races surfaced; ensure losers never overwrite
  or patch; errors are `HitlStoreError`; unrelated records intact.

### S1-T8 — Slice 1 exports, docs, and verification (F5/F10)

- [ ] **S1-T8.1** Lock and export `STORE_VERSION = 2` in `src/index.mjs` and
  `src/hitl-store.mjs`; export `isDecisionResolved` if added in Slice 1; legacy
  v1 single-file parser remains read-only-import compatible only (no v1 write
  path).
- [ ] **S1-T8.2** Verify `src/bridge.mjs`, `src/hitl-callback.mjs`,
  `src/decision-send.mjs`, `src/mcp-server.mjs` work unchanged against new
  store (existing tests stay green; no receipt API yet in Slice 1).
- [ ] **S1-T8.3** Update `docs/protocol.md` §3 store section (immutable revision
  files, sha256 filenames, generation files, pure-read path, clean cutover
  runbook, rollback caveat, reverified compaction), `README.md`, and
  `CHANGELOG.md`. Include cutover procedure with stop/drain of legacy bridge
  (e.g. `launchctl kickstart -k` after drain) and explicit no-concurrent-v1/v2
  statement.
- [ ] **S1-T8.4** Verification gate: `npm test` (baseline + new tests pass),
  `npm run check:leaks` (0 findings), `npm pack --dry-run --json` (52 files, no
  `specs/`), `loopx-flow doctor` (exit 0), `loopx-flow pre-review --l0-only
  --json` (exit 0, 0 violations), and a temp-fixture clean-cutover migration
  check (legacy copy imported once; legacy untouched; no real runtime state).

---

## Slice 2 — Tri-State Receipt, Guard Matrix, Second Patch, CLI + MCP + Docs

### S2-T1 — State machine, terminal guard order, execution_id truth table (F6/F8)

- [ ] **S2-T1.1 (RED)** Add `test/hitl-receipt.test.mjs`:
  - `resolved → applied`, `resolved → failed`;
  - repeat truth table: same outcome + equal `execution_id` (including both
    `null`) → `{ok:true,idempotent:true,already:true}` no write/no rev bump;
    same outcome + not equal (incl. `null` vs `"exec-1"`) →
    `{ok:false,reason:'execution_conflict'}` no write; opposite outcome →
    `already_applied`/`already_failed` no write;
  - **full 9-status × mutation-method guard matrix (F6)** including
    `applied`/`failed` with `expires_at` in the past: every method
    (`resolve`, `beginProcessing`, `commitResolved`, `rollbackPending`,
    `markExpired`, `invalidate`, `cancel`, `recordExecution`,
    `recordExecutionPatch`, `reclaimStaleProcessing`) rejects terminal status
    by terminal reason BEFORE expiry/lease; terminal record never becomes
    `expired`, never mutates;
  - `pending`/`processing`/`expired`/`invalidated`/`cancelled` receipt reports →
    `not_resolved`; unknown id → `not_found`;
  - validation failures (bad types, bad `execution_id`, overlong, control
    chars/newlines) → `invalid_execution`, no write;
  - legacy record without `execution` reads `execution:null` and can be
    marked;
  - barrier child processes concurrent `applied` vs `failed` on same
    `resolved` record → exactly one winner, other gets conflict, one rev
    published.
- [ ] **S2-T1.2 (GREEN)** Implement `recordExecution`, `markApplied`,
  `markFailed`, `recordExecutionPatch`, `getStatus`, `isDecisionResolved`,
  unified guard-order helper, extended terminal set, reasons
  `execution_conflict` etc.

### S2-T2 — Card renderers

- [ ] **S2-T2.1 (RED)** Extend `test/hitl-card.test.mjs`:
  - `renderAppliedDecisionCard` / `renderFailedDecisionCard`: title prefixes,
    locked (no buttons/forms), `✅ 已执行` / `⚠️ 执行失败`, choice label,
    escaped/truncated summary (≤500), fallback failure text, timestamps;
  - markdown/HTML injection escaped; CR/LF stripped; no stack traces;
    deterministic given `info.at`.
- [ ] **S2-T2.2 (GREEN)** Implement renderers reusing existing helpers; export
  from `src/index.mjs`.

### S2-T3 — Callback handler receipt awareness

- [ ] **S2-T3.1 (RED)** Extend `test/hitl-callback.test.mjs`:
  - click on `applied`/`failed` record returns matching locked card + toast
    with zero store write, zero webhook forward, zero dedupe entry;
  - late background `commitResolved` refusal when record became
    `applied`/`failed` renders receipt card;
  - existing callback tests unchanged.
- [ ] **S2-T3.2 (GREEN)** Update terminal branches + commit-refusal rendering.

### S2-T4 — Service layer, scrubbing boundary/order (F9)

- [ ] **S2-T4.1 (RED)** Tests in `test/decision-send.test.mjs`:
  - `updateDecisionExecution` transitions, best-effort patch, dry-run preview,
    idempotent repair repatch, metadata updates;
  - **scrub-before-validate (F9)** at both layers:
    - direct `HitlRecordStore` calls with `Bearer xyz`, `token=abc`,
      `https://...` URL, injected `scrubber` secrets → persisted value is
      `[REDACTED]`; scrub happens before length/control check: long secret
      shrinking under 500 accepted, short expansion (`[REDACTED]`) pushing over
      500 rejected, multiline/control char rejected after scrubbing;
    - service layer with loaded config secrets scrubs `summary`,
      `reported_by`, `patch_error` before store;
    - patch error single-line normalization then scrub; result JSON/state/card
      contain no raw secret/token/URL/stack;
  - `getDecisionStatus` pure-read projection: zero disk writes (no mkdir/
    import/marker/compaction) even on legacy-only store; missing record
    envelope; no credential/sdk calls.
- [ ] **S2-T4.2 (GREEN)** Implement `updateDecisionExecution`,
  `getDecisionStatus`, scrubbing pipeline (service + store `scrubber`
  injection + built-in redaction), first-line patch error handling.

### S2-T5 — CLI flags (`--apply`, `--fail`, `--status`, `--summary`, etc.)

- [ ] **S2-T5.1 (RED)** Extend CLI tests:
  - parsing + mutual exclusion matrix; `--summary`/`--execution-id`/
    `--reported-by` only with `--apply`/`--fail`;
  - validation exit 2 (blank/overlong/control chars/bad id); scrub-before-
    validate length order test;
  - `--apply`/`--fail` live JSON success/idempotent/conflict
    (`EXECUTION_CONFLICT`)/not-found/not-resolved exit codes;
  - `--dry-run` preview card, zero store mutation/credentials;
  - `--status` pure-read pure output, found/not-found exits, injected env/sdk
    loaders NOT called, zero filesystem writes;
  - `DECISION_SEND_USAGE` includes new flags.
- [ ] **S2-T5.2 (GREEN)** Implement parsing/validation/main branches and usage.

### S2-T6 — MCP tools (`mark_decision_applied`, `mark_decision_failed`, `get_decision_status`)

- [ ] **S2-T6.1 (RED)** Extend `test/mcp-server.test.mjs`:
  - `tools/list` = 9 tools, exact names, strict schemas
    (`additionalProperties:false`, required `request_id`);
  - mark applied/failed success/idempotent/conflict incl
    `EXECUTION_CONFLICT`/not-found/not-resolved envelopes, scrubbed
    single-line messages, extra-field rejection;
  - `dry_run:true` credential-free preview;
  - `get_decision_status` zero-credential, zero-network, zero-disk-write read;
  - secret scrubbing in summary/patch error in JSON-RPC response and persisted
    store; existing 6 tools unchanged.
- [ ] **S2-T6.2 (GREEN)** Implement schemas, `MCP_TOOLS`, handlers, error
  mapping, updated `initialize` instructions.

### S2-T7 — Docs, Skill, drift sync

- [ ] **S2-T7.1** Update `docs/protocol.md`: receipt lifecycle, status enum,
  `execution` shape, `execution_id` truth table + non-fencing statement,
  scrubbing order, clean cutover reference, CLI flags, MCP tools, pure-read
  status.
- [ ] **S2-T7.2** Update `README.md` feature bullets/CLI examples/MCP tools/
  store notes and `CHANGELOG.md` entry.
- [ ] **S2-T7.3** Update `skills/agent-lark-ui/SKILL.md` routes; keep
  `test/skill-drift.test.mjs` green.
- [ ] **S2-T7.4** `npm run check:leaks` 0 findings; docs free of banned
  operational identifiers.

### S2-T8 — Slice 2 integration verification

- [ ] **S2-T8.1** `npm test` all green (report exact count vs 480 baseline).
- [ ] **S2-T8.2** `npm run check:leaks` → 0 findings.
- [ ] **S2-T8.3** `npm pack --dry-run --json` → 52 files, zero `specs/`.
- [ ] **S2-T8.4** `loopx-flow doctor` exit 0; `loopx-flow pre-review
  --l0-only --json` exit 0, 0 violations.
- [ ] **S2-T8.5** End-to-end temp-store smoke: send → click → webhook 2xx →
  resolved → `--fail`/`--apply` → second patch card; verify no
  `.lock`/`.reclaim`/`.claim` artifacts and pure-read `--status` before/after
  performs zero writes.

---

## Dependency order (within and across slices)

```
Phase 0 (this spec PR): 00..05 capsule (no production code)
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

## Phase 0 checklist (this PR)

- [x] Branch `feat/tri-state-receipt-per-request-store-spec` from
  `origin/main` (`ffb251f`).
- [x] 6-file capsule under `specs/features/tri-state-receipt-and-per-request-store/`.
- [x] Zero production code changes (`src/`, `bin/`, `test/`, `package.json`,
  `skills/`, `README.md` untouched).
- [x] No registry, version, Gate approval, or merge side effects.
- [ ] Human Gate 1 review and approval (pending — not self-approved).
