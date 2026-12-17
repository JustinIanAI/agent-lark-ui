# 03 — Tasks & Slice Plan

- **Feature**: `tri-state-receipt-and-per-request-store`
- **Status**: PLANNED (implementation blocked on Gate 1 approval of `04-contract.md`; Round 1 F1–F10, Round 2 R2-F1..R2-F5, and Round 3 edges — post-link highest-revision re-scan; duplicate-unbound-`r000001` race + no generation pruning — reflected)
- **Branch base**: `ffb251f80716eb9cbd67b5674bf31ce92fcb1eaf` (`v0.6.0`)
- **Phase 0 scope**: this capsule only; all tasks below are **unchecked / not started**.

## 0. Delivery slices

| Slice | Goal | Entry criteria | Exit criteria |
|---|---|---|---|
| **Slice 1** | Immutable monotonic per-request revision store (all active revision slots retained), sha256 hex filenames, kernel-atomic `linkSync` CAS with mandatory post-link highest-revision re-scan, register-first subject-generation supersede with bound-only `Gmax` (never-pruned generation files), clean-cutover import + pure-read path, tombstone-fenced reverified compaction, lock/`.reclaim` removal | Gate 1 approved; Phase 0 spec merged | All 480 baseline behaviours preserved (layout tests updated intentionally); new revision/CAS/barrier/post-link-rescan/register-first/duplicate-unbound-race/no-generation-pruning/crash-point/subject-generation/pure-read/migration/tombstone-compaction tests green; no `.lock`/`.reclaim`/`.claim` in source or runtime artifacts; leak scan 0; pack 52 files no `specs/`; L0 pre-review clean |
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
  - every transition produces rev `k+1` file; **all revision files
    `r000001..r(k)` stay intact for the active lifecycle** (no opportunistic
    or slot-recycling unlink; R2-F1); lagging writer target always yields
    `EEXIST` (never `ENOENT`), readers never see a missing active slot;
  - on `EEXIST` loser re-reads and returns state-derived result / `conflict`;
    it never overwrites and never reports `changed:true`;
  - **post-link highest-revision re-scan (Round 3)**: after any successful
    `fs.linkSync(tmp, r-<hash>.r<target>.json)`, writer immediately re-scans
    `r-<hash>.r*.json`; if `max_rev === target` (no `compacted` tombstone `>
    target`) it may return `ok:true`; if a higher revision or `compacted`
    tombstone exists (simulated via injected hook/lagging fixture), it MUST
    return `{ok:false, reason:'compacted'}` (highest is tombstone) or
    `{ok:false, reason:'revision_conflict'}` (higher active rev) — never
    `ok:true`, no `changed:true`, no card patch; dominating revision intact;
    MAY unlink only its own just-linked `r<target>` after verifying
    `max_rev > target`, or leave it dominated.
- [ ] **S1-T2.2 (GREEN)** Implement `publishRevision` (temp+`linkSync`, no
  rename onto rev path) with mandatory post-link highest-revision re-scan,
  guard evaluation with single publish attempt, `EEXIST`
  re-read mapping, dominated-publish fail-closed mapping, no retry loop, no
  active-revision unlinking, `write_id`, temp `0600`/dir `0700`.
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

### S1-T4 — Store pure-read path vs write-path clean-cutover migration (F5/F7)

Scope note (R2-F5): Slice 1 only exercises `HitlRequestStore` pure reads
(`constructor`, `get`, `list`, `getStatus`) and does not write or test CLI
`--status` / MCP `get_decision_status` (Slice 2 tasks S2-T4/S2-T5/S2-T6).

- [ ] **S1-T4.1 (RED)** Tests:
  - **zero-write store reads**: constructor/get/list/getStatus never create
    `<store>.d/`, never write temp/marker, never import legacy, never compact.
    Assert directory listing/mtimes and nonexistence of `.d`/marker
    before/after reads on (a) legacy-only store, (b) empty store path, (c) v2
    store;
  - legacy v1 fixture read via pure reads returns records merged in memory
    with `execution:null`; no v2 files created;
  - write path (e.g. `register`/`resolve`/`beginProcessing`) triggers lazy
    import of all missing legacy records to rev1 with `store_version:2`,
    preserving fields and not overwriting existing revision files; re-run
    idempotent;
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

### S1-T5 — Register-first subject supersede with bound-only Gmax (F4/R2-F2)

- [ ] **S1-T5.1 (RED)** Tests:
  - generation files `s-<subject_sha256_hex>.g<6digit>.json` allocated
    atomically via `linkSync`; sequential sends get `G`, `G+1`; rev 1 is
    `pending` with `subject_generation:null`, rev 2 binds
    `subject_generation:G`;
  - **register-first**: duplicate `request_id` (`r000001` already exists)
    with bound `subject_generation` does NOT allocate a new generation file;
    returns idempotent existing record and reconciles only strictly older
    pending cards (`bound subject_generation < G_existing`);
  - higher bound generation invalidates pending/processing records with bound
    `subject_generation < Gmax` only; never touches `>= Gmax`; legacy/null
    bound treated as 0;
  - **bound-only Gmax**: orphan `s-*.gG.json` whose referenced request has
    missing/null/mismatched `subject_generation` is ignored by `Gmax`; it never
    causes invalidation or self-supersede;
  - **barrier test (F4)**: two child processes concurrently send same
    `subject_id` with different revisions behind a start barrier; assert
    strictly one pending record (highest bound generation `G2`) and one
    invalidated record (`G1`, `superseded_by` = G2 request), never both
    invalidated, never both pending;
  - **concurrent duplicate `request_id` barrier (R2-F2)**: N children call
    `registerAndSupersede` with the SAME `request_id`/subject behind a
    barrier; exactly one `r000001` creator, only one generation file bound,
    no extra generation files allocated by losers, exactly one pending record;
  - **duplicate unbound-`r000001` race (Round 3)**: barrier test with two (or
    N) concurrent duplicate `registerAndSupersede` callers hitting an unbound
    `r000001` (`subject_generation:null`, e.g. CP1 state): both may allocate
    distinct `s-*.g*` files, but **exactly one** wins `linkSync` on
    `r000002.json` (binding `G_winner`); every loser receives `EEXIST` on
    `r000002.json`, re-reads `r000002.json`, adopts `G_winner` to run
    idempotent reconciliation, and leaves its unreferenced `g` file as an
    inert orphan; assert the orphan file still exists untouched, is ignored
    by bound-only `Gmax`, and causes no false invalidation;
  - **no generation pruning (Round 3)**: no code path or write cleanup ever
    deletes any `s-<subjectHash>.g*.json` file (snapshot generation filenames
    before/after writes, compaction, cleanup, and orphan scenarios — identical
    set); generation numbers are never reused;
  - **3 crash-point fixtures (R2-F2)**:
    - CP1: rev 1 exists with `subject_generation:null` (crash before
      generation/bind) → retry allocates/binds one generation and reconciles;
    - CP2: orphan `s-*.gG.json` exists but referenced rev 1 unbound (crash
      before rev 2 bind) → orphan ignored by bound-only `Gmax`; retry binds a
      fresh `G`; no false invalidation;
    - CP3: rev 2 bound at `G` exists but older pending cards not yet
      invalidated → idempotent duplicate retry reads bound `G` and reconciles
      strictly older pending cards once; no duplication/loss;
  - late-registering lower bound generation sees `Gmax > G` and
    self-invalidates.
- [ ] **S1-T5.2 (GREEN)** Implement register-first rev1 publish → on EEXIST
  read existing (bound → reconcile older/idempotent; null → recover); allocate
  generation (candidate from highest filename generation +1, bounded retry on
  `EEXIST`), bind via rev 2 (or next rev) `linkSync` (with post-link re-scan),
  on `r000002.json` `EEXIST` adopt the winner's bound `G_winner` for
  idempotent reconciliation leaving own orphan `g` file untouched (never
  pruned), bound-only `Gmax` computation, self-supersede + scan-invalidate
  strictly older bound generations, `superseded_by`/`invalidated_reason`/
  `invalidated_at` updates, result list for existing card patch loop; no
  generation deletion or pruning anywhere.

### S1-T6 — Tombstone-fenced compaction, cleanup, corruption, permissions (F10/R2-F3)

- [ ] **S1-T6.1 (RED)** Tests:
  - **terminal retention threshold**: `terminalCount > 2000` triggers
    write-path compaction; `terminalCount` counts only terminal records
    (`resolved`/`applied`/`failed`/`expired`/`invalidated`/`cancelled`);
    **mixed `1500 pending + 1000 terminal` fixture asserts NO compaction, NO
    tombstones, NO unlinks**; a >2000-terminal fixture (with >60s age) selects
    oldest eligible candidates up to `excess = terminalCount - 2000`;
    pending/processing never tombstoned;
  - **eligibility/grace**: eligible truly-final statuses `applied`/`failed`/
    `invalidated`/`cancelled`/`expired`; `resolved` NOT eligible until past
    `RESOLVED_COMPACT_MIN_AGE_MS` (24h); terminal record updated within
    `COMPACT_MIN_AGE_MS` (60s) never pruned;
  - **re-verify race (F10)**: between ranking and tombstone publish, candidate
    is updated/changed (new rev, `updated_at` changed, or status changed) via
    injected hook → re-read detects mismatch and skips (zero over-pruning);
  - **atomic tombstone fence (R2-F3)**:
    - eligible candidate at verified highest rev `k` → tombstone
      `r-<hash>.r<k+1>.json` `{status:'compacted', compacted_at}` published
      with `fs.linkSync` FIRST; only then exact enumerated old files
      `r-<hash>.r000001.json .. r-<hash>.r<k>.json` unlinked; tombstone
      `r<k+1>` retained; **no wildcard `r*.json` deletion** (assert by
      planting/observing no glob call and that a non-enumerated file is
      untouched);
    - **concurrent receipt race**: inject a writer publishing `k+1` (`applied`
      or `recordExecutionPatch`) before compaction's tombstone `linkSync` →
      compaction gets `EEXIST` and aborts for that request; receipt revision
      survives intact, zero lost receipts;
    - **lagging writer race**: after tombstone `r<k+1>` wins, a writer that
      computed old `k` and tries to publish `k+1` gets `EEXIST`, re-reads
      `status:'compacted'`, fails closed (`compacted`), zero resurrection;
    - **post-link re-scan for tombstone publish (Round 3)**: after tombstone
      `linkSync` succeeds, compaction re-scans and verifies `max_rev ===
      k+1`; if a higher revision exists it aborts without unlinking old revs
      and reports fail-closed;
    - **lagging lower-slot writer after compaction (Round 3)**: after
      tombstone `r<k+1>` is published and `r000001..r<k>` unlinked, a lagging
      writer that had computed an older target `≤ k` (slot now free) may win
      `linkSync` on that lower slot; assert its mandatory post-link re-scan
      sees `max_rev = k+1` (`compacted`) `> target` and returns `{ok:false,
      reason:'compacted'}`, NEVER `ok:true`/`changed:true`, leaves the
      `r<k+1>` tombstone intact, does not patch a card, and may unlink only
      its own just-linked `r<target>` after verifying `max_rev > target` (or
      leave it dominated since readers strictly pick `max_rev`); readers
      still treat the request as absent;
    - **no generation pruning (Round 3)**: snapshot all `s-*.g*.json`
      generation files before/after compaction, cleanup, and orphan scenarios
      → exact same set on disk; generation numbers never reused;
    - **crash between tombstone and unlink**: reopen/read treats record as
      absent (compacted); next write-path cleanup unlinks enumerated revs
      `< tombstoneRev`, never tombstone; no resurrection;
  - pure reads on a compacted request return `get:null`, `getStatus
    found:false`, omitted from `list`; writes return reason `compacted`;
  - orphan `.tmp-*` >10 min removed during write cleanup only (read path
    leaves them untouched); no `.claim` artifacts;
  - corrupt revision file throws `HitlStoreError` `/corrupt/i` on read/mutation/
    list; no fallback to lower rev;
  - POSIX modes: file `0600`, dir `0700`.
- [ ] **S1-T6.2 (GREEN)** Implement terminalCount threshold, eligible/grace
  ranking, re-read verification, tombstone envelope + temp + `linkSync` FIRST
  + post-link re-scan (abort before unlink if not highest), `EEXIST` abort,
  exact enumerated `r000001..r<k>` unlink (no wildcard), retained tombstone,
  write-only orphan temp cleanup (never generation files), fail-closed
  corruption, modes, dominated lower-slot fail-closed mapping.

### S1-T7 — Multi-process barriers, crash safety, no lock artifacts (F1/F3/F4/R2-F1/R2-F3/Round 3)

- [ ] **S1-T7.1 (RED)** Spawn real child processes:
  - concurrent register/resolve on **different** request ids → all preserved,
    zero lost updates;
  - barrier concurrent `beginProcessing` on **same** id → exactly one winner;
  - barrier concurrent duplicate `request_id` `registerAndSupersede` on same
    subject → exactly one `r000001` creator and one bound generation, losers
    idempotent; plus barrier concurrent duplicate `registerAndSupersede` on an
    unbound `r000001` → exactly one wins `r000002.json` (`G_winner`), losers
    adopt `G_winner`, loser orphan `g` files never pruned;
  - barrier concurrent `applied` vs `failed` receipts (fixture/store helper if
    Slice 2 methods absent; or moved/duplicated in Slice 2) → exactly one
    terminal winner, loser `already_*`/`execution_conflict`/conflict;
  - barrier concurrent compaction tombstone vs receipt/patch writer targeting
    the same slot `k+1` → exactly one publisher wins: receipt wins ⇒
    compaction aborts (zero lost receipts); tombstone wins ⇒ receipt fails
    closed `compacted` (zero resurrection);
  - barrier lagging lower-slot writer after compaction tombstone `r<k+1>` and
    `r1..rk` unlink → lower-slot `linkSync` may succeed, but post-link
    re-scan returns `{ok:false, reason:'compacted'}` (never `ok:true`),
    tombstone intact, readers see absent;
  - kill child mid-publish / leave orphan temp → reopen reads previous or new
    complete rev, never corrupt/partial; all active revision slots still
    present;
  - after all runs: store directory has zero `*.lock`, `*.reclaim`, `*.claim`.
- [ ] **S1-T7.2 (GREEN)** Harden races surfaced; ensure losers never overwrite
  or patch; errors are `HitlStoreError`; unrelated records intact.

### S1-T8 — Slice 1 exports, docs, and verification (F5/F10/R2-F1/R2-F3)

- [ ] **S1-T8.1** Lock and export `STORE_VERSION = 2` in `src/index.mjs` and
  `src/hitl-store.mjs`; export `isDecisionResolved` if added in Slice 1; legacy
  v1 single-file parser remains read-only-import compatible only (no v1 write
  path).
- [ ] **S1-T8.2** Verify `src/bridge.mjs`, `src/hitl-callback.mjs`,
  `src/decision-send.mjs`, `src/mcp-server.mjs` work unchanged against new
  store (existing tests stay green; no receipt API yet in Slice 1).
- [ ] **S1-T8.3** Update `docs/protocol.md` §3 store section (immutable revision
  files retained `r000001..r(k)` for active lifecycle, mandatory post-link
  highest-revision re-scan and dominated-publish `compacted`/`revision_conflict`,
  sha256 filenames, register-first generation files + bound-only `Gmax`,
  duplicate unbound-`r000001` race, generation files never deleted/pruned,
  pure-read path, clean cutover runbook, rollback caveat, terminal-threshold
  tombstone-fenced compaction), `README.md`, and `CHANGELOG.md`. Include cutover procedure with
  stop/drain of legacy bridge (e.g. `launchctl kickstart -k` after drain) and
  explicit no-concurrent-v1/v2 statement.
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
  - **full 9-status × mutation-method guard matrix (F6/R2-F4)** including
    `applied`/`failed` with `expires_at` in the past: **default rejects ALL
    terminal statuses BEFORE expiry/lease, with ONLY THREE explicit
    exceptions**:
    (a) `recordExecution` transitioning `resolved → applied|failed`;
    (b) `recordExecution` idempotent replay matching `(status, execution_id)`
    (both `null` equal);
    (c) `recordExecutionPatch` updating patch metadata (`card_patched_at`/
    `card_patch_error`) on `applied`/`failed`.
    Assert exact per-method expected reason codes across the 9 statuses:
    `resolve` / `beginProcessing` / `commitResolved` / `rollbackPending` on
    `resolved`/`applied`/`failed`/`expired`/`invalidated`/`cancelled` →
    `already_resolved` / `already_applied` / `already_failed` / `expired` /
    `invalidated` / `cancelled`; `markExpired` on those → `already_resolved` /
    `already_applied` / `already_failed` / `already_expired` / `invalidated` /
    `cancelled`; `invalidate` on `invalidated` and `cancel` on `cancelled`
    return existing `{ok:true}` no-op with zero writes (not a mutation), other
    terminal reasons match the table; `recordExecution` on expired/invalidated/
    cancelled (and pending/processing) → `not_resolved`; `recordExecutionPatch`
    on every status except applied/failed → `not_resolved`; `reclaimStaleProcessing`
    skips terminal records with zero writes; terminal record never becomes
    `expired`, never mutates; `compacted` tombstone rejects every method with
    `compacted` (zero writes);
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
  - `getDecisionStatus` pure-read projection (moved from S1 per R2-F5): zero
    disk writes (no `.d/` mkdir, no temp/marker, no legacy import, no
    compaction) even on legacy-only or empty store; full projection/found/
    not-found envelopes; no credential/sdk calls, no network;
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
  - `--status` (moved from S1 per R2-F5): pure-read JSON output, found/
    not-found exits, injected env/sdk loaders NOT called, zero filesystem
    writes (no `.d/` mkdir, markers, import, or compaction) on legacy-only/
    empty/v2 stores; compacted tombstone reported not found;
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
  - `get_decision_status` (moved from S1 per R2-F5): zero-credential,
    zero-network, zero-disk-write read (no `.d/` mkdir, markers, import, or
    compaction); compacted tombstone reported not found;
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
