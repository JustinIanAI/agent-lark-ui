# 05 — Phase 0 Evidence & Review Ledger

- **Feature**: `v110-inbound-controls-and-onboarding`
- **Status**: Phase 0 DRAFT — evidence ledger updated as checks/reviews complete; Gate 1 remains pending human approval.
- **Base commit**: `bf64d3dadf525ce43821f3de8126fede5e9e41fe` (`origin/main`, post-PR #48, `v1.0.0`)
- **Spec branch**: `docs/v110-phase0-wave36-s2-capsule`
- **Date**: 2026-12-22
- **Contract pin**: `specs/features/v110-inbound-controls-and-onboarding/04-contract.md` SHA-256 `dbed1ee9363f4087fd140165fb62f575b71d5a72a40002393cf50b796ea2d737` (frozen for this PR round; any edit to `04-contract.md` requires updating this hash and re-running review).

## 1. Deliverables (Phase 0, docs-only)

| File | Lines | SHA-256 (initial record) |
| --- | --- | --- |
| `00-context.md` | 104 | `34f2d6c5b886262ebbba19431298fe36f31f3886b4604bad18d90af614f9cf68` |
| `01-decisions.md` | 206 | `fbfabb0a5862dad69ea2d10b69959108f63da694c66d5760eec190ec71bd629b` |
| `02-design.md` | 296 | `4481f5aa88418da4e6d0d04d87a3fdcc8af04a313dc8fadc2e0ea52d3af3d209` |
| `03-tasks.md` | 145 | `1aaffc521f4ba6b83bd2036055cb70fe34fcde3d6d2e99bbea02ce8091001b2f` |
| `04-contract.md` | 170 | `dbed1ee9363f4087fd140165fb62f575b71d5a72a40002393cf50b796ea2d737` |
| `05-evidence.md` | this file | updated last; not self-referential |
| `06-verify-tree.md` | 97 | `11c3a9717cc479acda702803f1b91d43820c5626f7d093ace7065ae9f495edcd` |

Non-spec files changed: **none**. `git diff origin/main --name-only` (after commit) lists only `specs/features/v110-inbound-controls-and-onboarding/*.md`. `package.json#version` stays `1.0.0`; no dependency, runtime, docs, test, script, or workflow edits.

## 2. Baseline verification commands (actual observed outputs)

| Command | Exit | Observed result (condensed actual output) |
| --- | --- | --- |
| `TZ=UTC npm test` | 0 | tests 1749, pass 1749, fail 0, cancelled 0, skipped 0, todo 0 (duration 36954.9 ms) |
| `TZ=Asia/Shanghai npm test` | 0 | tests 1749, pass 1749, fail 0, cancelled 0, skipped 0, todo 0 (duration 37364.2 ms) |
| `npm run check:leaks` | 0 | `check:leaks passed: 330 files scanned, 324 tracked, 0 findings` (after fixing one capsule wording hit for absolute home-directory path prefix) |
| `npm run check:docs-onboarding` | 0 | `docs-onboarding-guard: OK` |
| `npm run check:version` | 0 | `version-consistency-guard: OK (1.0.0)` |
| `npm run check:tarball` | 0 | `tarball-hygiene-guard: OK (116 pack entries)` |
| `npm run check:links` | 0 | `docs-link-guard: OK (17 files)` |
| `npm pack --dry-run --json` | 0 | entryCount 116, files 116, size 606330 bytes; capsule not packed |
| `git diff --check` | 0 | no whitespace errors |

### LoopX / workflow checks

- `loopx-flow` symlink on PATH points to a missing workspace checkout; the available runner is `loopx-flow v2.0` at the workflow checkout's `velvetfish/bin/loopx-flow`.
- `loopx-flow --help` (v2.0) lists `feature/approve/check/pr/review/respond/merge/close/release-approve/issue/integrate/context/archive/gate/doctor/capabilities/gc/init/status/todo`; **no `pre-review` subcommand exists in this checkout**, so `loopx-flow pre-review` could not be run. Recorded here honestly as `PRE_REVIEW_UNAVAILABLE`; independent Codex adversarial review rounds + CI/external bot checks substitute until owner/CI runs the repository's expected pre-review.
- `loopx-flow doctor` exit 1: `[1/6]` Git PASS, `[2/6]` toolchain/skills PASS, `[3/6]` GitHub CLI PASS, `[4/6]` FAIL missing gate scripts `typecheck lint build` (this repository uses `npm test` + `check:*` scripts; external/light-mode template expectation), `[5/6]` warns missing template directories `docs/design`, `docs/guides`, `tests/unit`, `tests/unit/issues` (pre-existing layout; not required by this repo's guards), `[6/6]` skills PASS. Not caused by the capsule; no repo layout changes made.

### Harsh happy-path recheck

- `git diff origin/main --name-only` after staging/commit: expected exactly the 7 capsule files (verified in §4 ledger).
- `git grep -n "im.message.updated_v1"` in capsule only appears as an explicit anti-claim/non-goal; no runtime code subscribes to it (Phase 0 has no runtime changes).

## 3. Research evidence notes (Phase 0)

- Verified against installed `@larksuiteoapi/node-sdk` 1.77.0 (`node_modules/@larksuiteoapi/node-sdk/types/index.d.ts`, `README.md:675-870`, `es/index.js:103381-104680`) and existing repo docs/source. No live Feishu tenant call was made in Phase 0; live-tenant checks (recall event delivery, outbound delete on live message, QR addons confirm page gray-scale availability, onboarding publish) remain owner-assisted Phase 1/live checklist items.
- Direct answer recorded in `01-decisions.md` ADR-V11-012 and `02-design.md` §6.2: **partial yes** — `registerApp` + `addons` prefills public scopes/events/callbacks on the single confirmation page; it cannot set sensitive config (subscription mode, request URL, encrypt/security), cannot publish/review, is additive-only, ignores unknown names, and depends on platform gray-scale. No "one QR = fully configured and published bot" claim is made.

## 4. PR, CI, external review-bot and independent review ledger

Fill as each round completes (do not remove failed rounds; append corrective actions).

| Item | Status | Observed value |
| --- | --- | --- |
| Branch | created from `origin/main` `bf64d3d` | `docs/v110-phase0-wave36-s2-capsule` |
| Commit | pending | — |
| PR | pending | — |
| CI checks | pending | — |
| External review bot (e.g. `heydeer[bot]`) | pending | — |
| Codex review round 1 | pending (`--model 'group/deepseek-flash'`) | — |
| Final Codex verdict | pending | — |
| Coordinator reply `msg_42f66719f579` | pending | — |
| Gate 1 card (`agent-lark-send.mjs --template pr-review`, `allow_input:false`) | pending — send only after checks/reviews clear | — |
| Gate 1 approval by owner | **PENDING** (worker must not self-approve) | — |

## 5. Honest limitations

- Phase 0 is specification/research only; no acceptance criterion is claimed verified in code. VerifyTree leaves in `06-verify-tree.md` remain `DRAFT`.
- `loopx-flow pre-review` unavailable in the local v2.0 checkout; `loopx-flow doctor` reports pre-existing template/layout mismatches described above.
- Live-tenant Feishu capabilities (QR addons confirm-page behavior, recall event delivery under long connection, outbound delete on bot messages) are documented from SDK/official docs only and explicitly marked for owner-assisted verification; they are not automated claims.
- No PR self-merge, no Gate 1 self-approval, no tag/publish/LoopX registry write performed by this worker.
