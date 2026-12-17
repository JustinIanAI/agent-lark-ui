# 05 — Quality & Verification Evidence

- **Feature**: `tri-state-receipt-and-per-request-store`
- **Status**: Phase 0 spec-anchor evidence captured (Round 1 F1–F10, Round 2 R2-F1..R2-F5, and final 2 Round 3 edges closed); Slice 1 implementation evidence **CAPTURED**; PR #4 Codex Round 1 closure R4-F1/R4-F2 **CAPTURED**; Slice 2 implementation evidence **PENDING_EXECUTION**
- **Branch**: `feat/tri-state-receipt-per-request-store-spec`
- **Base**: `ffb251f80716eb9cbd67b5674bf31ce92fcb1eaf` (`v0.6.0`)
- **Date**: 2026-12-17
- **04-contract.md raw SHA-256**: `91efd6d4bfe29ce5f8cfbd08fe7e76a1131580854c60cb00d82b887dacfe9f44`

This file records only commands actually executed and their observed output.
Unrun Slice 2 evidence is explicitly marked `PENDING` / `NOT_RUN` and must
be replaced with real captured command output during implementation. No Gate 1 or
Gate 2 approval is claimed here.

## 0.1 Round 2 review closure (R2-F1..R2-F5, `#issuecomment-7799568152`)

| Finding | Severity | Closure in revised capsule |
|---|---|---|
| **R2-F1** never recycle active CAS slots | P0 | Removed active-lifecycle pruning of `r000001..r(latest-1)`; ALL revision files `r000001..r(k)` stay intact throughout the active lifecycle (~3–6 small ~1 KB files per request), so a lagging writer targeting `r(k)` always gets `EEXIST` and readers never hit `ENOENT` on active requests (`REQ-TRI-011/012`, ADR-TRI-005, `02-design.md` §3.4/§8.3, S1-T2/S1-T7, AC-1/AC-2). |
| **R2-F2** register-first idempotency + bound-only `Gmax` | P1 | `registerAndSupersede` publishes `r000001` (`subject_generation:null`) FIRST via `linkSync`; on `EEXIST` no new generation is allocated — existing bound generation is used to reconcile strictly older pending cards, then idempotent return. Only new/unbound rev1 allocates `s-*.gG.json` and binds `subject_generation:G` at rev2. `Gmax` counts ONLY generation files whose referenced request has matching bound `subject_generation === G` (orphan mid-crash `s-*` ignored). Concurrent duplicate `request_id` barrier + CP1/CP2/CP3 crash-point tests added (`REQ-TRI-014`, ADR-TRI-008, `02-design.md` §8.5, S1-T5, AC-6). |
| **R2-F3** atomic tombstone fence for compaction + threshold clarification | P1 | `2000` clarified as terminal record retention threshold (`terminalCount > 2000`; mixed `1500 pending + 1000 terminal` triggers NO compaction). Eligible candidates exclude `resolved` until past 24h long grace and require ≥60s age. Compaction publishes immutable tombstone `r<k+1>` (`status:'compacted'`, `compacted_at`) via `fs.linkSync` FIRST: `EEXIST` from concurrent `applied`/`recordExecutionPatch` aborts cleanly (zero lost receipts); success fences lagging writers (`compacted`, zero resurrection); then unlinks ONLY exact enumerated `r000001..r<k>` (never wildcard `r*.json`), retaining the ~80-byte tombstone (`REQ-TRI-013/015`, ADR-TRI-008, `02-design.md` §8.6, S1-T6/S1-T7, AC-7/AC-8). |
| **R2-F4** terminal guard explicit exceptions | P2 | `REQ-TRI-003`, ADR-TRI-002, `02-design.md` §4.2, `03-tasks.md` S2-T1.1 and AC-9 now state default reject ALL terminal statuses BEFORE expiry/lease with ONLY THREE explicit exceptions: (a) `recordExecution` `resolved → applied|failed`; (b) `recordExecution` idempotent replay matching `(status, execution_id)`; (c) `recordExecutionPatch` metadata update (`card_patched_at`/`card_patch_error`) on `applied`/`failed`; plus exact per-method reason-code tables (incl. same-target invalidate/cancel no-ops, `not_resolved` for other receipt paths, `reclaimStaleProcessing` skip, `compacted` tombstone). |
| **R2-F5** Slice 1/2 task alignment + PR #3 body sync | P2 | `--status` / `get_decision_status` RED test assertions moved out of `03-tasks.md` S1-T4.1 into Slice 2 S2-T4/S2-T5/S2-T6; Slice 1 tests stay strictly within Slice 1 write scope (store pure reads only). PR #3 description updated via `gh pr edit 3` to final `r-<sha256_hex>.rNNNNNN.json` + tombstone compaction + Clean Cutover design, exact new HEAD SHA, and new `04-contract.md` raw SHA-256. |

## 0.2 Round 3 review closure (final 2 edges, `#issuecomment-7800113669`)

Codex Round 3 (`group/deepseek-flash`) confirmed `R2-F1`, `R2-F4`, and
`R2-F5` closed and left only these 2 edges; both are closed in the capsule:

| Edge | Closure in revised capsule |
|---|---|
| **Post-`linkSync` highest-revision re-scan** | Every mutation that succeeds at `fs.linkSync(tmp, r-<hash>.r<target>.json)` (every write method and the compaction tombstone publish) MUST immediately re-scan `r-<hash>.r*.json` and verify `<target>` is strictly the highest revision (`max_rev === target` and no `compacted` tombstone exists at `> target`). If a higher revision `> target` or `compacted` tombstone exists (e.g. a lagging writer recreated a lower slot `≤ k` after compaction published `r<k+1>` `compacted` and unlinked `r1..rk`), the writer MUST NOT report `ok:true`: it returns `{ok:false, reason:'compacted'}` (highest is tombstone) or `{ok:false, reason:'revision_conflict'}` (higher active rev) and leaves the dominating revision/tombstone intact (optionally unlinking only its own just-linked `r<target>` file after verifying `max_rev > target`, or leaving it dominated since readers strictly pick `max_rev`). Specified in `REQ-TRI-012/013/015`, ADR-TRI-005/008, `02-design.md` §3.4/§8.3/§8.6/§9/§10, `03-tasks.md` S1-T2/S1-T6/S1-T7, AC-2/AC-7/AC-8; barrier test for lagging lower-slot writer after compaction added. |
| **Duplicate unbound `r000001` race & no generation pruning** | Optional orphan pruning of `s-<sub_hash>.g*.json` removed completely (no code path or write cleanup ever deletes a generation file, so generation numbers can NEVER be reused; orphan generations stay inert and are ignored by bound-only `Gmax`). Explicit race: even if two concurrent duplicate `registerAndSupersede` calls both see `r000001` with `subject_generation: null` and allocate distinct `s-*.g*` files, EXACTLY ONE wins `fs.linkSync` on `r000002.json` (binding `G_winner`); the loser receives `EEXIST` on `r000002.json`, re-reads `r000002.json`, adopts `G_winner` to run idempotent reconciliation, and leaves its unreferenced `g` file as an inert orphan (ignored by bound-only `Gmax`, never pruned). Specified in `REQ-TRI-014/015`, ADR-TRI-008, `02-design.md` §3.4/§8.5/§8.6/§9/§10, `03-tasks.md` S1-T5/S1-T6/S1-T7/S1-T8, AC-6/AC-7/AC-8; barrier test for concurrent duplicate `registerAndSupersede` hitting unbound `r000001` added. |

## 0. Round 1 review closure (F1–F10, `#issuecomment-7798914519`)

Spec revision committed on the existing PR #3 branch (new commit, no amend,
no production code changes, no registry mutation). All ten findings addressed
in the capsule:

| Finding | Severity | Closure in revised capsule |
|---|---|---|
| **F1** racy check-then-rename CAS + separate claim file | P0 | Replaced with immutable monotonic revision files `r-<sha256_hex>.r000001.json`, published atomically via unique `wx` temp + `fs.linkSync(tmp, targetRev)` (kernel-exactly-one writer per `(request_id, k+1)`); losers get `EEXIST`, re-read, derive state result; no check-then-rename, no claim file (`REQ-TRI-011/012`, `02-design.md` §8.3–8.4, `03-tasks.md` S1-T1/S1-T2/S1-T3/S1-T7). |
| **F2** base64url case-folding ambiguity | P1 | Filenames now lowercase SHA-256 hex `r-<64-hex>.r<6digit>.json`; readers verify `sha256_hex(record.request_id)` matches prefix; explicit `aaa` vs `aaG` and `req_abc` vs `req_abC` tests (`REQ-TRI-011`, S1-T1.1, AC-5). |
| **F3** `.lock`/`.reclaim` + claim removal | P1 | Zero lock/reclaim/claim files or helpers; lease state stored in revision record; processing claim via revision CAS; barrier tests for concurrent `beginProcessing` and applied-vs-failed (`REQ-TRI-012`, S1-T3, S1-T7, AC-3/AC-8). |
| **F4** same-subject supersede nondeterminism | P1 | Immutable subject generation files `s-<sha256_hex(subject_id)>.g<6digit>.json`; request carries `subject_generation: G`; invalidate only `subject_generation < Gmax` (never `>= Gmax`); self-invalidate if `Gmax > G`; concurrent same-subject barrier test (`REQ-TRI-014`, `02-design.md` §8.5, S1-T5, AC-6). |
| **F5** unsupported rolling coexisting v0.6 writers claim | P1 | Locked **Clean Cutover**: stop/drain legacy v0.6.0 bridge/CLI/MCP writers before v2 runs; v2 reads legacy read-only and never writes back; cutover procedure + rollback caveat documented (`REQ-TRI-017/018`, `01-decisions.md` ADR-TRI-007, `02-design.md` §9/§12, S1-T4/S1-T8, AC-19). |
| **F6** inconsistent terminal-before-expiry guard | P2 | Unified guard order across all mutation methods incl. `resolve`: existence → terminal-state rejection BEFORE `expires_at`/`lease_id` → non-terminal preconditions → validation; full 9-state × method matrix incl. `applied` past `expires_at` (`REQ-TRI-003`, `02-design.md` §4.2, S2-T1, AC-9). |
| **F7** pure-read path writes disk | P2 | Constructor + read paths do ZERO disk writes (no `.d/` creation, markers, import, compaction); legacy merged in memory; import only on write paths or `migrate()` (`REQ-TRI-005/016`, `02-design.md` §8.2/§8.7, S1-T4, S2-T4/S2-T5/S2-T6, AC-4). |
| **F8** `execution_id` idempotency truth table | P2 | Unified truth table: idempotent only when status matches AND `execution_id` equal (both `null` equals); `null` vs `"exec-1"` → `execution_conflict`; `execution_id` is receipt dedup/correlation ID, not fencing/auth; file permissions are authorization boundary (`REQ-TRI-004`, `02-design.md` §4.3, S2-T1, AC-10). |
| **F9** scrub-before-validate boundary & order | P2 | Scrub `summary`/`reported_by`/`patch_error` BEFORE length (≤500/≤128) and control-char validation at service layer (config secrets) and store layer (injected scrubber + built-in token/URL redaction); leak tests across direct store, CLI, MCP, logs, card (`REQ-TRI-007`, `02-design.md` §3.3, S2-T4, AC-17). |
| **F10** compaction safety + locked `STORE_VERSION = 2` | P2 | Compaction re-verifies candidate current highest revision still terminal and unchanged (`updated_at`, revision) after selection; 60s grace; skips changed/non-terminal/recent; write paths only; `STORE_VERSION = 2` locked in S1-T8.1 (`REQ-TRI-015`, `02-design.md` §8.6, S1-T6, S1-T8, AC-7). Round 2 R2-F3 further replaces wildcard unlink with the atomic tombstone fence and 24h resolved grace. |

Round 1 capsule files rewritten: `00-context.md`, `01-decisions.md`,
`02-design.md`, `03-tasks.md`, `04-contract.md`, `05-evidence.md` (only these
six files; unchanged production tree).

## 1. Phase 0 (Spec Anchor) — observed evidence

Environment: macOS (darwin 24.3.0), Node.js `v26.3.0`, npm `11.16.0`.

| Check | Command | Observed result | Status |
|---|---|---|---|
| Baseline tests | `npm test` | `tests 480`, `pass 480`, `fail 0` (base commit `ffb251f`; re-verified on Round 1 working state) | PASS (baseline) |
| Leak scan | `npm run check:leaks` | `check:leaks passed: 99 files scanned, 99 tracked, 0 findings` (Round 2 revised capsule) | PASS |
| Pack contents | `npm pack --dry-run --json` | `52` files; `0` entries starting with `specs/` | PASS |
| Registry without mutation | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` before; same after Round 1 revision (byte-identical) | PASS |
| LoopX doctor | `loopx-flow doctor` (exported v1.2.4 copy) | exit `0`; 1 non-blocking environment warning: branch protection missing for `single_owner` (`branch_protection_check_v0.ok=false`) | PASS (exit 0, warning noted) |
| LoopX L0 pre-review | `loopx-flow pre-review --l0-only --json` (exported v1.2.4 copy) | exit `0`; `ok: true`, `status: "passed"`, `violations: []` | PASS |
| Contract structure | LoopX `verifyContractSpec` against `04-contract.md` | `ok: true`, `errors: []`, `allowed_write_scopes_declared: true`, `zero_story: true` | PASS |
| Production tree untouched | `git diff --name-status origin/main...HEAD` + `git status --porcelain` | only the 6 `specs/features/tri-state-receipt-and-per-request-store/*.md` files; working tree clean after commit (see §1.2/§1.3) | PASS |
| Capsule file count | `find specs/features/tri-state-receipt-and-per-request-store -type f` | 6 files: `00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md`, `04-contract.md`, `05-evidence.md` | PASS |

### 1.1 Registry integrity

- Before Phase 0: `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`
- After Phase 0 (Round 0) verification:
  `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`
- After Round 1 revision verification:
  `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`
- After Round 2 revision verification:
  `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`
- After Round 3 revision verification:
  `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`
  (byte-identical; `loopx-flow doctor`/`pre-review` are read-only for this
  project and run from an exported v1.2.4 copy)

### 1.2 Round 1 final branch verification

Round 1 capsule commit: `86c2aabc3803d7457ff92f84bcae8520654aee47` on
`feat/tri-state-receipt-per-request-store-spec` (parent `7888bd0a04d2a2e4335715036f5c9f2c072e82be`,
base `origin/main` `ffb251f80716eb9cbd67b5674bf31ce92fcb1eaf`).

- `git diff --name-status origin/main...HEAD`: exactly six `M` entries under
  `specs/features/tri-state-receipt-and-per-request-store/` (`00-context.md`,
  `01-decisions.md`, `02-design.md`, `03-tasks.md`, `04-contract.md`,
  `05-evidence.md`)
- `npm test`: `tests 480`, `pass 480`, `fail 0` (exit 0)
- `npm run check:leaks`: `check:leaks passed: 99 files scanned, 99 tracked, 0 findings` (exit 0)
- `npm pack --dry-run --json`: `52` files, `0` entries starting with `specs/`
- `loopx-flow doctor`: exit `0` (1 non-blocking branch-protection warning)
- `loopx-flow pre-review --l0-only --json`: exit `0`, `ok: true`,
  `status: "passed"`, `violations: []`
- `verifyContractSpec(04-contract.md)`: `ok: true`, `errors: []`,
  `allowed_write_scopes_declared: true`, `zero_story: true`
- `04-contract.md` raw SHA-256: `a1c3f665efc12b274b7bf1e2064c7caaed46d1a089aeb453b8d42c99bdabde4d`
- `shasum -a 256 ~/.loopx/registry.global.json`: `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (unchanged)

### 1.3 Round 1 final-HEAD captured verification

Commands above were executed on the final branch HEAD (Round 1 capsule commit
`86c2aabc` plus this evidence follow-up); the follow-up records those observed
outputs without changing `04-contract.md` (its raw SHA-256 remains
`a1c3f665efc12b274b7bf1e2064c7caaed46d1a089aeb453b8d42c99bdabde4d`).
Final-HEAD re-run confirmation is reported in the `worker_done` message.

### 1.4 Round 2 final-HEAD captured verification

Round 2 capsule commit: `0b690dd60d52f1e3b2b67e172cfd9fe92c3658c7` on
`feat/tri-state-receipt-per-request-store-spec` (parent
`7f3c2267e7e7f70775a1a3b90c68228327ddfd1c`, base `origin/main`
`ffb251f80716eb9cbd67b5674bf31ce92fcb1eaf`).

- `git diff --name-status origin/main...HEAD`: exactly six `A` entries under
  `specs/features/tri-state-receipt-and-per-request-store/` (`00-context.md`,
  `01-decisions.md`, `02-design.md`, `03-tasks.md`, `04-contract.md`,
  `05-evidence.md`); no production files
- `npm test`: `tests 480`, `pass 480`, `fail 0` (exit 0)
- `npm run check:leaks`: `check:leaks passed: 99 files scanned, 99 tracked, 0 findings` (exit 0)
- `npm pack --dry-run --json`: `52` files, `0` entries starting with `specs/`
- `loopx-flow doctor`: exit `0` (1 non-blocking branch-protection warning)
- `loopx-flow pre-review --l0-only --json`: exit `0`, `ok: true`,
  `status: "passed"`, `violations: []`
- `verifyContractSpec(04-contract.md)`: `ok: true`, `errors: []`,
  `allowed_write_scopes_declared: true`, `zero_story: true`
- `04-contract.md` raw SHA-256: `013322da6c2ebb84186684636b72a38a484132bba7330ca030eebfaa459c947f`
- `shasum -a 256 ~/.loopx/registry.global.json`: `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (unchanged)
- `git status --porcelain`: empty after commit

### 1.5 Round 3 final-HEAD captured verification

Round 3 capsule commit: `27f83445a9c81c6fa49b19e63ca75b81bb203330` on
`feat/tri-state-receipt-per-request-store-spec` (parent
`ec38e26c01ae2e363c5528ab73effb47a2f28e08`, base `origin/main`
`ffb251f80716eb9cbd67b5674bf31ce92fcb1eaf`).

- `git diff --name-status origin/main...HEAD`: exactly six `A` entries under
  `specs/features/tri-state-receipt-and-per-request-store/` (`00-context.md`,
  `01-decisions.md`, `02-design.md`, `03-tasks.md`, `04-contract.md`,
  `05-evidence.md`); no production files
- `npm test`: `tests 480`, `pass 480`, `fail 0` (exit 0)
- `npm run check:leaks`: `check:leaks passed: 99 files scanned, 99 tracked, 0 findings` (exit 0)
- `npm pack --dry-run --json`: `52` files, `0` entries starting with `specs/`
- `loopx-flow doctor`: exit `0` (1 non-blocking branch-protection warning)
- `loopx-flow pre-review --l0-only --json`: exit `0`, `ok: true`,
  `status: "passed"`, `violations: []`
- `verifyContractSpec(04-contract.md)`: `ok: true`, `errors: []`,
  `allowed_write_scopes_declared: true`, `zero_story: true`
- `04-contract.md` raw SHA-256: `91efd6d4bfe29ce5f8cfbd08fe7e76a1131580854c60cb00d82b887dacfe9f44`
- `shasum -a 256 ~/.loopx/registry.global.json`: `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (unchanged)
- `git status --porcelain`: empty after commit

This evidence follow-up records the captured outputs without changing
`04-contract.md` (its raw SHA-256 remains
`91efd6d4bfe29ce5f8cfbd08fe7e76a1131580854c60cb00d82b887dacfe9f44`).
Final-HEAD re-run confirmation is reported in the `worker_done` message.

## 2. Slice 1 — verification evidence (CAPTURED)

Status: `CAPTURED` — implementation, docs, and tests committed on
`feat/tri-state-slice1-per-request-store` (`baa42a7` implementation commit
before this evidence update). All rows below are measured from commands run
in this worktree against the committed tree.

| AC | Verification method | Expected observed fact | Result |
|---|---|---|---|
| AC-1 | `npm test` new revision-layout tests | `r-<64hex>.r000001.json` per request; rev k+1 per transition; all active revisions `r000001..r(k)` retained (no recycling); disjoint mutation; immutable targets | PASS (`test/hitl-store-v2.test.mjs` S1-T1.1/S1-T1.2/S1-T2.1; tests 507, pass 507, fail 0) |
| AC-2 | Store tests + temp file injection + simulated higher-rev/tombstone | `wx` temp + `fs.linkSync` no-clobber + mandatory post-link re-scan (`max_rev === target`); EEXIST loser re-reads; lagging writer always EEXIST never ENOENT; dominated lower-slot publish returns `{ok:false, reason:'compacted'|'revision_conflict'}`, never `ok:true`; mode 0600/0700 | PASS (S1-T1.1/T1.2/T2.2/T6.1 modes/corrupt/EEXIST/dominated; 507/507) |
| AC-3 | Static source assertion + runtime directory listing + barrier `beginProcessing` children | no `.lock`/`.reclaim`/`.claim`; exactly one `ok:true` winner; lease in revision | PASS (S1-T1.3 static/runtime, S1-T3.1 8-child barrier 1 winner / 7 `already_processing`, lease fencing; 507/507) |
| AC-4 | Store pure-read zero-write tests + legacy v1 fixture migration tests | reads create no `.d/`/markers/import; write/migrate imports once; legacy bytes/inode/mtime unchanged | PASS (S1-T4.1 legacy-only/empty/v2 zero-write; lazy + explicit migrate idempotent; temp-fixture cutover: readOnly dirCreated=false, first imported 2, second skipped 2, legacyUnchanged=true, revFiles 2; 507/507) |
| AC-5 | Case-folding pair + tampered payload tests | `aaa`/`aaG`, `req_abc`/`req_abC` distinct; hash mismatch → `corrupt`, zero writes | PASS (S1-T1.2; S1-T6.1 store_version/mismatched payload corrupt fail-closed; 507/507) |
| AC-6 | Register-first + bound-only `Gmax` + duplicate-request (incl. unbound-`r000001` race)/CP1–CP3/same-subject barrier fixtures + no-generation-pruning assertion | one `r000001` creator; on unbound `r000001` both may allocate `s-*` but exactly one wins `r000002.json` (`G_winner`), loser adopts `G_winner`, inert orphan never pruned; orphan gen ignored; G1 invalidated, G2 pending; crash retries converge; generation file set never shrinks | PASS (S1-T5.1 sequential/CP1–CP3/bound-only Gmax/orphan never pruned/same-subject barrier G2 pending + G1 invalidated/duplicate bound no new gen/unbound race 1 rev2 winner/orphan snapshot unchanged; 507/507) |
| AC-7 | terminalCount mixed fixture + >2000 fixture + tombstone race/re-verify + post-link re-scan + lagging lower-slot writer barrier | 1500 pending + 1000 terminal → no compaction; tombstone `r<k+1>` linkSync first then re-scan, EEXIST aborts zero lost receipts; lagging lower-slot writer recreating `≤k` after unlink gets `{ok:false, reason:'compacted'}` (never `ok:true`), tombstone intact; exact enumerated unlink, no wildcard; 24h resolved grace; generation files never pruned | PASS (S1-T6.1 mixed 1500+1000 no tombstones; >2000 eligibility/exact 5 tombstones; re-verify skip; EEXIST receipt race abort; higher-rev re-scan abort; lagging lower-slot `compacted`; crash cleanup; orphan `.tmp-*` write-only; generation/stray untouched; 507/507) |
| AC-8 | Child-process barrier harness | no lost cross-id updates; one `beginProcessing` winner; one applied-vs-failed winner; tombstone-vs-receipt one publisher; lagging lower-slot writer post-link re-scan fail-closed; unbound-`r000001` duplicate race one `r000002` winner | PASS for Slice 1 surface (S1-T3.1/S1-T5.1/S1-T7.1 child-process barriers: 4-process disjoint register+resolve, 8-process beginProcessing, same-subject, duplicate bound/unbound, resolve-vs-invalidate one winner, kill-before-link recovery; receipt applied-vs-failed and tombstone-vs-receipt Slice 2 methods deferred per task conditional; deterministic EEXIST/post-link injections in S1-T6.1; zero lock artifacts) |
| AC-20 | `npm pack --dry-run --json`; `git diff --stat` | 52 files, no `specs/`; deps unchanged | PASS (`npm pack --dry-run --json`: 52 files, 0 `specs/`; `package.json`/lock unchanged, version 0.6.0) |
| AC-21 | `npm run check:leaks` | 0 findings | PASS (`check:leaks passed: 100 files scanned, 99 tracked, 0 findings`) |
| AC-22 | `loopx-flow doctor` / `loopx-flow pre-review --l0-only --json` | exit 0, 0 violations | PASS (`loopx-flow doctor` exit 0, 1 non-blocking branch-protection warning; `pre-review --l0-only --json` exit 0, ok true, status passed, violations []; registry SHA-256 unchanged `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`) |

### Slice 1 measured verification summary

- `npm test`: `tests 507`, `pass 507`, `fail 0` (exit 0; repeated 5× green).
  Net count vs Phase 0 `480`: 9 obsolete lock/reclaim/reclaim-race tests were
  intentionally removed with the deleted lock/reclaim/claim implementation;
  the remaining 471 baseline behavioral tests were preserved/adapted to
  revision-file layout and 36 new tests were added in
  `test/hitl-store-v2.test.mjs` (471 + 36 = 507).
- `npm run check:leaks`: exit 0, `100 files scanned, 99 tracked, 0 findings`.
- `npm pack --dry-run --json`: `52` files, `0` entries under `specs/`.
- `loopx-flow doctor`: exit 0 (2 preflight warnings, 1 non-blocking branch
  protection warning; no blocking errors).
- `loopx-flow pre-review --l0-only --json`: exit 0, `ok: true`,
  `status: "passed"`, `violations: []`.
- Temp-fixture clean-cutover migration check (isolated `os.tmpdir()` copy;
  no real runtime state): read-only pass `records 2`, `legacyExecution null`,
  `dirCreated false`; `migrate()` first `{ok:true,imported:2,skipped:0,legacy_found:true}`,
  second `{ok:true,imported:0,skipped:2,legacy_found:true}`; legacy file
  hash/inode/mtime unchanged; 2 revision files; marker
  `{version:2,legacy_fingerprint,imported_count:2,completed_at}`; imported
  `execution:null`.
- `src/index.mjs` exports `STORE_VERSION = 2`, `COMPACTED_STATUS`,
  `COMPACT_AFTER_RECORDS`, `COMPACT_MIN_AGE_MS`, `RESOLVED_COMPACT_MIN_AGE_MS`,
  `isDecisionResolved`, `HitlRequestStore`, `HitlStoreError`,
  `DEFAULT_PROCESSING_LEASE_MS`; `src/bridge.mjs`, `src/hitl-callback.mjs`,
  `src/decision-send.mjs`, `src/mcp-server.mjs`, `bin/`, `skills/`,
  `README.md`, and `package.json.version` (`0.6.0`) untouched per task
  guardrails (README intentionally not modified despite S1-T8.3).
- `~/.loopx/registry.global.json` SHA-256:
  `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`
  unchanged; no live daemon, original repo, workflow, registry, or external
  service side effects.

### Slice 1 PR #4 — Codex Round 1 closure (`R4-F1`, `R4-F2`) — HEAD `a3af4b937f37e2961466b024bea0c617e84bc111`

Codex Round 1 reviewed exact head `2d6241d2460ecefd1ea2f5168bf6dd32b7c074a2`
(`#issuecomment-7802067468`) and raised two P1 fail-closed findings, both
closed via TDD red→green in commit
`a3af4b937f37e2961466b024bea0c617e84bc111`:

- **R4-F1 — hash-validated crash cleanup before any unlink.** `#cleanupCompactedLeftovers`
  now passes `expectedHash` (the filename group hash) into `#parseRevisionText`
  for the highest revision, verifies the full tombstone envelope and
  `sha256(record.request_id) === groupHash`, then validates every lower group
  member (same hash + same `request_id`) before collecting/unlinking any old
  revision. Corrupt or hash-mismatched highest file throws `HitlStoreError`
  `/corrupt/i` with zero deletions.
  - Regression test `R4-F1 crash cleanup validates tombstone filename hash before unlinking valid lower revisions`:
    valid `r000001` for `req_victim` + crafted `r000002` with
    `record.request_id:"different_request"` and `status:"compacted"` →
    `cancel("req_victim")` throws `corrupt`; `r000001` still exists with
    byte-identical content, same inode and same mtime; crafted `r000002` remains.
    (Verified RED before fix: lower revision deleted.)
- **R4-F2 — legacy migration rev 1 post-link highest-revision re-scan.**
  `#migrateWritePath` now publishes rev 1 through the unified
  `#publishRevision(requestId, 1, record, stampMs)` path (temp + `linkSync` CAS
  + mandatory post-link highest-revision/tombstone re-scan). On domination
  migration fails closed with
  `{ ok: false, reason: 'compacted' | 'revision_conflict', imported, skipped, legacy_found: true }`,
  does not increment `imported`, leaves the tombstone intact, and writes no
  `.migration-v2.json` success marker.
  - Regression test `R4-F2 migration rev1 post-link re-scan fails closed when a higher tombstone dominates`:
    injects a valid `r000002` `compacted` tombstone via `fs.linkSync` hook right
    before migration links `r000001` → `migrate()` returns `{ok:false,
    reason:'compacted', imported:0, ...}`, never `ok:true`/`imported:1`;
    tombstone file intact (`revision:2`, `status:'compacted'`, matching
    `req_legacy_dominated`); no `.migration-v2.json` marker; legacy file bytes
    unchanged; reader `get` returns `null`. (Verified RED before fix:
    `{ok:true, imported:1}`.)
- **Round 1 verification (measured on `a3af4b9`):**
  - `npm test`: `tests 509`, `pass 509`, `fail 0` (exit 0; 507 prior + 2 new
    regression tests).
  - `npm run check:leaks`: `check:leaks passed: 100 files scanned, 100 tracked, 0 findings`.
  - `npm pack --dry-run --json`: `52` files, `0` entries under `specs/`.
  - `loopx-flow doctor`: exit 0 (same non-blocking environment/branch-protection warnings).
  - `loopx-flow pre-review --l0-only --json`: exit 0, `ok: true`,
    `status: "passed"`, `violations: []`.
  - `~/.loopx/registry.global.json` SHA-256 unchanged:
    `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`.
  - Changed files for Round 1: `src/hitl-store.mjs`,
    `test/hitl-store-v2.test.mjs`, `docs/protocol.md`, `CHANGELOG.md`, this
    evidence file; frozen `01`–`04` and files outside Slice 1 scope untouched.
    Final PR head after this evidence commit is reported in `worker_done`.

## 3. Slice 2 — planned verification evidence (NOT_RUN)

Status: `PENDING_EXECUTION` — implementation has not started (blocked on Gate 1
and Slice 1).

| AC | Verification method | Expected observed fact | Result |
|---|---|---|---|
| AC-9 | `test/hitl-receipt.test.mjs` 9-state × method guard matrix | resolved→applied/failed succeed; terminal rejected before expiry/lease incl. applied past `expires_at`; only 3 explicit exceptions + exact per-method reason codes; compacted rejects all | NOT_RUN |
| AC-10 | Idempotency truth-table tests | equal `execution_id` idempotent no-write; unequal (null vs "exec-1") → `execution_conflict`; opposite → `already_*` | NOT_RUN |
| AC-11 | Legacy record + projection + full regression | `execution:null` compat; `isDecisionResolved`; baseline green | NOT_RUN |
| AC-12 | `test/hitl-card.test.mjs` renderer tests | locked cards, escaped/truncated summaries, no stacks/controls | NOT_RUN |
| AC-13 | Service patch tests with failing/succeeding fake client | commit survives patch error; scrubbed error; retry repatches | NOT_RUN |
| AC-14 | CLI tests in `test/decision-send.test.mjs` | flags/exit codes/`EXECUTION_CONFLICT`/dry-run; pure-read `--status` zero disk writes (RED tests moved from S1 to S2-T5) | NOT_RUN |
| AC-15 | `test/mcp-server.test.mjs` | 9 tools listed; strict schemas; envelopes/scrub; pure-read `get_decision_status` no writes (RED tests moved from S1 to S2-T6) | NOT_RUN |
| AC-16 | `test/hitl-callback.test.mjs` duplicate clicks | applied/failed locked response, zero webhook re-forward | NOT_RUN |
| AC-17 | Security/scrub tests across store/CLI/MCP/log/card | path traversal rejected; scrub-before-validate; secrets `[REDACTED]`; permissions | NOT_RUN |
| AC-18 | Existing callback/protocol regression tests | `agent_hitl_v1` + `orca_hitl_v1` payloads unchanged | NOT_RUN |
| AC-19 | Docs diff + `test/skill-drift.test.mjs` | docs/SKILL synced (incl. clean cutover, revision layout) and drift test green | NOT_RUN |
| AC-20 | `npm pack --dry-run --json` | 52 files, no `specs/`, no new deps | NOT_RUN |
| AC-21 | `npm run check:leaks` | 0 findings | NOT_RUN |
| AC-22 | Full test suite + doctor + pre-review | all green, 0 violations, registry untouched | NOT_RUN |

## 4. Anti-false-green checklist

1. Every PASS entry must correspond to a command actually run in this
   repository state, with the exact observed count/exit code recorded.
2. No Slice 1/2 AC may be marked PASS before its listed test exists and passes.
3. Baseline count changes (tests, pack files, MCP tool count) must be explained
   by an intentional layout/tool addition stated in `04-contract.md`; silent
   drops in test count are failures.
4. `specs/` must never appear in `npm pack --dry-run --json` output.
5. `~/.loopx/registry.global.json` hash must match the pre-task hash; any
   difference blocks PR creation and must be reported.
6. Gate 1/Gate 2 require explicit human approval records; an agent-authored
   PASS in this file never substitutes for approval.
7. PR body verification matrix must use measured results or `NOT_PROVIDED`;
   never write a static pass claim for an unrun check.
