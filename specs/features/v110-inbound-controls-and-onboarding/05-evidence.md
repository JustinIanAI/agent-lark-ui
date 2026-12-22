# 05 — Phase 0 Evidence & Review Ledger

- **Feature**: `v110-inbound-controls-and-onboarding`
- **Status**: Phase 0 DRAFT — evidence ledger updated as checks/reviews complete; Gate 1 remains pending human approval.
- **Base commit**: `bf64d3dadf525ce43821f3de8126fede5e9e41fe` (`origin/main`, post-PR #48, `v1.0.0`)
- **Spec branch**: `docs/v110-phase0-wave36-s2-capsule`
- **Date**: 2026-12-22
- **Contract pin**: `specs/features/v110-inbound-controls-and-onboarding/04-contract.md` SHA-256 `724abcfa2df93f578f1c67ae6b99332ea0fa779efdbfc3779442a3363e20f1d7` (current snapshot after round-3 review fixes; any edit to `04-contract.md` requires updating this hash and re-running review).

## 1. Deliverables (Phase 0, docs-only)

| File | Lines | SHA-256 (current snapshot after round-3 fixes) |
| --- | --- | --- |
| `00-context.md` | 104 | `12ac17116a4f4931e88f78797d68fc89aaaf1a8e875ba85a37687461d74c9d76` |
| `01-decisions.md` | 210 | `96b731d74a1138f306835678094dfecc7eb2f08e0a9ad3d503b34cab22c136fb` |
| `02-design.md` | 310 | `73cd866240a9e619f21cd022fdff81044e9bcc325b5a307fe205430df77b10f7` |
| `03-tasks.md` | 149 | `2f82ca7594a14ad6354a766a9e91509b8fda6519f5eb42f4040027d7b3faf3b5` |
| `04-contract.md` | 172 | `724abcfa2df93f578f1c67ae6b99332ea0fa779efdbfc3779442a3363e20f1d7` |
| `05-evidence.md` | this file | updated last; not self-referential |
| `06-verify-tree.md` | 97 | `12e6f40920140ea74c9ee5ab448c00223373fb61154a7050576c88f41cf078af` |

Non-spec files changed: **none**. `git diff origin/main --name-only` lists only the 7 `specs/features/v110-inbound-controls-and-onboarding/*.md` files. `package.json#version` stays `1.0.0`; no dependency, runtime, docs, test, script, or workflow edits.

## 2. Verification commands (actual observed outputs)

### Initial baseline and post-round-1 snapshot

| Command | Exit | Observed result (condensed actual output) |
| --- | --- | --- |
| `TZ=UTC npm test` | 0 | tests 1749, pass 1749, fail 0, cancelled 0, skipped 0, todo 0 (initial duration 36954.9 ms; post-round-1 1749/0) |
| `TZ=Asia/Shanghai npm test` | 0 | tests 1749, pass 1749, fail 0, cancelled 0, skipped 0, todo 0 (initial duration 37364.2 ms; post-round-1 1749/0) |
| `npm run check:leaks` | 0 | `check:leaks passed: 331 files scanned, 331 tracked, 0 findings` (initial run 330/324 after fixing one home-path wording hit) |
| `npm run check:docs-onboarding` | 0 | `docs-onboarding-guard: OK` |
| `npm run check:version` | 0 | `version-consistency-guard: OK (1.0.0)` |
| `npm run check:tarball` | 0 | `tarball-hygiene-guard: OK (116 pack entries)` |
| `npm run check:links` | 0 | `docs-link-guard: OK (17 files)` |
| `npm pack --dry-run --json` | 0 | entryCount 116, files 116, size 606330 bytes; capsule not packed |
| `git diff --check` | 0 | no whitespace errors |

### Post-round-2 fixes snapshot (commit `44e2444`, docs-only)

- Guards re-run green: `check:leaks` (331 files scanned / 331 tracked, 0 findings), `check:docs-onboarding` OK, `check:version` OK (1.0.0), `check:tarball` OK (116 pack entries), `check:links` OK (17 files), `npm pack --dry-run --json` 116 entries / 606330 bytes, `git diff --check` clean.
- `TZ=UTC npm test`: exit 0, tests 1749, pass 1749, fail 0 (duration 49479.2 ms).
- `TZ=Asia/Shanghai npm test`: under host CPU contention (`mds_stores` ~100% CPU) repeated full runs failed only the pre-existing timing-sensitive `R4-BLOCK: delayed rotator...` case in `test/audit-metrics.test.mjs` (150 ms child-start wait precondition); the same test file passed in isolation (28/28); `test/hitl-store-v2.test.mjs` + `test/audit-metrics.test.mjs` together passed in isolation (71/71). The `mcp-client` test lives in `test/release-gate-lib.test.mjs:726` and was not part of that isolation run. Earlier baseline and post-round-1 full Asia/Shanghai runs passed 1749/0. Recorded honestly rather than claimed green; re-checked before Gate 1 if host load permits.
- Observed unrelated flakes during contention (each passed on re-run/isolation, no source changes): `S1-T7.1 concurrent duplicate registerAndSupersede` in `test/hitl-store-v2.test.mjs`, and `mcp-client handles requests...` (which left a fake MCP server child after failure; process killed; the `mcp-client` case is in `test/release-gate-lib.test.mjs:726`, while the other two affected files passed together in isolation 71/71).
- Final post-approval rerun attempt on a heavily loaded shared host (`node` test harness at >120% CPU from another workspace and `mds_stores` indexing) failed the unrelated `mcp-client handles requests...` timing case and hung on its leaked fake MCP child; process stopped and child killed. No source or doc content changed; earlier full-suite passes above remain the last clean 1749/0 observations.

### LoopX / workflow checks

- `loopx-flow` symlink on PATH points to a missing workspace checkout; the available runner is `loopx-flow v2.0` at the workflow checkout's `velvetfish/bin/loopx-flow`.
- `loopx-flow --help` (v2.0) lists `feature/approve/check/pr/review/respond/merge/close/release-approve/issue/integrate/context/archive/gate/doctor/capabilities/gc/init/status/todo`; **no `pre-review` subcommand exists in this checkout**, so `loopx-flow pre-review` could not be run. Recorded honestly as `PRE_REVIEW_UNAVAILABLE`; independent Codex adversarial review rounds + CI/external bot checks substitute until owner/CI runs the repository's expected pre-review.
- `loopx-flow doctor` exit 1: `[1/6]` Git PASS, `[2/6]` toolchain/skills PASS, `[3/6]` GitHub CLI PASS, `[4/6]` FAIL missing gate scripts `typecheck lint build` (this repository uses `npm test` + `check:*` scripts; external/light-mode template expectation), `[5/6]` warns missing template directories `docs/design`, `docs/guides`, `tests/unit`, `tests/unit/issues` (pre-existing layout; not required by this repo's guards), `[6/6]` skills PASS. Not caused by the capsule; no repo layout changes made.

### Harsh happy-path recheck

- `git diff origin/main --name-only` lists exactly the 7 capsule files; no runtime/test/script/workflow changes.
- `git grep -n "im.message.updated_v1"` in capsule only appears as an explicit anti-claim/non-goal; no runtime code subscribes to it (Phase 0 has no runtime changes).
- Baseline compatibility claims checked against source during rounds: `completeMessageReaction(client, options)` at `src/reactions.mjs:199`; `createInboundInbox` option is `ensureDir` (`src/inbound-inbox.mjs:153`) with `createConfiguredInbox` mapping `ensure` (`src/inbox-consumer.mjs:87,107`); `releaseClaim` baseline has no lease (`src/inbound-inbox.mjs:670-679`); `markDispatched` baseline at `src/inbound-inbox.mjs:654` called by bridge after 2xx (`src/bridge.mjs:395-396`); `inbox.ack(messageIds, {at})` and `ackClaimed(messageId, {at,leaseId})`; reply auto-ack ignores returned envelope (`src/reply.mjs:2263-2277`).

## 3. Research evidence notes (Phase 0)

- Verified against installed `@larksuiteoapi/node-sdk` 1.77.0 (`node_modules/@larksuiteoapi/node-sdk/types/index.d.ts`, `README.md:675-870`, `es/index.js:103381-104680`) and existing repo docs/source. No live Feishu tenant call was made in Phase 0; live-tenant checks (recall event delivery, outbound delete on live message, QR addons confirm page gray-scale availability, onboarding publish) remain owner-assisted Phase 1/live checklist items.
- Direct answer recorded in `01-decisions.md` ADR-V11-012 and `02-design.md` §6.2: **partial yes** — `registerApp` + `addons` prefills public scopes/events/callbacks on the single confirmation page; it cannot set sensitive config (subscription mode, request URL, encrypt/security), cannot publish/review, is additive-only, ignores unknown names, and depends on platform gray-scale. No "one QR = fully configured and published bot" claim is made.

## 4. PR, CI, external review-bot and independent review ledger

Failed rounds are retained; corrective commits follow each.

| Item | Status | Observed value |
| --- | --- | --- |
| Branch | created from `origin/main` `bf64d3d` | `docs/v110-phase0-wave36-s2-capsule` |
| Initial capsule commit | pushed | `9b5a7dc` (PR #49) |
| Round-1 fixes commit | pushed | `c863a58` |
| Round-2 fixes commit | pushed | `44e244426563b60b735713a1b9ef8d5707979007` |
| Evidence ledger commit (rounds 1–2) | pushed | `6b8c2c9ae88892038b5b209de67026804546afb9` |
| Round-3 consistency fixes commit | pushed | `d7088756a35b89df1f99a15dda952cd1775bd355` |
| Evidence snapshot commit (round 3) | pushed | `66741a2bebc84f6fd900b123a4e4f83b4ca2f695` |
| PR | open (not merged by worker) | https://github.com/JustinIanAI/agent-lark-ui/pull/49 |
| CI checks | checked | `gh pr checks 49`: no checks reported on branch (repo has no configured GitHub checks at this snapshot) |
| External review bot (e.g. `heydeer[bot]`) | checked | none observed on PR #49 at checked snapshots (re-check final) |
| Codex review round 1 | CHANGES_REQUESTED — P0=3 / P1=6 / P2=6 (`--model 'group/deepseek-flash'`, read-only, commit `9b5a7dc`) | summary comment: https://github.com/JustinIanAI/agent-lark-ui/pull/49#issuecomment-7947597414 ; fixed in `c863a58` |
| Codex review round 2 | CHANGES_REQUESTED — P0=1 / P1=4 / P2=4 (commit `c863a58`) | summary comment: https://github.com/JustinIanAI/agent-lark-ui/pull/49#issuecomment-7948379382 ; fixed in `44e2444` (ensureDir, markDispatched afterDelivery + assertDispatchable, lease-fenced releaseClaim, flat recall shape, batchByRoot ride-along scope, reply logging wording, evidence snapshot, test filename) |
| Codex review round 3 | CHANGES_REQUESTED — P0=0 / P1=0 / P2=6 (HEAD `6b8c2c9`) | summary comment: https://github.com/JustinIanAI/agent-lark-ui/pull/49#issuecomment-7949434435 ; fixed in `d708875` (SDK event-map list, skipped status split, reactions.mjs read-only reuse, AC-16/AC-19 mapping & wording, D3 reply-scoped deferral vs unconditional send/MCP bounded wait) |
| Codex review round 4 | **APPROVE** — P0=0 / P1=0 / P2=0 (HEAD `66741a2`, `--model 'group/deepseek-flash'`, read-only) | summary comment: https://github.com/JustinIanAI/agent-lark-ui/pull/49#issuecomment-7949918101 |
| Final Codex verdict | **APPROVE — P0=0 / P1=0 / P2=0** (round 4, content commit `66741a2`; subsequent commit touches only this evidence file, no contract/content change) | https://github.com/JustinIanAI/agent-lark-ui/pull/49#issuecomment-7949918101 |
| Coordinator reply `msg_42f66719f579` | pending | — |
| Gate 1 card (`agent-lark-send.mjs --template pr-review`, `allow_input:false`) | pending — send only once checks/reviews clear and final evidence is committed | — |
| Gate 1 approval by owner | **PENDING** (worker must not self-approve) | — |

## 5. Honest limitations

- Phase 0 is specification/research only; no acceptance criterion is claimed verified in code. VerifyTree leaves in `06-verify-tree.md` remain `DRAFT`.
- `loopx-flow pre-review` unavailable in the local v2.0 checkout; `loopx-flow doctor` reports pre-existing template/layout mismatches described above.
- Post-round-2 full-suite Asia/Shanghai run hit a pre-existing timing flake under host CPU contention (`test/audit-metrics.test.mjs` `R4-BLOCK`), which passes in isolation; full UTC passed 1749/0 and baseline/post-round-1 both timezones passed 1749/0. No source files were changed by this PR.
- Live-tenant Feishu capabilities (QR addons confirm-page behavior, recall event delivery under long connection, outbound delete on bot messages) are documented from SDK/official docs only and explicitly marked for owner-assisted verification; they are not automated claims.
- No PR self-merge, no Gate 1 self-approval, no tag/publish/LoopX registry write performed by this worker.
