# 05 — Quality & Verification Evidence

- **Feature**: `tri-state-receipt-and-per-request-store`
- **Status**: Phase 0 spec-anchor evidence captured; Slice 1 and Slice 2 implementation evidence **PENDING_EXECUTION**
- **Branch**: `feat/tri-state-receipt-per-request-store-spec`
- **Base**: `ffb251f80716eb9cbd67b5674bf31ce92fcb1eaf` (`v0.6.0`)
- **Date**: 2026-12-17
- **04-contract.md raw SHA-256**: `86c32d3a5581b97b48d9ac8a271384ffb18eeb75a958863b2a131db76b113ee3`

This file records only commands actually executed and their observed output.
Unrun Slice 1/2 evidence is explicitly marked `PENDING` / `NOT_RUN` and must be
replaced with real captured command output during implementation. No Gate 1 or
Gate 2 approval is claimed here.

## 1. Phase 0 (Spec Anchor) — observed evidence

Environment: macOS (darwin 24.3.0), Node.js `v26.3.0`, npm `11.16.0`.

| Check | Command | Observed result | Status |
|---|---|---|---|
| Baseline tests | `npm test` | `tests 480`, `pass 480`, `fail 0` (on base commit `ffb251f`) | PASS (baseline) |
| Leak scan | `npm run check:leaks` | `check:leaks passed: 93 files scanned, 93 tracked, 0 findings` on base; `check:leaks passed: 99 files scanned, 99 tracked, 0 findings` after adding the 6-file capsule | PASS |
| Pack contents | `npm pack --dry-run --json` | `52` files; `0` entries starting with `specs/` | PASS |
| Registry without mutation | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` before; `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` after (byte-identical) | PASS |
| LoopX doctor | `loopx-flow doctor` | exit `0`; preflight/health/capability checks pass; 1 non-blocking environment warning: branch protection missing for `single_owner` (`branch_protection_check_v0.ok=false`) | PASS (exit 0, warning noted) |
| LoopX L0 pre-review | `loopx-flow pre-review --l0-only --json` | exit `0`; `ok: true`, `status: "passed"`, `violations: []`; L0 `syntax-and-hygiene`, `arch-layer-boundary`, `adr-and-context-index`, `write-scope-guard`, `pr-structured-consistency` all `ok: true`; source-repo-only L0 guards skipped as `external-target-repo` | PASS |
| Contract structure | LoopX `verifyContractSpec` against `04-contract.md` | `ok: true`, `errors: []`, `allowed_write_scopes_declared: true`, `zero_story: true` | PASS |
| Write-scope guard (simulated changed paths = 6 capsule files) | LoopX `buildCheckVerdict` | `ok: true`, `path_violations: []`, `slice_violations: []` | PASS |
| Production tree untouched | `git diff --name-only origin/main...HEAD` + `git status --porcelain` | only `specs/features/tri-state-receipt-and-per-request-store/*.md`; working tree clean after commit | see §1.2 |
| Capsule file count | `find specs/features/tri-state-receipt-and-per-request-store -type f` | 6 files: `00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md`, `04-contract.md`, `05-evidence.md` | PASS |

Phase 0 commands executed:

```sh
git fetch origin main
git switch -c feat/tri-state-receipt-per-request-store-spec origin/main
git rev-parse HEAD                      # ffb251f80716eb9cbd67b5674bf31ce92fcb1eaf
npm test                                # 480 pass / 0 fail (baseline, specs excluded from tests)
npm run check:leaks
npm pack --dry-run --json
loopx-flow doctor
loopx-flow pre-review --l0-only --json
shasum -a 256 specs/features/tri-state-receipt-and-per-request-store/04-contract.md
shasum -a 256 ~/.loopx/registry.global.json
```

### 1.1 Registry integrity

- Before Phase 0: `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`
- After Phase 0 verification: `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`
  (byte-identical; `loopx-flow doctor` and `loopx-flow pre-review` are read-only
  for this project and were run from an exported v1.2.4 copy)

### 1.2 Final branch verification (captured before PR creation)

- `git status --porcelain`: empty after final commit (see final verification
  report)
- `git diff --name-only origin/main...HEAD`: exactly the 6 capsule files under
  `specs/features/tri-state-receipt-and-per-request-store/`
- `npm test`: `tests 480`, `pass 480`, `fail 0`, exit `0`
- `npm run check:leaks`: `check:leaks passed: 99 files scanned, 99 tracked, 0 findings`, exit `0`
- `npm pack --dry-run --json`: `52` files, `0` files starting with `specs/`
- `loopx-flow doctor`: exit `0` (1 non-blocking branch-protection warning)
- `loopx-flow pre-review --l0-only --json`: exit `0`, `ok: true`,
  `status: "passed"`, `violations: []`

## 2. Slice 1 — planned verification evidence (NOT_RUN)

Status: `PENDING_EXECUTION` — implementation has not started (blocked on Gate 1).

| AC | Verification method | Expected observed fact | Result |
|---|---|---|---|
| AC-1 | `npm test` new `hitl-store-v2` layout tests | 2 cards → 2 distinct `r-*.json` files; disjoint mutation | NOT_RUN |
| AC-2 | Store tests + temp file injection | complete envelope via `wx` temp + rename; mode 0600/0700 | NOT_RUN |
| AC-3 | Static source assertion + runtime directory listing + concurrent `beginProcessing` children | no `.lock`/`.reclaim`; exactly one `ok:true` claim | NOT_RUN |
| AC-4 | Legacy v1 fixture migration tests | all records imported once, legacy bytes/inode/mtime unchanged | NOT_RUN |
| AC-5 | Rolling coexistence + corrupt fixture tests | merge rules respected; corrupt fails closed with zero writes | NOT_RUN |
| AC-6 | Multi-subject supersede + crash-mid-scan fixture | older pending invalidated across files; retry converges | NOT_RUN |
| AC-7 | 2001+ terminal record fixture + orphan temp/claim fixtures | oldest terminal trimmed to 2000; non-terminal preserved | NOT_RUN |
| AC-8 | Child-process concurrency harness | no lost cross-card updates; one same-request winner; losers conflict | NOT_RUN |
| AC-20 | `npm pack --dry-run --json`; `git diff --stat` | 52 files, no `specs/`; deps unchanged | NOT_RUN |
| AC-21 | `npm run check:leaks` | 0 findings | NOT_RUN |
| AC-22 | `loopx-flow doctor` / `loopx-flow pre-review --l0-only --json` | exit 0, 0 violations | NOT_RUN |

## 3. Slice 2 — planned verification evidence (NOT_RUN)

Status: `PENDING_EXECUTION` — implementation has not started (blocked on Gate 1
and Slice 1).

| AC | Verification method | Expected observed fact | Result |
|---|---|---|---|
| AC-9 | `test/hitl-receipt.test.mjs` transition matrix | resolved→applied/failed succeed; invalid sources rejected | NOT_RUN |
| AC-10 | Idempotency/fencing tests | same outcome idempotent no-write; opposite/different id conflict | NOT_RUN |
| AC-11 | Legacy record + projection + full regression | `execution:null` compat; `isDecisionResolved`; baseline green | NOT_RUN |
| AC-12 | `test/hitl-card.test.mjs` renderer tests | locked cards, escaped/truncated summaries, no stacks/controls | NOT_RUN |
| AC-13 | Service patch tests with failing/succeeding fake client | commit survives patch error; scrubbed error; retry repatches | NOT_RUN |
| AC-14 | CLI tests in `test/decision-send.test.mjs` | flags/exit codes/dry-run/read-only status verified | NOT_RUN |
| AC-15 | `test/mcp-server.test.mjs` | 9 tools listed; strict schemas; envelopes/scrub; no-credential query | NOT_RUN |
| AC-16 | `test/hitl-callback.test.mjs` duplicate clicks | applied/failed locked response, zero webhook re-forward | NOT_RUN |
| AC-17 | Security tests | path traversal rejected; secrets `[REDACTED]`; permissions | NOT_RUN |
| AC-18 | Existing callback/protocol regression tests | `agent_hitl_v1` + `orca_hitl_v1` payloads unchanged | NOT_RUN |
| AC-19 | Docs diff + `test/skill-drift.test.mjs` | docs/SKILL synced and drift test green | NOT_RUN |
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
